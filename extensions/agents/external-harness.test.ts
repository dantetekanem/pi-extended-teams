import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import { execFile, execFileSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { createExternalHarnessRun, type ExternalHarnessTransport } from "./external-harness";
import { createReportResult } from "../../src/results/report-result";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: vi.fn(),
}));

let root: string;
const runs: Array<ReturnType<typeof createExternalHarnessRun>> = [];
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "external-harness-tests-"));
  vi.spyOn(os, "tmpdir").mockReturnValue(root);
  vi.spyOn(process, "kill").mockReturnValue(true);
});
afterEach(async () => {
  await Promise.all(runs.splice(0).map(run => run.stop().catch(() => {})));
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "external-harness-test-"));
  const calls: string[][] = [];
  let promptText = "";
  let started = false;
  const transport: ExternalHarnessTransport = {
    async call(...args) {
      calls.push(args);
      if (args[0] === "pane" && args[1] === "current") return { pane: { pane_id: "w1:p1" } };
      if (args[0] === "pane" && args[1] === "layout") return { layout: { focused_pane_id: "w1:p2", panes: [{ pane_id: "w1:p1", rect: { width: 120, height: 50 } }] } };
      if (args[0] === "pane" && args[1] === "split") return { pane: { pane_id: "w1:p900", terminal_id: "term-900" } };
      if (args[0] === "pane" && args[1] === "get") return { pane: { pane_id: "w1:p900", terminal_id: "term-900", agent: started ? "claude" : undefined } };
      if (args[0] === "pane" && args[1] === "process-info") return { process_info: { pane_id: "w1:p900", shell_pid: 900, foreground_process_group_id: started ? 901 : 900 } };
      if (args[0] === "pane" && args[1] === "close") {
        vi.mocked(process.kill).mockImplementation(() => {
          throw Object.assign(new Error("gone"), { code: "ESRCH" });
        });
      }
      if (args[0] === "agent" && args[1] === "get") return { agent: { pane_id: "w1:p900", terminal_id: "term-900", agent: "claude" } };
      if (args[0] === "agent" && args[1] === "start") started = true;
      if (args[0] === "agent" && args[1] === "prompt") promptText = args[3];
      return {};
    },
  };
  const profile = { name: "review", kind: "claude" as const, command: "claude", args: ["--model", "haiku; touch /tmp/nope"], instructions: "Do not edit. Keep literal {{runId}} and $&." };
  const make = (overrides: Record<string, unknown> = {}) => {
    const run = createExternalHarnessRun({
      profile, cwd, prompt: "Check this change", runId: "run-123", agentName: "ext_review",
      transport, herdrEnv: true, ...overrides,
    });
    runs.push(run);
    return run;
  };
  return { cwd, calls, make, transport, profile, getPrompt: () => promptText };
}

function pathFromPrompt(prompt: string, key: string) {
  const line = prompt.split("\n").find(line => line.startsWith(`${key}: `));
  if (!line) throw new Error(`Missing ${key}`);
  return line.slice(key.length + 2);
}

async function submit(prompt: string, completion: unknown, report: unknown) {
  const reportPath = pathFromPrompt(prompt, "Report file");
  const markerPath = pathFromPrompt(prompt, "Completion file");
  await fs.writeFile(`${reportPath}.tmp`, JSON.stringify(report), { mode: 0o600 });
  await fs.rename(`${reportPath}.tmp`, reportPath);
  await fs.writeFile(`${markerPath}.tmp`, JSON.stringify(completion), { mode: 0o600 });
  await fs.rename(`${markerPath}.tmp`, markerPath);
}

describe("external Herdr harness transport", () => {
  it.each(["agent_not_ready", "agent_blocked", "unrecognized", "malformed", "invalid-response"])("keeps failed pane capability probes private while choosing the process: %s", async code => {
    const f = await fixture();
    const secret = "https://auth.invalid/?code=private-code TOKEN=private-key";
    vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (error: Error | null, stdout: string, stderr: string) => void;
      callback(code === "invalid-response" ? null : new Error(secret), secret,
        code === "malformed" ? secret : JSON.stringify({ error: { code, message: secret } }));
      return {} as ReturnType<typeof execFile>;
    });
    const run = f.make({ transport: undefined, profile: { ...f.profile, command: path.join(f.cwd, "missing") } });

    const failure = await run.start().catch(error => error as Error);

    expect(String(failure)).toContain("ENOENT");
    expect(run.isProcessTransport).toBe(true);
    expect(String(failure)).not.toContain(secret);
    expect(execFile).toHaveBeenCalledWith("herdr", ["pane", "current", "--current"],
      expect.objectContaining({ timeout: 5000, maxBuffer: 1024 * 1024 }), expect.any(Function));
  });

  it.each(["blocked", "unknown", "malformed-status", "replacement", "unavailable", "write-failed"])("preserves safe startup facts before cleanup: %s", async scenario => {
    const f = await fixture();
    const original = f.transport.call;
    const secret = "https://auth.invalid/?code=private-code TOKEN=private-key";
    let diagnosticAtClose: string | undefined;
    const run = f.make();
    f.transport.call = async (...args) => {
      if (args[0] === "pane" && args[1] === "close") {
        diagnosticAtClose = await fs.readFile(path.join(path.dirname(run.reportPath!), "startup-failure.json"), "utf8").catch(() => undefined);
      }
      const response = await original(...args);
      if (args[0] === "agent" && args[1] === "start") {
        if (scenario === "write-failed") vi.spyOn(fs, "writeFile").mockRejectedValue(new Error(secret));
        throw Object.assign(new Error(secret), { code: "agent_not_ready" });
      }
      if (args[0] === "agent" && args[1] === "get") {
        if (scenario === "unavailable") throw new Error(secret);
        return { agent: {
          ...response.agent as object,
          terminal_id: scenario === "replacement" ? "other" : "term-900",
          agent_status: scenario === "malformed-status" ? ["blocked"] : scenario === "unknown" ? secret : "blocked",
          interactive_ready: false, launch_pending: true,
          state_labels: { reason: "workspace trust", token: secret }, terminal_title: secret,
        } };
      }
      return response;
    };

    const failure = await run.start().catch(error => error as Error);
    expect(String(failure)).toContain("agent_not_ready");
    expect(String(failure)).not.toContain(secret);
    await expect(run.result).rejects.toThrow("agent_not_ready");
    expect(f.calls.filter(call => call[0] === "agent" && call[1] === "start")).toHaveLength(1);
    expect(f.calls.some(call => ["prompt", "send-keys", "read", "explain"].includes(call[1]))).toBe(false);

    const diagnosticPath = path.join(path.dirname(run.reportPath!), "startup-failure.json");
    if (scenario === "write-failed") {
      await expect(fs.stat(diagnosticPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(String(failure)).toContain("diagnostic unavailable");
      expect(String(failure)).not.toContain(diagnosticPath);
    } else {
      const diagnostic = await fs.readFile(diagnosticPath, "utf8");
      const verified = ["blocked", "unknown", "malformed-status"].includes(scenario);
      expect(JSON.parse(diagnostic)).toEqual({
        runId: "run-123", harness: "claude", stage: "agent_start", code: "agent_not_ready", reason: "unknown",
        agentStatus: scenario === "blocked" ? "blocked" : "unknown",
        interactiveReady: verified ? false : null, launchPending: verified ? true : null,
      });
      expect(Buffer.byteLength(diagnostic)).toBeLessThan(1024);
      expect((await fs.stat(diagnosticPath)).mode & 0o777).toBe(0o600);
      expect(String(failure)).toContain(diagnosticPath);
      if (verified) expect(diagnosticAtClose).toBe(diagnostic);
    }
    if (scenario === "replacement" || scenario === "unavailable") {
      await expect(run.stop()).rejects.toThrow(/identity/);
      expect(f.calls.some(call => call[1] === "close")).toBe(false);
    } else {
      await expect(run.stop()).resolves.toBeUndefined();
      expect(f.calls.filter(call => call[1] === "close")).toHaveLength(1);
    }
  });

  it.each(["rate_limit", "overloaded"])("observes the real StopFailure hook for %s without treating it as success", async error => {
    const f = await fixture();
    const run = f.make({ profile: { ...f.profile, nativeFallback: { modelSlot: "read-collect", model: "openai/test-model", thinking: "high" } } });
    await run.start();
    const args = f.calls.find(call => call[0] === "agent" && call[1] === "start")!;
    const settingsPath = args[args.indexOf("--settings") + 1];
    const settings = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    expect((await fs.stat(settingsPath)).mode & 0o777).toBe(0o600);
    execFileSync("/bin/sh", ["-c", settings.hooks.StopFailure[0].hooks[0].command], {
      input: JSON.stringify({ hook_event_name: "StopFailure", error }), timeout: 5000,
    });
    await expect(run.result).rejects.toMatchObject({ name: "ExternalCapacityError", reason: error });
    expect(f.calls.some(call => call[1] === "close")).toBe(false);
    await run.stop();
  });

  it.each([
    { hook_event_name: "StopFailure", error: "authentication_failed" },
    { hook_event_name: "StopFailure", error: "billing_error" },
    { hook_event_name: "Stop", error: "rate_limit" },
    { hook_event_name: "StopFailure", error: "rate_limit", agent_id: "child" },
  ])("keeps non-capacity or child hook failures out of fallback: %j", async event => {
    const f = await fixture();
    const run = f.make({ profile: { ...f.profile, nativeFallback: { modelSlot: "read-collect", model: "openai/test-model", thinking: "high" } } });
    await run.start();
    const args = f.calls.find(call => call[0] === "agent" && call[1] === "start")!;
    const settings = JSON.parse(await fs.readFile(args[args.indexOf("--settings") + 1], "utf8"));
    execFileSync("/bin/sh", ["-c", settings.hooks.StopFailure[0].hooks[0].command], { input: JSON.stringify(event), timeout: 5000 });
    expect(await fs.readdir(path.dirname(run.reportPath!))).not.toContain("provider-error.json");
    await submit(f.getPrompt(), { runId: "run-123", outcome: "succeeded" }, { runId: "run-123", outcome: "succeeded", content: "Actual report", artifacts: [] });
    await expect(run.result).resolves.toMatchObject({ content: "Actual report" });
  });

  it("runs a direct child with the same prompt and exact headless argv without panes", async () => {
    const f = await fixture();
    vi.mocked(process.kill).mockRestore();
    const command = path.join(f.cwd, "fake-claude");
    const script = `#!${process.execPath}
const fs = require("fs");
const prompt = fs.readFileSync(0, "utf8");
const field = key => prompt.split("\\n").find(line => line.startsWith(key + ": ")).slice(key.length + 2);
const marker = { runId: field("Run ID"), outcome: "succeeded" };
const report = { ...marker, content: JSON.stringify({ args: process.argv.slice(2), prompt, cwd: process.cwd(), herdr: process.env.HERDR_ENV }), artifacts: [] };
for (const [file, data] of [[field("Report file"), report], [field("Completion file"), marker]]) {
  fs.writeFileSync(file + ".tmp", JSON.stringify(data), { mode: 0o600 }); fs.renameSync(file + ".tmp", file);
}
`;
    await fs.writeFile(command, script, { mode: 0o700 });
    const run = f.make({ herdrEnv: false, profile: { ...f.profile, command } });
    await run.start();
    const report = await run.result;
    const output = JSON.parse(report.content);
    expect(output.args).toEqual([...f.profile.args, "--print", "--add-dir", path.dirname(run.reportPath!)]);
    expect(JSON.parse(await fs.readFile(path.join(path.dirname(run.reportPath!), "launch.json"), "utf8"))).toMatchObject({ command, argv: output.args });
    expect(output.cwd).toBe(await fs.realpath(f.cwd));
    expect(output.herdr).toBeUndefined();
    expect(output.prompt).toContain("Read the prompt file for your assignment");
    expect(f.calls).toEqual([]);
    await run.stop();
  });

  it("names an unrunnable command and retains startup diagnostics with no pane calls", async () => {
    const f = await fixture();
    const command = path.join(f.cwd, "missing");
    const run = f.make({ herdrEnv: false, profile: { ...f.profile, command } });
    await expect(run.start()).rejects.toThrow(command);
    await expect(run.result).rejects.toThrow(/ENOENT/);
    expect(JSON.parse(await fs.readFile(run.startupDiagnosticPath!, "utf8"))).toMatchObject({ command, code: "ENOENT", runId: "run-123" });
    expect(f.calls).toEqual([]);
    await expect(run.stop()).resolves.toBeUndefined();
  });

  it("kills live process groups synchronously on exit and unregisters after cleanup", async () => {
    const f = await fixture();
    vi.mocked(process.kill).mockRestore();
    const command = path.join(f.cwd, "fake-claude");
    await fs.writeFile(command, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
    const onSpy = vi.spyOn(process, "on");
    const run = f.make({ herdrEnv: false, profile: { ...f.profile, command } });
    await run.start();
    const exitHook = onSpy.mock.calls.filter(([event]) => event === "exit").at(-1)?.[1] as (() => void) | undefined;
    expect(exitHook).toBeDefined();
    const killSpy = vi.spyOn(process, "kill");
    exitHook!();
    const signalCalls = killSpy.mock.calls.filter(([, signal]) => signal === "SIGKILL");
    expect(signalCalls).toHaveLength(1);
    expect(signalCalls[0][0]).toBeLessThan(0);
    await run.stop();
    const beforeSecondCall = killSpy.mock.calls.length;
    expect(() => exitHook!()).not.toThrow();
    expect(killSpy.mock.calls).toHaveLength(beforeSecondCall);
    onSpy.mockRestore();
    killSpy.mockRestore();
    expect(f.calls).toEqual([]);
  });

  it.each([["stderr", "Stderr"], ["stdout", "Output"]])("retains only the bounded %s tail in the process-exit diagnostic", async (stream, label) => {
    const f = await fixture();
    vi.mocked(process.kill).mockRestore();
    const command = path.join(f.cwd, "fake-claude");
    await fs.writeFile(command, `#!${process.execPath}\nprocess.${stream}.write("x".repeat(5000) + "TAIL");\n`, { mode: 0o700 });
    const run = f.make({ herdrEnv: false, profile: { ...f.profile, command } });
    await run.start();
    const failure = await run.result.then(() => new Error("Expected process exit failure"), error => error as Error);
    expect(failure.message).toContain("External harness process exited without an explicit report.");
    const match = failure.message.match(new RegExp(`${label}: ([^ ]+)\\.`));
    expect(match).not.toBeNull();
    const tail = await fs.readFile(match![1]);
    expect(tail).toHaveLength(4096);
    expect(tail.toString().endsWith("TAIL")).toBe(true);
    await run.stop();
  });

  it.each(["SIGTERM", "SIGHUP", "SIGKILL"] as const)("ends the headless CLI when its owner dies by %s and skips its exit hook", async signal => {
    const f = await fixture();
    vi.mocked(process.kill).mockRestore();
    const pidFile = path.join(f.cwd, "cli.pid");
    const command = path.join(f.cwd, "fake-claude");
    await fs.writeFile(command, `#!${process.execPath}\nrequire("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
    const repo = path.resolve(__dirname, "../..");
    const owner = path.join(f.cwd, "owner.cjs");
    await fs.writeFile(owner, `const { createJiti } = require(${JSON.stringify(path.join(repo, "node_modules/jiti"))});
createJiti(__filename).import(${JSON.stringify(path.join(repo, "extensions/agents/external-harness.ts"))}).then(({ createExternalHarnessRun }) =>
  createExternalHarnessRun({ profile: ${JSON.stringify({ ...f.profile, command })}, cwd: ${JSON.stringify(f.cwd)}, prompt: "Work", runId: "run-123", agentName: "ext_review", herdrEnv: false }).start());
setInterval(() => {}, 1000);
`);
    const pi = spawn(process.execPath, [owner], { env: { ...process.env, TMPDIR: root }, stdio: "ignore" });
    let cli: number | undefined;
    try {
      await vi.waitFor(async () => { cli = Number(await fs.readFile(pidFile, "utf8")); expect(cli).toBeGreaterThan(0); }, { timeout: 10_000 });
      pi.kill(signal);
      await vi.waitFor(() => expect(() => process.kill(cli!, 0)).toThrow(/ESRCH/), { timeout: 5_000 });
    } finally {
      pi.kill("SIGKILL");
      if (cli) try { process.kill(cli, "SIGKILL"); } catch { /* Already gone. */ }
    }
  }, 20_000);

  it.each([
    ["empty", "", true],
    ["half-written", "{\"runId\":", true],
    ["never finished", "{\"runId\":", false],
  ])("treats a %s completion file as unwritten until the CLI exits", async (_case, partial, finishes) => {
    const f = await fixture();
    vi.mocked(process.kill).mockRestore();
    const command = path.join(f.cwd, "fake-claude");
    await fs.writeFile(command, `#!${process.execPath}
const fs = require("fs");
const prompt = fs.readFileSync(0, "utf8");
const field = key => prompt.split("\\n").find(line => line.startsWith(key + ": ")).slice(key.length + 2);
const marker = { runId: field("Run ID"), outcome: "succeeded" };
fs.writeFileSync(field("Report file"), JSON.stringify({ ...marker, content: "Written in place", artifacts: [] }));
fs.writeFileSync(field("Completion file"), ${JSON.stringify(partial)});
setTimeout(() => { if (${finishes}) fs.writeFileSync(field("Completion file"), JSON.stringify(marker)); }, 1200);
`, { mode: 0o700 });
    const run = f.make({ herdrEnv: false, profile: { ...f.profile, command } });
    await run.start();
    if (finishes) await expect(run.result).resolves.toMatchObject({ outcome: "succeeded", content: "Written in place" });
    else await expect(run.result).rejects.toThrow(/Invalid external completion/);
    await run.stop();
  });

  it("fences an unconfirmed process stop, then kills the actual child group", async () => {
    const f = await fixture();
    const command = path.join(f.cwd, "fake-claude");
    await fs.writeFile(command, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
    const run = f.make({ herdrEnv: false, profile: { ...f.profile, command } });
    await run.start();
    vi.mocked(process.kill).mockImplementation((_pid, signal) => {
      if (signal === "SIGKILL") throw Object.assign(new Error("denied"), { code: "EPERM" });
      return true;
    });
    await expect(run.stop()).rejects.toThrow(/not confirmed/);
    await expect(run.result).rejects.toThrow(/stopped/);
    const group = vi.mocked(process.kill).mock.calls.find(([, signal]) => signal === "SIGKILL")![0];
    expect(group).toBeLessThan(0);
    vi.mocked(process.kill).mockRestore();
    await expect(run.stop()).resolves.toBeUndefined();
    expect(() => process.kill(group, 0)).toThrow(/ESRCH/);
    expect(f.calls).toEqual([]);
  });

  it("persists pane before launch and passes literal argv without shell interpolation", async () => {
    const f = await fixture();
    let persisted = false;
    const run = f.make({ onPane: async (id: string) => { expect(id).toBe("w1:p900"); persisted = true; } });
    await run.start();
    expect(f.calls.find(c => c[0] === "agent" && c[1] === "start")).toEqual([
      "agent", "start", "ext_review", "--kind", "claude", "--pane", "w1:p900", "--timeout", "30000", "--", "--model", "haiku; touch /tmp/nope",
    ]);
    expect(persisted).toBe(true);
    expect(f.getPrompt()).toContain("Do not edit. Keep literal {{runId}} and $&.");
    expect(pathFromPrompt(f.getPrompt(), "Run ID")).toBe("run-123");
    const promptFile = pathFromPrompt(f.getPrompt(), "Prompt file");
    expect(await fs.readFile(promptFile, "utf8")).toBe("Check this change");
    expect((await fs.stat(path.dirname(promptFile))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(promptFile)).mode & 0o777).toBe(0o600);
    const pending = Promise.race([run.result.then(() => "settled", () => "rejected"), new Promise(resolve => setTimeout(() => resolve("pending"), 20))]);
    expect(await pending).toBe("pending");
    await submit(f.getPrompt(), { runId: "run-123", outcome: "succeeded" }, { runId: "run-123", outcome: "succeeded", content: "All good", artifacts: [] });
    await expect(run.result).resolves.toEqual({ outcome: "succeeded", content: "All good", artifacts: [
      { path: pathFromPrompt(f.getPrompt(), "Report file"), label: "External harness report" },
    ] });
    await run.stop();
  });

  it("normalizes extra artifact metadata for canonical report publication", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    const notesPath = path.join(f.cwd, "notes.md");
    await submit(f.getPrompt(), { runId: "run-123", outcome: "succeeded" }, {
      runId: "run-123", outcome: "succeeded", content: "Actual review findings",
      artifacts: [{ path: notesPath, label: "Notes", description: "Extra CLI metadata" }],
    });

    const result = await run.result;
    expect(result).toEqual({
      outcome: "succeeded", content: "Actual review findings", artifacts: [
        { path: pathFromPrompt(f.getPrompt(), "Report file"), label: "External harness report" },
        { path: notesPath, label: "Notes" },
      ],
    });
    expect(createReportResult("test", "reviewer", "run-123", {
      outcome: result.outcome, artifacts: result.artifacts,
    })).toMatchObject({ outcome: "succeeded", artifacts: result.artifacts });
  });

  it("rejects malformed or mismatched explicit completion and retains files", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    await submit(f.getPrompt(), { runId: "another", outcome: "succeeded" }, { runId: "run-123", outcome: "succeeded", content: "fake", artifacts: [] });
    await expect(run.result).rejects.toThrow(/runId|identity/);
    expect(await fs.readFile(pathFromPrompt(f.getPrompt(), "Report file"), "utf8")).toContain("fake");
    await run.stop();
  });

  it("stop during startup settles before exact cleanup and does not prompt", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const run = f.make({ onPane: async () => gate });
    const starting = run.start();
    await vi.waitFor(() => expect(f.calls.some(c => c[1] === "split")).toBe(true));
    const stopping = run.stop();
    release();
    await expect(starting).rejects.toThrow(/stopp|cancel/i);
    await stopping;
    expect(f.calls.some(c => c[1] === "start" || c[1] === "prompt")).toBe(false);
    expect(f.calls.some(c => c[0] === "pane" && c[1] === "close")).toBe(true);
  });

  it("stop during agent start waits for command settlement and closes only owned process", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = f.transport.call;
    let entered = false;
    f.transport.call = async (...args) => {
      if (args[0] === "agent" && args[1] === "start") { entered = true; await gate; }
      return original(...args);
    };
    const run = f.make();
    const starting = run.start();
    await vi.waitFor(() => expect(entered).toBe(true));
    const stopping = run.stop();
    release();
    await expect(starting).rejects.toThrow(/stopp/);
    await stopping;
    expect(f.calls.some(c => c[1] === "prompt")).toBe(false);
    expect(f.calls.some(c => c[1] === "close")).toBe(true);
  });

  it.each(["timeout", "incomplete receipt"])("retains uncertain cleanup after pane split %s", async failure => {
    const f = await fixture();
    const original = f.transport.call;
    let created = false;
    f.transport.call = async (...args) => {
      const response = await original(...args);
      if (args[0] === "pane" && args[1] === "split") {
        created = true;
        if (failure === "timeout") throw new Error("split timed out after creating pane");
        return { pane: { pane_id: "w1:p900" } };
      }
      return response;
    };
    const run = f.make();

    await expect(run.start()).rejects.toThrow(/split|identity/);
    await expect(run.stop()).rejects.toThrow(/uncertain|identity/);

    expect(created).toBe(true);
    expect(f.calls.some(call => call[0] === "pane" && call[1] === "close")).toBe(false);
  });

  it("does not close a replacement foreground command before agent launch", async () => {
    const f = await fixture();
    const original = f.transport.call;
    f.transport.call = async (...args) => {
      const response = await original(...args);
      if (args[1] === "process-info") return { process_info: { pane_id: "w1:p900", shell_pid: 900, foreground_process_group_id: 901 } };
      return response;
    };
    const run = f.make({ onPane: async () => { throw new Error("admission stopped"); } });

    await expect(run.start()).rejects.toThrow(/admission stopped/);
    await expect(run.stop()).rejects.toThrow(/identity/);

    expect(f.calls.some(call => call[1] === "start")).toBe(false);
    expect(f.calls.some(call => call[1] === "close")).toBe(false);
  });

  it("rejects a missing report even when completion claims success", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    await fs.writeFile(pathFromPrompt(f.getPrompt(), "Completion file"), JSON.stringify({ runId: "run-123", outcome: "succeeded" }));
    await expect(run.result).rejects.toThrow(/report/);
    await run.stop();
  });

  it("rejects non-regular completion artifacts without following symlinks", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    const marker = pathFromPrompt(f.getPrompt(), "Completion file");
    const outside = path.join(f.cwd, "forged.json");
    await fs.writeFile(outside, JSON.stringify({ runId: "run-123", outcome: "succeeded" }));
    await fs.symlink(outside, marker);
    await expect(run.result).rejects.toThrow(/completion/);
    await run.stop();
  });

  it("controls only the owned named agent, without treating focus as completion", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    await run.message("next task; no shell");
    await run.interrupt();
    await run.focus();
    expect(f.calls.filter(c => c[0] === "agent" && ["prompt", "send-keys", "focus"].includes(c[1])).slice(1)).toEqual([
      ["agent", "prompt", "ext_review", "next task; no shell"],
      ["agent", "send-keys", "ext_review", "esc"],
      ["agent", "focus", "ext_review"],
    ]);
    await run.stop();
  });

  it.each(["shell", "closed", "replacement"])("settles a killed process without a report when its pane is %s", async paneState => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    const original = f.transport.call;
    f.transport.call = async (...args) => {
      if (args[0] === "pane" && args[1] === "get" && paneState === "closed") throw new Error("pane not found");
      if (args[1] === "process-info") return { process_info: {
        pane_id: "w1:p900", shell_pid: 900,
        foreground_process_group_id: paneState === "replacement" ? 902 : 900,
      } };
      return original(...args);
    };
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    await vi.waitFor(() => expect(process.kill).toHaveBeenCalledWith(-901, 0));
    await expect(run.result).rejects.toThrow(/exited.*report/i);
    await expect(run.message("do not send into the shell")).rejects.toThrow(/identity|stopped/);
    await expect(run.stop()).resolves.toBeUndefined();
    expect(f.calls.filter(call => call[1] === "close")).toHaveLength(paneState === "shell" ? 1 : 0);
  });

  it("keeps unknown process liveness pending until an explicit report", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error("not permitted"), { code: "EPERM" }); });
    await vi.waitFor(() => expect(process.kill).toHaveBeenCalledWith(-901, 0));
    await submit(f.getPrompt(), { runId: "run-123", outcome: "succeeded" }, {
      runId: "run-123", outcome: "succeeded", content: "Actual result", artifacts: [],
    });
    await expect(run.result).resolves.toMatchObject({ outcome: "succeeded", content: "Actual result" });
  });

  it.each([
    ["alive", (): true => true],
    ["unknown", (): never => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    }],
  ] as const)("keeps cleanup blocked after successful pane close while the original group is %s", async (_state, probe) => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    vi.mocked(process.kill).mockImplementation(probe);
    const original = f.transport.call;
    let paneClosed = false;
    f.transport.call = async (...args) => {
      if (args[0] === "pane" && args[1] === "get" && paneClosed) {
        throw new Error("pane not found");
      }
      if (args[0] === "pane" && args[1] === "close") {
        f.calls.push(args);
        paneClosed = true;
        return {};
      }
      return original(...args);
    };

    await expect(run.stop()).rejects.toThrow(/process exit.*not confirmed/i);
    expect(paneClosed).toBe(true);
    await expect(run.stop()).rejects.toThrow(/identity/);

    vi.mocked(process.kill).mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    await expect(run.stop()).resolves.toBeUndefined();
    expect(f.calls.filter(call => call[0] === "pane" && call[1] === "close")).toHaveLength(1);
  });

  it("rechecks ownership after a failed cleanup instead of caching the failure forever", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    const original = f.transport.call;
    f.transport.call = async () => { throw new Error("Herdr unavailable"); };
    await expect(run.stop()).rejects.toThrow(/identity/);
    f.transport.call = original;
    await expect(run.stop()).resolves.toBeUndefined();
    expect(f.calls.filter(call => call[1] === "close")).toHaveLength(1);
  });

  it("refuses cleanup when the same pane/name holds a replacement process", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    const original = f.transport.call;
    f.transport.call = (...args) => args[1] === "process-info"
      ? Promise.resolve({ process_info: { pane_id: "w1:p900", foreground_process_group_id: 902 } })
      : original(...args);
    await expect(run.stop()).rejects.toThrow(/identity|cleanup/i);
    expect(f.calls.some(c => c[1] === "close")).toBe(false);
  });

  it("never closes a replacement occupant or a moved/replaced terminal", async () => {
    const f = await fixture();
    const run = f.make();
    await run.start();
    f.transport.call = async (...args) => {
      f.calls.push(args);
      if (args[1] === "get") return args[0] === "agent" ? { agent: { pane_id: "w1:p901", terminal_id: "other", agent: "claude" } } : { pane: { pane_id: "w1:p900", terminal_id: "other" } };
      return {};
    };
    await expect(run.stop()).rejects.toThrow(/identity|cleanup/i);
    expect(f.calls.some(c => c[1] === "close")).toBe(false);
    await expect(run.result).rejects.toThrow(/stopp|cancel/i);
  });
});
