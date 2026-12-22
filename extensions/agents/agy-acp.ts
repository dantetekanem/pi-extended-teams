import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { agyBinding } from "../../src/utils/agy-profile";
import type { ExternalHarnessProfile } from "../../src/utils/external-harness-config";
import type { ExternalHarnessResult } from "./external-harness";

export { agyBinding };

type Role = "read" | "write";
type RecordValue = Record<string, unknown>;
type Confirm = (files: readonly string[], signal: AbortSignal) => Promise<boolean>;
const record = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);
const clean = (value: string) => stripVTControlCharacters(value).replace(/[\p{Cc}\p{Cf}]/gu, ch => ch === "\n" || ch === "\t" ? ch : "");
const protectedComponents = new Set([".git", ".pi", ".gemini", ".agents", ".hobkin", ".ssh", ".aws"]);
const protectedEntry = (parts: string[]) => parts.some(part => protectedComponents.has(part.toLowerCase()));
const within = (root: string, file: string) => file === root || file.startsWith(root + path.sep);
const cancelled = () => ({ outcome: { outcome: "cancelled" } });

function physicalTarget(file: string): string | null {
  let cursor = file;
  const suffix: string[] = [];
  for (;;) {
    try { return path.join(realpathSync(cursor), ...suffix); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      try { if (lstatSync(cursor, { throwIfNoEntry: false })) return null; } catch { return null; }
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** ACP prompts are native requests, not model permission assertions. No UI or ambiguous target means denial. */
export async function agyPermission(input: unknown, sessionId: string, role: Role, workspace: string, confirm: Confirm | undefined, signal: AbortSignal) {
  if (!confirm || signal.aborted || role !== "write" || !record(input) || input.sessionId !== sessionId || !record(input.toolCall)) return cancelled();
  const { kind, locations } = input.toolCall;
  const options = Array.isArray(input.options) ? input.options.filter(record) : [];
  const once = options.filter(option => option.kind === "allow_once");
  if (once.length !== 1 || typeof once[0].optionId !== "string" || !once[0].optionId || once[0].optionId.length > 128 ||
      options.filter(option => option.optionId === once[0].optionId).length !== 1 || kind !== "edit" ||
      !Array.isArray(locations) || locations.length < 1 || locations.length > 8) return cancelled();
  const files: string[] = [];
  for (const location of locations) {
    const file = record(location) ? location.path : undefined;
    if (typeof file !== "string" || file.length > 1024 || /[\p{Cc}\p{Cf}]/u.test(file) || !path.isAbsolute(file) ||
        file.split(path.sep).includes("..") || protectedEntry(file.split(path.sep))) return cancelled();
    const actual = physicalTarget(file);
    if (!actual || actual !== path.normalize(file) || !within(workspace, actual) || actual === workspace || protectedEntry(path.relative(workspace, actual).split(path.sep))) return cancelled();
    files.push(path.relative(workspace, actual));
  }
  try {
    if (await confirm([...new Set(files)], signal) && !signal.aborted && files.every(file => {
      const expected = path.join(workspace, file);
      return physicalTarget(expected) === expected;
    })) return { outcome: { outcome: "selected", optionId: once[0].optionId } };
  } catch { /* an unavailable or interrupted UI cannot grant access */ }
  return cancelled();
}

export function sameAgyConfig(result: RecordValue, expected: Record<string, string>): boolean {
  const options = Array.isArray(result.configOptions) ? result.configOptions.filter(record) : [];
  return Object.entries(expected).every(([id, value]) => {
    const found = options.filter(option => option.id === id);
    return found.length === 1 && found[0].currentValue === value;
  });
}

const filterPath = (value: string) => JSON.stringify(value);
/** The outer fence applies to agy and its descendants, not just native shell tool calls. */
export function agySandbox(workspace: string, privateDir: string, executable: string, home: string, role: Role): string {
  const protectedWrites = [...protectedComponents].map(name => `(subpath ${filterPath(path.join(workspace, name))})`).join(" ");
  const nativeBin = path.join(home, ".gemini", "antigravity-cli", "bin", "agentapi");
  const privateReads = [".ssh", ".aws", ".pi", ".hobkin"].map(name => `(subpath ${filterPath(path.join(home, name))})`).join(" ");
  return `(version 1)
    (allow default)
    (deny file-read-data (require-any ${privateReads}))
    (deny file-write* (require-not (require-any (literal "/dev/null") (subpath ${filterPath(privateDir)})${role === "write" ? ` (subpath ${filterPath(workspace)})` : ""})))
    (deny file-write* (require-any ${protectedWrites}))
    (deny process-exec (require-not (require-any (literal ${filterPath(executable)}) (literal ${filterPath(nativeBin)}) (literal "/usr/bin/security"))))`;
}

const LIMIT_FRAME = 512 * 1024;
const LIMIT_ANSWER = 128 * 1024;
const rpcId = (id: unknown) => typeof id === "number" || (typeof id === "string" && id.length <= 128);
const closedError = () => new Error("Native Antigravity process closed before the turn finished.");
function rpcError(stage: string, response: RecordValue): Error {
  const error = record(response.error) ? response.error : {};
  const message = typeof error.message === "string" ? error.message : "";
  if (/authentication required|not signed in|login required/i.test(message)) return new Error("Native Antigravity is not signed in for this process. Open agy to check its native sign-in.");
  if (/quota|rate.limit|resource.exhausted/i.test(message)) return new Error("Native Antigravity reported a quota or capacity limit; no fallback was attempted.");
  return new Error(`Native Antigravity refused ${stage}${typeof error.code === "number" ? ` (ACP ${error.code})` : ""}.`);
}

class AcpProcess {
  private nextId = 0;
  private frame = Buffer.alloc(0);
  private readonly pending = new Map<number, { done: (result: RecordValue) => void; fail: (error: Error) => void }>();
  readonly exited: Promise<void>;
  private ended = false;
  private groupGone = false;
  private terminating?: Promise<void>;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly receive: (frame: RecordValue) => void) {
    const reap = () => { try { this.signalGroup("SIGKILL"); } catch { /* no async cleanup at exit */ } };
    process.on("exit", reap);
    this.exited = new Promise(resolve => {
      const finish = () => {
        if (this.ended) return;
        this.ended = true;
        for (const { fail } of this.pending.values()) fail(closedError());
        this.pending.clear();
        resolve();
      };
      child.once("error", finish);
      child.once("exit", finish);
    });
    child.once("close", () => { if (!this.groupAlive()) process.off("exit", reap); });
    this.unwatch = () => process.off("exit", reap);
    child.stdin.on("error", () => {});
    child.stderr.resume(); // Never send native diagnostics, environment or account state into the lead transcript.
    child.stdout.on("data", (data: Buffer) => this.accept(data));
  }

  private readonly unwatch: () => void;

  private accept(chunk: Buffer) {
    for (let offset = 0; offset < chunk.length;) {
      const end = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
      if (this.frame.length + part.length > LIMIT_FRAME) {
        this.frame = Buffer.alloc(0);
        try { this.signalGroup("SIGKILL"); } catch { /* stop will verify cleanup */ }
        return;
      }
      this.frame = Buffer.concat([this.frame, part]);
      if (end < 0) return;
      const line = this.frame.toString("utf8");
      this.frame = Buffer.alloc(0);
      offset = end + 1;
      let msg: unknown;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!record(msg) || msg.jsonrpc !== "2.0") continue;
      if (typeof msg.method === "string") this.receive(msg);
      else if (typeof msg.id === "number") this.pending.get(msg.id)?.done(msg);
    }
  }

  send(frame: RecordValue): boolean {
    if (this.ended || !this.child.stdin.writable) return false;
    try { this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`); return true; }
    catch { return false; }
  }

  request(method: string, params: RecordValue, ms: number, signal?: AbortSignal): Promise<RecordValue> {
    if (signal?.aborted) return Promise.reject(new Error("Native Antigravity run stopped."));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const finish = (error: Error | null, value?: RecordValue) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        if (error || !value) reject(error ?? rpcError(method, {}));
        else resolve(value);
      };
      const onAbort = () => finish(new Error("Native Antigravity run stopped."));
      const timer = setTimeout(() => finish(new Error(`Native Antigravity did not answer ${method} in time.`)), ms);
      this.pending.set(id, { done: frame => record(frame.result) ? finish(null, frame.result) : finish(rpcError(method, frame)), fail: error => finish(error) });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (!this.send({ id, method, params })) finish(closedError());
    });
  }

  private groupAlive(): boolean {
    if (this.groupGone || !this.child.pid) return false;
    try { process.kill(-this.child.pid, 0); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
      this.groupGone = true;
      return false;
    }
  }

  private signalGroup(signal: "SIGTERM" | "SIGKILL") {
    if (this.groupGone || !this.child.pid) return;
    try { process.kill(-this.child.pid, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      this.groupGone = true;
    }
  }

  terminate(): Promise<void> {
    return this.terminating ??= (async () => {
      this.child.stdin.end();
      const timeout = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); timer.unref(); });
      // Let ACP consume a flushed cancel/EOF before escalating to the owned process group.
      await Promise.race([this.exited, timeout(350)]);
      if (this.groupAlive()) {
        this.signalGroup("SIGTERM");
        await Promise.race([this.exited, timeout(350)]);
      }
      if (this.groupAlive()) {
        this.signalGroup("SIGKILL");
        await timeout(350);
      }
      if (this.groupAlive() || !this.ended) throw new Error("Native Antigravity process group exit could not be verified.");
      this.unwatch();
    })().catch(error => { this.terminating = undefined; throw error; });
  }
}

interface AgyRunOptions {
  profile: ExternalHarnessProfile;
  cwd: string;
  role: Role;
  prompt: string;
  confirm?: Confirm;
}

/** A single verified native binding and prompt, in the existing Teams-owned external lifecycle. */
export function createAgyRun({ profile, cwd, role, prompt, confirm }: AgyRunOptions) {
  const work = new AbortController();
  let client: AcpProcess | undefined;
  let scratch: string | undefined;
  let workspace: string;
  let sessionId: string | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let prompting = false;
  let pendingPermission = false;
  let permissionDenied = false;
  let answer = "";
  let resolveResult!: (value: ExternalHarnessResult) => void;
  let rejectResult!: (error: unknown) => void;
  const result = new Promise<ExternalHarnessResult>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  void result.catch(() => {});

  async function permission(msg: RecordValue) {
    const eligible = prompting && !work.signal.aborted && sessionId && !pendingPermission;
    if (eligible) pendingPermission = true;
    let reply;
    try { reply = eligible && sessionId ? await agyPermission(msg.params, sessionId, role, workspace, confirm, work.signal) : cancelled(); }
    finally { if (eligible) pendingPermission = false; }
    if (prompting && reply.outcome.outcome === "cancelled") permissionDenied = true;
    client?.send({ id: msg.id, result: work.signal.aborted ? cancelled() : reply });
  }

  function receive(msg: RecordValue) {
    if (rpcId(msg.id)) {
      if (msg.method === "session/request_permission") void permission(msg);
      else client?.send({ id: msg.id, error: { code: -32601, message: "No delegated client capability for this request." } });
      return;
    }
    if (!prompting || work.signal.aborted || msg.method !== "session/update" || !record(msg.params) || msg.params.sessionId !== sessionId) return;
    const update = msg.params.update;
    if (!record(update) || update.sessionUpdate !== "agent_message_chunk" || !record(update.content) || update.content.type !== "text" || typeof update.content.text !== "string") return;
    answer += clean(update.content.text).slice(0, LIMIT_ANSWER - answer.length);
  }

  function cancelTurn() {
    if (work.signal.aborted) return;
    work.abort();
    if (sessionId) client?.send({ method: "session/cancel", params: { sessionId } });
  }

  async function cleanup() {
    await client?.terminate();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }

  async function promptOnce(acp: AcpProcess, session: string) {
    try {
      prompting = true;
      const done = await acp.request("session/prompt", { sessionId: session, prompt: [{ type: "text", text: prompt }] }, 15 * 60_000, work.signal);
      prompting = false;
      const reason = ["end_turn", "cancelled", "refusal", "max_tokens", "max_turn_requests"].find(value => value === done.stopReason) ?? "unknown";
      const blocked = permissionDenied && (reason === "end_turn" || reason === "cancelled" || reason === "refusal");
      if ((!blocked && (reason !== "end_turn" || !answer.trim())) || pendingPermission || work.signal.aborted) throw new Error(`Native Antigravity did not complete a final report (${reason}).`);
      await acp.request("session/close", { sessionId: session }, 1000, work.signal).catch(() => {});
      await cleanup();
      if (work.signal.aborted) throw new Error("Native Antigravity run stopped.");
      resolveResult({ outcome: blocked ? "blocked" : "succeeded", content: answer.trim() || "Native Antigravity could not continue after a permission was denied.", artifacts: [] });
    } catch (error) {
      prompting = false;
      cancelTurn();
      rejectResult(error);
    }
  }

  async function startOnce() {
    const { model, effort } = agyBinding(profile.args);
    if (process.platform !== "darwin" || profile.kind !== "agy" || profile.nativeFallback) throw new Error("Native Antigravity delegation requires the macOS process sandbox and does not support fallback.");
    if (Buffer.byteLength(prompt) > LIMIT_ANSWER) throw new Error("Native Antigravity assignment is too large.");
    workspace = await realpath(cwd);
    const home = await realpath(os.homedir());
    if (within(workspace, home) || (within(home, workspace) && protectedEntry(path.relative(home, workspace).split(path.sep)))) throw new Error("Native Antigravity delegation needs a specific, non-protected workspace.");
    const executable = await realpath(profile.command);
    scratch = await mkdtemp(path.join(await realpath(os.tmpdir()), "pi-agy-slot-"));
    if (work.signal.aborted) throw new Error("Native Antigravity run stopped.");
    const args = ["-p", agySandbox(workspace, scratch, executable, home, role), executable, "acp", "--sandbox", "--disable-telemetry",
      "--include-default-customizations=false", "--gemini-dir", path.join(scratch, "gemini"), "--log-file", path.join(scratch, "cli.log")];
    const acp = client = new AcpProcess(spawn("/usr/bin/sandbox-exec", args, { cwd: workspace, env: { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: scratch }, detached: true, stdio: "pipe" }), receive);
    const request = (method: string, params: RecordValue) => acp.request(method, params, 20_000, work.signal);
    const hello = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "pi-extended-teams", version: "1" } });
    if (hello.protocolVersion !== 1) throw new Error("Native Antigravity did not confirm ACP v1.");
    const session = await request("session/new", { cwd: workspace, mcpServers: [] });
    if (typeof session.sessionId !== "string" || !session.sessionId) throw new Error("Native Antigravity did not open an authenticated session.");
    sessionId = session.sessionId;
    const wanted = { mode: "default", model, thought_level: effort };
    let config = session;
    for (const [configId, value] of Object.entries(wanted)) {
      if (!sameAgyConfig(config, { [configId]: value })) config = await request("session/set_config_option", { sessionId, configId, value });
    }
    if (!sameAgyConfig(config, wanted)) throw new Error("Native Antigravity did not confirm the requested model, effort and review mode.");
    if (work.signal.aborted) throw new Error("Native Antigravity run stopped.");
    void promptOnce(acp, sessionId);
  }

  return {
    reportPath: undefined,
    startupDiagnosticPath: undefined,
    start: () => starting ??= startOnce().catch(error => { rejectResult(error); throw error; }),
    result,
    stop: () => stopping ??= (async () => {
      cancelTurn();
      rejectResult(new Error("Native Antigravity run stopped."));
      await starting?.catch(() => {});
      await cleanup();
    })().catch(error => { stopping = undefined; throw error; }),
    focus: async () => { throw new Error("Native Antigravity delegation has no terminal pane."); },
    message: async (_text: string) => { throw new Error("Native Antigravity delegation takes one assignment; steering is not available."); },
    interrupt: async () => { cancelTurn(); await client?.terminate(); },
  };
}
