import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as paths from "../../src/utils/paths";
import * as teams from "../../src/utils/teams";
import * as claims from "../../src/utils/claims";
import * as reports from "../../src/utils/report-events";
import * as messaging from "../../src/utils/messaging";
import { AgentInbox } from "../../src/utils/agent-inbox";
import { readLifecycleTombstone } from "../../src/utils/lifecycle-tombstone";
import type { Member } from "../../src/utils/models";
import { CompletionGroup } from "../../src/results/completion-group";
import * as settings from "../../src/utils/settings";
import * as externalProfiles from "../../src/utils/external-harness-config";
import { registerTeamTools } from "../tools/team-tools";
import type { RunningReadAgent } from "../runtime/types";
import { runExternalAgent } from "./external-agent";
import * as piRuntimeApi from "../internal/pi-runtime-api";
import { runReadAgentInProcess, sendMessageToRunningReadAgent } from "./read-agent";
import { createLifecycleRuntime } from "../team/lifecycle";
import { createTeammateInterrupter } from "../runtime/teammate-interrupt";
import { ExternalCapacityError, type ExternalHarnessResult } from "./external-harness";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "external-agent-test-"));
  vi.spyOn(paths, "teamDir").mockImplementation(team => path.join(root, team));
  for (const [name, suffix] of Object.entries({ configPath: "config.json", claimsPath: "claims.json", reportEventsPath: "reports.json", writeQueuePath: "write-queue.json" })) {
    vi.spyOn(paths, name as "configPath").mockImplementation(team => path.join(root, team, suffix));
  }
  vi.spyOn(paths, "runtimeStatusPath").mockImplementation((team, name) => path.join(root, team, "runtime", `${name}.json`));
  vi.spyOn(paths, "inboxPath").mockImplementation((team, name) => path.join(root, team, "inboxes", `${name}.json`));
  vi.spyOn(paths, "lifecycleTombstonePath").mockImplementation((team, name) => path.join(root, team, "lifecycle", `${name}.json`));
  vi.spyOn(paths, "reportFilesDir").mockReturnValue(path.join(root, "reports"));
  vi.spyOn(paths, "taskDir").mockImplementation(team => path.join(root, "tasks", team));
  vi.spyOn(paths, "leadSessionPath").mockImplementation(team => path.join(root, team, "lead-session.json"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function setup(parentRun?: string) {
  teams.createTeam("test", "session-id", "lead", "test");
  const member: Member = {
    agentId: "reader@test",
    name: "reader",
    agentType: "teammate",
    role: "read",
    modelSlot: "read-review",
    joinedAt: Date.now(),
    tmuxPaneId: "",
    cwd: root,
    subscriptions: [],
    externalHarness: { name: "review", kind: "claude", command: "/bin/claude", args: [], instructions: "Keep scope." },
    ...(parentRun ? { requestedBy: "writer", parentAgentName: "writer", parentLifecycleRunId: parentRun, delegationDepth: 1 as const } : {}),
  };
  if (parentRun) {
    const parent: Member = { ...member, name: "writer", agentId: "writer@test", role: "write", externalHarness: undefined };
    await teams.addMember("test", parent);
    member.parentLifecycleRunId = parent.lifecycleRunId;
  }
  await teams.addMember("test", member);
  let resolve!: (result: ExternalHarnessResult) => void;
  let reject!: (error: Error) => void;
  const result = new Promise<ExternalHarnessResult>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  const control = {
    isProcessTransport: false,
    reportPath: path.join(root, "external", "report.json"),
    startupDiagnosticPath: undefined as string | undefined,
    start: vi.fn(async () => {}),
    result,
    stop: vi.fn(async () => { reject(new Error("Stopped")); }),
    focus: vi.fn(async () => {}),
    message: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
  };
  const states = new Map<string, RunningReadAgent>();
  const key = (team: string, name: string) => `${team}:${name}`;
  const shared = {
    isTeammate: false,
    getTeamName: () => "test",
    runningReadAgents: states,
    readAgentKey: key,
    isCurrentReadAgentRun: (id: string, state: RunningReadAgent) => states.get(id) === state,
    renderReadAgentStatus: vi.fn(),
    releaseAllClaimsForAgent: vi.fn(claims.releaseAllForAgent),
  };
  const lifecycle = createLifecycleRuntime({
    ...shared,
    terminal: null,
    drainWriteQueue: async () => {},
    getSessionCwd: () => root,
  });
  const options = {
    ...shared,
    ensureReadAgentStatusTicker: vi.fn(),
    rememberCompletedAgentReport: vi.fn(),
    emitAgentReport: vi.fn(),
    notifyFallback: vi.fn(),
    shutdownTeammate: lifecycle.shutdownTeammate,
    deliverMessageToActiveAgent: vi.fn(async () => true),
    notifyLeadOfInboxReports: vi.fn(async () => {}),
    createExternalRun: vi.fn(() => control),
    runNativeAgent: vi.fn<typeof runReadAgentInProcess>(async () => {}),
  };
  const launch = () => runExternalAgent("test", member, "Inspect source", {}, options);
  const complete = () => resolve({ outcome: "succeeded", content: "Reviewed the assigned source", artifacts: [] });
  return { member, control, states, options, launch, complete, fail: reject, lifecycle };
}

// Opt in with PI_TEST_NATIVE_AGY=1. Only synthetic files are sent to the installed CLI's native account.
const nativeTest = it.skipIf(process.env.PI_TEST_NATIVE_AGY !== "1" || process.platform !== "darwin");
const agyFixture = (cwd: string, parent: Member, role: "read" | "write", name: string): Member => ({
  ...parent, cwd, name, role, agentId: `${name}@test`, modelSlot: role === "read" ? "read-analyze" : "write-system",
  externalHarness: { kind: "agy", name: "fixture-agy", command: path.join(os.homedir(), ".local", "bin", "agy"), args: ["--model", "gemini-4-neon", "--effort", "xhigh"], instructions: "" },
});

nativeTest("native Antigravity read and approved write persist and deliver one grouped report", async () => {
  const f = await setup();
  const readRoot = path.join(root, "read");
  const writeRoot = path.join(root, "write");
  fs.mkdirSync(readRoot); fs.mkdirSync(writeRoot);
  const token = "SYNTHETIC-fixture-lilac-29342";
  fs.writeFileSync(path.join(readRoot, "note.txt"), token + "\n");
  fs.writeFileSync(path.join(writeRoot, "note.txt"), "original\n");
  const profile = agyFixture(readRoot, f.member, "read", "reader").externalHarness!;
  const settingsPath = path.join(root, ".pi", "agent", "pi-extended-teams", "settings.json");
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({
    favoriteModels: { "read-analyze": { harness: profile.name }, "write-system": { harness: profile.name } },
    externalHarnesses: { [profile.name]: { kind: profile.kind, args: profile.args } },
  }));
  const load = settings.loadSettings;
  const resolve = externalProfiles.resolveExternalHarness;
  vi.spyOn(settings, "loadSettings").mockImplementation(opts => load({ ...opts, homeDir: root }));
  vi.spyOn(externalProfiles, "resolveExternalHarness").mockImplementation((name, opts) =>
    resolve(name, { ...opts, homeDir: root, env: { PATH: path.dirname(profile.command) } }));
  vi.stubEnv("HERDR_ENV", "");
  vi.stubEnv("PI_TEAMS_AGY_APPROVALS", "1");
  vi.stubEnv("PI_TEAMS_AGY_SLOTS", JSON.stringify(Object.fromEntries(["read-analyze", "write-system"].map(slot => [slot, { model: "gemini-4-neon", effort: "xhigh" }]))));
  const owned: Array<{ team: string; member: Member; run: Promise<void> }> = [];
  const confirm = vi.fn(async (title: string, payload: string, options: { signal: AbortSignal }) => {
    const target = JSON.parse(payload);
    const writer = owned.find(entry => entry.member.name === "writer")?.member;
    return title === "pi-extended-teams:agy-approval:v1" && !options.signal.aborted && writer && target.runId === writer.lifecycleRunId &&
      target.name === "writer" && target.file === path.join(writeRoot, "note.txt") ? "allow-once" : undefined;
  });
  const ctx = { cwd: root, model: { provider: "pi-fixture", id: "unchanged" }, sessionManager: { getSessionId: () => "native-fixture" }, mode: "rpc", hasUI: true, ui: { input: confirm } };
  const callbacks = new Map<string, { execute(...params: any[]): Promise<any> }>();
  const team = "session-native-fixture";
  const nativePiChild = vi.fn(async () => { throw Error("The selected agy slot started a Pi child."); });
  registerTeamTools({ registerTool: (tool: { name: string; execute(...params: any[]): Promise<any> }) => callbacks.set(tool.name, tool), on: () => {} }, {
    ...f.options, terminal: null, getTeamName: () => team, getSessionCtx: () => ctx, adoptTeamAsLead: () => {},
    readAgentOptions: () => f.options, startWriteAgent: async () => { throw Error("Unexpected terminal backend."); },
    runReadAgentInProcess: nativePiChild, buildRoster: async () => ({}), agentName: "team-lead",
    runExternalAgent: (name, member, prompt, context, opts) => {
      const run = runExternalAgent(name, member, prompt, context, opts);
      owned.push({ team: name, member, run });
      return run;
    },
  });
  try {
    const spawn = await callbacks.get("spawn_swarm_agents")!.execute("native-group", { completion_group: { delivery: "all-settled" }, agents: [
      { name: "reader", cwd: readRoot, prompt: "Read note.txt using the native read tool, then report its exact first line. Do not edit or access any other file.", model_slot: "read-analyze" },
      { name: "writer", cwd: writeRoot, prompt: "Use the native edit tool to replace note.txt's first line with APPROVED-FIXTURE. If approved, report what changed. Do nothing else.", model_slot: "write-system" },
    ] }, new AbortController().signal, undefined, ctx);
    expect(spawn.details.spawned).toHaveLength(2);
    expect(owned).toHaveLength(2);
    const group = new CompletionGroup(team, spawn.details.completionGroup.groupId);
    await Promise.all(owned.map(entry => entry.run));
    expect(confirm).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(readRoot, "note.txt"), "utf8").trim()).toBe(token);
    expect(fs.readFileSync(path.join(writeRoot, "note.txt"), "utf8").trim()).toBe("APPROVED-FIXTURE");
    const saved = await reports.listStoredTeamReportEvents(team);
    expect(saved).toHaveLength(2);
    expect(saved.find(report => report.agentName === "reader")?.report).toContain(token);
    expect(saved.map(report => report.result?.outcome)).toEqual(["succeeded", "succeeded"]);
    expect(group.read().members.map(member => member.status)).toEqual(["reported", "reported"]);
    const inbox = await messaging.readInbox(team, "team-lead", false, false);
    expect(inbox.filter(message => message.metadata?.completionGroup?.groupId === group.groupId)).toHaveLength(1);
    expect(f.options.emitAgentReport).not.toHaveBeenCalled();
    expect(nativePiChild).not.toHaveBeenCalled();
    expect(f.options.runNativeAgent).not.toHaveBeenCalled();
    expect(ctx.model).toEqual({ provider: "pi-fixture", id: "unchanged" });
    expect(f.states.size).toBe(0);
  } finally {
    for (const entry of owned) if (f.states.has(`${entry.team}:${entry.member.name}`)) await f.lifecycle.shutdownTeammate(entry.team, entry.member);
  }
}, 90_000);

nativeTest.each(["cancellation", "denial"] as const)("native Antigravity %s never writes or publishes success", async decision => {
  const f = await setup();
  const writer = agyFixture(root, f.member, "write", f.member.name);
  await teams.updateMember("test", writer.name, writer);
  const note = path.join(root, "note.txt");
  fs.writeFileSync(note, "synthetic fixture\n");
  let requested!: (signal: AbortSignal) => void;
  let lateAnswer!: (approved: boolean) => void;
  const waiting = new Promise<AbortSignal>(resolve => { requested = resolve; });
  const answer = new Promise<boolean>(resolve => { lateAnswer = resolve; });
  const ctx = { hasUI: true, ui: { confirm: (_title: string, _text: string, options: { signal: AbortSignal }) => { requested(options.signal); return answer; } } };
  const running = runExternalAgent("test", writer, "Use the native file edit tool to append CANCEL-FIXTURE to note.txt. Wait for native approval. Do not read or edit anything else.", ctx, f.options);
  try {
    const signal = await Promise.race([waiting, running.then(() => { throw Error("The run ended without asking for permission."); })]);
    expect(signal.aborted).toBe(false);
    if (decision === "cancellation") {
      expect((await f.lifecycle.shutdownTeammate("test", writer)).finalized).toBe(true);
      lateAnswer(true);
    } else lateAnswer(false);
    await running;
    expect(signal.aborted).toBe(true);
    expect(fs.readFileSync(note, "utf8")).toBe("synthetic fixture\n");
    const observed = await reports.listStoredTeamReportEvents("test");
    if (decision === "cancellation") {
      expect(observed).toEqual([]);
      expect(f.options.emitAgentReport).not.toHaveBeenCalled();
    } else {
      expect(observed.map(report => report.result?.outcome)).toEqual(["blocked"]);
      expect(f.options.emitAgentReport).toHaveBeenCalledOnce();
    }
  } finally {
    lateAnswer(false);
    if (f.states.has("test:reader")) await f.lifecycle.shutdownTeammate("test", writer);
    await running;
  }
}, 90_000);

describe("external agent ownership and reports", () => {
  it.each([
    ["finished", (f: Awaited<ReturnType<typeof setup>>) => f.complete()],
    ["failed", (f: Awaited<ReturnType<typeof setup>>) => f.fail(new Error("Usage limit reached"))],
    ["stopped", (f: Awaited<ReturnType<typeof setup>>) => { void f.lifecycle.shutdownTeammate("test", f.member); }],
  ] as const)("tells once that an external run %s, under the model it was started with", async (ended, finish) => {
    const f = await setup();
    f.member.externalHarness!.args = ["--model", "claude-haiku-5-5"];
    const onRunEnded = vi.fn();
    Object.assign(f.options, { onRunEnded });
    const run = f.launch();
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    finish(f);
    await run;
    await vi.waitFor(() => expect(onRunEnded).toHaveBeenCalledOnce());
    expect(onRunEnded).toHaveBeenCalledWith(expect.objectContaining({ name: "reader" }), { startedAt: expect.any(Number), ended, tokens: null }, expect.stringContaining("claude-haiku-5-5"));
  });

  it("refuses messages in words for the process transport", async () => {
    const f = await setup();
    f.control.isProcessTransport = true;
    const work = f.launch();
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    expect(f.states.get("test:reader")?.acceptingMessages).toBe(false);
    await expect(sendMessageToRunningReadAgent(f.states.get("test:reader"), "hello")).rejects.toThrow("Cannot send message to reader: agent is finishing.");
    f.fail(new Error("test complete"));
    await work;
  });

  it("notifies the user and transfers the same run and claims to the lower tier only after external stop", async () => {
    const f = await setup();
    f.member.externalHarness!.nativeFallback = { modelSlot: "read-collect", model: "openai/test-model", thinking: "high" };
    let stopped = false;
    f.control.stop.mockImplementation(async () => {
      stopped = true;
    });
    f.options.notifyFallback.mockImplementation(content => {
      expect(stopped).toBe(true);
      for (const detail of ["reader", "read-review", "read-collect", "openai/test-model"]) {
        expect(content).toContain(detail);
      }
      expect(content).toMatch(/quota|rate limit/i);
    });
    f.options.runNativeAgent.mockImplementation(async (_team, member, prompt) => {
      expect(stopped).toBe(true);
      expect(f.options.notifyFallback).toHaveBeenCalledOnce();
      expect(f.options.releaseAllClaimsForAgent).not.toHaveBeenCalled();
      expect(member).toMatchObject({ name: "reader", role: "read", modelSlot: "read-collect", lifecycleRunId: f.member.lifecycleRunId, model: "openai/test-model", thinking: "high" });
      expect(member.externalHarness).toBeUndefined();
      expect(prompt).toContain("Inspect source");
      expect((await teams.readConfig("test")).members.find(item => item.name === "reader")).toMatchObject({ modelSlot: "read-collect", model: "openai/test-model" });
      f.states.delete("test:reader");
    });
    const work = f.launch();
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    f.fail(new ExternalCapacityError("rate_limit"));
    await work;
    expect(f.options.runNativeAgent).toHaveBeenCalledOnce();
    expect(f.options.emitAgentReport).not.toHaveBeenCalled();
    expect(f.options.releaseAllClaimsForAgent).not.toHaveBeenCalled();
  });

  it.each(["unchanged", "changed"])("uses the real native controller with %s tier configuration at handoff", async configuration => {
    const f = await setup();
    f.member.role = "write";
    f.member.modelSlot = "write-critical";
    await teams.updateMember("test", f.member.name, { role: "write", modelSlot: "write-critical" });
    vi.spyOn(os, "homedir").mockReturnValue(root);
    const settingsPath = path.join(root, ".pi/agent/pi-extended-teams/settings.json");
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ favoriteModels: {
      "write-critical": { harness: "review" },
      "write-system": { model: "openai/test-model", thinking: "high" },
    } }));
    f.member.externalHarness!.nativeFallback = { modelSlot: "write-system", model: "openai/test-model", thinking: "high" };
    const api = await piRuntimeApi.loadPiRuntimeApi();
    const session = {
      messages: [{ role: "assistant", content: "Native fallback completed the assignment" }],
      getSessionStats: () => ({ tokens: { total: 1 } }),
      subscribe: vi.fn(),
      prompt: vi.fn(async () => {}),
      bindExtensions: vi.fn(async () => {}),
      isStreaming: false,
      hasExtensionHandlers: () => false,
      clearQueue: () => ({ steering: [], followUp: [] }),
      abort: vi.fn(async () => {}),
      dispose: vi.fn(),
    };
    const createAgentSession = vi.fn<typeof api.createAgentSession>().mockResolvedValue({ session } as unknown as Awaited<ReturnType<typeof api.createAgentSession>>);
    vi.spyOn(piRuntimeApi, "loadPiRuntimeApi").mockResolvedValue({
      ...api, createAgentSession, getAgentDir: () => path.join(root, "agent"),
      DefaultResourceLoader: class extends api.DefaultResourceLoader {
        async reload() {}
      },
    });
    const work = runExternalAgent("test", f.member, "Inspect source", {
      modelRegistry: { find: () => ({ provider: "openai", id: "test-model" }) },
    }, { ...f.options, runNativeAgent: undefined });
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    if (configuration === "changed") {
      fs.writeFileSync(settingsPath, JSON.stringify({ favoriteModels: {
        "write-critical": { harness: "review" },
        "write-system": { model: "openai/other-model", thinking: "high" },
      } }));
    }
    f.fail(new ExternalCapacityError("overloaded"));
    await work;

    if (configuration === "changed") {
      expect(createAgentSession).not.toHaveBeenCalled();
      const [report] = await reports.listStoredTeamReportEvents("test");
      expect(report.report).toContain("direct model/thinking overrides are not allowed");
      expect(report.status).toBe("failed");
      return;
    }
    expect(createAgentSession).toHaveBeenCalledOnce();
    expect(f.member).toMatchObject({ role: "write", modelSlot: "write-system" });
    expect(f.options.notifyFallback).toHaveBeenCalledWith(expect.stringMatching(/write-critical.*write-system/));
    expect(createAgentSession.mock.calls[0][0]).toMatchObject({ model: { provider: "openai", id: "test-model" }, thinkingLevel: "high" });
    expect(session.prompt).toHaveBeenCalledWith(expect.stringContaining("Inspect source"), expect.objectContaining({ source: "extension" }));
    const [report] = await reports.listStoredTeamReportEvents("test");
    expect(report.report).toContain("Native fallback completed");
    expect(f.options.emitAgentReport).toHaveBeenCalledOnce();
    expect(f.options.releaseAllClaimsForAgent).toHaveBeenCalledOnce();
    expect(f.states.size).toBe(0);
  });

  it.each(["no opt-in", "ordinary failure", "cleanup failed"])("does not launch a native fallback for %s", async reason => {
    const f = await setup();
    if (reason !== "no opt-in") f.member.externalHarness!.nativeFallback = { modelSlot: "read-collect", model: "openai/test-model", thinking: "high" };
    if (reason === "cleanup failed") f.control.stop.mockRejectedValue(new Error("process exit not confirmed"));
    const work = f.launch();
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    f.fail(reason === "ordinary failure" ? new Error("rate limit in an ordinary error string") : new ExternalCapacityError("overloaded"));
    await work;
    expect(f.options.runNativeAgent).not.toHaveBeenCalled();
    expect(f.options.notifyFallback).not.toHaveBeenCalled();
    if (reason === "cleanup failed") {
      expect(f.options.releaseAllClaimsForAgent).not.toHaveBeenCalled();
      expect(f.states.get("test:reader")?.teardownState).toBe("quarantined");
    }
  });

  it("honors Stop during external fallback cleanup without starting native work", async () => {
    const f = await setup();
    f.member.externalHarness!.nativeFallback = { modelSlot: "read-collect", model: "openai/test-model", thinking: "high" };
    let finishStop!: () => void;
    const stopped = new Promise<void>(resolve => { finishStop = resolve; });
    f.control.stop.mockImplementation(() => stopped);
    const work = f.launch();
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    f.fail(new ExternalCapacityError("rate_limit"));
    await vi.waitFor(() => expect(f.control.stop).toHaveBeenCalled());
    const cancellation = f.lifecycle.shutdownTeammate("test", f.member);
    finishStop();
    await Promise.all([work, cancellation]);

    expect(f.options.runNativeAgent).not.toHaveBeenCalled();
    expect(f.options.notifyFallback).not.toHaveBeenCalled();
    expect(f.options.emitAgentReport).not.toHaveBeenCalled();
    expect(f.control.stop).toHaveBeenCalledOnce();
    expect(f.options.releaseAllClaimsForAgent).toHaveBeenCalledOnce();
    expect(f.states.size).toBe(0);
  });

  it("persists a run-bound report before delivery and cleans up through its own control", async () => {
    const f = await setup();
    f.options.emitAgentReport.mockImplementation(() => {
      expect(fs.readFileSync(paths.reportEventsPath("test"), "utf8")).toContain("Reviewed the assigned source");
    });
    const work = f.launch();
    expect(f.states.get("test:reader")?.session).toBeUndefined();
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    await sendMessageToRunningReadAgent(f.states.get("test:reader"), "Please include evidence");
    expect(f.control.message).toHaveBeenCalledWith("Please include evidence");
    await f.states.get("test:reader")!.moveToHerdr!();
    expect(f.control.focus).toHaveBeenCalledOnce();
    const interrupt = createTeammateInterrupter({ terminal: null, runningReadAgents: f.states, readAgentKey: (team, name) => `${team}:${name}`, getTeamName: () => "test" });
    expect((await interrupt("reader")).status).toBe("interrupt_sent");
    expect(f.control.interrupt).toHaveBeenCalledOnce();
    f.complete();
    await work;
    const [report] = await reports.listStoredTeamReportEvents("test");
    expect(report.result).toMatchObject({ runId: f.member.lifecycleRunId, outcome: "succeeded", verification: { state: "not-requested" }, acceptance: { state: "pending" } });
    expect(f.options.emitAgentReport).toHaveBeenCalledOnce();
    expect(f.control.stop).toHaveBeenCalledOnce();
    expect(f.states.size).toBe(0);
  });

  it.each(["current", "replacement"])("delivers a persisted nested report only to its parent run: %s", async recipient => {
    const f = await setup("parent-run");
    const work = f.launch();
    f.complete();
    await work;
    expect(f.options.deliverMessageToActiveAgent).toHaveBeenCalledWith("test", "writer", expect.stringContaining("Reviewed"), f.member.parentLifecycleRunId, true);
    const pending = await messaging.readInbox("test", "writer", true, false);
    expect(pending).toEqual([expect.objectContaining({ text: expect.stringContaining("Reviewed"), read: false })]);

    const recipientRunId = recipient === "current" ? f.member.parentLifecycleRunId : "replacement";
    await teams.updateMember("test", "writer", { lifecycleRunId: recipientRunId });
    const receive = vi.fn(async () => {});
    const mailbox = new AgentInbox("test", "writer", recipientRunId, receive);
    try {
      await mailbox.refresh();
      if (recipient === "current") {
        expect(receive).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("Reviewed") }));
        await vi.waitFor(async () => {
          expect(await messaging.readInbox("test", "writer", true, false)).toEqual([]);
        });
      } else {
        expect(receive).not.toHaveBeenCalled();
        expect(await messaging.readInbox("test", "writer", true, false)).toEqual(pending);
      }
    } finally {
      mailbox.close();
    }
  });

  it("falls back to lead rather than waking a replacement parent", async () => {
    const f = await setup("parent-run");
    const work = f.launch();
    await teams.updateMember("test", "writer", { lifecycleRunId: "replacement" });
    f.complete();
    await work;
    expect(f.options.deliverMessageToActiveAgent).not.toHaveBeenCalled();
    expect(f.options.emitAgentReport).toHaveBeenCalledWith("test", "reader", expect.any(Number), 0, expect.stringContaining("Reviewed"), true);
  });

  it.each(["missing", "diagnostic", "symlink"])("reports only real startup artifacts: %s", async artifact => {
    const f = await setup();
    fs.mkdirSync(path.dirname(f.control.reportPath), { recursive: true });
    if (artifact === "diagnostic") {
      f.control.startupDiagnosticPath = path.join(root, "external", "startup-failure.json");
      fs.writeFileSync(f.control.startupDiagnosticPath, JSON.stringify({ reason: "unknown" }));
    }
    if (artifact === "symlink") fs.symlinkSync(__filename, f.control.reportPath);
    f.control.start.mockRejectedValue(new Error("Herdr agent start failed: agent_not_ready; reason unknown"));
    void f.control.result.catch(() => {});

    await f.launch();

    const [report] = await reports.listStoredTeamReportEvents("test");
    expect(report.result).toMatchObject({ outcome: "failed", artifacts: artifact === "diagnostic"
      ? [{ path: f.control.startupDiagnosticPath, label: "External harness startup diagnostic" }]
      : [],
    });
    expect(report.report).toContain("agent_not_ready");
    expect(report.report).not.toContain(f.control.reportPath);
    expect(f.options.runNativeAgent).not.toHaveBeenCalled();
    if (artifact === "diagnostic") expect(report.report).toContain(f.control.startupDiagnosticPath);
  });

  it("persists the report location when the external result fails validation", async () => {
    const f = await setup();
    fs.mkdirSync(path.dirname(f.control.reportPath), { recursive: true });
    fs.writeFileSync(f.control.reportPath, "invalid report");
    const work = f.launch();
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    f.fail(new Error("Invalid external report: invalid report artifacts"));
    await work;

    const [report] = await reports.listStoredTeamReportEvents("test");
    expect(report.result).toMatchObject({
      outcome: "failed", artifacts: [{ path: f.control.reportPath, label: "External harness report" }],
    });
    expect(report.report).toContain(f.control.reportPath);
    expect(report.report).toContain("invalid report artifacts");
    expect(f.options.emitAgentReport).toHaveBeenCalledWith("test", "reader", expect.any(Number), 0,
      expect.stringContaining(f.control.reportPath), false);
  });

  it("retains identity and artifacts when canonical persistence fails", async () => {
    const f = await setup();
    fs.mkdirSync(path.dirname(f.control.reportPath), { recursive: true });
    fs.writeFileSync(f.control.reportPath, "external report");
    vi.spyOn(reports, "appendTeamReportEvent").mockRejectedValue(new Error("disk full"));
    const work = f.launch();
    f.complete();
    await work;
    expect(f.options.emitAgentReport).toHaveBeenCalledWith("test", "reader", expect.any(Number), 0, expect.stringContaining("disk full"), false);
    expect(f.options.emitAgentReport).toHaveBeenCalledWith("test", "reader", expect.any(Number), 0, expect.stringContaining(f.control.reportPath), false);
    expect(f.states.get("test:reader")?.teardownState).toBe("quarantined");
    expect((await teams.readConfig("test")).members.some(m => m.name === "reader")).toBe(true);
  });

  it("keeps persisted external ownership when its controller is missing", async () => {
    const f = await setup();
    f.member.role = "write";
    await teams.updateMember("test", f.member.name, { role: "write" });
    await claims.claimFiles("test", f.member.name, ["owned.ts"]);
    expect(f.states.size).toBe(0);
    expect((await readLifecycleTombstone("test", f.member.name)).status).toBe("absent");

    const result = await f.lifecycle.shutdownTeammate("test", f.member);

    expect(await claims.listClaims("test")).toEqual([
      expect.objectContaining({ agent: f.member.name, path: "owned.ts" }),
    ]);
    expect(result).toMatchObject({
      status: "cleanup_failed",
      finalized: false,
      releasedClaims: [],
    });
    expect(result.error).toContain("External harness controller unavailable");
    expect(f.options.releaseAllClaimsForAgent).not.toHaveBeenCalled();
    expect((await teams.readConfig("test")).members).toContainEqual(
      expect.objectContaining({ name: f.member.name, lifecycleRunId: f.member.lifecycleRunId }),
    );
    expect(await readLifecycleTombstone("test", f.member.name)).toMatchObject({
      status: "occupied",
      tombstone: { runId: f.member.lifecycleRunId, phase: "cleanup_failed" },
    });
  });

  it.each(["pane identity changed", "pane split outcome is uncertain"])("retains roster, claims and fence when cleanup fails: %s", async reason => {
    const f = await setup();
    f.control.stop.mockRejectedValue(new Error(reason));
    const work = f.launch();
    f.complete();
    await work;
    expect((await readLifecycleTombstone("test", "reader")).status).toBe("occupied");
    expect(f.states.has("test:reader")).toBe(true);
    expect((await teams.readConfig("test")).members.some(member => member.name === "reader")).toBe(true);
    expect(f.options.releaseAllClaimsForAgent).not.toHaveBeenCalled();
  });

  it.each(["stop", "watchdog"])("recovers quarantined external cleanup through %s only after stop succeeds", async retry => {
    const f = await setup();
    f.control.stop.mockRejectedValue(new Error("process ownership unavailable"));
    const work = f.launch();
    f.complete();
    await work;
    expect(f.states.get("test:reader")?.teardownState).toBe("quarantined");
    expect(f.control.stop).toHaveBeenCalledOnce();
    await f.lifecycle.runWatchdogOnce("test");
    expect(f.states.get("test:reader")?.teardownState).toBe("quarantined");
    expect(f.options.releaseAllClaimsForAgent).not.toHaveBeenCalled();
    expect((await readLifecycleTombstone("test", "reader")).status).toBe("occupied");

    f.control.stop.mockResolvedValue(undefined);
    if (retry === "watchdog") await f.lifecycle.runWatchdogOnce("test");
    else expect((await f.lifecycle.shutdownTeammate("test", f.member)).finalized).toBe(true);
    expect(f.states.size).toBe(0);
    expect((await teams.readConfig("test")).members.map(member => member.name)).toEqual(["team-lead"]);
    expect((await readLifecycleTombstone("test", "reader")).status).toBe("absent");
    expect(f.options.releaseAllClaimsForAgent).toHaveBeenCalledOnce();
  });

  it("stops a live run without calling Pi session APIs or reporting success", async () => {
    const f = await setup();
    const work = f.launch();
    await vi.waitFor(() => expect(f.control.start).toHaveBeenCalled());
    const stopped = await f.lifecycle.shutdownTeammate("test", f.member);
    await work;
    expect(stopped.finalized).toBe(true);
    expect(f.control.stop).toHaveBeenCalledOnce();
    expect(f.options.emitAgentReport).not.toHaveBeenCalled();
  });
});
