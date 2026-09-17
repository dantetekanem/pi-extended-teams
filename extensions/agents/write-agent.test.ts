import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Member } from "../../src/utils/models";
import * as writeQueue from "../../src/utils/write-queue";

const mocks = vi.hoisted(() => ({
  addMember: vi.fn(async (_teamName: string, member: Member) => { member.lifecycleRunId = "writer-run"; }),
  removeMember: vi.fn(async () => {}),
  removeMemberMatchingRun: vi.fn(async () => true),
  updateMember: vi.fn(async () => {}),
  readConfig: vi.fn(async (): Promise<{ members: Member[] }> => ({ members: [] })),
  sendPlainMessage: vi.fn(async () => {}),
  sendPlainMessageOnceIfRunning: vi.fn(async () => ({ delivered: true })),
  removeInboxMessagesByOperationUnderLifecycleLock: vi.fn(async () => 1),
  writeRuntimeStatus: vi.fn(async () => ({})),
  deleteRuntimeStatus: vi.fn(async () => true),
  writeTeamsDebugEvent: vi.fn(async (..._args: any[]) => {}),
  occupyLifecycleTombstone: vi.fn(),
  updateLifecycleTombstone: vi.fn(),
  withLifecycleTombstoneLock: vi.fn(async (_teamName: string, _agentName: string, fn: Function) => fn({
    read: () => ({ status: "absent" }),
    occupy: mocks.occupyLifecycleTombstone,
    updateMatching: mocks.updateLifecycleTombstone,
  })),
  deleteRuntimeStatusUnderLifecycleLock: vi.fn(async () => true),
  cleanupPrivateAgentSessionDirectory: vi.fn(),
  checkModel: vi.fn((
    _piBinary: string,
    _model: string | undefined,
    _extensions: readonly string[],
    _options: { projectTrusted?: boolean; selfExtensionSource?: string },
  ) => ({
    status: "available",
    command: "preflight",
    stdout: "",
    stderr: "",
    exitStatus: 0,
  })),
  buildCommand: vi.fn((
    _piBinary: string,
    _model: string | undefined,
    _thinking: string | undefined,
    _extensions: readonly string[],
    projectTrusted?: boolean,
    _selfExtensionSource?: string,
    sessionDir?: string,
  ) => `pi ${projectTrusted ? "--approve" : "--no-approve"} --no-extensions --extension 'self.ts' --extension '/external/$safe.ts'${sessionDir ? ` --session-dir '${sessionDir}'` : ""}`),
  showInResume: false,
  favoriteLevel: {
    slot: "writing-hard",
    role: "write",
    model: "provider/model",
    thinking: "xhigh",
  },
  configuredFavorite: {
    slot: "writing-hard",
    config: { model: "provider/model", thinking: "xhigh" },
  },
  allowedModelChoices: [] as Array<{ model: string; thinking: string }>,
}));

vi.mock("../../src/utils/settings", () => ({
  loadSettings: vi.fn(() => ({
    debug: { enabled: false },
    agentSessions: { showInResume: mocks.showInResume },
    allowedModelChoices: mocks.allowedModelChoices,
    writeAgents: { maxConcurrent: 1 },
  })),
  requireFavoriteModelLevel: vi.fn(() => mocks.favoriteLevel),
  requireConfiguredFavoriteModel: vi.fn(() => mocks.configuredFavorite),
  FAVORITE_MODEL_SLOTS: ["read-collect", "read-review", "read-analyze", "read-critical", "write-patch", "write-feature", "write-system", "write-critical"],
  normalizeFavoriteModelSlot: vi.fn((slot: string) => slot === "writing-hard" ? "write-system" : ["read-collect", "read-review", "read-analyze", "read-critical", "write-patch", "write-feature", "write-system", "write-critical"].includes(slot) ? slot : null),
  roleForFavoriteModelSlot: vi.fn((slot: string) => slot.startsWith("read-") ? "read" : "write"),
}));
vi.mock("../../src/utils/teams", () => ({
  addMember: mocks.addMember,
  removeMember: mocks.removeMember,
  removeMemberMatchingRun: mocks.removeMemberMatchingRun,
  updateMember: mocks.updateMember,
  readConfig: mocks.readConfig,
}));
vi.mock("../../src/utils/messaging", () => ({
  sendPlainMessage: mocks.sendPlainMessage,
  sendPlainMessageOnceIfRunning: mocks.sendPlainMessageOnceIfRunning,
  removeInboxMessagesByOperationUnderLifecycleLock: mocks.removeInboxMessagesByOperationUnderLifecycleLock,
}));
vi.mock("../../src/utils/runtime", () => ({
  writeRuntimeStatus: mocks.writeRuntimeStatus,
  deleteRuntimeStatus: mocks.deleteRuntimeStatus,
  deleteRuntimeStatusUnderLifecycleLock: mocks.deleteRuntimeStatusUnderLifecycleLock,
}));
vi.mock("../internal/debug", () => ({
  isTeamsDebugEnabled: () => false,
  teamDebugLogPath: () => undefined,
  writeTeamsDebugEvent: mocks.writeTeamsDebugEvent,
}));
vi.mock("../internal/pi-command", () => ({
  buildPiCommand: mocks.buildCommand,
  checkChildPiModelAvailability: mocks.checkModel,
  getPiExtendedTeamsExtensionSource: () => "self.ts",
  getPiLaunchCommand: () => "pi",
}));
vi.mock("../internal/agent-session-files", () => ({
  preparePrivateAgentSessionDirectory: (teamName: string, agentName: string, runId: string) => {
    return `/private/${teamName}/${agentName}/${runId}`;
  },
  cleanupPrivateAgentSessionDirectory: vi.fn((...args: any[]) => mocks.cleanupPrivateAgentSessionDirectory(...args)),
}));
vi.mock("../team/roster", () => ({ countWriteMembers: vi.fn(async () => 0) }));
vi.mock("../../src/utils/lifecycle-tombstone", () => ({
  readLifecycleTombstone: vi.fn(async () => ({ status: "absent" })),
  withLifecycleTombstoneLock: mocks.withLifecycleTombstoneLock,
  generateExtensionInstanceId: () => "extension-instance",
}));

import { createWriteAgentRuntime } from "./write-agent";
import * as settings from "../../src/utils/settings";

function sessionPolicyEntries(pair: { model: string; thinking: string }) {
  return [{
    type: "custom",
    customType: "pi-extended-teams-session-model-policy-v1",
    data: {
      version: 1,
      action: "set",
      mapping: Object.fromEntries([
        "read-collect", "read-review", "read-analyze", "read-critical",
        "write-patch", "write-feature", "write-system", "write-critical",
      ].map(slot => [slot, pair])),
    },
  }];
}

function writer(): Member {
  return {
    agentId: "writer@team",
    name: "writer",
    agentType: "teammate",
    role: "write",
    model: "provider/model",
    thinking: "xhigh",
    modelSlot: "writing-hard",
    joinedAt: Date.now(),
    tmuxPaneId: "",
    cwd: "/trusted/project",
    subscriptions: [],
    prompt: "write",
  };
}

describe("legacy tmux writer resource plan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readConfig.mockImplementation(async () => ({ members: [] }));
    mocks.updateMember.mockImplementation(async () => {});
    mocks.writeTeamsDebugEvent.mockImplementation(async () => {});
    mocks.cleanupPrivateAgentSessionDirectory.mockImplementation(() => {});
    mocks.showInResume = false;
    mocks.favoriteLevel = {
      slot: "writing-hard",
      role: "write",
      model: "provider/model",
      thinking: "xhigh",
    };
    mocks.configuredFavorite = {
      slot: "writing-hard",
      config: { model: "provider/model", thinking: "xhigh" },
    };
    mocks.allowedModelChoices = [];
  });

  it("uses the locked session pair instead of the global favorite", async () => {
    const pair = { model: "session/model", thinking: "low" };
    mocks.allowedModelChoices = [pair];
    const terminal = { spawn: vi.fn(() => "%writer") };
    const runtime = createWriteAgentRuntime({
      terminal,
      getSessionContext: () => ({
        sessionManager: { getEntries: () => sessionPolicyEntries(pair) },
        modelRegistry: { getAvailable: vi.fn(() => [{ provider: "session", id: "model", reasoning: true }]) },
      }),
      createResourcePlan: async () => ({ selectionMode: "explicit", extensionPaths: [], selfExtensionPath: "self.ts", extensions: [], diagnostics: [], skills: "all", trust: { cwd: "/trusted/project", projectTrusted: true } }),
    });

    await runtime.startWriteAgent("team", { ...writer(), model: pair.model, thinking: pair.thinking as any, modelSlot: "write-patch" }, "implement");
    expect(mocks.buildCommand).toHaveBeenCalledWith("pi", pair.model, pair.thinking, [], true, "self.ts", "/private/team/writer/writer-run");
  });

  it("rejects a direct pair mismatch against the locked session mapping", async () => {
    const pair = { model: "session/model", thinking: "low" };
    mocks.allowedModelChoices = [pair];
    const runtime = createWriteAgentRuntime({
      terminal: { spawn: vi.fn() },
      getSessionContext: () => ({ sessionManager: { getEntries: () => sessionPolicyEntries(pair) }, modelRegistry: { getAvailable: vi.fn() } }),
    });
    await expect(runtime.startWriteAgent("team", writer(), "implement")).rejects.toThrow(/direct model\/thinking overrides/i);
  });

  it.each([
    ["revoked", [], [{ provider: "session", id: "model", reasoning: true }], /no longer approved/i],
    ["unavailable", [{ model: "session/model", thinking: "low" }], [], /not available in this Pi session/i],
    ["unsupported", [{ model: "session/model", thinking: "low" }], [{ provider: "session", id: "model", reasoning: false }], /Thinking level "low" is not available/i],
  ])("fails closed for a %s locked writer mapping", async (_label, allowed, available, expected) => {
    const pair = { model: "session/model", thinking: "low" };
    mocks.allowedModelChoices = allowed;
    const terminal = { spawn: vi.fn() };
    const runtime = createWriteAgentRuntime({
      terminal,
      getSessionContext: () => ({ sessionManager: { getEntries: () => sessionPolicyEntries(pair) }, modelRegistry: { getAvailable: vi.fn(async () => available) } }),
      createResourcePlan: async () => ({ selectionMode: "explicit", extensionPaths: [], selfExtensionPath: "self.ts", extensions: [], diagnostics: [], skills: "all", trust: { cwd: "/trusted/project", projectTrusted: true } }),
    });
    await expect(runtime.startWriteAgent("team", { ...writer(), model: pair.model, thinking: pair.thinking as any, modelSlot: "write-patch" }, "implement")).rejects.toThrow(expected);
    expect(terminal.spawn).not.toHaveBeenCalled();
  });

  it("re-resolves a queued writer from the current locked session mapping immediately before launch", async () => {
    const pair = { model: "session/model", thinking: "low" };
    mocks.allowedModelChoices = [pair];
    const queued = { id: "queued", name: "queued-writer", prompt: "implement", cwd: "/trusted/project", modelSlot: "write-patch" as const, requestedAt: 1 };
    vi.spyOn(writeQueue, "withWriteQueueCapacityLock").mockImplementation(async (_team, fn) => fn());
    vi.spyOn(writeQueue, "listWriteQueue").mockResolvedValueOnce([queued]).mockResolvedValueOnce([]);
    vi.spyOn(writeQueue, "cancelQueuedWriteSpawn").mockResolvedValue(queued);
    const toMember = vi.spyOn(writeQueue, "queuedWriteSpawnToMember");
    const runtime = createWriteAgentRuntime({
      terminal: { spawn: vi.fn(() => "%queued") },
      getSessionContext: () => ({
        sessionManager: { getEntries: () => sessionPolicyEntries(pair) },
        modelRegistry: { getAvailable: vi.fn(async () => [{ provider: "session", id: "model", reasoning: true }]) },
      }),
      createResourcePlan: async () => ({ selectionMode: "explicit", extensionPaths: [], selfExtensionPath: "self.ts", extensions: [], diagnostics: [], skills: "all", trust: { cwd: "/trusted/project", projectTrusted: true } }),
    });

    await runtime.drainWriteQueue("team");
    expect(toMember).toHaveBeenCalledWith("team", queued, expect.objectContaining(pair));
    expect(mocks.buildCommand).toHaveBeenCalledWith("pi", pair.model, pair.thinking, [], true, "self.ts", "/private/team/queued-writer/writer-run");
  });


  it("cancels a queued writer when its locked mapping is revoked before launch", async () => {
    const pair = { model: "session/model", thinking: "low" };
    const queued = { id: "revoked", name: "queued-writer", prompt: "implement", cwd: "/trusted/project", modelSlot: "write-patch" as const, requestedAt: 1 };
    vi.spyOn(writeQueue, "withWriteQueueCapacityLock").mockImplementation(async (_team, fn) => fn());
    vi.spyOn(writeQueue, "listWriteQueue").mockResolvedValueOnce([queued]).mockResolvedValueOnce([]);
    const cancel = vi.spyOn(writeQueue, "cancelQueuedWriteSpawn").mockResolvedValue(queued);
    const runtime = createWriteAgentRuntime({
      terminal: { spawn: vi.fn() },
      getSessionContext: () => ({ sessionManager: { getEntries: () => sessionPolicyEntries(pair) } }),
    });

    await runtime.drainWriteQueue("team");
    expect(cancel).toHaveBeenCalledWith("team", "revoked");
    expect(mocks.sendPlainMessage).toHaveBeenCalledWith("team", "system", "team-lead", expect.stringMatching(/no longer approved/i), "Queued writer queued-writer failed", "red");
  });
  it.each(["checkpoint", "checkpointAssignment", "continueFrom", "continue_from"])("rejects legacy %s startup before preparing or admitting a process", async field => {
    const terminal = { spawn: vi.fn() };
    const createResourcePlan = vi.fn();
    const runtime = createWriteAgentRuntime({ terminal, createResourcePlan });
    const member = writer();
    Object.assign(member, { [field]: { originalPrompt: "Review", policy: { inputs: ["src"], retentionDays: 30, decisions: [] } } });
    await expect(runtime.startWriteAgent("team", member, "Review")).rejects.toThrow(/checkpoint.*in-process/i);
    expect(createResourcePlan).not.toHaveBeenCalled();
    expect(mocks.addMember).not.toHaveBeenCalled();
    expect(terminal.spawn).not.toHaveBeenCalled();
  });

  it("starts an unconfigured write tier using the already-resolved current lead model and thinking", async () => {
    mocks.configuredFavorite = null as any;
    const terminal = { spawn: vi.fn(() => "%writer") };
    const runtime = createWriteAgentRuntime({
      terminal,
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });
    const member = { ...writer(), modelSlot: "write-patch", model: "current/model", thinking: "high" as const };

    await expect(runtime.startWriteAgent("team", member, "implement the task")).resolves.toBe("%writer");
    expect(mocks.buildCommand).toHaveBeenCalledWith(
      "pi", "current/model", "high", [], true, "self.ts", "/private/team/writer/writer-run",
    );
  });


  it("fails closed when the installed session-context callback is temporarily unavailable", async () => {
    mocks.configuredFavorite = null as any;
    const terminal = { spawn: vi.fn(() => "%writer") };
    const runtime = createWriteAgentRuntime({
      terminal,
      getSessionContext: () => undefined,
      createResourcePlan: vi.fn(),
    });
    const member = { ...writer(), modelSlot: "write-patch", model: "current/model", thinking: "high" as const };

    await expect(runtime.startWriteAgent("team", member, "implement the task")).rejects.toThrow(
      "current lead session context is unavailable",
    );
    expect(terminal.spawn).not.toHaveBeenCalled();
  });

  it("uses the current lead pair for an unconfigured tier when session context is available", async () => {
    mocks.configuredFavorite = null as any;
    vi.mocked(settings.requireConfiguredFavoriteModel).mockImplementationOnce(() => {
      throw new Error("Favorite model slot is not configured");
    });
    const terminal = { spawn: vi.fn(() => "%writer") };
    const runtime = createWriteAgentRuntime({
      terminal,
      getSessionContext: () => ({ model: { provider: "lead", id: "model" }, thinkingLevel: "high" }),
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });
    const member = { ...writer(), modelSlot: "write-patch", model: "lead/model", thinking: "high" as const };

    try {
      await expect(runtime.startWriteAgent("team", member, "implement the task")).resolves.toBe("%writer");
      expect(mocks.buildCommand).toHaveBeenCalledWith(
        "pi", "lead/model", "high", [], true, "self.ts", "/private/team/writer/writer-run",
      );
    } finally {
      vi.mocked(settings.requireConfiguredFavoriteModel).mockReset().mockImplementation(() => mocks.configuredFavorite as any);
    }
  });

  it("uses canonical write-* intent-tier wording for read-tier validation failures", async () => {
    const runtime = createWriteAgentRuntime({ terminal: { spawn: vi.fn() } });

    await expect(runtime.startWriteAgent("team", { ...writer(), modelSlot: "read-review" as any }, "implement the task")).rejects.toThrow(
      "Write agent writer must use a write-* intent tier. Spawn agents by intent tier only."
    );
  });

  it("releases the failed writer's sleep assertion even when a replacement run is admitted", async () => {
    let replacementAdmitted = false;
    let notifyFailureLogged!: () => void;
    const failureLogged = new Promise<void>(resolve => { notifyFailureLogged = resolve; });
    let releaseFailureLog!: () => void;
    const failureLogBarrier = new Promise<void>(resolve => { releaseFailureLog = resolve; });
    mocks.writeTeamsDebugEvent.mockImplementation(async (_teamName: string, eventName: string) => {
      if (eventName !== "write-agent.spawn.failure") return;
      notifyFailureLogged();
      await failureLogBarrier;
    });
    mocks.readConfig.mockImplementation(async () => ({
      members: replacementAdmitted
        ? [{ ...writer(), lifecycleRunId: "replacement-run", tmuxPaneId: "%replacement" }]
        : [],
    }));
    const onWriterInactive = vi.fn();
    const releaseSleepAssertion = vi.fn();
    const sleepController = {
      retain: vi.fn(() => releaseSleepAssertion),
      dispose: vi.fn(),
    };
    const runtime = createWriteAgentRuntime({
      terminal: { spawn: vi.fn(() => { throw new Error("spawn failed"); }) },
      onWriterInactive,
      sleepController,
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });

    const launch = runtime.startWriteAgent("team", writer(), "implement the task");
    await failureLogged;
    replacementAdmitted = true;
    releaseFailureLog();

    await expect(launch).rejects.toThrow("Failed to spawn background tmux screen: Error: spawn failed");
    expect(mocks.withLifecycleTombstoneLock).toHaveBeenCalledWith("team", "writer", expect.any(Function));
    expect(mocks.deleteRuntimeStatusUnderLifecycleLock).not.toHaveBeenCalled();
    expect(mocks.removeMemberMatchingRun).not.toHaveBeenCalled();
    expect(onWriterInactive).not.toHaveBeenCalled();
    expect(sleepController.retain).toHaveBeenCalledOnce();
    expect(releaseSleepAssertion).toHaveBeenCalledOnce();
  });

  it("holds a sleep assertion until the successful writer lifecycle is released", async () => {
    const releaseSleepAssertion = vi.fn();
    const sleepController = {
      retain: vi.fn(() => releaseSleepAssertion),
      dispose: vi.fn(),
    };
    const runtime = createWriteAgentRuntime({
      terminal: {
        spawn: vi.fn(() => "%writer"),
        getWindowIdForPane: vi.fn(() => "@writer"),
      },
      sleepController,
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });
    const member = writer();

    await runtime.startWriteAgent("team", member, "implement the task");

    expect(sleepController.retain).toHaveBeenCalledOnce();
    expect(releaseSleepAssertion).not.toHaveBeenCalled();

    runtime.releaseWriteAgentSleepAssertion("team", member);
    runtime.releaseWriteAgentSleepAssertion("team", member);
    expect(releaseSleepAssertion).toHaveBeenCalledOnce();
  });

  it("stops and verifies a returned R1 pane before diagnostics and leaves an R2 replacement untouched", async () => {
    const admitted = writer();
    const replacement = { ...writer(), lifecycleRunId: "replacement-run", tmuxPaneId: "%r2" };
    let replacementInstalled = false;
    mocks.updateMember.mockRejectedValueOnce(new Error("update failed"));
    mocks.writeTeamsDebugEvent.mockImplementation(async (_teamName: string, eventName: string) => {
      if (eventName === "write-agent.spawn.failure") replacementInstalled = true;
    });
    mocks.readConfig.mockImplementation(async () => ({
      members: replacementInstalled ? [replacement] : [admitted],
    }));
    mocks.withLifecycleTombstoneLock.mockImplementationOnce(async (_teamName: string, _agentName: string, fn: Function) => fn({
      read: () => replacementInstalled
        ? { status: "occupied", tombstone: { runId: "replacement-run" } }
        : { status: "absent" },
      occupy: mocks.occupyLifecycleTombstone,
      updateMatching: mocks.updateLifecycleTombstone,
    }));
    const terminal = {
      spawn: vi.fn(() => "%r1"),
      kill: vi.fn(),
      isAlive: vi.fn(() => false),
    };
    const onWriterInactive = vi.fn();
    const runtime = createWriteAgentRuntime({
      terminal,
      onWriterInactive,
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });

    await expect(runtime.startWriteAgent("team", admitted, "implement the task")).rejects.toThrow(
      "Failed to spawn background tmux screen: Error: update failed",
    );

    const failureDiagnosticIndex = mocks.writeTeamsDebugEvent.mock.calls.findIndex(call => call[1] === "write-agent.spawn.failure");
    expect(terminal.kill).toHaveBeenCalledWith("%r1");
    expect(terminal.isAlive).toHaveBeenCalledWith("%r1");
    expect(terminal.isAlive.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.writeTeamsDebugEvent.mock.invocationCallOrder[failureDiagnosticIndex]!,
    );
    expect(onWriterInactive).not.toHaveBeenCalled();
    expect(mocks.removeMemberMatchingRun).not.toHaveBeenCalled();
    expect(mocks.deleteRuntimeStatusUnderLifecycleLock).not.toHaveBeenCalled();
    expect(mocks.removeInboxMessagesByOperationUnderLifecycleLock).not.toHaveBeenCalled();
    expect(mocks.cleanupPrivateAgentSessionDirectory).not.toHaveBeenCalled();
    expect(mocks.occupyLifecycleTombstone).not.toHaveBeenCalled();
    expect(mocks.updateLifecycleTombstone).not.toHaveBeenCalled();
  });

  it("does not fence or delete R2 state when R1 pane termination cannot be proven", async () => {
    const admitted = writer();
    const replacement = { ...writer(), lifecycleRunId: "replacement-run", tmuxPaneId: "%r2" };
    let replacementInstalled = false;
    mocks.updateMember.mockRejectedValueOnce(new Error("update failed"));
    mocks.writeTeamsDebugEvent.mockImplementation(async (_teamName: string, eventName: string) => {
      if (eventName === "write-agent.spawn.failure") replacementInstalled = true;
    });
    mocks.readConfig.mockImplementation(async () => ({
      members: replacementInstalled ? [replacement] : [admitted],
    }));
    mocks.withLifecycleTombstoneLock.mockImplementationOnce(async (_teamName: string, _agentName: string, fn: Function) => fn({
      read: () => replacementInstalled
        ? { status: "occupied", tombstone: { runId: "replacement-run" } }
        : { status: "absent" },
      occupy: mocks.occupyLifecycleTombstone,
      updateMatching: mocks.updateLifecycleTombstone,
    }));
    const terminal = {
      spawn: vi.fn(() => "%r1"),
      kill: vi.fn(),
      isAlive: vi.fn(() => true),
    };
    const runtime = createWriteAgentRuntime({
      terminal,
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });

    await expect(runtime.startWriteAgent("team", admitted, "implement the task")).rejects.toThrow(
      "Failed to spawn background tmux screen: Error: update failed",
    );

    expect(terminal.kill).toHaveBeenCalledWith("%r1");
    expect(terminal.isAlive).toHaveBeenCalledWith("%r1");
    expect(mocks.removeMemberMatchingRun).not.toHaveBeenCalled();
    expect(mocks.deleteRuntimeStatusUnderLifecycleLock).not.toHaveBeenCalled();
    expect(mocks.removeInboxMessagesByOperationUnderLifecycleLock).not.toHaveBeenCalled();
    expect(mocks.cleanupPrivateAgentSessionDirectory).not.toHaveBeenCalled();
    expect(mocks.occupyLifecycleTombstone).not.toHaveBeenCalled();
    expect(mocks.updateLifecycleTombstone).not.toHaveBeenCalled();
  });

  it("uses one immutable plan for preflight and spawn and propagates its trust snapshot", async () => {
    const extensionPaths = Object.freeze(["/external/$safe.ts"]);
    const plan = Object.freeze({
      selectionMode: "explicit" as const,
      extensionPaths,
      selfExtensionPath: "self.ts",
      extensions: Object.freeze([]),
      diagnostics: Object.freeze([]),
      skills: "all" as const,
      trust: Object.freeze({ cwd: "/trusted/project", projectTrusted: true }),
    });
    const createResourcePlan = vi.fn(async () => plan);
    const terminal = {
      spawn: vi.fn(() => "%writer"),
      getWindowIdForPane: vi.fn(() => "@writer"),
    };
    const runtime = createWriteAgentRuntime({
      terminal,
      getProjectTrusted: (cwd) => cwd === "/trusted/project",
      createResourcePlan,
    });

    await runtime.startWriteAgent("team", writer(), "implement the task");

    expect(createResourcePlan).toHaveBeenCalledOnce();
    expect(createResourcePlan).toHaveBeenCalledWith({ cwd: "/trusted/project", projectTrusted: true });
    expect(mocks.checkModel.mock.calls[0]?.[2]).toBe(extensionPaths);
    expect(mocks.checkModel.mock.calls[0]?.[3]).toEqual({ projectTrusted: true, selfExtensionSource: "self.ts" });
    expect(mocks.buildCommand.mock.calls[0]?.[3]).toBe(extensionPaths);
    expect(mocks.buildCommand.mock.calls[0]?.[4]).toBe(true);
    expect(mocks.buildCommand.mock.calls[0]?.[5]).toBe("self.ts");
    expect(mocks.buildCommand.mock.calls[0]?.[6]).toBe("/private/team/writer/writer-run");
    expect(mocks.buildCommand.mock.calls[0]).toHaveLength(7);
    expect(terminal.spawn).toHaveBeenCalledWith(expect.objectContaining({
      cwd: "/trusted/project",
      command: expect.stringContaining("--session-dir '/private/team/writer/writer-run'"),
    }));
    expect(mocks.addMember).toHaveBeenCalledOnce();
    expect(mocks.sendPlainMessageOnceIfRunning).toHaveBeenCalledWith(
      "team",
      "team-lead",
      "writer",
      "implement the task",
      "Initial prompt",
      {
        operationId: "bootstrap:writer-run:initial-prompt",
        expectedRecipientRunId: "writer-run",
      },
    );
    expect(mocks.updateMember).toHaveBeenCalledWith("team", "writer", {
      tmuxPaneId: "%writer",
      windowId: "@writer",
    });
  });

  it("stops and verifies the exact spawned pane before rolling back an updateMember failure", async () => {
    const admitted = writer();
    mocks.readConfig.mockImplementation(async () => ({ members: [admitted] }));
    mocks.updateMember.mockRejectedValueOnce(new Error("update failed"));
    const terminal = {
      spawn: vi.fn(() => "%writer"),
      kill: vi.fn(),
      isAlive: vi.fn(() => false),
    };
    const onWriterInactive = vi.fn();
    const runtime = createWriteAgentRuntime({
      terminal,
      onWriterInactive,
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });

    await expect(runtime.startWriteAgent("team", admitted, "implement the task")).rejects.toThrow(
      "Failed to spawn background tmux screen: Error: update failed",
    );

    expect(terminal.kill).toHaveBeenCalledWith("%writer");
    expect(terminal.isAlive).toHaveBeenCalledWith("%writer");
    expect(onWriterInactive).toHaveBeenCalledWith("team", expect.objectContaining({ lifecycleRunId: "writer-run" }));
    expect(mocks.removeInboxMessagesByOperationUnderLifecycleLock).toHaveBeenCalledWith(
      "team", "writer", "bootstrap:writer-run:initial-prompt",
    );
    expect(mocks.deleteRuntimeStatusUnderLifecycleLock).toHaveBeenCalledWith("team", "writer", "writer-run");
    expect(terminal.isAlive.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.deleteRuntimeStatusUnderLifecycleLock.mock.invocationCallOrder[0]!,
    );
    expect(mocks.removeMemberMatchingRun).toHaveBeenCalledWith("team", "writer", "writer-run");
    expect(mocks.cleanupPrivateAgentSessionDirectory).toHaveBeenCalledWith("team", "writer", "writer-run");
    expect(mocks.occupyLifecycleTombstone).not.toHaveBeenCalled();
  });

  it("fences the exact spawned pane and retains recovery artifacts when termination cannot be proven", async () => {
    const admitted = writer();
    mocks.readConfig.mockImplementation(async () => ({ members: [admitted] }));
    mocks.updateMember.mockRejectedValueOnce(new Error("update failed"));
    const terminal = {
      spawn: vi.fn(() => "%writer"),
      kill: vi.fn(),
      isAlive: vi.fn(() => true),
    };
    const onWriterInactive = vi.fn();
    const runtime = createWriteAgentRuntime({
      terminal,
      onWriterInactive,
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });

    await expect(runtime.startWriteAgent("team", admitted, "implement the task")).rejects.toThrow(
      "Failed to spawn background tmux screen: Error: update failed",
    );

    expect(terminal.kill).toHaveBeenCalledWith("%writer");
    expect(terminal.isAlive).toHaveBeenCalledWith("%writer");
    expect(mocks.occupyLifecycleTombstone).toHaveBeenCalledWith(expect.objectContaining({
      team: "team",
      agent: "writer",
      runId: "writer-run",
      role: "write",
      phase: "cleanup_failed",
      extensionInstanceId: "extension-instance",
    }));
    expect(mocks.updateLifecycleTombstone).toHaveBeenCalledWith("writer-run", expect.objectContaining({
      phase: "cleanup_failed",
      error: expect.stringContaining("%writer"),
    }));
    expect(onWriterInactive).not.toHaveBeenCalled();
    expect(mocks.removeInboxMessagesByOperationUnderLifecycleLock).not.toHaveBeenCalled();
    expect(mocks.deleteRuntimeStatusUnderLifecycleLock).not.toHaveBeenCalled();
    expect(mocks.removeMemberMatchingRun).not.toHaveBeenCalled();
    expect(mocks.cleanupPrivateAgentSessionDirectory).not.toHaveBeenCalled();
  });

  it("uses Pi's resumable session store only after an explicit opt-in", async () => {
    mocks.showInResume = true;
    const terminal = { spawn: vi.fn(() => "%writer") };
    const runtime = createWriteAgentRuntime({
      terminal,
      createResourcePlan: async () => ({
        selectionMode: "explicit",
        extensionPaths: [],
        selfExtensionPath: "self.ts",
        extensions: [],
        diagnostics: [],
        skills: "all",
        trust: { cwd: "/trusted/project", projectTrusted: true },
      }),
    });

    await runtime.startWriteAgent("team", writer(), "implement the task");

    expect(mocks.buildCommand.mock.calls[0]?.[6]).toBeUndefined();
    const spawn = (terminal.spawn.mock.calls as any[][])[0]?.[0];
    expect(spawn.command).not.toContain("--session-dir");
  });
});
