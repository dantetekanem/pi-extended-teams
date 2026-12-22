import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { ROSTER_CHANGED_EVENT, ROSTER_SNAPSHOT_REQUEST_EVENT, type RosterChangedEvent, type RosterSnapshotRequest } from "../src/orchestration/types";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { Key, visibleWidth } from "@mariozechner/pi-tui";
import { globalSettingsPath, LEGACY_FAVORITE_MODEL_SLOT_ALIASES, projectSettingsPath } from "../src/utils/settings";

type RegisteredTool = {
  name: string;
  execute: (toolCallId: string, params: any, signal: AbortSignal, onUpdate: any, ctx: any) => Promise<any>;
};

const testRoot = path.join(os.tmpdir(), "pi-extended-teams-extension-" + Date.now());

function makeCtx(cwd: string, sessionId = "test-session") {
  return {
    cwd,
    mode: "tui",
    sessionManager: { getSessionId: vi.fn(() => sessionId) },
    model: { provider: "provider", id: "model" },
    modelRegistry: {
      getAvailable: vi.fn(async () => [{ provider: "provider", id: "model" }]),
      find: vi.fn(() => ({ provider: "provider", id: "model" })),
    },
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
      setWidget: vi.fn(),
      custom: vi.fn(async (..._args: any[]): Promise<any> => undefined),
      getToolsExpanded: vi.fn(() => false),
      setEditorComponent: vi.fn(),
      getEditorComponent: vi.fn((..._args: any[]): any => undefined),
    },
    isIdle: vi.fn(() => true),
    isProjectTrusted: vi.fn(() => true),
    shutdown: vi.fn(),
  };
}

async function setupExtension(
  env: Record<string, string | undefined> = {},
  options: { withSendMessage?: boolean; createEventBus?: () => ReturnType<typeof createRosterTestBus>["events"] } = {}
) {
  vi.resetModules();
  const originalEnv = { ...process.env };
  delete process.env.PI_TEAM_NAME;
  delete process.env.PI_AGENT_NAME;
  process.env.PI_EXTENDED_TEAMS_MODEL_PREFLIGHT = "0";
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const terminal = {
    spawn: vi.fn(() => `%${terminal.spawn.mock.calls.length}`),
    kill: vi.fn(),
    interrupt: vi.fn(() => true),
    isAlive: vi.fn(() => true),
    setTitle: vi.fn(),
    focusPane: vi.fn(() => true),
    getCurrentPaneId: vi.fn(() => process.env.TMUX_PANE || "%lead"),
    getWindowIdForPane: vi.fn((paneId: string) => paneId ? `@${paneId.replace("%", "")}` : null),
  };

  vi.doMock("../src/adapters/terminal-registry", () => ({ getTerminalAdapter: () => terminal }));
  vi.doMock("./internal/session-files.js", async original => ({ ...await original<any>(),
    cleanupOrphanedTeams: vi.fn(), cleanupAgentSessionFolders: vi.fn() }));
  vi.doMock("./internal/session-context-reference.js", async original => ({ ...await original<any>(),
    cleanupStaleSessionContextReferences: vi.fn(() => 0) }));
  vi.doMock("./internal/agent-session-files.js", async original => ({ ...await original<any>(),
    cleanupStalePrivateAgentSessions: vi.fn(() => 0) }));

  const readAgentMock = {
    runReadAgentInProcess: vi.fn(),
    sendMessageToRunningReadAgent: vi.fn(async () => false),
    closeReadAgentMessageDelivery: vi.fn((state: any) => {
      state.acceptingMessages = false;
      state.messageDeliveryClosed = true;
      return state.messageDeliveryTail ?? Promise.resolve();
    }),
    shutdownReadAgentSession: vi.fn(async () => {}),
  };
  vi.doMock("./agents/read-agent.js", () => readAgentMock);

  const sleepAssertionReleases: Array<ReturnType<typeof vi.fn>> = [];
  const sleepController = {
    retain: vi.fn(() => {
      const release = vi.fn();
      sleepAssertionReleases.push(release);
      return release;
    }),
    dispose: vi.fn(),
  };
  vi.doMock("./runtime/active-agent-sleep.js", () => ({
    createActiveAgentSleepController: vi.fn(() => sleepController),
    runWithActiveAgentSleepAssertion: (controller: typeof sleepController, launch: () => unknown) => {
      const release = controller.retain();
      try {
        return Promise.resolve(launch()).finally(release);
      } catch (error) {
        release();
        throw error;
      }
    },
  }));

  const extensionModule = await import("./index.js") as any;
  const extension = extensionModule.default;
  const paths = await import("../src/utils/paths.js");
  const teams = await import("../src/utils/teams.js");

  fs.mkdirSync(testRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(testRoot, "case-"));
  const teamsRoot = path.join(root, "teams");
  const tasksRoot = path.join(root, "tasks");
  fs.mkdirSync(teamsRoot, { recursive: true });
  fs.mkdirSync(tasksRoot, { recursive: true });
  vi.spyOn(os, "homedir").mockReturnValue(root);
  vi.spyOn(paths, "ensureDirs").mockImplementation(() => {});
  vi.spyOn(paths, "reportFilesDir").mockReturnValue(path.join(root, "reports"));
  vi.spyOn(paths, "checkpointFilesDir").mockReturnValue(path.join(fs.realpathSync(root), "checkpoints"));
  vi.spyOn(paths, "reportEventsPath").mockImplementation(team => path.join(teamsRoot, paths.sanitizeName(team), "reports.json"));

  vi.spyOn(paths, "teamDir").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName))));
  vi.spyOn(paths, "taskDir").mockImplementation((teamName: unknown) => path.join(tasksRoot, paths.sanitizeName(String(teamName))));
  vi.spyOn(paths, "configPath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "config.json"));
  vi.spyOn(paths, "inboxPath").mockImplementation((teamName: unknown, agentName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "inboxes", `${paths.sanitizeName(String(agentName))}.json`));
  vi.spyOn(paths, "runtimeStatusPath").mockImplementation((teamName: unknown, agentName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "runtime", `${paths.sanitizeName(String(agentName))}.json`));
  vi.spyOn(paths, "claimsPath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "claims.json"));
  vi.spyOn(paths, "writeQueuePath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "write-queue.json"));
  vi.spyOn(paths, "readHelperQueuePath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "read-helper-queue.json"));
  vi.spyOn(paths, "leadSessionPath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "lead-session.json"));
  vi.spyOn(paths, "lifecycleTombstonePath").mockImplementation((teamName: unknown, agentName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "lifecycle", "quarantine", `${paths.sanitizeName(String(agentName))}.json`));

  const tools = new Map<string, RegisteredTool>();
  const commands = new Map<string, any>();
  const eventHandlers = new Map<string, Function[]>();
  const extensionEventHandlers = new Map<string, Function[]>();
  const costEntries: any[] = [];
  function createApi() {
    const api: any = {
    appendEntry: vi.fn((customType, data) => costEntries.push({ type: "custom", customType, data })),
    registerTool: vi.fn((tool: RegisteredTool) => tools.set(tool.name, tool)),
    registerCommand: vi.fn((name: string, command: any) => commands.set(name, command)),
    registerShortcut: vi.fn(),
    getCommands: vi.fn(() => Array.from(commands.keys()).map((name) => ({
      name,
      source: "extension",
      sourceInfo: {
        path: path.join(process.cwd(), "extensions", "index.ts"),
        source: "local",
        scope: "user",
        origin: "top-level",
      },
    }))),
    getAllTools: vi.fn(() => Array.from(tools.keys()).map((name) => ({
      name,
      sourceInfo: {
        path: path.join(process.cwd(), "extensions", "index.ts"),
        source: "local",
        scope: "user",
        origin: "top-level",
      },
    }))),
    on: vi.fn((name: string, handler: Function) => {
      eventHandlers.set(name, [...(eventHandlers.get(name) || []), handler]);
    }),
    events: options.createEventBus?.() ?? {
      on: vi.fn((name: string, handler: Function) => {
        const target = name.startsWith("pi-") ? extensionEventHandlers : eventHandlers;
        target.set(name, [...(target.get(name) || []), handler]);
        return () => target.set(name, (target.get(name) || []).filter(listener => listener !== handler));
      }),
      emit: vi.fn(),
    },
    sendUserMessage: vi.fn(),
  };
    if (options.withSendMessage) api.sendMessage = vi.fn();
    return api;
  }
  let pi = createApi();
  extension(pi as any);

  return {
    root,
    tools,
    commands,
    eventHandlers,
    extensionEventHandlers,
    get pi() { return pi; },
    costEntries,
    terminal,
    readAgentMock,
    sleepController,
    sleepAssertionReleases,
    teams,
    async reload(ctx: any) {
      for (const handler of eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "reload" }, ctx);
      tools.clear(); commands.clear(); eventHandlers.clear(); extensionEventHandlers.clear();
      extension(pi);
      for (const handler of eventHandlers.get("session_start") ?? []) await handler({ reason: "reload" }, ctx);
    },
    async reloadFresh(ctx: any, invalidateContext: () => void, gap: () => Promise<void>) {
      const manager = ctx.sessionManager;
      const thinkingLevel = ctx.thinkingLevel;
      for (const handler of eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "reload" }, ctx);
      const staleAccesses: string[] = [];
      for (const [name, fn] of [...Object.entries(pi), ...Object.entries(pi.events)]) {
        if (typeof fn === "function" && "mockImplementation" in fn) (fn as any).mockImplementation(() => {
          staleAccesses.push(name); throw new Error(`Stale host API: ${name}`);
        });
      }
      invalidateContext();
      tools.clear(); commands.clear(); eventHandlers.clear(); extensionEventHandlers.clear();
      await gap();
      pi = createApi();
      const nextContext = { ...makeCtx(root, manager.getSessionId()), sessionManager: manager, thinkingLevel };
      extension(pi);
      for (const handler of eventHandlers.get("session_start") ?? []) await handler({ reason: "reload" }, nextContext);
      return { ctx: nextContext, staleAccesses };
    },
    restoreEnv() {
      process.env = originalEnv;
      vi.restoreAllMocks();
      if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function writeFavoriteLevels(root: string, settings: Record<string, unknown> = {}) {
  const settingsPath = path.join(root, ".pi", "agent", "pi-extended-teams", "settings.json");
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({
    ...settings,
    favoriteModels: {
      "read-collect": { model: "provider/model", thinking: "low" },
      "read-review": { model: "provider/model", thinking: "high" },
      "read-critical": { model: "provider/model", thinking: "xhigh" },
      "write-patch": { model: "provider/model", thinking: "high" },
      "write-critical": { model: "provider/model", thinking: "xhigh" },
    },
  }));
}


function createRosterTestBus() {
  const emitter = new EventEmitter();
  const events = {
    on(name: string, handler: (payload: any) => void) {
      emitter.on(name, handler);
      return () => { emitter.off(name, handler); };
    },
    emit(name: string, payload: unknown) { emitter.emit(name, payload); },
  };
  const pushes: RosterChangedEvent[] = [];
  events.on(ROSTER_CHANGED_EVENT, event => pushes.push(event));
  function pull(sessionId: string) {
    const request: RosterSnapshotRequest = { version: 1, sessionId };
    events.emit(ROSTER_SNAPSHOT_REQUEST_EVENT, request);
    return request.result;
  }
  return { events, pushes, pull };
}

async function setupRosterTest(sessionId: string) {
  const buses: ReturnType<typeof createRosterTestBus>[] = [];
  const setup = await setupExtension({}, { createEventBus: () => {
    const bus = createRosterTestBus();
    buses.push(bus);
    return bus.events;
  } });
  const ctx = { ...makeCtx(setup.root, sessionId), mode: "rpc", hasUI: false, ui: undefined };
  writeFavoriteLevels(setup.root);
  for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
  const close = async () => {
    try {
      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
    } finally { setup.restoreEnv(); }
  };
  return { setup, ctx, buses, close };
}

describe("lead roster event bus", () => {
  it("publishes a headless baseline and answers only exact-version, same-session requests synchronously", async () => {
    const sessionId = "roster-headless";
    const { buses: [bus], close } = await setupRosterTest(sessionId);
    try {
      expect(bus.pushes).toEqual([{ version: 1, sessionId, teamName: null, revision: 1 }]);
      expect(bus.pull(sessionId)).toEqual({
        version: 1, sessionId, teamName: null, revision: 1, observedAt: expect.any(Number), completeness: "ready",
        counts: { active: 0, queued: 0, stopping: 0, attention: 0, pendingAdmissions: 0, outstanding: 0 },
        entries: [], truncated: false, recent: [],
      });
      for (const invalid of [{ version: 2, sessionId }, { version: 1, sessionId: "other" }]) {
        const request = { ...invalid, result: "untouched" };
        bus.events.emit(ROSTER_SNAPSHOT_REQUEST_EVENT, request);
        expect(request.result).toBe("untouched");
      }
    } finally { await close(); }
    expect(bus.pull(sessionId)).toBeUndefined();
  });

  it("leaves detached buses silent and publishes one fresh baseline on a retained reload", async () => {
    const sessionId = "roster-reload";
    const { setup, ctx, buses, close } = await setupRosterTest(sessionId);
    const [old] = buses;
    try {
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName, member, _prompt, _ctx, options) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          teamName, name: member.name, runId: member.lifecycleRunId, startedAt: member.joinedAt,
          lastActivityAt: member.joinedAt, recentEvents: [], tokensUsed: 0, status: "thinking",
        });
      });
      await setup.tools.get("spawn_agent")!.execute("start", {
        name: "reader", prompt: "Stay available", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      const [team, member, , , options] = setup.readAgentMock.runReadAgentInProcess.mock.calls[0]!;
      const state = options.runningReadAgents.get(options.readAgentKey(team, member.name));
      const reloaded = await setup.reloadFresh(ctx, () => {}, async () => {
        const prior = old.pushes.length;
        state.latestProgress = "Work during reload";
        options.renderReadAgentStatus();
        options.emitAgentReport(team, "other", Date.now(), 0, "Private contents", true, true);
        expect(old.pull(sessionId)).toBeUndefined();
        expect(old.pushes).toHaveLength(prior);
      });
      const next = buses[1];
      expect(reloaded.staleAccesses).toEqual([]);
      expect(old.pull(sessionId)).toBeUndefined();
      expect(next.pushes).toHaveLength(1);
      expect(next.pull(sessionId)).toMatchObject({
        teamName: team, counts: { active: 1, pendingAdmissions: 0 },
        entries: [{ runId: member.lifecycleRunId, progress: "Work during reload" }],
      });
      const oldPushCount = old.pushes.length;
      const stopped = await setup.tools.get("stop_teammate")!.execute("stop", { agent_name: member.name },
        new AbortController().signal, undefined, reloaded.ctx);
      expect(stopped.details.stopped).toBe(true);
      await vi.waitFor(() => expect(next.pull(sessionId)?.recent).toMatchObject([{
        runId: member.lifecycleRunId, status: "cancelled", outcome: "cancelled",
      }]));
      expect(old.pushes).toHaveLength(oldPushCount);
    } finally { await close(); }
  });

  it("tracks public admissions and turns accepted queue entries into redacted terminal history", async () => {
    const sessionId = "roster-queue";
    const { setup, ctx, buses: [bus], close } = await setupRosterTest(sessionId);
    let releaseModel!: () => void;
    const modelGate = new Promise<void>(resolve => { releaseModel = resolve; });
    let finish!: () => void;
    const running = new Promise<void>(resolve => { finish = resolve; });
    try {
      writeFavoriteLevels(setup.root, { readAgents: { maxConcurrent: 1, queueOverflow: true } });
      ctx.modelRegistry.getAvailable.mockImplementationOnce(async () => {
        await modelGate;
        return [{ provider: "provider", id: "model" }];
      });
      setup.readAgentMock.runReadAgentInProcess.mockReturnValueOnce(running);
      const spawn = (name: string) => setup.tools.get("spawn_agent")!.execute(name, {
        name, prompt: "private assignment text", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      const busy = spawn("busy");
      await vi.waitFor(() => expect(ctx.modelRegistry.getAvailable).toHaveBeenCalled());
      expect(bus.pull(sessionId)?.counts.pendingAdmissions).toBe(1);
      releaseModel();
      await busy;
      const first = await spawn("cancel-me");
      const second = await spawn("fail-me");
      const queued = bus.pull(sessionId)!;
      expect(queued.counts).toMatchObject({ pendingAdmissions: 0, queued: 2 });
      expect(queued.entries.filter(entry => entry.kind === "queued").map(entry => entry.queueId).sort())
        .toEqual([first.details.queueId, second.details.queueId].sort());
      const transitions: Array<ReturnType<typeof bus.pull>> = [];
      const unsubscribe = bus.events.on(ROSTER_CHANGED_EVENT, () => transitions.push(bus.pull(sessionId)));
      const cancelled = await setup.tools.get("stop_teammate")!.execute("stop", { agent_name: "cancel-me" },
        new AbortController().signal, undefined, ctx);
      unsubscribe();
      expect(cancelled.details.queued).toBe(true);
      expect(transitions).toHaveLength(1);
      expect(transitions[0]?.entries.some(entry => entry.queueId === first.details.queueId)).toBe(false);
      expect(transitions[0]?.recent).toMatchObject([{ queueId: first.details.queueId, status: "cancelled" }]);
      vi.spyOn(setup.teams, "addMember").mockRejectedValueOnce(new Error("private admission error"));
      finish();
      await vi.waitFor(() => expect(bus.pull(sessionId)?.recent).toHaveLength(2));
      const settled = bus.pull(sessionId)!;
      expect(settled.counts).toMatchObject({ queued: 0, pendingAdmissions: 0 });
      expect(settled.recent).toEqual(expect.arrayContaining([
        expect.objectContaining({ queueId: first.details.queueId, outcome: "cancelled", status: "cancelled" }),
        expect.objectContaining({ queueId: second.details.queueId, outcome: "failed", status: "failed" }),
      ]));
      expect(JSON.stringify([queued, settled])).not.toMatch(/private admission error|private assignment text/);
    } finally { releaseModel(); finish(); await close(); }
  });

  it("keeps in-flight private prompt-build work off the public roster", async () => {
    const sessionId = "roster-private";
    const { setup, buses: [bus], close } = await setupRosterTest(sessionId);
    try {
      let duringLaunch: ReturnType<typeof bus.pull>;
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName, member, _prompt, _ctx, options) => {
        const key = options.readAgentKey(teamName, member.name);
        options.runningReadAgents.set(key, { teamName, name: member.name, runId: member.lifecycleRunId });
        duringLaunch = bus.pull(sessionId);
        options.runningReadAgents.delete(key);
      });
      bus.events.emit("pi-prompt:prompt-build:start", { teamName: "prompt-build-private", prompts: ["secret assignment"] });
      await vi.waitFor(() => expect(duringLaunch).toMatchObject({
        teamName: null, counts: { active: 0, pendingAdmissions: 0, outstanding: 0 }, entries: [], recent: [],
      }));
      expect(bus.pushes).toHaveLength(1);
    } finally { await close(); }
  });

  it("loads the exact public report after commit and does not duplicate its live run in recent", async () => {
    const sessionId = "roster-report";
    const { setup, ctx, buses: [bus], close } = await setupRosterTest(sessionId);
    try {
      await setup.tools.get("spawn_agent")!.execute("start", {
        name: "reader", prompt: "Inspect", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      const [team, member, , , options] = setup.readAgentMock.runReadAgentInProcess.mock.calls[0]!;
      const key = options.readAgentKey(team, member.name);
      options.runningReadAgents.set(key, {
        teamName: team, name: member.name, runId: member.lifecycleRunId, startedAt: member.joinedAt,
        lastActivityAt: member.joinedAt, recentEvents: [], tokensUsed: 0, status: "working",
      });
      const paths = await import("../src/utils/paths.js");
      fs.writeFileSync(paths.reportEventsPath(team), JSON.stringify([{
        id: "durable-report", teamName: team, agentName: member.name, role: "read", status: "completed",
        result: { runId: member.lifecycleRunId, outcome: "succeeded" }, createdAt: Date.now(),
        summary: "Checks passed.", report: "Private report body.",
      }]));
      await setup.teams.removeMember(team, member.name);
      options.emitAgentReport(team, member.name, member.joinedAt, 0, "Private report body.", true, true);
      expect(bus.pull(sessionId)).toMatchObject({ entries: [{ runId: member.lifecycleRunId }], recent: [] });
      options.runningReadAgents.delete(key);
      options.renderReadAgentStatus();
      await vi.waitFor(() => expect(bus.pull(sessionId)).toMatchObject({ entries: [], recent: [{
        id: member.lifecycleRunId, runId: member.lifecycleRunId, status: "completed", outcome: "succeeded", summary: "Checks passed.",
      }] }));
      expect(JSON.stringify(bus.pull(sessionId))).not.toContain("Private report body.");
    } finally { await close(); }
  });
});

describe("extension integration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([false, true])("registers checkpoint controls only for the lead (teammate=%s)", async isTeammate => {
    const setup = await setupExtension(isTeammate ? { PI_AGENT_NAME: "reader", PI_TEAM_NAME: "team" } : {});
    try { expect(setup.commands.has("agents-checkpoints")).toBe(!isTeammate); }
    finally { setup.restoreEnv(); }
  });

  it("registers the small public tool surface without legacy management commands", async () => {
    const setup = await setupExtension();
    try {
      expect(Array.from(setup.tools.keys()).sort()).toEqual([
        "check_teammate",
        "claim_file",
        "get_agent_status",
        "interrupt_teammate",
        "list_file_claims",
        "read_inbox",
        "release_file",
        "report_and_exit",
        "send_message",
        "spawn_agent",
        "spawn_swarm_agents",
        "stop_teammate",
      ]);
      expect(setup.commands.has("agents")).toBe(false);
      expect(setup.commands.has("team")).toBe(false);
      expect(setup.commands.has("agents-favorite-models")).toBe(true);
      expect(setup.commands.has("agents-extensions")).toBe(true);
      expect(setup.commands.has("pi-extended-teams-onboard")).toBe(true);
      expect(setup.pi.registerShortcut).toHaveBeenCalledWith(Key.alt("tab"), expect.objectContaining({ handler: expect.any(Function) }));
      expect(setup.tools.has("team_create")).toBe(false);
      expect(setup.tools.has("ensure_team")).toBe(false);
      expect(setup.tools.has("spawn_teammate")).toBe(false);
      expect(setup.tools.has("request_read_helper")).toBe(false);
      expect(setup.tools.has("list_available_models")).toBe(false);
    } finally {
      setup.restoreEnv();
    }
  });

  it("does not expose report_progress in the lead session", async () => {
    const setup = await setupExtension();
    try {
      expect(setup.tools.has("report_progress")).toBe(false);
    } finally {
      setup.restoreEnv();
    }
  });

  it("report_progress updates runtime-backed agents without inbox or lead-turn side effects", async () => {
    const setup = await setupExtension({ PI_TEAM_NAME: "team", PI_AGENT_NAME: "writer", PI_LIFECYCLE_RUN_ID: "writer-run" });
    try {
      const paths = await import("../src/utils/paths.js");
      const config = setup.teams.createTeam("team", "writer-session", "lead", "", "provider/model");
      config.members.push({
        agentId: "writer@team",
        name: "writer",
        agentType: "teammate",
        role: "write",
        lifecycleRunId: "writer-run",
        joinedAt: Date.now(),
        tmuxPaneId: "%writer",
        cwd: setup.root,
        subscriptions: [],
      });
      fs.writeFileSync(paths.configPath("team"), JSON.stringify(config, null, 2));
      expect(setup.tools.has("spawn_agent")).toBe(false);
      expect(setup.tools.has("spawn_swarm_agents")).toBe(false);
      expect(setup.tools.has("send_message")).toBe(true);
      expect(setup.commands.has("pi-extended-teams-onboard")).toBe(false);
      const runtime = await import("../src/utils/runtime.js");
      const messaging = await import("../src/utils/messaging.js");
      const ctx = makeCtx(setup.root, "writer-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);

      const result = await setup.tools.get("report_progress")!.execute("progress", {
        status: "  Running\n focused   tests  ",
      }, new AbortController().signal, undefined, ctx);

      expect(result.details).toMatchObject({ session: "team", status: "Running focused tests" });
      expect(await runtime.readRuntimeStatus("team", "writer")).toMatchObject({
        currentAction: "starting",
        latestProgress: "Running focused tests",
        progressUpdatedAt: expect.any(Number),
      });
      expect(await messaging.readInbox("team", "team-lead", false, false)).toEqual([]);
      expect(setup.pi.sendUserMessage).not.toHaveBeenCalled();
    } finally {
      setup.restoreEnv();
    }
  });

  it("points first-time lead sessions to agent-led onboarding", async () => {
    const setup = await setupExtension();
    try {
      const ctx = makeCtx(setup.root, "boot-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);

      expect(ctx.ui.notify).toHaveBeenCalledWith(
        "pi-extended-teams is not configured yet. Run /pi-extended-teams-onboard for agent-led model and shared-extension setup.",
        "warning"
      );
    } finally {
      setup.restoreEnv();
    }
  });

  it("does not keep showing the onboarding notice after global settings exist", async () => {
    const setup = await setupExtension();
    try {
      const settingsPath = globalSettingsPath(setup.root);
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, "{}\n");
      const ctx = makeCtx(setup.root, "configured-boot-session");

      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);

      expect(ctx.ui.notify).not.toHaveBeenCalled();
    } finally {
      setup.restoreEnv();
    }
  });

  it("does not show the onboarding notice when trusted project settings exist", async () => {
    const setup = await setupExtension();
    try {
      const settingsPath = projectSettingsPath(setup.root);
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, "{}\n");
      const ctx = makeCtx(setup.root, "project-configured-boot-session");
      ctx.isProjectTrusted.mockReturnValue(true);

      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);

      expect(ctx.ui.notify).not.toHaveBeenCalled();
    } finally {
      setup.restoreEnv();
    }
  });

  it("still shows the onboarding notice when only untrusted project settings exist", async () => {
    const setup = await setupExtension();
    try {
      const settingsPath = projectSettingsPath(setup.root);
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      fs.writeFileSync(settingsPath, "{}\n");
      const ctx = makeCtx(setup.root, "untrusted-project-boot-session");
      ctx.isProjectTrusted.mockReturnValue(false);

      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);

      expect(ctx.ui.notify).toHaveBeenCalledWith(
        "pi-extended-teams is not configured yet. Run /pi-extended-teams-onboard for agent-led model and shared-extension setup.",
        "warning",
      );
    } finally {
      setup.restoreEnv();
    }
  });

  it("spawn_agent creates the implicit current-session group and runs edit agents in-process by level", async () => {
    const setup = await setupExtension();
    try {
      writeFavoriteLevels(setup.root);
      const ctx = makeCtx(setup.root, "edit-session");
      const abort = new AbortController().signal;

      const result = await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "editor",
        prompt: "Edit the file",
        cwd: setup.root,
        model_slot: "write-critical",
      }, abort, undefined, ctx);

      expect(result.details).toMatchObject({ name: "editor", role: "write", mode: "in-process", terminalId: null, session: "session-edit-session", modelSlot: "write-critical" });
      expect(setup.terminal.spawn).not.toHaveBeenCalled();
      const [, member] = setup.readAgentMock.runReadAgentInProcess.mock.calls[0];
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledWith(
        "session-edit-session",
        expect.objectContaining({ name: "editor", role: "write", model: "provider/model", thinking: "xhigh", modelSlot: "write-critical", prompt: "Edit the file" }),
        `${member.peerPlan}\n\nEdit the file`,
        expect.objectContaining({ cwd: ctx.cwd, model: ctx.model, modelRegistry: ctx.modelRegistry, sessionManager: ctx.sessionManager }),
        expect.any(Object),
      );

      const config = await setup.teams.readConfig("session-edit-session");
      expect(config.members.map((member: any) => member.name)).toEqual(["team-lead", "editor"]);
    } finally {
      setup.restoreEnv();
    }
  });

  it("delivers a visible completion summary once while keeping the full report in lead context", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    try {
      writeFavoriteLevels(setup.root);
      const ctx = makeCtx(setup.root, "hidden-report-session");
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Inspect the project",
        cwd: setup.root,
        model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);

      const spawnOptions = setup.readAgentMock.runReadAgentInProcess.mock.calls[0]![4];
      const startedAt = Date.now() - 1_000;
      spawnOptions.emitAgentReport(
        "session-hidden-report-session",
        "reader",
        startedAt,
        42,
        "Full report body for the lead model.",
        true,
        false,
        "Verified the project checks.",
      );

      expect(setup.pi.events.emit).toHaveBeenCalledWith(
        "pi-extended-teams:agent-report",
        expect.objectContaining({
          teamName: "session-hidden-report-session",
          name: "reader",
          report: "Full report body for the lead model.",
          ok: true,
        }),
      );
      expect(setup.pi.sendMessage).toHaveBeenCalledOnce();
      expect(setup.pi.sendMessage).toHaveBeenCalledWith(
        {
          customType: "pi-extended-teams-report",
          content: "Full report body for the lead model.",
          display: true,
          details: { name: "reader", elapsedMs: 1_000, tokens: 42, ok: true, summary: "Verified the project checks." },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
      expect(setup.pi.sendUserMessage).not.toHaveBeenCalled();
    } finally {
      setup.restoreEnv();
    }
  });

  it("holds one shared sleep assertion across concurrent in-process agent runs", async () => {
    const setup = await setupExtension();
    try {
      writeFavoriteLevels(setup.root);
      let resolveFirst!: () => void;
      let resolveSecond!: () => void;
      const firstRun = new Promise<void>((resolve) => { resolveFirst = resolve; });
      const secondRun = new Promise<void>((resolve) => { resolveSecond = resolve; });
      setup.readAgentMock.runReadAgentInProcess
        .mockReturnValueOnce(firstRun)
        .mockReturnValueOnce(secondRun);
      const ctx = makeCtx(setup.root, "sleep-assertion-session");
      const signal = new AbortController().signal;

      await setup.tools.get("spawn_agent")!.execute("spawn-first", {
        name: "first",
        prompt: "Inspect first",
        cwd: setup.root,
        model_slot: "read-review",
      }, signal, undefined, ctx);
      await setup.tools.get("spawn_agent")!.execute("spawn-second", {
        name: "second",
        prompt: "Inspect second",
        cwd: setup.root,
        model_slot: "read-review",
      }, signal, undefined, ctx);

      expect(setup.sleepController.retain).toHaveBeenCalledTimes(2);
      expect(setup.sleepAssertionReleases).toHaveLength(2);

      resolveFirst();
      await firstRun;
      await Promise.resolve();
      expect(setup.sleepAssertionReleases[0]).toHaveBeenCalledOnce();
      expect(setup.sleepAssertionReleases[1]).not.toHaveBeenCalled();

      resolveSecond();
      await secondRun;
      await Promise.resolve();
      expect(setup.sleepAssertionReleases[1]).toHaveBeenCalledOnce();
    } finally {
      setup.restoreEnv();
    }
  });

  it("disposes the shared sleep assertion during extension shutdown", async () => {
    const setup = await setupExtension();
    try {
      const ctx = makeCtx(setup.root, "sleep-assertion-shutdown-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);

      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) {
        await handler({ reason: "quit" }, ctx);
      }

      expect(setup.sleepController.dispose).toHaveBeenCalledOnce();
    } finally {
      setup.restoreEnv();
    }
  });

  it("rejects direct delivery when the active same-name agent has a different lifecycle run", async () => {
    const setup = await setupExtension();
    try {
      writeFavoriteLevels(setup.root);
      let capturedOptions: any;
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        capturedOptions = options;
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          runId: "writer-run-B",
          name: member.name,
          teamName,
        });
      });
      const ctx = makeCtx(setup.root, "replacement-run-delivery-session");
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "writer",
        prompt: "Run the replacement assignment",
        cwd: setup.root,
        model_slot: "write-critical",
      }, new AbortController().signal, undefined, ctx);

      const delivered = await capturedOptions.deliverMessageToActiveAgent(
        "session-replacement-run-delivery-session",
        "writer",
        "stale child report",
        "writer-run-A"
      );

      expect(delivered).toBe(false);
      expect(setup.readAgentMock.sendMessageToRunningReadAgent).not.toHaveBeenCalled();
    } finally {
      setup.restoreEnv();
    }
  });

  it("captures public lead extension sourceInfo when the child resource plan is requested", async () => {
    const setup = await setupExtension();
    try {
      writeFavoriteLevels(setup.root);
      const selfPath = path.join(setup.root, "pi-extended-teams", "extensions", "index.ts");
      const externalPath = path.join(setup.root, "extensions", "external.ts");
      setup.pi.getCommands.mockReturnValue([
        {
          name: "agents-extensions",
          source: "extension",
          sourceInfo: { path: selfPath, source: "local", scope: "user", origin: "top-level" },
        },
        {
          name: "external-command",
          source: "extension",
          sourceInfo: { path: externalPath, source: "local", scope: "user", origin: "top-level" },
        },
      ]);
      setup.pi.getAllTools.mockReturnValue([]);
      const ctx = makeCtx(setup.root, "extension-snapshot-session");

      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Inspect the project",
        cwd: setup.root,
        model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);

      const spawnOptions = setup.readAgentMock.runReadAgentInProcess.mock.calls[0]![4];
      const plan = await spawnOptions.createResourcePlan({ cwd: setup.root, projectTrusted: true });
      expect(plan.selfExtensionPath).toBe(selfPath);
      expect(plan.extensionPaths).toEqual([externalPath]);
      expect(plan.extensions).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: selfPath, isSelf: true }),
        expect.objectContaining({ name: "external", path: externalPath, isSelf: false }),
      ]));
    } finally {
      setup.restoreEnv();
    }
  });

  it("shows a fallback notice in the user transcript without requesting a model turn", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    try {
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Inspect source",
        cwd: setup.root,
        model_slot: "read-review",
      }, new AbortController().signal, undefined, makeCtx(setup.root));
      const options = setup.readAgentMock.runReadAgentInProcess.mock.calls[0]![4];
      const content = "reader: quota exhausted; falling back read-review → read-collect (provider/model).";

      options.notifyFallback(content);

      expect(setup.pi.sendMessage).toHaveBeenCalledWith({
        customType: "pi-extended-teams-fallback", content, display: true,
      }, { triggerTurn: false });
    } finally {
      setup.restoreEnv();
    }
  });

  it("emits only the minimal correlated nested-agent progress event", async () => {
    const setup = await setupExtension();
    try {
      writeFavoriteLevels(setup.root);
      const ctx = makeCtx(setup.root, "progress-event-session");
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "planner-private",
        prompt: "Inspect the repository",
        cwd: setup.root,
        model_slot: "read-critical",
      }, new AbortController().signal, undefined, ctx);

      const options = setup.readAgentMock.runReadAgentInProcess.mock.calls[0]![4];
      options.emitAgentProgress("session-progress-event-session", "planner-private", "Reviewing focused tests", 1_720_000_000_000);

      expect(setup.pi.events.emit).toHaveBeenCalledWith("pi-extended-teams:agent-progress", {
        teamName: "session-progress-event-session",
        name: "planner-private",
        status: "Reviewing focused tests",
        updatedAt: 1_720_000_000_000,
      });
      const payload = vi.mocked(setup.pi.events.emit).mock.calls.at(-1)?.[1];
      for (const denied of ["model", "prompt", "cwd", "path", "tool", "result", "assistant", "tokens", "nonce", "skills", "thinking", "report"]) {
        expect(Object.keys(payload as object).join(" ").toLowerCase()).not.toContain(denied);
      }
    } finally {
      setup.restoreEnv();
    }
  });

  it.each(["pending", "observed", "unrequested", "closing"])("recovers group wake history across extension reload: %s", async mode => {
    const setup = await setupExtension({}, { withSendMessage: true });
    const ctx = { ...makeCtx(setup.root), sessionManager: { getSessionId: () => "test-session", getEntries: () => entries } };
    const entries: any[] = [];
    try {
      writeFavoriteLevels(setup.root);
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      await setup.tools.get("spawn_agent")!.execute("bootstrap", { name: "bootstrap", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, ctx);
      const { CompletionGroup } = await import("../src/results/completion-group.js");
      const { appendTeamReportEvent } = await import("../src/utils/report-events.js");
      const { createReportResult } = await import("../src/results/report-result.js");
      const { deliverCompletionGroupReport } = await import("../src/results/completion-group-delivery.js");
      const messaging = await import("../src/utils/messaging.js");
      const team = "session-test-session";
      const group = await CompletionGroup.create({ teamName: team, sessionId: "test-session", submissionId: "group",
        policy: { delivery: "all-settled" }, members: [{ name: "reader" }] });
      if (!group) throw new Error("Expected group");
      await group.seal();
      await group.apply({ type: "running", ...group.binding(0), runId: "group-run" });
      await deliverCompletionGroupReport(await appendTeamReportEvent(team, { agentName: "reader", status: "completed", source: "read-agent",
        completionGroup: group.binding(0), report: "Independent report", result: createReportResult(team, "reader", "group-run", { outcome: "succeeded" }) }));
      if (mode === "closing") {
        await messaging.sendPlainMessage(team, "writer", "team-lead", "Ordinary message", "Ordinary");
        let release!: () => void;
        let arrived!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const entered = new Promise<void>(resolve => { arrived = resolve; });
        const reserve = CompletionGroup.prototype.reserveWake;
        vi.spyOn(CompletionGroup.prototype, "reserveWake").mockImplementationOnce(async function(this: InstanceType<typeof CompletionGroup>, id) {
          const result = await reserve.call(this, id);
          arrived(); await held; return result;
        });
        const polling = vi.advanceTimersByTimeAsync(30_000);
        await entered;
        await setup.reload(ctx);
        release(); await polling;
        expect(setup.pi.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          customType: "pi-extended-teams-wake", content: expect.stringContaining("1 new agent message is ready"),
        }), { triggerTurn: true, deliverAs: "followUp" });
        expect(group.read().deliveries[0].wake?.state).toBe("pending");
        return;
      }
      const observe = async () => {
        entries.push({ type: "custom_message", id: "wake-entry", ...setup.pi.sendMessage.mock.calls[0][0] });
        for (const handler of setup.eventHandlers.get("context") ?? []) await handler({ messages: [] }, ctx);
      };
      if (mode !== "unrequested") {
        await vi.advanceTimersByTimeAsync(30_000);
        expect(setup.pi.sendMessage).toHaveBeenCalledOnce();
        expect(group.read().deliveries[0].wake?.state).toBe("pending");
        if (mode === "observed") await observe();
      }
      await setup.reload(ctx);
      expect(setup.pi.sendMessage).toHaveBeenCalledOnce();
      expect(setup.pi.sendMessage.mock.calls[0][0].details.completionGroup.groupId).toBe(group.groupId);
      if (mode === "pending") expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("unconfirmed"), "warning");
      if (mode !== "observed") await observe();
      expect(group.read().deliveries[0].wake).toMatchObject({ state: "observed", entryId: "wake-entry" });
      expect(await messaging.peekInbox(team, "team-lead", true)).toEqual([]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(setup.pi.sendMessage).toHaveBeenCalledOnce();
    } finally {
      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "reload" }, ctx);
      setup.restoreEnv();
    }
  });

  it("keeps team adoption and inbox polling when the lead watcher cannot start", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    const ctx = makeCtx(setup.root);
    const watch = fs.watch;
    let watcherRefused = false;
    vi.spyOn(fs, "watch").mockImplementation((...args) => {
      if (path.basename(String(args[0])) === "inboxes") {
        watcherRefused = true;
        throw Object.assign(new Error("Watcher limit reached"), { code: "ENOSPC" });
      }
      return watch(...args);
    });
    syncBuiltinESMExports();
    try {
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader", prompt: "Inspect", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      expect(watcherRefused).toBe(true);
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledOnce();

      const messaging = await import("../src/utils/messaging.js");
      await messaging.sendPlainMessage("session-test-session", "reader", "team-lead", "Question", "Clarification");
      expect(setup.pi.sendMessage).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(setup.pi.sendMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ customType: "pi-extended-teams-wake" }),
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } finally {
      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
      setup.restoreEnv();
      syncBuiltinESMExports();
    }
  });

  it("wakes the coordinator immediately for a native agent question", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    const ctx = makeCtx(setup.root);
    try {
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader", prompt: "Inspect", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      const [team, member, , , callbacks] = setup.readAgentMock.runReadAgentInProcess.mock.calls[0];
      const { createSendMessageTool } = await import("./tools/send-message.js");
      await createSendMessageTool({
        agentName: member.name, isTeammate: true, getTeamName: () => team,
        getLifecycleRunId: () => member.lifecycleRunId, notifySent: callbacks.notifyMessageSent,
      }).execute("ask", { content: "Which API should I use?" });
      expect(setup.pi.sendMessage).toHaveBeenCalledOnce();
      const messaging = await import("../src/utils/messaging.js");
      expect(await messaging.readInbox(team, "team-lead", true, false)).toMatchObject([{ from: "reader", text: "Which API should I use?" }]);
    } finally {
      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
      setup.restoreEnv();
    }
  });

  it.each([false, true])("binds external message delivery to the persisted recipient run (replaced=%s)", async replaced => {
    const setup = await setupExtension();
    const ctx = makeCtx(setup.root);
    let state: any;
    let callbacks: any;
    try {
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        callbacks = options;
        state = {
          teamName, name: member.name, runId: member.lifecycleRunId, status: "working",
          startedAt: Date.now(), lastActivityAt: Date.now(), tokensUsed: 0, recentEvents: [],
          acceptingMessages: true, externalControl: { sendMessage: vi.fn() },
        };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), state);
      });
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader", prompt: "Inspect", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      const messaging = await import("../src/utils/messaging.js");
      const append = messaging.appendMessageOnceIfRunning;
      const originalRunId = state.runId;
      vi.spyOn(messaging, "appendMessageOnceIfRunning").mockImplementation(async (...args) => {
        const result = await append(...args);
        if (replaced) {
          state = { ...state, runId: "replacement-run" };
          callbacks.runningReadAgents.set(callbacks.readAgentKey(state.teamName, state.name), state);
        }
        return result;
      });
      setup.readAgentMock.sendMessageToRunningReadAgent.mockResolvedValue(true);
      await setup.tools.get("send_message")!.execute("message", { recipient: "reader", content: "Question for original run" },
        new AbortController().signal, undefined, ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(setup.readAgentMock.sendMessageToRunningReadAgent).toHaveBeenCalledTimes(replaced ? 0 : 1);
      expect(await messaging.readInbox(state.teamName, "reader", false, false)).toMatchObject([
        { text: "Question for original run", read: !replaced, metadata: { recipientRunId: originalRunId } },
      ]);
    } finally {
      if (state) callbacks.runningReadAgents.delete(callbacks.readAgentKey(state.teamName, state.name));
      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
      setup.restoreEnv();
    }
  });

  it("injects every new agent inbox message as a lead follow-up even while busy", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    try {
      writeFavoriteLevels(setup.root);
      const ctx = makeCtx(setup.root);
      ctx.isIdle.mockReturnValue(false);
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);

      const abort = new AbortController().signal;
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Inspect this",
        cwd: setup.root,
        model_slot: "read-review",
      }, abort, undefined, ctx);

      const messaging = await import("../src/utils/messaging.js");
      const targetTeamName = "session-test-session";
      await messaging.sendPlainMessage(
        targetTeamName,
        "reader",
        "team-lead",
        "first report",
        "First report",
        undefined,
        { metadata: { finalReport: true } }
      );
      await vi.advanceTimersByTimeAsync(30_000);
      expect(setup.pi.sendMessage).toHaveBeenCalledTimes(1);
      expect(setup.pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ customType: "pi-extended-teams-wake", content: expect.stringContaining("A teammate finished and sent its final report"), display: false }),
        { triggerTurn: true, deliverAs: "followUp" }
      );
      const firstWake = setup.pi.sendMessage.mock.calls[0]?.[0]?.content;
      expect(firstWake).toContain("Call read_inbox once");
      expect(firstWake).toContain("continue the active task");
      expect(firstWake).toContain("reporting agent is self-exiting");
      expect(firstWake).toContain("do not call stop_teammate");
      expect(firstWake).not.toContain("shut down finished teammates");
      expect(setup.pi.sendUserMessage).not.toHaveBeenCalled();

      await messaging.readInbox(targetTeamName, "team-lead", true, true);
      await messaging.sendPlainMessage(targetTeamName, "reader", "team-lead", "second report", "Second report");
      await vi.advanceTimersByTimeAsync(30_000);

      expect(setup.pi.sendMessage).toHaveBeenCalledTimes(2);
      expect(setup.pi.sendMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ customType: "pi-extended-teams-wake", content: expect.stringContaining("Check your agent messages now"), display: false }),
        { triggerTurn: true, deliverAs: "followUp" }
      );
    } finally {
      setup.restoreEnv();
    }
  });

  it("protects an idle writer while its accepted nested helper is queued outside the roster", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    try {
      fs.mkdirSync(path.dirname(projectSettingsPath(setup.root)), { recursive: true });
      fs.writeFileSync(projectSettingsPath(setup.root), JSON.stringify({ readAgents: { maxConcurrent: 1 } }));
      let nestedTools: any[] = [];
      let childSnapshot!: () => { queued: number };
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, ctx: any, options: any) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          runId: member.lifecycleRunId, name: member.name, teamName, startedAt: Date.now(), tokensUsed: 0,
          status: "thinking", recentEvents: [], lastActivityAt: Date.now(), acceptingMessages: true,
          activeToolName: member.name === "busy-reader" ? "bash" : undefined,
        });
        if (member.name === "writer") {
          const binding = { teamName, parent: member, parentRunId: member.lifecycleRunId, outerCtx: ctx };
          nestedTools = options.createNestedReadAgentTools(binding);
          childSnapshot = () => options.nestedChildSnapshot(binding);
        }
      });
      const ctx = makeCtx(setup.root);
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      const spawn = setup.tools.get("spawn_agent")!;
      const signal = new AbortController().signal;
      await spawn.execute("reader", { name: "busy-reader", prompt: "Long read", model_slot: "read-review" }, signal, undefined, ctx);
      await spawn.execute("writer", {
        name: "writer", prompt: "Use a helper", model_slot: "write-feature", allow_nested_read_agents: true,
      }, signal, undefined, ctx);
      const accepted = await nestedTools.find(tool => tool.name === "spawn_agent").execute("child", {
        name: "queued-child", prompt: "Read one file", model_slot: "read-review",
      });
      expect(accepted.details.queued).toBe(true);
      const roster = await setup.teams.readConfig("session-test-session");
      expect(roster.members.some(member => member.name === "queued-child")).toBe(false);

      await vi.advanceTimersByTimeAsync(660_000);

      expect(childSnapshot().queued).toBe(1);
      expect((await setup.teams.readConfig("session-test-session")).members.some(member => member.name === "writer")).toBe(true);
      expect(setup.pi.sendMessage.mock.calls.filter(([message]: any[]) => message.customType === "pi-extended-teams-idle")).toEqual([]);
    } finally { setup.restoreEnv(); }
  });

  it("sends visible idle warnings and automatic-stop results without lead polling", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    try {
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          runId: member.lifecycleRunId, name: member.name, teamName, startedAt: Date.now(), tokensUsed: 0,
          status: "thinking", recentEvents: [], lastActivityAt: Date.now(), acceptingMessages: true,
        });
      });
      const ctx = makeCtx(setup.root);
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "idle-reader", prompt: "Inspect the idle watchdog", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(setup.pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        customType: "pi-extended-teams-idle", display: true, content: expect.stringContaining("idle-reader"),
      }), { triggerTurn: true, deliverAs: "followUp" });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(setup.pi.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        customType: "pi-extended-teams-idle", display: true, content: expect.stringContaining("automatically stopped"),
      }), { triggerTurn: true, deliverAs: "followUp" });
      expect((await setup.teams.readConfig("session-test-session")).members.some(member => member.name === "idle-reader")).toBe(false);
    } finally { setup.restoreEnv(); }
  });

  it("delivers queued helper startup failures directly and retains them when the requester closes", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    try {
      writeFavoriteLevels(setup.root);
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now(),
          tokensUsed: 0,
          status: "working",
          recentEvents: [],
          lastActivityAt: Date.now(),
          acceptingMessages: true,
          messageDeliveryClosed: false,
          session: { isStreaming: true },
        });
      });
      setup.readAgentMock.sendMessageToRunningReadAgent.mockResolvedValue(true);
      const ctx = makeCtx(setup.root, "queued-helper-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "writer",
        prompt: "Own the parent task",
        cwd: setup.root,
        model_slot: "write-critical",
      }, new AbortController().signal, undefined, ctx);

      const queue = await import("../src/utils/read-helper-queue.js");
      const messaging = await import("../src/utils/messaging.js");
      const targetTeamName = "session-queued-helper-session";
      await queue.enqueueReadHelperRequest(targetTeamName, {
        requester: "writer",
        name: "helper-start-failure",
        prompt: "Inspect one source",
        cwd: setup.root,
        modelSlot: "missing-reading-slot" as any,
      });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(setup.readAgentMock.sendMessageToRunningReadAgent).toHaveBeenCalledWith(
        expect.objectContaining({ name: "writer" }),
        expect.stringContaining("could not start for writer"), false
      );
      expect(await messaging.readInbox(targetTeamName, "writer", false, false)).toEqual([]);
      let leadInbox = await messaging.readInbox(targetTeamName, "team-lead", false, false);
      expect(leadInbox).toHaveLength(1);
      expect(leadInbox[0]).toMatchObject({
        metadata: { finalReport: true, helperCompletion: true, outcome: "failed", requestedBy: "writer" },
      });
      expect(leadInbox[0].text).toContain("Failure sent to writer");
      expect(setup.pi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("A teammate finished and sent its final report") }),
        { triggerTurn: true, deliverAs: "followUp" }
      );

      await messaging.readInbox(targetTeamName, "team-lead", true, true);
      await setup.teams.updateMember(targetTeamName, "writer", { isActive: false });
      setup.readAgentMock.sendMessageToRunningReadAgent.mockRejectedValueOnce(new Error("agent is finishing"));
      await queue.enqueueReadHelperRequest(targetTeamName, {
        requester: "writer",
        name: "helper-after-stop",
        prompt: "Inspect another source",
        cwd: setup.root,
        modelSlot: "missing-reading-slot" as any,
      });
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await messaging.readInbox(targetTeamName, "writer", false, false)).toEqual([]);
      leadInbox = await messaging.readInbox(targetTeamName, "team-lead", false, false);
      expect(leadInbox).toHaveLength(2);
      expect(leadInbox[1].text).toContain("writer is no longer running; the failure is retained here");
    } finally {
      setup.restoreEnv();
    }
  });

  it("observes queued-helper launch rejection without unhandled rejection or observer cleanup", async () => {
    const setup = await setupExtension();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const ctx = makeCtx(setup.root, "helper-observer-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "writer",
        prompt: "own the task",
        cwd: setup.root,
        model_slot: "write-critical",
      }, new AbortController().signal, undefined, ctx);
      const helperDispose = vi.fn();
      let persistedHelperState: any;
      let helperRunningMap: Map<string, any>;
      setup.readAgentMock.runReadAgentInProcess.mockImplementationOnce((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        helperRunningMap = options.runningReadAgents;
        persistedHelperState = {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now(),
          tokensUsed: 0,
          status: "finishing",
          recentEvents: [],
          lastActivityAt: Date.now(),
          teardownState: "persistence_failed",
          session: { dispose: helperDispose, getSessionStats: () => ({ tokens: { total: 0 } }) },
        };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), persistedHelperState);
        return Promise.reject(new Error("terminal helper rejection"));
      });

      const queue = await import("../src/utils/read-helper-queue.js");
      await queue.enqueueReadHelperRequest("session-helper-observer-session", {
        requester: "writer",
        name: "helper",
        prompt: "inspect one source",
        cwd: setup.root,
        modelSlot: "reading-fast",
      });
      await vi.advanceTimersByTimeAsync(5_000);
      await Promise.resolve();

      expect(unhandled).not.toHaveBeenCalled();
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledTimes(2);
      const config = await setup.teams.readConfig("session-helper-observer-session");
      expect(config.members.map((member: any) => member.name)).toEqual(["team-lead", "writer", "helper"]);
      expect(persistedHelperState.teardownState).toBe("persistence_failed");
      expect(helperRunningMap!.get("session-helper-observer-session:helper")).toBe(persistedHelperState);
      expect(helperDispose).not.toHaveBeenCalled();
      expect(setup.terminal.kill).not.toHaveBeenCalled();
      const messaging = await import("../src/utils/messaging.js");
      expect(await messaging.readInbox("session-helper-observer-session", "team-lead", false, false)).toEqual([]);
    } finally {
      process.off("unhandledRejection", unhandled);
      setup.restoreEnv();
    }
  });

  it("observes prompt-build launch rejection without unhandled rejection or observer cleanup", async () => {
    const setup = await setupExtension();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const ctx = makeCtx(setup.root, "prompt-observer-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      const promptDispose = vi.fn();
      let persistedPromptState: any;
      let promptRunningMap: Map<string, any>;
      setup.readAgentMock.runReadAgentInProcess.mockImplementationOnce((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        promptRunningMap = options.runningReadAgents;
        persistedPromptState = {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now(),
          tokensUsed: 0,
          status: "finishing",
          recentEvents: [],
          lastActivityAt: Date.now(),
          teardownState: "persistence_failed",
          session: { dispose: promptDispose, getSessionStats: () => ({ tokens: { total: 0 } }) },
        };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), persistedPromptState);
        return Promise.reject(new Error("terminal prompt rejection"));
      });

      const handler = setup.extensionEventHandlers.get("pi-prompt:prompt-build:start")?.[0];
      expect(handler).toBeTypeOf("function");
      await handler!({
        teamName: "prompt-observer",
        prompts: ["build one branch"],
        cwd: setup.root,
        model_slot: "read-review",
      });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();

      expect(unhandled).not.toHaveBeenCalled();
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledOnce();
      const config = await setup.teams.readConfig("prompt-observer");
      expect(config.members.map((member: any) => member.name)).toEqual(["team-lead", "prompt-branch-1"]);
      expect(persistedPromptState.teardownState).toBe("persistence_failed");
      expect(promptRunningMap!.get("prompt-observer:prompt-branch-1")).toBe(persistedPromptState);
      expect(promptDispose).not.toHaveBeenCalled();
      expect(setup.terminal.kill).not.toHaveBeenCalled();
      expect(setup.pi.events.emit.mock.calls.some(([name]: [string]) => name === "pi-prompt:prompt-build:error")).toBe(false);
    } finally {
      process.off("unhandledRejection", unhandled);
      setup.restoreEnv();
    }
  });

  it.each(["create", "reuse", "spawn"].flatMap(operation => [true, false].map(privateJob => ({ operation, privateJob }))))(
    "preserves public agent status and footer during team $operation (private: $privateJob)", async ({ operation, privateJob }) => {
    const setup = await setupExtension();
    try {
      let completePrivateJob: (() => Promise<unknown>) | undefined;
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          runId: member.lifecycleRunId, name: member.name, teamName, role: member.role,
          startedAt: Date.now(), lastActivityAt: Date.now(), status: "working",
          tokensUsed: 0, recentEvents: [], latestProgress: "Reviewing the package",
          session: { dispose: vi.fn(), getSessionStats: () => ({ tokens: { total: 0 } }) },
        });
        if (teamName.startsWith("prompt-build-")) {
          completePrivateJob = () => options.shutdownTeammate(teamName, member);
        }
      });
      const ctx = makeCtx(setup.root, "private-team-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      const signal = new AbortController().signal;
      await setup.tools.get("spawn_agent")!.execute("public", {
        name: "coordinator", prompt: "Review the package", model_slot: "write-critical",
      }, signal, undefined, ctx);
      await vi.advanceTimersByTimeAsync(100);
      const widgetCall = ctx.ui.setWidget.mock.calls.find((call: any[]) =>
        call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      const widget = widgetCall![1]({ requestRender: vi.fn() });
      expect(widget.render(160).join("\n")).toContain("(coordinator)");

      const otherTeam = privateJob ? "prompt-build-pi-retitle-private-team-session" : "other-public-team";
      if (operation !== "create") {
        setup.teams.createTeam(otherTeam, "local-session", "lead-agent", "Background job", "provider/model");
      }
      const handler = setup.extensionEventHandlers.get("pi-extended-teams:orchestration-request")![0];
      await handler({
        requestId: "title-request", ctx,
        type: operation === "spawn" ? "spawn_teammate_once" : "ensure_team",
        params: {
          team_name: otherTeam, default_model_slot: "read-review",
          name: "title-agent", prompt: "Generate a title", model_slot: "read-review",
        },
      });
      expect(setup.pi.events.emit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response",
        expect.objectContaining({ requestId: "title-request", ok: privateJob }));
      if (!privateJob) {
        expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledOnce();
        expect(setup.teams.teamExists(otherTeam)).toBe(operation !== "create");
      }
      await vi.advanceTimersByTimeAsync(1_100);

      expect.soft(widget.render(160).join("\n")).toContain("(coordinator)");
      const status = setup.tools.get("get_agent_status")!;
      const snapshot = await status.execute("all", {}, signal, undefined, ctx);
      expect.soft(snapshot.details).toMatchObject({
        teamName: "session-private-team-session",
        statuses: [{ name: "coordinator", phase: "working", role: "write" }],
      });
      await expect(status.execute("named", { agent_name: "coordinator" }, signal, undefined, ctx))
        .resolves.toMatchObject({ details: { statuses: [{ name: "coordinator", phase: "working" }] } });
      const sessionFiles = await import("./internal/session-files.js");
      expect(sessionFiles.findLeadTeamForSession("private-team-session")).toBe("session-private-team-session");
      const paths = await import("../src/utils/paths.js");
      if (privateJob) expect(JSON.parse(fs.readFileSync(paths.leadSessionPath(otherTeam), "utf8")))
        .toMatchObject({ pid: process.pid, sessionId: "private-team-session" });
      if (completePrivateJob) {
        await expect(completePrivateJob()).resolves.toMatchObject({ finalized: true, removedMember: true });
        await vi.advanceTimersByTimeAsync(1_100);
        expect(widget.render(160).join("\n")).toContain("(coordinator)");
        await expect(status.execute("after-title", {}, signal, undefined, ctx)).resolves.toMatchObject({
          details: { teamName: "session-private-team-session", statuses: [{ name: "coordinator", phase: "working" }] },
        });
      }
    } finally {
      setup.restoreEnv();
    }
  });

  it("rejects public spawn re-entry until an adopted team's roster has settled", async () => {
    const setup = await setupExtension();
    try {
      const ctx = makeCtx(setup.root, "reentry-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      const handler = setup.extensionEventHandlers.get("pi-extended-teams:orchestration-request")![0];
      await handler({ requestId: "ensure", type: "ensure_team", ctx,
        params: { team_name: "adopted-team", default_model_slot: "read-review" } });
      await handler({ requestId: "spawn", type: "spawn_teammate_once", ctx,
        params: { team_name: "adopted-team", name: "coordinator", prompt: "Work", model_slot: "read-review" } });
      const spawn = () => setup.tools.get("spawn_agent")!.execute("public", {
        name: "new-reader", prompt: "New work", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      await expect(spawn()).rejects.toThrow("unfinished agents");
      expect(setup.teams.teamExists("session-reentry-session")).toBe(false);
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledOnce();
      const snapshot = await setup.tools.get("get_agent_status")!.execute("status", { agent_name: "coordinator" }, new AbortController().signal, undefined, ctx);
      expect(snapshot.details.teamName).toBe("adopted-team");

      const member = (await setup.teams.readConfig("adopted-team")).members.find((entry: any) => entry.name === "coordinator")!;
      await setup.teams.removeMemberMatchingRun("adopted-team", member.name, member.lifecycleRunId!);
      await expect(spawn()).resolves.toMatchObject({ details: { session: "session-reentry-session" } });
      const sessionFiles = await import("./internal/session-files.js");
      expect(sessionFiles.findLeadTeamForSession("reentry-session")).toBe("session-reentry-session");
    } finally {
      setup.restoreEnv();
    }
  });

  it("rejects a competing team during an in-flight public admission", async () => {
    const setup = await setupExtension();
    try {
      const ctx = makeCtx(setup.root, "concurrent-scope-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      setup.teams.createTeam("other-team", "local-session", "lead", "", "provider/model");
      let release!: () => void;
      let entered!: () => void;
      const preflightEntered = new Promise<void>(resolve => { entered = resolve; });
      ctx.modelRegistry.getAvailable.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve([{ provider: "provider", id: "model" }]);
        entered();
      }));
      const first = setup.tools.get("spawn_agent")!.execute("first", {
        name: "coordinator", prompt: "Work", model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      await preflightEntered;
      const handler = setup.extensionEventHandlers.get("pi-extended-teams:orchestration-request")![0];
      const second = handler({ requestId: "second", type: "spawn_teammate_once", ctx,
        params: { team_name: "other-team", name: "hidden-worker", prompt: "Work", model_slot: "read-review" } });
      release();
      await Promise.all([first, second]);
      expect(setup.pi.events.emit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response",
        expect.objectContaining({ requestId: "second", ok: false }));
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledOnce();
    } finally {
      setup.restoreEnv();
    }
  });

  it.each([
    { modelSlot: "read-review", label: "mid", external: false },
    { modelSlot: "read-review", label: "mid", external: true },
    { modelSlot: "write-critical", label: "max, can edit", external: true },
  ])("updates $modelSlot context usage without remounting (external: $external)", async ({ modelSlot, label, external }) => {
    const setup = await setupExtension();
    try {
      let billedTokenCount = 0;
      let contextTokenCount = 597;
      let contextPercent = 0.3;
      let runningState: any;
      const abortAgent = vi.fn(async () => {});
      const disposeAgent = vi.fn();
      const heartbeatWork = vi.fn();
      (setup.readAgentMock.shutdownReadAgentSession as any).mockImplementation(async (session: any) => { await session?.abort?.(); });
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        runningState = {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now() - 1000,
          tokensUsed: 12,
          status: "thinking",
          recentEvents: ["assistant: secret agent thought"],
          lastActivityAt: Date.now(),
          role: member.role,
          model: member.model,
          thinking: member.thinking,
          modelSlot: member.modelSlot,
          latestAssistantSnippet: "secret agent thought",
          externalControl: external ? {} : undefined,
          latestProgress: "Reviewing focused test coverage",
          progressUpdatedAt: Date.now(),
          heartbeatTimer: setInterval(heartbeatWork, 5_000),
          session: {
            abort: abortAgent,
            dispose: disposeAgent,
            getSessionStats: () => ({
              tokens: { total: billedTokenCount },
              contextUsage: { tokens: contextTokenCount, contextWindow: 200_000, percent: contextPercent },
            }),
          },
        };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), runningState);
      });
      const ctx = makeCtx(setup.root, "status-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      const abort = new AbortController().signal;

      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Think about this",
        cwd: setup.root,
        model_slot: modelSlot,
      }, abort, undefined, ctx);
      await vi.advanceTimersByTimeAsync(100);

      const widgetCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      expect(widgetCall?.[2]).toEqual({ placement: "belowEditor" });
      const requestRender = vi.fn();
      const widget = widgetCall![1]({ requestRender });
      const initialRendered = widget.render(160).join("\n");
      expect(initialRendered).toContain("agent activity");
      if (external) {
        expect(initialRendered.split("\n")[1].trimEnd()).toBe(`└─ (reader) · ${label} · external agent running · 1s`);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(widget.render(160).join("\n")).toContain(`(reader) · ${label} · external agent running · 2s`);
      } else {
        expect(initialRendered).toMatch(/\(reader\) model\/high · mid · 1s · 0 tok \(0%\) · Reviewing focused test coverage\.{1,3}/);
      }
      expect(initialRendered).not.toContain("597 tok");
      expect(initialRendered).not.toContain("secret agent thought");
      expect(initialRendered).not.toContain("reader read thinking");
      expect(ctx.ui.setStatus).toHaveBeenCalledWith("01-pi-extended-teams-read", undefined);

      const firstWidgetCallIndex = ctx.ui.setWidget.mock.calls.indexOf(widgetCall!);
      billedTokenCount = 2_300_000;
      contextTokenCount = 80_000;
      contextPercent = 40;
      delete runningState.externalControl;
      runningState.latestProgress = "Writing the final report";
      runningState.progressUpdatedAt = Date.now();
      await vi.advanceTimersByTimeAsync(1_000);

      let updatedRendered = widget.render(160).join("\n");
      expect(updatedRendered).toContain(external ? "Writing the final report" : "Reviewing focused test coverage");
      if (!external) expect(updatedRendered).not.toContain("Writing the final report");
      await vi.advanceTimersByTimeAsync(1_000);
      updatedRendered = widget.render(160).join("\n");
      const elapsed = external ? "4s" : "3s";
      expect(updatedRendered).toContain(`(reader) model/${runningState.thinking} · ${label} · ${elapsed} · 80k tok (40%) · Writing the final report`);
      expect(updatedRendered).not.toContain("2.3M tok");
      expect(requestRender).toHaveBeenCalled();
      expect(ctx.ui.setWidget.mock.calls.filter((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function")).toHaveLength(1);
      expect(ctx.ui.setWidget.mock.calls.slice(firstWidgetCallIndex + 1).some((call: any[]) => call[0] === "01-pi-extended-teams-readers" && call[1] === undefined)).toBe(false);

      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
      expect(ctx.ui.setWidget).toHaveBeenCalledWith("01-pi-extended-teams-readers", undefined);
      expect(abortAgent).toHaveBeenCalledOnce();
      expect(disposeAgent).toHaveBeenCalledOnce();
      const callCountAfterShutdown = ctx.ui.setWidget.mock.calls.length;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(ctx.ui.setWidget).toHaveBeenCalledTimes(callCountAfterShutdown);
      expect(heartbeatWork).not.toHaveBeenCalled();
    } finally {
      setup.restoreEnv();
    }
  });

  it("adds active depth-1 read helper counts to writer rows without changing global counts", async () => {
    const setup = await setupExtension();
    try {
      const runtime = await import("../src/utils/runtime.js");
      let writerState: any;
      let activeHelperState: any;
      let runningAgents!: Map<string, any>;
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        runningAgents = options.runningReadAgents;
        const state = {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now() - 1_000,
          tokensUsed: 25,
          status: "working",
          recentEvents: [],
          lastActivityAt: Date.now(),
          role: member.role,
          model: member.model,
          thinking: member.thinking,
          modelSlot: member.modelSlot,
          latestProgress: "Implementing parent work",
          session: { getSessionStats: () => ({
            tokens: { total: 25 },
            contextUsage: { tokens: 25, contextWindow: 200_000, percent: 0.0125 },
          }) },
        };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), state);
        if (member.name === "writer") writerState = state;
      });

      const ctx = makeCtx(setup.root, "nested-helper-activity-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "writer",
        prompt: "Implement a bounded feature",
        cwd: setup.root,
        model_slot: "write-critical",
        allow_nested_read_agents: true,
      }, new AbortController().signal, undefined, ctx);

      const teamName = "session-nested-helper-activity-session";
      const writer = (await setup.teams.readConfig(teamName)).members.find((member: any) => member.name === "writer")!;
      const helperBase = {
        agentType: "teammate",
        role: "read" as const,
        model: "provider/model",
        thinking: "high" as const,
        modelSlot: "read-review",
        joinedAt: Date.now() - 500,
        tmuxPaneId: "",
        cwd: setup.root,
        subscriptions: [],
        delegationDepth: 1,
        allowNestedReadAgents: false,
        parentAgentName: "writer",
        parentLifecycleRunId: writer.lifecycleRunId,
        requestedBy: "writer",
        helperKind: "read_helper" as const,
      };
      const activeHelper: any = { ...helperBase, agentId: "active-helper@team", name: "active-helper" };
      const runtimeHelper: any = { ...helperBase, agentId: "runtime-helper@team", name: "runtime-helper" };
      const completedHelper: any = { ...helperBase, agentId: "completed-helper@team", name: "completed-helper", isActive: false };
      await setup.teams.addMember(teamName, activeHelper);
      await setup.teams.addMember(teamName, runtimeHelper);
      await setup.teams.addMember(teamName, completedHelper);

      activeHelperState = {
        runId: activeHelper.lifecycleRunId,
        name: activeHelper.name,
        teamName,
        startedAt: Date.now() - 500,
        tokensUsed: 5,
        status: "working",
        recentEvents: [],
        lastActivityAt: Date.now(),
        role: "read",
        model: activeHelper.model,
        thinking: activeHelper.thinking,
        modelSlot: activeHelper.modelSlot,
        session: { getSessionStats: () => ({
          tokens: { total: 5 },
          contextUsage: { tokens: 5, contextWindow: 200_000, percent: 0.0025 },
        }) },
      };
      runningAgents.set(`${teamName}:${activeHelper.name}`, activeHelperState);
      await runtime.writeRuntimeStatus(teamName, runtimeHelper.name, runtimeHelper.lifecycleRunId!, {
        ready: true,
        startedAt: Date.now() - 500,
        lastHeartbeatAt: Date.now(),
        currentAction: "working",
        tokensUsed: 7,
        contextUsage: { tokens: 7, contextWindow: 200_000, percent: 0.0035 },
      });

      await vi.advanceTimersByTimeAsync(1_200);
      const widgetCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      const widget = widgetCall![1]({ requestRender: vi.fn() });
      const activeRendered = widget.render(180).join("\n");
      expect(activeRendered).toContain("3 active · 2 read · 1 write");
      expect(activeRendered).toMatch(/\(writer\) model\/xhigh · \+2 · max, can edit · .* · 25 tok \(0%\) · Implementing parent work\.{1,3}/);
      expect(activeRendered).not.toContain("completed-helper");

      // Failed helpers remain in their live runner/runtime records until async
      // teardown, but must stop contributing to the parent's helper suffix.
      activeHelperState.lastError = { message: "local helper failed", timestamp: Date.now() };
      await runtime.writeRuntimeStatus(teamName, runtimeHelper.name, runtimeHelper.lifecycleRunId!, {
        lastHeartbeatAt: Date.now(),
        lastError: { message: "runtime helper failed", timestamp: Date.now() },
      });
      await vi.advanceTimersByTimeAsync(1_200);
      const failedRendered = widget.render(180).join("\n");
      expect(failedRendered).toContain("3 active · 2 read · 1 write");
      expect(failedRendered).not.toContain("(writer) model/xhigh · +");

      activeHelperState.teardownState = "finalized";
      await runtime.writeRuntimeStatus(teamName, runtimeHelper.name, runtimeHelper.lifecycleRunId!, {
        lastHeartbeatAt: Date.now() - runtime.HEARTBEAT_STALE_MS - 1,
      });
      writerState.latestProgress = undefined;
      await vi.advanceTimersByTimeAsync(1_200);

      const unsettledRendered = widget.render(180).join("\n");
      expect(unsettledRendered).toContain("2 active · 1 read · 1 write");
      expect(unsettledRendered).toContain("(runtime-helper) stalled · heartbeat stale");
      expect(unsettledRendered).not.toContain("(writer) +");
      expect(unsettledRendered).not.toContain("active-helper");
    } finally {
      setup.restoreEnv();
    }
  });

  it("removes a failed helper suffix while its completion notice is pending", async () => {
    const setup = await setupExtension();
    try {
      let writerState: any;
      let runningAgents!: Map<string, any>;
      let readAgentOptions: any;
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        runningAgents = options.runningReadAgents;
        readAgentOptions = options;
        writerState = {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now() - 1_000,
          tokensUsed: 25,
          status: "working",
          recentEvents: [],
          lastActivityAt: Date.now(),
          role: member.role,
          model: member.model,
          thinking: member.thinking,
          modelSlot: member.modelSlot,
          latestProgress: "Implementing parent work",
          session: { getSessionStats: () => ({ tokens: { total: 25 } }) },
        };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), writerState);
      });

      const ctx = makeCtx(setup.root, "real-helper-failure-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "writer",
        prompt: "Implement a bounded feature",
        cwd: setup.root,
        model_slot: "write-critical",
        allow_nested_read_agents: true,
      }, new AbortController().signal, undefined, ctx);

      const teamName = "session-real-helper-failure-session";
      const writer = (await setup.teams.readConfig(teamName)).members.find((member: any) => member.name === "writer")!;
      const helper: any = {
        agentId: `failing-helper@${teamName}`,
        name: "failing-helper",
        agentType: "teammate",
        role: "read",
        model: "provider/model",
        thinking: "high",
        modelSlot: "read-review",
        joinedAt: Date.now(),
        tmuxPaneId: "",
        cwd: setup.root,
        subscriptions: [],
        delegationDepth: 1,
        allowNestedReadAgents: false,
        parentAgentName: "writer",
        parentLifecycleRunId: writer.lifecycleRunId,
        requestedBy: "writer",
        helperKind: "read_helper",
      };
      await setup.teams.addMember(teamName, helper);

      let markPromptStarted!: () => void;
      const promptStarted = new Promise<void>((resolve) => { markPromptStarted = resolve; });
      let rejectPrompt!: (error: Error) => void;
      const promptGate = new Promise<void>((_resolve, reject) => { rejectPrompt = reject; });
      const session = {
        messages: [],
        getSessionStats: vi.fn(() => ({ tokens: { total: 5 }, cost: 0 })),
        subscribe: vi.fn(),
        prompt: vi.fn(() => {
          markPromptStarted();
          return promptGate;
        }),
        bindExtensions: vi.fn(async () => {}),
        sendUserMessage: vi.fn(async () => {}),
        isStreaming: true,
        hasExtensionHandlers: vi.fn(() => false),
        extensionRunner: { emit: vi.fn(async () => {}) },
        clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
        abort: vi.fn(async () => {}),
        dispose: vi.fn(),
      };
      vi.doMock("./internal/pi-runtime-api.js", () => ({
        loadPiRuntimeApi: async () => ({
          createAgentSession: vi.fn(async () => ({ session })),
          createEventBus: vi.fn(() => ({ on: vi.fn(() => vi.fn()), emit: vi.fn() })),
          DefaultResourceLoader: class {
            async reload() {}
            getExtensions() { return { extensions: [], errors: [], runtime: {} }; }
          },
          getAgentDir: () => "/mock-agent-dir",
          SettingsManager: {
            create: vi.fn(() => ({
              getGlobalSettings: () => ({}),
              getProjectSettings: () => ({}),
            })),
          },
          SessionManager: {
            create: vi.fn(() => ({
              getSessionFile: vi.fn(() => undefined),
              getSessionId: vi.fn(() => "failing-helper-session"),
            })),
          },
        }),
      }));
      const actualReadAgent = await vi.importActual<typeof import("./agents/read-agent.js")>("./agents/read-agent.js");
      let markFailureDeliveryStarted!: () => void;
      const failureDeliveryStarted = new Promise<void>((resolve) => { markFailureDeliveryStarted = resolve; });
      let releaseFailureDelivery!: () => void;
      const failureDeliveryGate = new Promise<void>((resolve) => { releaseFailureDelivery = resolve; });
      const helperOptions = {
        ...readAgentOptions,
        deliverMessageToActiveAgent: vi.fn(async () => true),
        renderLeadInboxStatus: vi.fn(async () => {}),
        notifyLeadOfInboxReports: vi.fn(async () => {
          markFailureDeliveryStarted();
          await failureDeliveryGate;
        }),
        createResourcePlan: vi.fn(async () => ({
          selectionMode: "default" as const,
          extensionPaths: [],
          extensions: [],
          diagnostics: [],
          skills: "all" as const,
          trust: { cwd: setup.root, projectTrusted: true },
        })),
      };

      const run = actualReadAgent.runReadAgentInProcess(teamName, helper, "fail after starting", ctx, helperOptions);
      await promptStarted;
      await vi.advanceTimersByTimeAsync(1_200);
      const widgetCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      const widget = widgetCall![1]({ requestRender: vi.fn() });
      expect(widget.render(180).join("\n")).toMatch(/\(writer\) model\/xhigh · \+1 · max, can edit/);

      rejectPrompt(new Error("provider rejected prompt"));
      await failureDeliveryStarted;
      await vi.advanceTimersByTimeAsync(1_200);
      const liveFailureState = runningAgents.get(`${teamName}:failing-helper`);
      expect(liveFailureState?.lastError).toMatchObject({ message: "provider rejected prompt" });
      expect(runningAgents.get(`${teamName}:failing-helper`)).toBe(liveFailureState);
      const failedRendered = widget.render(180).join("\n");
      expect(failedRendered).toContain("1 active · 1 write");
      expect(failedRendered).toContain("failing-helper read stopping");
      expect(failedRendered).not.toMatch(/\(writer\) model\/xhigh · \+/);

      releaseFailureDelivery();
      await run;
      expect(runningAgents.has(`${teamName}:failing-helper`)).toBe(false);
      expect(writerState.latestProgress).toBe("Implementing parent work");
    } finally {
      setup.restoreEnv();
    }
  });

  it("closes admission before awaiting an existing runner's shutdown", async () => {
    const setup = await setupExtension();
    let releaseAdmission!: () => void;
    let releaseTeardown!: () => void;
    const admissionGate = new Promise<void>(resolve => { releaseAdmission = resolve; });
    const teardownGate = new Promise<void>(resolve => { releaseTeardown = resolve; });
    const abort = vi.fn(() => teardownGate);
    let closing: Promise<unknown> | undefined;
    try {
      const ctx = makeCtx(setup.root, "shutdown-admission-order");
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName, member, _prompt, _ctx, options) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          name: member.name, teamName, runId: member.lifecycleRunId, role: member.role,
          startedAt: Date.now(), lastActivityAt: Date.now(), status: "working", recentEvents: [], tokensUsed: 0,
          acceptingMessages: true, messageDeliveryClosed: false,
          session: { abort, dispose: vi.fn(), clearQueue: () => ({ steering: [], followUp: [] }),
            getSessionStats: () => ({ tokens: { total: 0 } }) },
        });
      });
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      const spawn = (name: string) => setup.tools.get("spawn_agent")!.execute(name, {
        name, prompt: "Investigate", cwd: setup.root, model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      await spawn("existing");
      ctx.modelRegistry.getAvailable.mockClear().mockImplementation(async () => {
        await admissionGate;
        return [{ provider: "provider", id: "model" }];
      });
      const admission = spawn("starting");
      const outcome = admission.then(() => "launched", error => String(error));
      await vi.waitFor(() => expect(ctx.modelRegistry.getAvailable).toHaveBeenCalled());
      closing = Promise.all((setup.eventHandlers.get("session_shutdown") ?? [])
        .map(handler => handler({ reason: "quit" }, ctx)));
      void closing.catch(() => {});
      await vi.waitFor(() => expect(abort).toHaveBeenCalledOnce());
      releaseAdmission();
      expect(await outcome).toContain("admission cancelled");
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledOnce();
      releaseTeardown();
      await closing;
    } finally {
      releaseAdmission();
      releaseTeardown();
      await closing?.catch(() => {});
      setup.restoreEnv();
    }
  });

  it.each(["reload", "quit"])("settles an ordinary admission correctly during %s before its runner exists", async reason => {
    const setup = await setupExtension();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const ctx = makeCtx(setup.root, "admission-reload");
      ctx.modelRegistry.getAvailable.mockImplementation(async () => {
        await gate;
        return [{ provider: "provider", id: "model" }];
      });
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      const admission = setup.tools.get("spawn_agent")!.execute("admit", {
        name: "starting-reader", prompt: "Investigate", cwd: setup.root, model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      await vi.waitFor(() => expect(ctx.modelRegistry.getAvailable).toHaveBeenCalled());
      expect(setup.readAgentMock.runReadAgentInProcess).not.toHaveBeenCalled();
      if (reason === "quit") {
        let closed = false;
        const closing = Promise.all((setup.eventHandlers.get("session_shutdown") ?? [])
          .map(handler => handler({ reason }, ctx))).then(() => { closed = true; });
        await vi.advanceTimersByTimeAsync(0);
        expect(closed).toBe(false);
        release();
        await expect(admission).rejects.toThrow("admission cancelled");
        await closing;
        expect(setup.readAgentMock.runReadAgentInProcess).not.toHaveBeenCalled();
        return;
      }
      const reloaded = await setup.reloadFresh(ctx, () => {}, async () => {});
      release();
      await expect(admission).resolves.toMatchObject({ details: { name: "starting-reader" } });
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledOnce();
      expect(reloaded.staleAccesses).toEqual([]);
      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, reloaded.ctx);
    } finally { release(); setup.restoreEnv(); }
  });

  it("inherits lead thinking through fresh spawn adapters before and after reload", async () => {
    const setup = await setupExtension();
    try {
      const ctx = { ...makeCtx(setup.root, "thinking-reload"), thinkingLevel: "high" };
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      const spawn = (name: string, context: any) => setup.tools.get("spawn_agent")!.execute(name, {
        name, prompt: "Investigate", cwd: setup.root, model_slot: "read-review",
      }, new AbortController().signal, undefined, context);
      await spawn("before", ctx);
      expect(setup.readAgentMock.runReadAgentInProcess.mock.calls.at(-1)?.[1].thinking).toBe("high");
      const reloaded = await setup.reloadFresh(ctx, () => {}, async () => {});
      await spawn("after", reloaded.ctx);
      expect(setup.readAgentMock.runReadAgentInProcess.mock.calls.at(-1)?.[1].thinking).toBe("high");
      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, reloaded.ctx);
    } finally { setup.restoreEnv(); }
  });

  it("retains the same running agent across reload and cleans it up on quit", async () => {
    const setup = await setupExtension({}, { withSendMessage: true });
    try {
      const abort = vi.fn(async () => {});
      const dispose = vi.fn();
      let state: any;
      let launchContext: any;
      let callbacks: any;
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        launchContext = _ctx;
        callbacks = options;
        state = {
          runId: member.lifecycleRunId, name: member.name, teamName,
          startedAt: Date.now(), tokensUsed: 0, status: "working", recentEvents: [],
          lastActivityAt: Date.now(), role: member.role, model: member.model,
          thinking: member.thinking, modelSlot: member.modelSlot,
          acceptingMessages: true, messageDeliveryClosed: false,
          inbox: { refresh: vi.fn(async () => {}) },
          session: { abort, dispose, clearQueue: () => ({ steering: [], followUp: [] }),
            getSessionStats: () => ({ tokens: { total: 0 } }) },
        };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), state);
      });
      let valid = true;
      const staleContexts: string[] = [];
      const baseContext = makeCtx(setup.root, "reload-survival-session");
      Object.assign(baseContext.sessionManager, { getEntries: () => setup.costEntries });
      const ctx = new Proxy(baseContext, { get(target, key, receiver) {
        if (!valid) { staleContexts.push(String(key)); throw new Error("Stale root context"); }
        return Reflect.get(target, key, receiver);
      } });
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root, { readAgents: { maxConcurrent: 1, queueOverflow: true } });
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader", prompt: "Keep investigating", cwd: setup.root, model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);

      const queued = await setup.tools.get("spawn_agent")!.execute("queue", {
        name: "waiting-reader", prompt: "Investigate next", cwd: setup.root, model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      expect(queued.details.queued).toBe(true);
      let resourcePlan: Promise<any> | undefined;
      let gapCostRun: any;
      let planned = false;
      const reloaded = await setup.reloadFresh(ctx, () => { valid = false; }, async () => {
        gapCostRun = callbacks.beginCostRun("reload-survival-session", state.teamName, "admitted-during-reload");
        resourcePlan = callbacks.createResourcePlan({ cwd: setup.root, projectTrusted: true }).then((plan: any) => { planned = true; return plan; });
        expect(launchContext.cwd).toBe(setup.root);
        launchContext.ui.notify("Old presentation work");
        callbacks.emitAgentReport(state.teamName, "finished-sibling", Date.now(), 10, "Full report during reload", true);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(planned).toBe(false);
      });
      expect(await resourcePlan).toMatchObject({ skills: "all" });
      gapCostRun.settle({ childSessionId: "gap-child", costUsd: 2 }, "completed");
      expect(setup.pi.appendEntry).toHaveBeenCalledWith("pi-extended-teams-cost-v1", expect.objectContaining({
        lifecycleRunId: "admitted-during-reload", phase: "final", costUsd: 2,
      }));
      expect(reloaded.staleAccesses).toEqual([]);
      expect(staleContexts).toEqual([]);
      expect(setup.pi.sendMessage).toHaveBeenCalledOnce();
      expect(setup.pi.sendMessage.mock.calls[0][0]).toMatchObject({ content: "Full report during reload" });
      expect(abort).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      expect(state.acceptingMessages).toBe(true);
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledOnce();
      const status = await setup.tools.get("get_agent_status")!.execute("status", {}, new AbortController().signal, undefined, reloaded.ctx);
      expect(status.details.statuses).toEqual(expect.arrayContaining([expect.objectContaining({ name: "waiting-reader", phase: "queued" })]));
      setup.readAgentMock.sendMessageToRunningReadAgent.mockResolvedValue(true);
      await setup.tools.get("send_message")!.execute("message", { recipient: "reader", content: "Continue" },
        new AbortController().signal, undefined, reloaded.ctx);
      expect(state.inbox.refresh).toHaveBeenCalledOnce();
      const messaging = await import("../src/utils/messaging.js");
      expect(await messaging.readInbox(state.teamName, "reader", true, false)).toMatchObject([{ text: "Continue", from: "team-lead" }]);

      for (const handler of setup.eventHandlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, reloaded.ctx);
      expect(abort).toHaveBeenCalledOnce();
      expect(dispose).toHaveBeenCalledOnce();
    } finally { setup.restoreEnv(); }
  });

  it("quarantines a parent-shutdown delivery timeout and defers child cleanup", async () => {
    const setup = await setupExtension();
    try {
      let settleDelivery!: () => void;
      const rawDelivery = new Promise<void>((resolve) => { settleDelivery = resolve; });
      const disposeAgent = vi.fn();
      const emitShutdown = vi.fn(async () => {});
      let runningState: any;
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        runningState = {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now(),
          tokensUsed: 0,
          status: "working",
          recentEvents: [],
          lastActivityAt: Date.now(),
          role: member.role,
          model: member.model,
          thinking: member.thinking,
          modelSlot: member.modelSlot,
          acceptingMessages: true,
          messageDeliveryClosed: false,
          messageDeliveryTail: rawDelivery,
          session: {
            hasExtensionHandlers: vi.fn(() => true),
            extensionRunner: { emit: emitShutdown },
            clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
            abort: vi.fn(async () => {}),
            dispose: disposeAgent,
            getSessionStats: () => ({ tokens: { total: 0 } }),
          },
        };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), runningState);
      });
      const ctx = makeCtx(setup.root, "shutdown-timeout-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Inspect this",
        cwd: setup.root,
        model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);

      const shutdown = Promise.all(
        (setup.eventHandlers.get("session_shutdown") ?? []).map(handler => handler({ reason: "quit" }, ctx))
      );
      const shutdownCheck = expect(shutdown).rejects.toThrow("Team cleanup is still fenced");
      await vi.advanceTimersByTimeAsync(0);

      const teamName = "session-shutdown-timeout-session";
      const stoppingMember = (await setup.teams.readConfig(teamName)).members.find((item: any) => item.name === "reader");
      expect(stoppingMember?.isActive).toBe(false);
      const messaging = await import("../src/utils/messaging.js");
      await expect(
        messaging.sendPlainMessageIfRunning(teamName, "team-lead", "reader", "late message", "Late")
      ).rejects.toThrow("lifecycle-quarantined");

      await vi.advanceTimersByTimeAsync(2_500);
      await shutdownCheck;
      expect(runningState.teardownState).toBe("quarantined");
      expect((await setup.teams.readConfig(teamName)).members.map((item: any) => item.name)).toEqual(["team-lead", "reader"]);
      expect(emitShutdown).toHaveBeenCalledOnce();
      expect(emitShutdown).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
      expect(disposeAgent).not.toHaveBeenCalled();

      // A repeated parent shutdown consumes the cached bounded proof and does
      // not wait for or advance the raw teardown timer.
      const repeatedShutdown = Promise.all(
        (setup.eventHandlers.get("session_shutdown") ?? []).map(handler => handler({ reason: "quit" }, ctx))
      );
      await repeatedShutdown;
      expect(emitShutdown).toHaveBeenCalledOnce();
      expect(disposeAgent).not.toHaveBeenCalled();

      settleDelivery();
      await runningState.teardownFinalizationPromise;
      expect((await setup.teams.readConfig(teamName)).members.map((item: any) => item.name)).toEqual(["team-lead"]);
      expect(emitShutdown).toHaveBeenCalledOnce();
      expect(disposeAgent).toHaveBeenCalledOnce();
    } finally {
      setup.restoreEnv();
    }
  });

  it("does not dispose agents when extension shutdown cannot close persisted admission", async () => {
    const setup = await setupExtension();
    try {
      const abortAgent = vi.fn(async () => {});
      const disposeAgent = vi.fn();
      const emitShutdown = vi.fn(async () => {});
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now(),
          tokensUsed: 0,
          status: "working",
          recentEvents: [],
          lastActivityAt: Date.now(),
          acceptingMessages: true,
          messageDeliveryClosed: false,
          session: {
            hasExtensionHandlers: vi.fn(() => true),
            extensionRunner: { emit: emitShutdown },
            clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
            abort: abortAgent,
            dispose: disposeAgent,
            getSessionStats: () => ({ tokens: { total: 0 } }),
          },
        });
      });
      const ctx = makeCtx(setup.root, "shutdown-close-failure-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Inspect this",
        cwd: setup.root,
        model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);

      const paths = await import("../src/utils/paths.js");
      const configPath = paths.configPath("session-shutdown-close-failure-session");
      fs.writeFileSync(configPath, "{ malformed config");
      const shutdown = Promise.all(
        (setup.eventHandlers.get("session_shutdown") ?? []).map(handler => handler({ reason: "quit" }, ctx))
      );
      await expect(shutdown).rejects.toThrow(
        "Could not close 1 agent recipient(s) during extension shutdown"
      );

      expect(fs.readFileSync(configPath, "utf-8")).toBe("{ malformed config");
      expect(emitShutdown).not.toHaveBeenCalled();
      expect(abortAgent).not.toHaveBeenCalled();
      expect(disposeAgent).not.toHaveBeenCalled();
    } finally {
      setup.restoreEnv();
    }
  });

  it("opens a full-window live agent view with down and returns to main with up", async () => {
    const setup = await setupExtension();
    try {
      let followedComponent: any;
      const done = vi.fn();
      const baseEditor = { getText: vi.fn(() => ""), handleInput: vi.fn() };
      const ctx = makeCtx(setup.root, "follow-session");
      ctx.ui.getEditorComponent.mockReturnValue(() => baseEditor);
      ctx.ui.custom.mockImplementation(async (factory: any, options: any) => {
        expect(options).toMatchObject({
          overlay: true,
          overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center", margin: 0 },
        });
        followedComponent = factory({ terminal: { rows: 30 }, requestRender: vi.fn() }, {}, {}, done);
      });
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          runId: member.lifecycleRunId,
          name: member.name,
          teamName,
          startedAt: Date.now() - 2_000,
          tokensUsed: 88,
          status: "working",
          recentEvents: [],
          lastActivityAt: Date.now(),
          role: member.role,
          model: member.model,
          thinking: member.thinking,
          modelSlot: member.modelSlot,
          latestProgress: "Inspecting the codebase",
          session: {
            messages: [{ role: "assistant", content: [{ type: "text", text: "Live agent output" }] }],
            getSessionStats: () => ({ tokens: { total: 88 } }),
          },
        });
      });

      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Inspect this",
        cwd: setup.root,
        model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);

      const editorFactory = ctx.ui.setEditorComponent.mock.calls.at(-1)?.[0];
      const editor = editorFactory({}, {}, {});
      editor.handleInput("\x1b[B");

      expect(ctx.ui.custom).toHaveBeenCalledOnce();
      expect(followedComponent.render(140).join("\n")).toContain("Live agent output");

      followedComponent.handleInput("x");
      await vi.advanceTimersByTimeAsync(1);
      const messaging = await import("../src/utils/messaging.js");
      const leadMessages = await messaging.readInbox("session-follow-session", "team-lead", false, false);
      expect(leadMessages).toContainEqual(expect.objectContaining({
        from: "system",
        summary: "Subagent reader kill incomplete",
        text: "The user tried to kill subagent reader, but teardown ended with status cleanup_failed.",
        read: false,
      }));

      followedComponent.handleInput("\x1b[A");
      expect(done).toHaveBeenCalledOnce();
      followedComponent.dispose();
    } finally {
      setup.restoreEnv();
    }
  });
  it("selects an active tmux writer in live navigation and interrupts it without stopping it", async () => {
    const setup = await setupExtension();
    try {
      const runtime = await import("../src/utils/runtime.js");
      const ctx = makeCtx(setup.root, "follow-writer-session");
      let followedComponent: any;
      ctx.ui.custom.mockImplementation(async (factory: any) => { followedComponent = factory({ terminal: { rows: 30 }, requestRender: vi.fn() }, {}, {}, vi.fn()); });
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), { runId: member.lifecycleRunId, name: member.name, teamName, startedAt: Date.now(), tokensUsed: 0, status: "working", recentEvents: [], lastActivityAt: Date.now(), role: "read" });
      });
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Create the session",
        cwd: setup.root,
        model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx);
      const teamName = "session-follow-writer-session";
      const now = Date.now();
      await setup.teams.addMember(teamName, {
        agentId: "writer@team", name: "writer", agentType: "teammate", role: "write",
        model: "provider/model", thinking: "high", joinedAt: now, tmuxPaneId: "%writer",
        cwd: setup.root, subscriptions: [], isActive: true,
      });
      const writerRunId = (await setup.teams.readConfig(teamName)).members.find((member: any) => member.name === "writer")!.lifecycleRunId!;
      await runtime.writeRuntimeStatus(teamName, "writer", writerRunId, {
        ready: true, startedAt: now, lastHeartbeatAt: now, currentAction: "working", activeToolName: "edit",
      });
      await vi.advanceTimersByTimeAsync(1_200);
      const widgetCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      const card = widgetCall![1]({ requestRender: vi.fn() }).render(160).join("\n");
      expect(card.indexOf("(writer)")).toBeLessThan(card.indexOf("(reader)"));

      const editorFactory = ctx.ui.setEditorComponent.mock.calls.at(-1)?.[0];
      const editor = editorFactory({}, {}, {});
      editor.handleInput("\x1b[B");
      expect(followedComponent.render(120).join("\n")).toContain("(writer)");
      followedComponent.handleInput("\x1b[B");
      const readerView = followedComponent.render(120).join("\n");
      expect(readerView).toContain("(reader)");
      followedComponent.handleInput("\x1b[A");
      const writerView = followedComponent.render(120).join("\n");
      expect(writerView).toContain("(writer)");
      expect(writerView).toContain("Waiting for the agent's first transcript event…");
      followedComponent.handleInput("i");
      await vi.advanceTimersByTimeAsync(0);
      expect(setup.terminal.interrupt).toHaveBeenCalledWith("%writer");
      expect(setup.terminal.kill).not.toHaveBeenCalled();
      expect((await setup.teams.readConfig(teamName)).members.find((member: any) => member.name === "writer")?.isActive).toBe(true);
      followedComponent.dispose();
    } finally {
      setup.restoreEnv();
    }
  });

  it.each(["stopping", "quarantined", "persistence_failed"])("keeps a %s writer after active readers in footer and navigation", async teardownState => {
    const setup = await setupExtension();
    try {
      const ctx = makeCtx(setup.root, "cleanup-order-session");
      let followedComponent: any;
      ctx.ui.custom.mockImplementation(async (factory: any) => {
        followedComponent = factory({ terminal: { rows: 30 }, requestRender: vi.fn() }, {}, {}, vi.fn());
      });
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
          runId: member.lifecycleRunId, name: member.name, teamName, startedAt: Date.now(), tokensUsed: 0,
          status: "working", recentEvents: [], lastActivityAt: Date.now(),
          role: member.name === "z-writer" ? "write" : "read",
          ...(member.name === "z-writer" ? { teardownState } : {}),
        });
      });
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      for (const name of ["z-writer", "a-reader"]) {
        await setup.tools.get("spawn_agent")!.execute("spawn", { name, prompt: "Inspect", model_slot: "read-review" },
          new AbortController().signal, undefined, ctx);
      }
      await vi.advanceTimersByTimeAsync(1_200);
      const widgetCall = [...ctx.ui.setWidget.mock.calls].reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      const card = widgetCall![1]({ requestRender: vi.fn() }).render(160).join("\n");
      expect(card).toContain("z-writer");
      expect(card.indexOf("a-reader")).toBeLessThan(card.indexOf("z-writer"));
      const editor = ctx.ui.setEditorComponent.mock.calls.at(-1)![0]({}, {}, {});
      editor.handleInput("\x1b[B");
      expect(followedComponent.render(120).join("\n")).toContain("(a-reader)");
      followedComponent.handleInput("\x1b[B");
      expect(followedComponent.render(120).join("\n")).toContain("(z-writer)");
      followedComponent.dispose();
    } finally {
      setup.restoreEnv();
    }
  });

  it.each([false, true])("keeps runtime-only reader activity and navigation lifecycle-aligned (replaced: %s)", async (replaced) => {
    const setup = await setupExtension();
    try {
      const runtime = await import("../src/utils/runtime.js");
      const ctx = makeCtx(setup.root, "follow-runtime-reader-session");
      let followedComponent: any;
      ctx.ui.custom.mockImplementation(async (factory: any) => { followedComponent = factory({ terminal: { rows: 30 }, requestRender: vi.fn() }, {}, {}, vi.fn()); });
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        if (member.name !== "in-process-reader") return;
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), { runId: member.lifecycleRunId, name: member.name, teamName, startedAt: Date.now(), tokensUsed: 0, status: "working", recentEvents: [], lastActivityAt: Date.now(), role: "read" });
      });
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      for (const name of ["in-process-reader", "runtime-reader"]) {
        await setup.tools.get("spawn_agent")!.execute("spawn", {
          name,
          prompt: "Inspect this",
          cwd: setup.root,
          model_slot: "read-review",
        }, new AbortController().signal, undefined, ctx);
      }
      const teamName = "session-follow-runtime-reader-session";
      const now = Date.now();
      const runtimeReaderRunId = (await setup.teams.readConfig(teamName)).members.find((member: any) => member.name === "runtime-reader")!.lifecycleRunId!;
      await runtime.writeRuntimeStatus(teamName, "runtime-reader", runtimeReaderRunId, {
        pid: process.pid, ready: true, startedAt: now, lastHeartbeatAt: now, currentAction: "thinking", latestProgress: "Reading CI logs",
      });
      if (replaced) {
        await setup.teams.updateMember(teamName, "runtime-reader", { lifecycleRunId: "replacement-run" });
      }
      await vi.advanceTimersByTimeAsync(1_200);

      const widgetCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      const card = widgetCall![1]({ requestRender: vi.fn() }).render(160).join("\n");
      expect(card).toContain("2 active · 2 read");
      expect(card).toContain("runtime-reader");
      if (replaced) expect(card).toContain("telemetry unavailable");

      const editorFactory = ctx.ui.setEditorComponent.mock.calls.at(-1)?.[0];
      const editor = editorFactory({}, {}, {});
      editor.handleInput("\x1b[B");
      const firstReaderView = followedComponent.render(120).join("\n");
      if (replaced) {
        expect(firstReaderView).toContain("(in-process-reader)");
        expect(firstReaderView).not.toContain("(runtime-reader)");
      } else {
        expect(firstReaderView).toContain("(runtime-reader)");
        expect(firstReaderView).toContain("Reading CI logs");
      }
      followedComponent.handleInput("\x1b[B");
      const secondReaderView = followedComponent.render(120).join("\n");
      expect(secondReaderView).toContain("(in-process-reader)");
      followedComponent.dispose();
    } finally {
      setup.restoreEnv();
    }
  });

  it.each(["stale", "missing"])("keeps a started reader visible with %s runtime telemetry", async (telemetry) => {
    const setup = await setupExtension();
    try {
      const runtime = await import("../src/utils/runtime.js");
      setup.readAgentMock.runReadAgentInProcess.mockImplementation(() => {});
      const ctx = makeCtx(setup.root, "runtime-only-status-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      const abort = new AbortController().signal;

      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reader",
        prompt: "Think about this",
        cwd: setup.root,
        model_slot: "reading-default",
      }, abort, undefined, ctx);

      const now = Date.now();
      const teamName = "session-runtime-only-status-session";
      await setup.teams.updateMember(teamName, "reader", { joinedAt: now - 120_000 });
      const readerRunId = (await setup.teams.readConfig(teamName)).members
        .find((member: any) => member.name === "reader")!.lifecycleRunId!;
      if (telemetry === "stale") await runtime.writeRuntimeStatus(teamName, "reader", readerRunId, {
        pid: process.pid,
        startedAt: now - 120_000,
        lastHeartbeatAt: now - runtime.HEARTBEAT_STALE_MS - 1_000,
        ready: true,
        currentAction: "thinking",
        tokensUsed: 7,
        latestProgress: "Tracing runtime visibility",
        progressUpdatedAt: now - 5_000,
      });
      await vi.advanceTimersByTimeAsync(1_200);

      const latestActivityCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers");
      expect(latestActivityCall?.[1]).toBeTypeOf("function");
      const card = latestActivityCall![1]({ requestRender: vi.fn() }).render(160).join("\n");
      expect(card).toContain("reader");
      expect(card).toContain(telemetry === "stale" ? "stalled" : "unknown");
      expect(card).toContain(telemetry === "stale" ? "heartbeat stale" : "telemetry unavailable");
      const snapshot = await setup.tools.get("get_agent_status")!.execute("status", { agent_name: "reader" }, abort, undefined, ctx);
      expect(snapshot.details.statuses).toMatchObject([{ name: "reader", phase: telemetry === "stale" ? "stalled" : "unknown" }]);
    } finally {
      setup.restoreEnv();
    }
  });

  it.each(["matching", "different", "failed", "corrupt"])("projects an active run with a %s fence", async (kind) => {
    const setup = await setupExtension();
    try {
      const lifecycle = await import("../src/utils/lifecycle-tombstone.js");
      let live: any;
      setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
        live = { name: member.name, teamName, runId: member.lifecycleRunId, role: member.role,
          startedAt: Date.now() - 60_000, tokensUsed: 0, status: "finishing", teardownState: "active",
          persistedRecipientClosed: kind === "matching",
          recentEvents: [], lastActivityAt: Date.now(), latestProgress: "Sending exact report" };
        options.runningReadAgents.set(options.readAgentKey(teamName, member.name), live);
      });
      const ctx = makeCtx(setup.root, "projection-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "reporter", prompt: "inspect", cwd: setup.root, model_slot: "reading-default",
      }, new AbortController().signal, undefined, ctx);
      await lifecycle.withLifecycleTombstoneLock(live.teamName, live.name, async lock => {
        const runId = kind === "different" ? "other-run" : live.runId;
        lock.occupy({ team: live.teamName, agent: live.name, runId, role: "read", reason: "quit", extensionInstanceId: "fixture" });
        lock.updateMatching(runId, { phase: kind === "failed" ? "cleanup_failed" : "persistence_closed" });
      });
      if (kind === "corrupt") {
        const paths = await import("../src/utils/paths.js");
        fs.writeFileSync(paths.lifecycleTombstonePath(live.teamName, live.name), "{");
      }
      await vi.advanceTimersByTimeAsync(1_200);
      const call = ctx.ui.setWidget.mock.calls.filter((call: any[]) => call[0] === "01-pi-extended-teams-readers").at(-1);
      const widget = call![1]({ requestRender: vi.fn() });
      try {
        const card = widget.render(160).join("\n");
        expect(card.match(/reporter/g)).toHaveLength(kind === "matching" ? 1 : 2);
        if (kind === "matching") {
          expect(card).toContain("0 active");
          expect(card).toContain("stopping");
          expect(card).toContain("Finishing cleanup");
          for (let tick = 0; tick < 3; tick++) {
            await vi.advanceTimersByTimeAsync(1_000);
            widget.render(160);
            await vi.advanceTimersByTimeAsync(250);
            const frame = widget.render(160).join("\n");
            expect(frame).toContain("0 active");
            expect(frame).toContain("stopping");
            expect(frame).toContain("Finishing cleanup");
          }
          for (const width of [10, 40, 80]) {
            expect(widget.render(width).every((line: string) => visibleWidth(line) <= width)).toBe(true);
          }
        }
        if (kind !== "matching") expect(card).toContain("Sending exact report");
        if (kind === "failed" || kind === "corrupt") expect(card).toContain("Cleanup blocked");
      } finally {
        widget.dispose();
      }
    } finally { setup.restoreEnv(); }
  });

  it.each(["closing", "persistence_closed", "finalizing", "timed_out", "cleanup_failed"] as const)(
    "renders %s cleanup honestly and clears the widget after matching release", async (phase) => {
    const setup = await setupExtension();
    try {
      const lifecycle = await import("../src/utils/lifecycle-tombstone.js");
      const paths = await import("../src/utils/paths.js");
      const teamName = "session-tombstone-activity-session";
      setup.teams.createTeam(teamName, "tombstone-activity-session", "lead", "", "provider/model");
      fs.writeFileSync(paths.leadSessionPath(teamName), JSON.stringify({
        pid: process.pid,
        sessionId: "tombstone-activity-session",
        startedAt: Date.now(),
      }));
      await lifecycle.withLifecycleTombstoneLock(teamName, "orphan-writer", async lock => {
        lock.occupy({
          team: teamName,
          agent: "orphan-writer",
          runId: "orphan-run",
          role: "write",
          reason: "quit",
          extensionInstanceId: "index-production-test",
        });
        lock.updateMatching("orphan-run", { phase });
      });
      const ctx = makeCtx(setup.root, "tombstone-activity-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      await vi.advanceTimersByTimeAsync(1_200);

      const mountedActivityCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      const widget = mountedActivityCall![1]({ requestRender: vi.fn() });
      const rendered = widget.render(160).join("\n");
      expect(rendered).toContain("orphan-writer");
      const blocked = phase === "timed_out" || phase === "cleanup_failed";
      expect(rendered).toContain(blocked ? "quarantined" : "stopping");
      expect(rendered).toContain(blocked ? "Cleanup blocked" : "Finishing cleanup");
      if (blocked) expect(rendered).toContain("check_teammate");

      await lifecycle.withLifecycleTombstoneLock(teamName, "orphan-writer", async lock => {
        expect(lock.clearMatching("orphan-run")).toBe(true);
      });
      await vi.advanceTimersByTimeAsync(1_200);
      const latestActivityCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers");
      expect(latestActivityCall?.[1]).toBeUndefined();
    } finally {
      setup.restoreEnv();
    }
  });

  it.each(["stopping", "quarantined", "persistence_failed", "finalized"] as const)(
    "keeps %s teardown visible until finalization even without a persisted fence",
    async (teardownState) => {
      const setup = await setupExtension();
      try {
        setup.readAgentMock.runReadAgentInProcess.mockImplementation((teamName: string, member: any, _prompt: string, _ctx: any, options: any) => {
          options.runningReadAgents.set(options.readAgentKey(teamName, member.name), {
            runId: member.lifecycleRunId,
            name: member.name,
            teamName,
            startedAt: Date.now(),
            tokensUsed: 0,
            status: "finishing",
            recentEvents: [],
            lastActivityAt: Date.now(),
            role: member.role,
            teardownState,
          });
        });
        const ctx = makeCtx(setup.root, `teardown-${teardownState}-session`);
        for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
        writeFavoriteLevels(setup.root);
        await setup.tools.get("spawn_agent")!.execute("spawn", {
          name: "reader",
          prompt: "Think about this",
          cwd: setup.root,
          model_slot: "reading-default",
        }, new AbortController().signal, undefined, ctx);
        await vi.advanceTimersByTimeAsync(100);

        const activityCall = ctx.ui.setWidget.mock.calls.filter((call: any[]) => call[0] === "01-pi-extended-teams-readers").at(-1);
        if (teardownState === "finalized") {
          expect(activityCall?.[1]).toBeUndefined();
        } else {
          expect(activityCall?.[1]).toBeTypeOf("function");
          const card = activityCall![1]({ requestRender: vi.fn() }).render(160).join("\n");
          expect(card).toContain("reader");
          expect(card).toContain(teardownState.replace("_", "-"));
          expect(card).toContain(teardownState === "stopping" ? "Finishing cleanup" : "Cleanup blocked");
        }
      } finally {
        setup.restoreEnv();
      }
    }
  );

  it("shows fresh runtime and active legacy panes while omitting inactive live panes", async () => {
    const setup = await setupExtension();
    try {
      const runtime = await import("../src/utils/runtime.js");
      setup.readAgentMock.runReadAgentInProcess.mockImplementation(() => {});
      const ctx = makeCtx(setup.root, "activity-classification-session");
      for (const handler of setup.eventHandlers.get("session_start") ?? []) await handler({}, ctx);
      writeFavoriteLevels(setup.root);
      await setup.tools.get("spawn_agent")!.execute("spawn", {
        name: "fresh-reader",
        prompt: "Think about this",
        cwd: setup.root,
        model_slot: "reading-default",
      }, new AbortController().signal, undefined, ctx);

      const teamName = "session-activity-classification-session";
      const now = Date.now();
      await setup.teams.addMember(teamName, {
        agentId: "legacy-writer@team",
        name: "legacy-writer",
        agentType: "teammate",
        role: "write",
        model: "provider/model",
        thinking: "high",
        modelSlot: "writing-hard",
        joinedAt: now - 60_000,
        tmuxPaneId: "%legacy",
        cwd: setup.root,
        subscriptions: [],
        isActive: true,
      });
      await setup.teams.addMember(teamName, {
        agentId: "runtime-writer@team",
        name: "runtime-writer",
        agentType: "teammate",
        role: "write",
        model: "provider/model",
        thinking: "high",
        modelSlot: "writing-hard",
        joinedAt: now - 60_000,
        tmuxPaneId: "",
        cwd: setup.root,
        subscriptions: [],
        isActive: true,
      });
      await setup.teams.addMember(teamName, {
        agentId: "inactive-writer@team",
        name: "inactive-writer",
        agentType: "teammate",
        role: "write",
        model: "provider/model",
        joinedAt: now - 60_000,
        tmuxPaneId: "%inactive",
        cwd: setup.root,
        subscriptions: [],
        isActive: false,
      });
      const activityConfig = await setup.teams.readConfig(teamName);
      const runIdFor = (name: string) => activityConfig.members.find((member: any) => member.name === name)!.lifecycleRunId!;
      await runtime.writeRuntimeStatus(teamName, "fresh-reader", runIdFor("fresh-reader"), {
        ready: true,
        startedAt: now - 60_000,
        lastHeartbeatAt: now,
        currentAction: "thinking",
        latestProgress: "Fresh runtime work",
      });
      await runtime.writeRuntimeStatus(teamName, "runtime-writer", runIdFor("runtime-writer"), {
        ready: true,
        startedAt: now - 60_000,
        lastHeartbeatAt: now,
        currentAction: "working",
        latestProgress: "Canonical runtime slot",
      });
      await runtime.writeRuntimeStatus(teamName, "legacy-writer", runIdFor("legacy-writer"), {
        ready: true,
        startedAt: now - 60_000,
        lastHeartbeatAt: now - runtime.HEARTBEAT_STALE_MS - 1,
        currentAction: "working",
      });
      await vi.advanceTimersByTimeAsync(1_200);

      const widgetCall = [...ctx.ui.setWidget.mock.calls]
        .reverse()
        .find((call: any[]) => call[0] === "01-pi-extended-teams-readers" && typeof call[1] === "function");
      const widget = widgetCall![1]({ requestRender: vi.fn() });
      const rendered = widget.render(160).join("\n");
      expect(rendered).toContain("3 active · 1 read · 2 write");
      expect(rendered).toContain("fresh-reader");
      expect(rendered).toContain("Fresh runtime work");
      expect(rendered).toContain("runtime-writer");
      expect(rendered).toContain("Canonical runtime slot");
      expect(rendered).toContain("legacy-writer");
      expect(rendered).toContain("high, can edit");
      expect(rendered).not.toContain("writing-hard");
      expect(rendered).not.toContain("inactive-writer");
    } finally {
      setup.restoreEnv();
    }
  });

  it("spawn_swarm_agents starts a batch with default and per-agent levels", async () => {
    const setup = await setupExtension();
    try {
      writeFavoriteLevels(setup.root);
      const ctx = makeCtx(setup.root, "swarm-session");
      const abort = new AbortController().signal;

      const result = await setup.tools.get("spawn_swarm_agents")!.execute("swarm", {
        defaults: { cwd: setup.root, model_slot: "read-review" },
        agents: [
          { name: "one", prompt: "Inspect one" },
          { name: "two", prompt: "Inspect two", model_slot: "read-critical" },
        ],
      }, abort, undefined, ctx);

      expect(result.details.spawned).toHaveLength(2);
      expect(setup.readAgentMock.runReadAgentInProcess).toHaveBeenCalledTimes(2);
      expect(setup.readAgentMock.runReadAgentInProcess.mock.calls[0][1]).toMatchObject({ name: "one", thinking: "high", modelSlot: "read-review" });
      expect(setup.readAgentMock.runReadAgentInProcess.mock.calls[1][1]).toMatchObject({ name: "two", thinking: "xhigh", modelSlot: "read-critical" });
    } finally {
      setup.restoreEnv();
    }
  });
});
