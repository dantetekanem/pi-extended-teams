import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isInboxFileWatchEvent, registerExtensionEvents } from "./register-events.js";
import * as paths from "../../src/utils/paths.js";
import * as runtime from "../../src/utils/runtime.js";
import { readInbox, sendPlainMessage } from "../../src/utils/messaging.js";
import * as retention from "../../src/results/checkpoint-retention";
import * as sessionFiles from "../internal/session-files";
import * as privateSessions from "../internal/agent-session-files";
import * as sessionReferences from "../internal/session-context-reference";

let root: string;
let teamsRoot: string;

function installPathSpies() {
  vi.spyOn(paths, "teamDir").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName))));
  vi.spyOn(paths, "configPath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "config.json"));
  vi.spyOn(paths, "inboxPath").mockImplementation((teamName: unknown, agentName: unknown) => {
    return path.join(teamsRoot, paths.sanitizeName(String(teamName)), "inboxes", `${paths.sanitizeName(String(agentName))}.json`);
  });
  vi.spyOn(paths, "runtimeStatusPath").mockImplementation((teamName: unknown, agentName: unknown) => {
    return path.join(teamsRoot, paths.sanitizeName(String(teamName)), "runtime", `${paths.sanitizeName(String(agentName))}.json`);
  });
  vi.spyOn(paths, "lifecycleTombstonePath").mockImplementation((teamName: unknown, agentName: unknown) => {
    return path.join(teamsRoot, paths.sanitizeName(String(teamName)), "lifecycle", "quarantine", `${paths.sanitizeName(String(agentName))}.json`);
  });
}

function setupEvents(
  isIdle: () => boolean,
  overrides: Partial<Parameters<typeof registerExtensionEvents>[1]> = {}
) {
  if (!fs.existsSync(paths.configPath("team"))) writeTeamConfig();
  const handlers = new Map<string, Function[]>();
  const quietTrigger = vi.fn();
  const sendMessage = vi.fn();
  const terminal = { setTitle: vi.fn() };
  registerExtensionEvents({
    sendMessage,
    registerMessageRenderer: vi.fn(),
    on: vi.fn((eventName: string, handler: Function) => {
      handlers.set(eventName, [...(handlers.get(eventName) || []), handler]);
    }),
  }, {
    isTeammate: true,
    agentName: "writer",
    getTeamName: () => "team",
    setSessionCtx: vi.fn(),
    terminal,
    quietTrigger,
    startLeadInboxPolling: vi.fn(),
    startLeadWatchdog: vi.fn(),
    buildRoster: vi.fn(async () => ({ teamName: "team", members: [] })),
    formatRosterForPrompt: vi.fn(() => "Roster: empty"),
    ...overrides,
  });
  const ctx = {
    cwd: root,
    ui: { notify: vi.fn(), setTitle: vi.fn() },
    isIdle,
  };
  return { handlers, quietTrigger, sendMessage, terminal, ctx };
}

function writeTeamConfig(role: "read" | "write" = "write", metadata: Record<string, any> = {}) {
  const configPath = paths.configPath("team");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    name: "team",
    description: "test team",
    createdAt: Date.now(),
    leadAgentId: "lead-agent",
    leadSessionId: "session",
    members: [
      { agentId: "lead-agent", name: "team-lead", agentType: "lead", joinedAt: Date.now(), tmuxPaneId: "", cwd: root, subscriptions: [] },
      { agentId: "writer@team", name: "writer", agentType: "teammate", role, lifecycleRunId: "writer-run", joinedAt: Date.now(), tmuxPaneId: "", cwd: root, subscriptions: [], metadata },
    ],
  }, null, 2));
}

describe("extension teammate inbox wake", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("PI_LIFECYCLE_RUN_ID", "writer-run");
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-extended-teams-events-"));
    teamsRoot = path.join(root, "teams");
    fs.mkdirSync(teamsRoot, { recursive: true });
    installPathSpies();
    vi.spyOn(os, "homedir").mockReturnValue(root);
    vi.spyOn(paths, "checkpointFilesDir").mockReturnValue(path.join(fs.realpathSync(root), "checkpoints"));
    vi.spyOn(paths, "ensureDirs").mockImplementation(() => {});
    vi.spyOn(sessionFiles, "cleanupOrphanedTeams").mockImplementation(vi.fn());
    vi.spyOn(sessionFiles, "cleanupAgentSessionFolders").mockImplementation(vi.fn());
    vi.spyOn(privateSessions, "cleanupStalePrivateAgentSessions").mockReturnValue(0);
    vi.spyOn(sessionReferences, "cleanupStaleSessionContextReferences").mockReturnValue(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  it("persists stream activity and overlapping tools separately from heartbeats", async () => {
    const { handlers, ctx } = setupEvents(() => true);
    const emit = async (type: string, event = {}) => {
      for (const handler of handlers.get(type) ?? []) await handler(event, ctx);
    };
    await emit("session_start");
    const startedAt = Date.now();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await runtime.readRuntimeStatus("team", "writer"))?.lastActivityAt).toBe(startedAt);
    await emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "still thinking" } });
    expect((await runtime.readRuntimeStatus("team", "writer"))?.lastActivityAt).toBe(Date.now());
    await emit("tool_execution_start", { toolCallId: "a", toolName: "bash" });
    await emit("tool_execution_start", { toolCallId: "b", toolName: "read" });
    await emit("tool_execution_end", { toolCallId: "b", toolName: "read" });
    expect((await runtime.readRuntimeStatus("team", "writer"))?.activeWorkCount).toBe(1);
    await emit("tool_execution_end", { toolCallId: "a", toolName: "bash" });
    expect((await runtime.readRuntimeStatus("team", "writer"))?.activeWorkCount).toBe(0);
    await emit("session_shutdown");
  });

  it.each([true, false])("guards user interaction only for spawned sessions (teammate: %s)", async isTeammate => {
    const { handlers, ctx } = setupEvents(() => true, { isTeammate });
    const execute = vi.fn();
    for (let turn = 0; turn < 2; turn++) {
      await handlers.get("before_agent_start")![0]({ systemPrompt: "base" }, ctx);
      for (const toolName of ["ask_user", "ask_user_batch", "orb_ask", "orb_say"]) {
        const blocked = handlers.get("tool_call")?.some(handler => handler({ toolName, input: {} }, ctx)?.block);
        if (!blocked) execute(toolName);
        expect(Boolean(blocked)).toBe(isTeammate);
      }
      const safe = handlers.get("tool_call")?.some(handler => handler({ toolName: "read", input: {} }, ctx)?.block);
      expect(Boolean(safe)).toBe(false);
    }
    expect(execute).toHaveBeenCalledTimes(isTeammate ? 0 : 8);
  });

  it("renders agent report messages open even when tool expansion is collapsed", () => {
    const registerMessageRenderer = vi.fn();
    registerExtensionEvents({
      registerMessageRenderer,
      on: vi.fn(),
    }, {
      isTeammate: false,
      agentName: "team-lead",
      getTeamName: () => "team",
      setSessionCtx: vi.fn(),
      terminal: {},
      quietTrigger: vi.fn(),
      startLeadInboxPolling: vi.fn(),
      startLeadWatchdog: vi.fn(),
      buildRoster: vi.fn(async () => ({ teamName: "team", members: [] })),
      formatRosterForPrompt: vi.fn(() => "Roster: empty"),
    });

    const renderer = registerMessageRenderer.mock.calls.find((call) => call[0] === "pi-extended-teams-report")?.[1];
    const output = renderer({
      content: "full report body",
      details: { name: "reader", tokens: 42, elapsedMs: 1000, ok: true },
    }, { expanded: false }, {
      fg: (_name: string, text: string) => text,
      bold: (text: string) => text,
    }).render(120).join("\n");

    expect(output).toContain("reader reported");
    expect(output).toContain("full report body");
    expect(output).not.toContain("ctrl+o");
  });

  it("renders completion summaries in the tool-call shell and shows the report only when expanded", () => {
    const registerMessageRenderer = vi.fn();
    registerExtensionEvents({
      registerMessageRenderer,
      on: vi.fn(),
    }, {
      isTeammate: false,
      agentName: "team-lead",
      getTeamName: () => "team",
      setSessionCtx: vi.fn(),
      terminal: {},
      quietTrigger: vi.fn(),
      startLeadInboxPolling: vi.fn(),
      startLeadWatchdog: vi.fn(),
      buildRoster: vi.fn(async () => ({ teamName: "team", members: [] })),
      formatRosterForPrompt: vi.fn(() => "Roster: empty"),
    });

    const renderer = registerMessageRenderer.mock.calls.find((call) => call[0] === "pi-extended-teams-report")?.[1];
    const theme = {
      fg: (name: string, text: string) => `<${name}>${text}</${name}>`,
      bg: (name: string, text: string) => `[${name}]${text}`,
      bold: (text: string) => `*${text}*`,
    };
    const render = (ok: boolean, expanded: boolean): string[] => renderer({
      content: "Report line one\nReport line two",
      details: { name: "reader", tokens: 42, elapsedMs: 1000, ok, summary: "Checked  the\nproject." },
    }, { expanded }, theme).render(160);

    const collapsed = render(true, false);
    expect(collapsed).toHaveLength(4);
    expect(collapsed.every(line => line.startsWith("[toolSuccessBg]"))).toBe(true);
    expect(collapsed[1]).toContain("<toolTitle>*reader*</toolTitle> <muted>finished \u00b7 1s \u00b7 42 tok</muted>");
    expect(collapsed[2]).toContain("<toolOutput>Checked the project.</toolOutput>");
    expect(collapsed.join("\n")).not.toContain("Report line one");

    const expanded = render(true, true);
    expect(expanded).toHaveLength(7);
    expect(expanded[4]).toContain("<toolOutput>Report line one</toolOutput>");
    expect(expanded[5]).toContain("<toolOutput>Report line two</toolOutput>");

    const failed = render(false, false);
    expect(failed.every(line => line.startsWith("[toolErrorBg]"))).toBe(true);
    expect(failed[1]).toContain("<muted>failed \u00b7 1s \u00b7 42 tok</muted>");
  });

  it.each(["lead", "teammate", "unsafe-root"])("runs checkpoint expiry only at lead startup and isolates diagnostics: %s", async mode => {
    const expire = vi.spyOn(retention, "expireCheckpoints").mockResolvedValue(["Retained corrupt checkpoint"]);
    if (mode === "unsafe-root") expire.mockRejectedValue(new Error("Unsafe checkpoint root"));
    const startLeadInboxPolling = vi.fn(); const startLeadWatchdog = vi.fn();
    const { handlers, ctx } = setupEvents(() => true, { isTeammate: mode === "teammate", startLeadInboxPolling, startLeadWatchdog });
    for (const handler of handlers.get("session_start") || []) await handler({}, ctx);
    expect(expire).toHaveBeenCalledTimes(mode === "teammate" ? 0 : 1);
    if (mode !== "teammate") {
      expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining(mode === "unsafe-root" ? "Unsafe checkpoint root" : "Retained corrupt checkpoint"), "warning");
      expect(startLeadInboxPolling).toHaveBeenCalledOnce(); expect(startLeadWatchdog).toHaveBeenCalledOnce();
    }
    for (const handler of handlers.get("session_shutdown") || []) await handler({}, ctx);
    expect(expire).toHaveBeenCalledTimes(mode === "teammate" ? 0 : 1);
  });

  it("globally cleans stale session references and private agent sessions without an adopted team", async () => {
    const cleanupStaleSessionContextReferences = vi.fn(() => 2);
    const cleanupStalePrivateAgentSessions = vi.fn(() => 3);
    const { handlers, ctx } = setupEvents(() => true, {
      isTeammate: false,
      agentName: "team-lead",
      getTeamName: () => null,
      cleanupStaleSessionContextReferences,
      cleanupStalePrivateAgentSessions,
    });

    for (const handler of handlers.get("session_start") || []) await handler({}, ctx);
    expect(cleanupStaleSessionContextReferences).toHaveBeenCalledOnce();
    expect(cleanupStaleSessionContextReferences).toHaveBeenLastCalledWith();
    expect(cleanupStalePrivateAgentSessions).toHaveBeenCalledOnce();
    expect(cleanupStalePrivateAgentSessions).toHaveBeenLastCalledWith();

    for (const handler of handlers.get("session_shutdown") || []) await handler({}, ctx);
    expect(cleanupStaleSessionContextReferences).toHaveBeenCalledTimes(2);
    expect(cleanupStaleSessionContextReferences).toHaveBeenLastCalledWith();
    expect(cleanupStalePrivateAgentSessions).toHaveBeenCalledOnce();
  });

  it("does not run the private-session janitor inside spawned teammate sessions", async () => {
    const cleanupStalePrivateAgentSessions = vi.fn(() => 0);
    const { handlers, ctx } = setupEvents(() => true, { cleanupStalePrivateAgentSessions });

    for (const handler of handlers.get("session_start") || []) await handler({}, ctx);

    expect(cleanupStalePrivateAgentSessions).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("/pi-extended-teams-onboard"),
      expect.anything(),
    );
  });

  it("continues lead session_start initialization when the private-session janitor fails", async () => {
    const setSessionCtx = vi.fn();
    const startLeadInboxPolling = vi.fn();
    const startLeadWatchdog = vi.fn();
    const cleanupStalePrivateAgentSessions = vi.fn(() => {
      throw new Error("simulated janitor failure");
    });
    const cleanupStaleSessionContextReferences = vi.fn(() => 0);
    const { handlers, ctx } = setupEvents(() => true, {
      isTeammate: false,
      agentName: "team-lead",
      setSessionCtx,
      startLeadInboxPolling,
      startLeadWatchdog,
      cleanupStalePrivateAgentSessions,
      cleanupStaleSessionContextReferences,
    });
    (ctx as any).cwd = root;

    await expect(Promise.all((handlers.get("session_start") || []).map(handler => handler({}, ctx)))).resolves.toBeDefined();

    expect(setSessionCtx).toHaveBeenCalledWith(ctx);
    expect(cleanupStaleSessionContextReferences).toHaveBeenCalledOnce();
    expect(startLeadInboxPolling).toHaveBeenCalledOnce();
    expect(startLeadWatchdog).toHaveBeenCalledOnce();
  });

  it("tells the lead what changed for its agent choices, beside the system prompt", async () => {
    const handlers = new Map<string, Function[]>();
    const message = { customType: "pi-extended-teams-choices", content: "Agent choices", display: false };
    const choiceMessage = vi.fn((): typeof message | undefined => undefined).mockReturnValueOnce(message);
    registerExtensionEvents({
      registerMessageRenderer: vi.fn(),
      on: vi.fn((name: string, handler: Function) => handlers.set(name, [...(handlers.get(name) || []), handler])),
    }, {
      isTeammate: false, agentName: "team-lead", getTeamName: () => "team", setSessionCtx: vi.fn(), terminal: {}, quietTrigger: vi.fn(),
      startLeadInboxPolling: vi.fn(), startLeadWatchdog: vi.fn(), buildRoster: vi.fn(async () => ({ teamName: "team", members: [] })),
      formatRosterForPrompt: vi.fn(() => "Roster: empty"), choiceMessage,
    });
    const [handler] = handlers.get("before_agent_start") || [];
    const first = await handler({ systemPrompt: "base" }), second = await handler({ systemPrompt: "base" });
    expect(first.message).toEqual(message);
    expect(second).not.toHaveProperty("message");
    // The cached part of the prompt stays the same whether or not there is news.
    expect(second.systemPrompt).toBe(first.systemPrompt);
  });

  it("injects level selection and literal-wait rules into every lead prompt", async () => {
    const handlers = new Map<string, Function[]>();
    registerExtensionEvents({
      registerMessageRenderer: vi.fn(),
      on: vi.fn((name: string, handler: Function) => handlers.set(name, [...(handlers.get(name) || []), handler])),
    }, {
      isTeammate: false,
      agentName: "team-lead",
      getTeamName: () => "team",
      setSessionCtx: vi.fn(),
      terminal: {},
      quietTrigger: vi.fn(),
      startLeadInboxPolling: vi.fn(),
      startLeadWatchdog: vi.fn(),
      buildRoster: vi.fn(async () => ({ teamName: "team", members: [] })),
      formatRosterForPrompt: vi.fn(() => "Roster: empty"),
    });

    const [handler] = handlers.get("before_agent_start") || [];
    const result = await handler({ systemPrompt: "base" });

    expect(result.systemPrompt).toContain("Use fast to gather bounded facts or make a small, clear edit");
    expect(result.systemPrompt).toContain("mid is the normal default");
    expect(result.systemPrompt).toContain("Use high to explain a root cause");
    expect(result.systemPrompt).toContain("Reserve max for irreducible high-stakes");
    expect(result.systemPrompt).toContain("An agent only reads unless you pass can_edit: true");
    expect(result.systemPrompt).toContain("Spend quota that would otherwise expire unused");
    expect(result.systemPrompt).toContain("pass that agent's name in replaces");
    expect(result).not.toHaveProperty("message");
    expect(result.systemPrompt).toContain("A spawned agent owns its assigned lane");
    expect(result.systemPrompt).toContain("end the turn");
    expect(result.systemPrompt).toContain("One get_agent_status snapshot is allowed");
    expect(result.systemPrompt).toContain("Wait for the actual report before synthesizing");
    expect(result.systemPrompt).toContain("concrete, reproducible findings with file/line evidence or a focused failing regression may proceed directly to TDD repair");
    expect(result.systemPrompt).toContain("Use a separate read-only confirmation only when evidence is missing or weak, the claim is disputed, or irreducible high-risk uncertainty remains");
    expect(result.systemPrompt).toContain("never reconfirm an already confirmed finding");
    expect(result.systemPrompt).not.toContain("Before implementing a durable bug/security/testing claim sourced from an agent report or backlog, confirm it with a separate read-only agent");
  });

  it("wakes teammates with implicit-session inbox instructions", async () => {
    const { handlers, quietTrigger, ctx } = setupEvents(() => true);

    for (const handler of handlers.get("session_start") || []) {
      await handler({}, ctx);
    }
    await vi.advanceTimersByTimeAsync(1000);

    expect(quietTrigger).toHaveBeenCalledWith("read_inbox to get your instructions, then begin your work.");
    expect(quietTrigger.mock.calls.flat().join("\n")).not.toContain("team_name");
  });

  it("injects teammate prompts without removed public tools or legacy parameters", async () => {
    writeTeamConfig("write", { workflowRunId: "run-1" });
    const { handlers, ctx } = setupEvents(() => true);
    for (const sessionStart of handlers.get("session_start") || []) await sessionStart({}, ctx);
    const [handler] = handlers.get("before_agent_start") || [];

    const result = await handler({ systemPrompt: "base" });
    const prompt = result.systemPrompt;

    expect(prompt).toContain("Start by calling read_inbox to get your initial instructions.");
    expect(prompt).toContain("use send_message to ask team-lead");
    expect(prompt).toContain("ask team-lead with send_message");
    expect(prompt).toContain("Progress reporting is required, not optional UI polish");
    expect(prompt).toContain("After reading your initial instructions, call report_progress before your first work tool");
    expect(prompt).toContain("never make more than 3 work-tool calls without a fresh progress update");
    expect(prompt).toContain("Use a new phrase describing what you are doing now");
    expect(prompt).toContain("without messaging or waking the lead");
    for (const staleText of [
      "request_read_helper",
      "request_teammate",
      "broadcast_message",
      "list_teammates",
      "use_skill",
      "read_inbox(team_name",
    ]) {
      expect(prompt).not.toContain(staleText);
    }
  });

  it("remembers inbox wakeups that arrive while writer is busy and fires on turn_end", async () => {
    let idle = false;
    const { handlers, quietTrigger, ctx } = setupEvents(() => idle);

    for (const handler of handlers.get("session_start") || []) {
      await handler({}, ctx);
    }
    quietTrigger.mockClear();

    await sendPlainMessage("team", "writer-reader", "writer", "helper report", "Read helper report");
    await vi.advanceTimersByTimeAsync(30000);
    expect(quietTrigger.mock.calls.flat()).not.toContain("You have 1 new inbox message(s). Read them with read_inbox and act.");
    quietTrigger.mockClear();

    idle = true;
    for (const handler of handlers.get("turn_end") || []) {
      await handler({}, ctx);
    }
    await vi.advanceTimersByTimeAsync(250);

    expect(quietTrigger).toHaveBeenCalledWith("You have 1 new inbox message(s). Read them with read_inbox and act.");
  });

  it("steers a busy Herdr-resumed agent once per unread inbox change", async () => {
    vi.stubEnv("PI_EXTENDED_TEAMS_HERDR_RESUME", "1");
    let watchCallback!: (event: string, filename: string) => void;
    const { handlers, sendMessage, ctx } = setupEvents(() => false, {
      watchInboxDirectory: (_directory, callback) => {
        watchCallback = callback;
        return { close: vi.fn() } as unknown as fs.FSWatcher;
      },
    });
    for (const handler of handlers.get("session_start") || []) await handler({}, ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await sendPlainMessage("team", "team-lead", "writer", "post-h token", "Continue");
    watchCallback("change", "writer.json");
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledOnce());
    expect(sendMessage).toHaveBeenLastCalledWith({
      customType: "pi-extended-teams-wake",
      content: "You have 1 new inbox message(s). Read them with read_inbox and act.",
      display: false,
    }, { triggerTurn: true, deliverAs: "steer" });
    expect((await readInbox("team", "writer", true, false)).map(message => message.text)).toEqual(["post-h token"]);

    watchCallback("change", "writer.json.lock");
    await vi.advanceTimersByTimeAsync(30000);
    expect(sendMessage).toHaveBeenCalledOnce();
    await readInbox("team", "writer", true);
    await sendPlainMessage("team", "team-lead", "writer", "next token", "Continue");
    watchCallback("change", "writer.json");
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    for (const handler of handlers.get("session_shutdown") || []) await handler({}, ctx);
  });

  it("does not reject the inbox wake when runtime status writes keep failing", async () => {
    let watchCallback: ((eventType: string, filename: string | Buffer | null) => void) | undefined;
    const watchInboxDirectory = vi.fn((_path: string, callback: any) => {
      watchCallback = callback;
      return { close: vi.fn() } as unknown as fs.FSWatcher;
    });
    const runtimeWrite = vi.spyOn(runtime, "writeRuntimeStatus").mockImplementation(async (_teamName: any, _agentName: any, _runId: any, updates: any) => {
      const keys = Object.keys(updates ?? {});
      // Fail only the two wake-path writes.
      if (keys.length <= 2 && keys.includes("lastHeartbeatAt")) throw new Error("Could not acquire lock");
      return {} as any;
    });
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onRejection);

    try {
      const { handlers, ctx } = setupEvents(() => true, { watchInboxDirectory });
      for (const handler of handlers.get("session_start") || []) await handler({}, ctx);

      watchCallback?.("change", "writer.json");
      await vi.advanceTimersByTimeAsync(1000);

      expect(runtimeWrite).toHaveBeenCalled();
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("closes teammate inbox handles and prevents work after session shutdown", async () => {
    const close = vi.fn();
    let watchCallback: ((eventType: string, filename: string | Buffer | null) => void) | undefined;
    const watchInboxDirectory = vi.fn((_path: string, callback: any) => {
      watchCallback = callback;
      return { close } as unknown as fs.FSWatcher;
    });
    const runtimeWrite = vi.spyOn(runtime, "writeRuntimeStatus");
    const { handlers, quietTrigger, terminal, ctx } = setupEvents(() => true, { watchInboxDirectory });

    for (const handler of handlers.get("session_start") || []) await handler({}, ctx);
    quietTrigger.mockClear();
    runtimeWrite.mockClear();
    terminal.setTitle.mockClear();
    ctx.ui.setTitle.mockClear();

    for (const handler of handlers.get("session_shutdown") || []) await handler({}, ctx);
    expect(close).toHaveBeenCalledTimes(1);

    watchCallback?.("change", "writer.json");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runtimeWrite).not.toHaveBeenCalled();
    expect(quietTrigger).not.toHaveBeenCalled();
    expect(terminal.setTitle).not.toHaveBeenCalled();
    expect(ctx.ui.setTitle).not.toHaveBeenCalled();
  });

  it("treats inbox lock-file writes as wake-worthy fs.watch events", () => {
    const inboxFile = path.join(root, "teams", "team", "inboxes", "writer.json");

    expect(isInboxFileWatchEvent(inboxFile, "writer.json.lock")).toBe(true);
    expect(isInboxFileWatchEvent(inboxFile, "writer.json")).toBe(true);
    expect(isInboxFileWatchEvent(inboxFile, undefined)).toBe(true);
    expect(isInboxFileWatchEvent(inboxFile, "team-lead.json.lock")).toBe(false);
  });

  it("records writer current action in agent runtime status", async () => {
    const { handlers, ctx } = setupEvents(() => true);

    for (const handler of handlers.get("session_start") || []) {
      await handler({}, ctx);
    }
    await runtime.writeRuntimeStatus("team", "writer", "writer-run", {
      latestProgress: "Reviewing event lifecycle",
      progressUpdatedAt: 1234,
    });
    for (const handler of handlers.get("turn_start") || []) {
      await handler({}, ctx);
    }
    expect(await runtime.readRuntimeStatus("team", "writer")).toMatchObject({
      currentAction: "thinking",
      latestProgress: "Reviewing event lifecycle",
      progressUpdatedAt: 1234,
    });

    for (const handler of handlers.get("tool_execution_start") || []) {
      await handler({ toolName: "bash" }, ctx);
    }
    expect(await runtime.readRuntimeStatus("team", "writer")).toMatchObject({
      currentAction: "working",
      activeToolName: "bash",
      latestProgress: "Reviewing event lifecycle",
    });

    for (const handler of handlers.get("tool_execution_end") || []) {
      await handler({}, ctx);
    }
    const afterTool = await runtime.readRuntimeStatus("team", "writer");
    expect(afterTool).toMatchObject({
      currentAction: "thinking",
      latestProgress: "Reviewing event lifecycle",
      progressUpdatedAt: 1234,
    });
    expect(afterTool).not.toHaveProperty("activeToolName");
  });

  it("records writer token usage in agent runtime status", async () => {
    const { handlers, ctx } = setupEvents(() => true);
    const assistantMessage = {
      role: "assistant",
      provider: "provider",
      model: "model",
      timestamp: 123,
      stopReason: "toolUse",
      content: [],
      usage: {
        input: 100,
        output: 50,
        cacheRead: 20,
        cacheWrite: 5,
        cost: { total: 0.123 },
      },
    };
    (ctx as any).sessionManager = { getBranch: vi.fn(() => []) };
    let currentContextUsage = { tokens: 597, contextWindow: 200_000, percent: 0.3 };
    (ctx as any).getContextUsage = vi.fn(() => currentContextUsage);

    for (const handler of handlers.get("session_start") || []) {
      await handler({}, ctx);
    }
    expect(await runtime.readRuntimeStatus("team", "writer")).toMatchObject({
      contextUsage: { tokens: 0, percent: 0 },
    });
    for (const handler of handlers.get("turn_start") || []) {
      await handler({}, ctx);
    }
    expect(await runtime.readRuntimeStatus("team", "writer")).toMatchObject({
      contextUsage: { tokens: 0, percent: 0 },
    });

    currentContextUsage = { tokens: 46_000, contextWindow: 200_000, percent: 23 };
    for (const handler of handlers.get("message_end") || []) {
      await handler({ message: assistantMessage }, ctx);
    }

    expect(await runtime.readRuntimeStatus("team", "writer")).toMatchObject({
      tokensUsed: 175,
      contextUsage: { tokens: 46_000, contextWindow: 200_000, percent: 23 },
    });
  });

  it("defers the turn_end inbox wake until the writer session becomes idle", async () => {
    let idle = false;
    const { handlers, quietTrigger, ctx } = setupEvents(() => idle);

    for (const handler of handlers.get("session_start") || []) {
      await handler({}, ctx);
    }
    quietTrigger.mockClear();

    await sendPlainMessage("team", "writer-reader", "writer", "helper report", "Read helper report");
    await vi.advanceTimersByTimeAsync(30000);
    expect(quietTrigger.mock.calls.flat()).not.toContain("You have 1 new inbox message(s). Read them with read_inbox and act.");

    for (const handler of handlers.get("turn_end") || []) {
      await handler({}, ctx);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(quietTrigger.mock.calls.flat()).not.toContain("You have 1 new inbox message(s). Read them with read_inbox and act.");

    idle = true;
    await vi.advanceTimersByTimeAsync(250);

    expect(quietTrigger).toHaveBeenCalledWith("You have 1 new inbox message(s). Read them with read_inbox and act.");
  });
});
