import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CHILD_AGENT_LIFECYCLE_PROBE, registerTeamTools } from "./team-tools.js";
import { registerTaskRuntimeTools } from "./task-runtime-tools.js";
import { createLifecycleRuntime } from "../team/lifecycle.js";
import { NESTED_SESSION_TEARDOWN_TIMEOUT_MS } from "../agents/read-agent-session-lifecycle.js";
import * as paths from "../../src/utils/paths.js";
import * as teams from "../../src/utils/teams.js";
import * as writeQueue from "../../src/utils/write-queue.js";
import * as messaging from "../../src/utils/messaging.js";
import type { Member } from "../../src/utils/models.js";
import type { RunningReadAgent } from "../runtime/types.js";
import { ACCEPTED_FAVORITE_MODEL_SLOTS, FAVORITE_MODEL_SLOTS } from "../../src/utils/settings.js";
import { SESSION_MODEL_POLICY_ENTRY_TYPE } from "../team/session-model-policy.js";
import { readLifecycleTombstone } from "../../src/utils/lifecycle-tombstone.js";
import { NESTED_READ_MODEL_SLOTS } from "../runtime/nested-read-agents.js";
import { closePersistedRecipient } from "../team/recipient-closure.js";
import { createPendingChildController } from "../runtime/pending-child-controller.js";
import { CompletionGroup, type CompletionGroupState } from "../../src/results/completion-group.js";
import { appendTeamReportEvent } from "../../src/utils/report-events.js";
import * as locks from "../../src/utils/lock.js";
import { createReportResult } from "../../src/results/report-result.js";
import * as sourceIdentity from "../../src/results/source-identity.js";
import { checkpointId, checkpointPath, retireCheckpoint, saveCheckpoint, type SpecialistCheckpoint } from "../../src/results/specialist-checkpoint";
import { claimFiles } from "../../src/utils/claims";
import * as continuationRecipients from "../../src/results/continuation-recipient";
import { createExternalHarnessRun } from "../agents/external-harness";
import * as externalProfiles from "../../src/utils/external-harness-config";

type RegisteredTool = {
  name: string;
  description?: string;
  parameters?: any;
  execute: (toolCallId: string, params: any, signal: AbortSignal, onUpdate: any, ctx: any) => Promise<any>;
};

let root: string;
let teamsRoot: string;
let tasksRoot: string;

function installPathSpies() {
  vi.spyOn(paths, "teamDir").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName))));
  vi.spyOn(paths, "taskDir").mockImplementation((teamName: unknown) => path.join(tasksRoot, paths.sanitizeName(String(teamName))));
  vi.spyOn(paths, "configPath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "config.json"));
  vi.spyOn(paths, "inboxPath").mockImplementation((teamName, agentName) => path.join(teamsRoot, paths.sanitizeName(teamName), "inboxes", `${paths.sanitizeName(agentName)}.json`));
  vi.spyOn(paths, "claimsPath").mockImplementation(teamName => path.join(teamsRoot, paths.sanitizeName(teamName), "claims.json"));
  vi.spyOn(paths, "runtimeStatusPath").mockImplementation((teamName, agentName) => path.join(teamsRoot, paths.sanitizeName(teamName), "runtime", `${paths.sanitizeName(agentName)}.json`));
  vi.spyOn(paths, "writeQueuePath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "write-queue.json"));
  vi.spyOn(paths, "readHelperQueuePath").mockImplementation(teamName => path.join(teamsRoot, paths.sanitizeName(teamName), "read-queue.json"));
  vi.spyOn(paths, "leadSessionPath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "lead-session.json"));
  vi.spyOn(paths, "reportEventsPath").mockImplementation((teamName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "reports.json"));
  vi.spyOn(paths, "reportFilesDir").mockReturnValue(path.join(root, "reports"));
  vi.spyOn(paths, "checkpointFilesDir").mockReturnValue(path.join(fs.realpathSync(root), "checkpoints"));
  vi.spyOn(paths, "sessionContextReferencePath").mockImplementation((teamName: unknown, agentName: unknown, lifecycleRunId: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "session-context", `${paths.sanitizeName(String(agentName))}--${paths.sanitizeName(String(lifecycleRunId))}.md`));
  vi.spyOn(paths, "lifecycleTombstonePath").mockImplementation((teamName: unknown, agentName: unknown) => path.join(teamsRoot, paths.sanitizeName(String(teamName)), "lifecycle", "quarantine", `${paths.sanitizeName(String(agentName))}.json`));
}

function writeProjectSettings(settings: unknown) {
  fs.mkdirSync(path.join(root, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(root, ".pi", "pi-extended-teams.json"), JSON.stringify(settings));
}

function writeGlobalSettings(settings: unknown) {
  const settingsPath = path.join(root, ".pi", "agent", "pi-extended-teams", "settings.json");
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(settings));
}

function writeFavoriteLevels() {
  writeGlobalSettings({
    favoriteModels: {
      "read-collect": { model: "provider/model", thinking: "high" },
      "read-review": { model: "provider/model", thinking: "xhigh" },
      "read-analyze": { model: "provider/model", thinking: "medium" },
      "read-critical": { model: "provider/model", thinking: "xhigh" },
      "write-patch": { model: "provider/model", thinking: "max" },
      "write-feature": { model: "provider/model", thinking: "medium" },
      "write-system": { model: "provider/model", thinking: "high" },
      "write-critical": { model: "provider/model", thinking: "max" },
    },
  });
}

function lockedSessionModelPolicy(pair: { model: string; thinking: string }, overrides: Record<string, { model: string; thinking: string }> = {}) {
  return [{
    type: "custom",
    customType: SESSION_MODEL_POLICY_ENTRY_TYPE,
    data: {
      version: 1,
      action: "set",
      mapping: Object.fromEntries(FAVORITE_MODEL_SLOTS.map(slot => [slot, overrides[slot] ?? pair])),
    },
  }];
}

function makeCtx() {
  return {
    cwd: root,
    sessionManager: {
      getSessionId: vi.fn(() => "test-session"),
      buildContextEntries: vi.fn((): any[] => []),
      getEntries: vi.fn((): any[] => []),
    },
    model: { provider: "provider", id: "model" },
    thinkingLevel: "high",
    modelRegistry: {
      getAvailable: vi.fn(async () => [{ provider: "provider", id: "model" }]),
      find: vi.fn(() => ({ provider: "provider", id: "model" })),
    },
  };
}

function checkpointSource(fingerprint = "a".repeat(64)): sourceIdentity.SourceIdentity {
  return { version: 1, cwd: root, repositoryRoot: root, head: null, inputs: ["src"], fingerprint, fileCount: 2 };
}

async function savedContinuation(): Promise<SpecialistCheckpoint> {
  const author = { teamName: "past-team", agentName: "original", runId: "previous-run", modelSlot: "read-review" as const };
  const now = Date.now(); const reportId = "report:past-team:original:previous-run";
  const saved: SpecialistCheckpoint = { version: 1, state: "ready", id: checkpointId(author), author, createdAt: now, expiresAt: now + 30 * 86_400_000,
    assignment: { original: "Review authentication", current: "Earlier task" }, policy: { inputs: ["src"], retentionDays: 30, decisions: ["Old choice"] },
    reportId, reports: [{ id: reportId, path: path.join(root, "old-report.md"), source: { before: checkpointSource(), after: checkpointSource() }, verification: "passed", acceptance: "accepted" }],
    findings: [{ id: "F1", text: "Tenant boundary", evidence: ["src/auth.ts:4"], reportId }], questions: [], inspectedEvidence: [] };
  await saveCheckpoint(saved); return saved;
}

function makeRunningAgent(teamName: string, member: Member): RunningReadAgent {
  return {
    runId: member.lifecycleRunId || `${member.name}-run`,
    name: member.name,
    teamName,
    role: member.role,
    startedAt: Date.now(),
    tokensUsed: 0,
    status: "thinking",
    recentEvents: [],
    lastActivityAt: Date.now(),
    model: member.model,
    thinking: member.thinking,
  };
}

function registerTools(host: { isHostAttached?(): boolean; waitForHost?(): Promise<void>; getSessionCtx?(): any; setSessionCtx?(ctx: any): void; runExternalAgent?: (...args: any[]) => Promise<void> } = {}) {
  const tools = new Map<string, RegisteredTool>();
  const eventHandlers = new Map<string, Array<(payload: any) => void>>();
  const sessionHandlers = new Map<string, Array<(event: any) => void | Promise<void>>>();
  const eventUnsubscribes = new Map<string, ReturnType<typeof vi.fn>>();
  const runningReadAgents = new Map<string, RunningReadAgent>();
  const completions = new Map<string, () => void>();
  const readAgentKey = (teamName: string, agentName: string) => `${teamName}:${agentName}`;
  const runReadAgentInProcess = vi.fn((teamName: string, member: Member, _prompt: string, _ctx: any, _options: any) => {
    const key = readAgentKey(teamName, member.name);
    runningReadAgents.set(key, makeRunningAgent(teamName, member));
    return new Promise<void>((resolve) => {
      completions.set(member.name, () => {
        runningReadAgents.delete(key);
        void teams.removeMember(teamName, member.name).catch(() => {}).finally(resolve);
      });
    });
  });
  let adoptedTeam: string | undefined;
  const adoptTeamAsLead = vi.fn((teamName: string) => { adoptedTeam = teamName; });
  const onCompletionGroupUse = vi.fn();
  const piEventEmit = vi.fn();
  const shutdownTeammate = vi.fn(async (teamName: string, member: Member) => {
    runningReadAgents.delete(readAgentKey(teamName, member.name));
    await teams.removeMember(teamName, member.name).catch(() => {});
    return {
      status: "settled" as const,
      reason: "quit" as const,
      extensionShutdown: "no_handlers" as const,
      abort: "unavailable" as const,
      delivery: "settled" as const,
      dispose: "settled" as const,
      cancelledDeliveries: 0,
      persistenceClosed: true,
      finalized: true,
      removedMember: true,
      releasedClaims: [],
    };
  });

  const sessionCtx = makeCtx();
  const pendingChildController = createPendingChildController();
  const teamToolsRuntime = registerTeamTools({
    registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
    on: vi.fn((name: string, handler: (event: any) => void | Promise<void>) => {
      sessionHandlers.set(name, [...(sessionHandlers.get(name) ?? []), handler]);
    }),
    events: {
      on: vi.fn((name: string, handler: (payload: any) => void) => {
        eventHandlers.set(name, [...(eventHandlers.get(name) ?? []), handler]);
        const unsubscribe = vi.fn(() => {
          eventHandlers.set(name, (eventHandlers.get(name) ?? []).filter((candidate) => candidate !== handler));
        });
        eventUnsubscribes.set(name, unsubscribe);
        return unsubscribe;
      }),
      emit: piEventEmit,
    },
  }, {
    terminal: null,
    runningReadAgents,
    readAgentKey,
    isCurrentReadAgentRun: (key: string, state: RunningReadAgent) => runningReadAgents.get(key) === state,
    renderReadAgentStatus: vi.fn(),
    readAgentOptions: vi.fn(() => ({})),
    runReadAgentInProcess,
    startWriteAgent: vi.fn(async () => "%1"),
    shutdownTeammate,
    adoptTeamAsLead,
    onCompletionGroupUse,
    buildRoster: vi.fn(async () => ({})),
    isTeammate: false,
    agentName: "team-lead",
    getTeamName: () => adoptedTeam ?? (teams.teamExists("session-test-session") ? "session-test-session" : undefined),
    getSessionCtx: () => sessionCtx,
    pendingChildController,
    ...host,
  });

  const emit = (name: string, payload: any) => {
    for (const handler of eventHandlers.get(name) ?? []) handler(payload);
  };
  const emitAsync = async (name: string, payload: any) => {
    await Promise.all((eventHandlers.get(name) ?? []).map((handler) => handler(payload)));
  };
  const shutdown = async (reason = "reload") => {
    for (const handler of sessionHandlers.get("session_shutdown") ?? []) await handler({ reason });
  };
  return { tools, teamToolsRuntime, pendingChildController, runningReadAgents, completions, runReadAgentInProcess, adoptTeamAsLead, onCompletionGroupUse, shutdownTeammate, emit, emitAsync, piEventEmit, shutdown, eventUnsubscribes, sessionCtx };
}

async function admitNestedReadParent(
  harness: ReturnType<typeof registerTools>,
  overrides: Partial<Member> = {}
): Promise<Member> {
  const teamName = "session-test-session";
  if (!teams.teamExists(teamName)) {
    teams.createTeam(teamName, "test-session", "lead-agent", "Pi session agents", "provider/model");
  }
  const parent: Member = {
    agentId: `writer@${teamName}`,
    name: "writer",
    agentType: "teammate",
    role: "write",
    model: "provider/model",
    thinking: "medium",
    modelSlot: "write-feature",
    joinedAt: Date.now(),
    tmuxPaneId: "",
    cwd: root,
    subscriptions: [],
    delegationDepth: 0,
    allowNestedReadAgents: true,
    ...overrides,
  };
  await teams.addMember(teamName, parent);
  harness.runningReadAgents.set(`${teamName}:${parent.name}`, makeRunningAgent(teamName, parent));
  return parent;
}

describe("public agent spawn tools", () => {
  function configureTierHarness(slot = "write-critical") {
    externalProfile();
    writeGlobalSettings({ favoriteModels: { [slot]: { harness: "claude-review" } } });
  }

  it.each(["single", "swarm"])("routes a configured harness tier through %s spawning without a Pi model", async mode => {
    configureTierHarness();
    const external = vi.fn(async (_team: string, _member: Member) => {});
    const harness = registerTools({ runExternalAgent: external });
    const ctx = { ...makeCtx(), model: undefined, modelRegistry: undefined };
    const agent = { name: "critical", prompt: "Work", model_slot: "write-critical" };
    const params = mode === "swarm"
      ? { defaults: { model_slot: agent.model_slot }, agents: [{ name: agent.name, prompt: agent.prompt }] }
      : agent;
    const tool = harness.tools.get(mode === "swarm" ? "spawn_swarm_agents" : "spawn_agent")!;

    const response = await tool.execute("tier", params, new AbortController().signal, undefined, ctx);

    expect(external).toHaveBeenCalledOnce();
    expect(external.mock.calls[0][1]).toMatchObject({ role: "write", externalHarness: { name: "claude-review" } });
    expect(mode === "swarm" ? response.details.spawned[0].mode : response.details.mode).toBe("external-harness");
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("keeps an unbound tier native when another tier uses a harness", async () => {
    configureTierHarness();
    const external = vi.fn(async () => {});
    const harness = registerTools({ runExternalAgent: external });
    await harness.tools.get("spawn_agent")!.execute("native", { name: "native", prompt: "Work", model_slot: "write-feature" }, new AbortController().signal, undefined, makeCtx());
    expect(external).not.toHaveBeenCalled();
    expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce();
  });

  it("runs a harness-bound tier natively with its confirmed session pair", async () => {
    const sessionPair = { model: "session/model", thinking: "xhigh" };
    externalProfile();
    writeGlobalSettings({ allowedModelChoices: [sessionPair], favoriteModels: { "write-critical": { harness: "claude-review" } } });
    const external = vi.fn(async () => {});
    const harness = registerTools({ runExternalAgent: external });
    const ctx: any = makeCtx();
    ctx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(sessionPair));
    ctx.modelRegistry.getAvailable.mockResolvedValue([{ provider: "session", id: "model", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }]);

    const result = await harness.tools.get("spawn_agent")!.execute("session", { name: "critical", prompt: "Work", model_slot: "write-critical" }, new AbortController().signal, undefined, ctx);

    expect(external).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ model: "session/model", thinking: "xhigh", modelSource: "session" });
  });

  it.each(["public", "nested"])("rejects harness overrides at every %s tool boundary before admission", async scope => {
    configureTierHarness();
    const external = vi.fn(async () => {});
    const harness = registerTools({ runExternalAgent: external });
    let tools = harness.tools;
    if (scope === "nested") {
      const parent = await admitNestedReadParent(harness);
      tools = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
        teamName: "session-test-session", parent, parentRunId: parent.lifecycleRunId!, outerCtx: makeCtx(),
      }).map(tool => [tool.name, tool]));
    }
    const swarmSchema = tools.get("spawn_swarm_agents")!.parameters;
    const schemas = [
      tools.get("spawn_agent")!.parameters,
      swarmSchema,
      swarmSchema.properties.defaults,
      swarmSchema.properties.agents.items,
    ];
    for (const schema of schemas) {
      expect(schema.properties).not.toHaveProperty("harness");
      expect(schema.additionalProperties).toBe(false);
    }
    const agent = { name: "blocked", prompt: "Inspect", model_slot: "read-review" };
    for (const value of ["other", null, undefined]) {
      const override = { harness: value };
      const attempts = [
        ["spawn_agent", { ...agent, ...override }],
        ["spawn_swarm_agents", { agents: [agent], ...override }],
        ["spawn_swarm_agents", { defaults: override, agents: [agent] }],
        ["spawn_swarm_agents", { agents: [agent, { ...agent, name: "blocked-too", ...override }] }],
      ] as const;
      for (const [name, params] of attempts) {
        const tool = tools.get(name)!;
        await expect(tool.execute("override", params, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/harness/);
      }
    }
    expect(external).not.toHaveBeenCalled();
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
    expect(harness.shutdownTeammate).not.toHaveBeenCalled();
    if (scope === "public") {
      expect(teams.teamExists("session-test-session")).toBe(false);
    } else {
      const members = (await teams.readConfig("session-test-session")).members;
      expect(members.map(member => member.name)).toEqual(["team-lead", "writer"]);
    }
  });

  it.each(["spawn_agent", "spawn_teammate_once"])("rejects harness overrides from the %s orchestration bridge", async type => {
    configureTierHarness();
    const external = vi.fn(async () => {});
    const setSessionCtx = vi.fn();
    const harness = registerTools({ runExternalAgent: external, setSessionCtx });
    teams.createTeam("session-test-session", "test-session", "lead-agent", "", "provider/model");
    await harness.emitAsync("pi-extended-teams:orchestration-request", {
      requestId: "override", type, ctx: makeCtx(),
      params: { team_name: "session-test-session", name: "blocked", prompt: "Work", model_slot: "write-critical", harness: "other" },
    });
    expect(harness.piEventEmit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response", expect.objectContaining({ ok: false, error: expect.stringMatching(/harness/) }));
    expect(harness.adoptTeamAsLead).not.toHaveBeenCalled();
    expect(setSessionCtx).not.toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("isolates invalid harness bindings from native spawning and rejects the affected tier", async () => {
    writeGlobalSettings({ favoriteModels: { "write-critical": { harness: 123 } } });
    const harness = registerTools();
    const spawn = harness.tools.get("spawn_agent")!;
    await spawn.execute("native", { name: "native", prompt: "Work", model_slot: "write-feature" }, new AbortController().signal, undefined, makeCtx());
    await expect(spawn.execute("invalid", { name: "native", prompt: "Work", model_slot: "write-critical" }, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/write-critical.*harness/i);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce();
    expect(harness.shutdownTeammate).not.toHaveBeenCalled();
  });

  it.each(["1", ""].flatMap(herdr => ["native checks", "workflow", "missing profile", "nested read", "unknown slot"].map(failure => [herdr, failure])))
  ("rejects an unusable harness tier before admission (HERDR_ENV=%s): %s", async (herdr, failure) => {
    configureTierHarness(); vi.stubEnv("HERDR_ENV", herdr);
    if (failure === "missing profile") {
      vi.mocked(externalProfiles.resolveExternalHarness).mockImplementation(() => {
        throw new Error("External harness profile missing");
      });
    }
    const harness = registerTools();
    const params = {
      name: "critical", prompt: "Work", model_slot: failure === "unknown slot" ? "unknown" : "write-critical",
      ...(failure === "native checks" ? { checks: [{ name: "check", command: "true", timeoutSeconds: 1 }] } : {}),
      ...(failure === "workflow" ? { metadata: { workflowRunId: "workflow" } } : {}),
      ...(failure === "nested read" ? { allow_nested_read_agents: true } : {}),
    };
    const message = failure === "unknown slot" ? `spawn_agent requires a model_slot intent tier: ${FAVORITE_MODEL_SLOTS.join(", ")}. Unconfigured tiers inherit the current lead model and thinking; see README.md for examples.`
      : failure === "workflow" ? "External harnesses do not support workflow-owned report suppression."
      : failure === "missing profile" ? "External harness profile missing"
      : `External harnesses do not support ${failure === "native checks" ? "checks" : "allow_nested_read_agents"}.`;
    await expect(harness.tools.get("spawn_agent")!.execute("invalid", params, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(message);
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
    expect(teams.teamExists("session-test-session")).toBe(false);
  });

  function externalProfile() {
    vi.stubEnv("HERDR_ENV", "1");
    return vi.spyOn(externalProfiles, "resolveExternalHarness").mockReturnValue({ name: "claude-review", kind: "claude", command: "/bin/claude", args: [], instructions: "Read source" });
  }

  it.each(["single", "swarm", "nested", "nested-swarm"])("routes optional external %s spawns without Pi model resolution", async mode => {
    configureTierHarness("read-review");
    const external = vi.fn(async () => {});
    const harness = registerTools({ runExternalAgent: external });
    const ctx = { ...makeCtx(), model: undefined, modelRegistry: undefined };
    const params = { name: "external", prompt: "Inspect", model_slot: "read-review" };
    let response;
    if (mode.startsWith("nested")) {
      const parent = await admitNestedReadParent(harness);
      const tools = harness.teamToolsRuntime.createNestedReadAgentTools({ teamName: "session-test-session", parent, parentRunId: parent.lifecycleRunId!, outerCtx: ctx });
      response = await tools.find(t => t.name === (mode === "nested-swarm" ? "spawn_swarm_agents" : "spawn_agent"))!.execute("external", mode === "nested-swarm" ? { defaults: { model_slot: params.model_slot }, agents: [{ name: params.name, prompt: params.prompt }] } : params);
    } else {
      response = await harness.tools.get(mode === "swarm" ? "spawn_swarm_agents" : "spawn_agent")!.execute("external", mode === "swarm" ? { defaults: { model_slot: params.model_slot }, agents: [{ name: params.name, prompt: params.prompt }] } : params, new AbortController().signal, undefined, ctx);
    }
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
    expect(external).toHaveBeenCalledOnce();
    const member = (external.mock.calls[0] as unknown as [string, Member])[1];
    expect(member).toMatchObject({ role: "read", externalHarness: { name: "claude-review" }, backendType: "external-harness" });
    expect(member.model).toBeUndefined();
    if (mode.startsWith("nested")) expect(member.parentLifecycleRunId).toBeTruthy();
    else expect(mode === "swarm" ? response.details.spawned[0].mode : response.details.mode).toBe("external-harness");
  });

  it("keeps external runs in role capacity and preserves queued profile selection", async () => {
    externalProfile(); writeGlobalSettings({ favoriteModels: { "read-review": { harness: "claude-review" } }, readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const finishes = new Map<string, () => Promise<void>>();
    const external = vi.fn((team: string, member: Member) => {
      harness.runningReadAgents.set(`${team}:${member.name}`, makeRunningAgent(team, member));
      return new Promise<void>(resolve => finishes.set(member.name, async () => {
        harness.runningReadAgents.delete(`${team}:${member.name}`);
        await teams.removeMemberMatchingRun(team, member.name, member.lifecycleRunId!); resolve();
      }));
    });
    const harness = registerTools({ runExternalAgent: external });
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: "Inspect", model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    await spawn("first"); const queued = await spawn("second");
    expect(queued.details).toMatchObject({ queuePosition: 1, harness: "claude-review", mode: "external-harness" });
    expect(external).toHaveBeenCalledOnce();
    await finishes.get("first")!();
    await vi.waitFor(() => expect(external).toHaveBeenCalledTimes(2));
    expect(external.mock.calls[1][1].externalHarness?.name).toBe("claude-review");
    await finishes.get("second")!();
  });

  it.each([
    { checks: [{ name: "check", command: "true", timeoutSeconds: 1 }] },
    { repair: { maxAttempts: 1 } }, { checkpoint: { inputs: ["src"] } },
    { continue_from: "old" }, { allow_nested_read_agents: true },
  ])("rejects unsupported external policies before admission: %j", async policy => {
    configureTierHarness("read-review"); const external = vi.fn(async () => {}); const harness = registerTools({ runExternalAgent: external });
    await expect(harness.tools.get("spawn_agent")!.execute("external", { name: "external", prompt: "Inspect", model_slot: "read-review", ...policy }, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/external|harness/i);
    expect(external).not.toHaveBeenCalled();
    expect(teams.teamExists("session-test-session")).toBe(false);
  });

  it.each([{ workflowRunId: "workflow" }, { piPromptPlanning: { version: 1 } }])("preserves an existing agent when rejecting external workflow metadata: %j", async metadata => {
    externalProfile();
    const harness = registerTools();
    const spawn = harness.tools.get("spawn_agent")!;
    const ctx = makeCtx();
    const params = { name: "reviewer", prompt: "Inspect", model_slot: "read-review" };
    await spawn.execute("native", params, new AbortController().signal, undefined, ctx);
    const existing = harness.runningReadAgents.get("session-test-session:reviewer");

    writeGlobalSettings({ favoriteModels: { "read-review": { harness: "claude-review" } } });
    await expect(spawn.execute("external", { ...params, metadata }, new AbortController().signal, undefined, ctx)).rejects.toThrow(/workflow/);

    expect(harness.shutdownTeammate).not.toHaveBeenCalled();
    expect(harness.runningReadAgents.get("session-test-session:reviewer")).toBe(existing);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce();
  });

  it.each(["1", ""])("rejects grouped external spawns before creating a team (HERDR_ENV=%s)", async herdr => {
    configureTierHarness("read-review"); vi.stubEnv("HERDR_ENV", herdr); const harness = registerTools();
    const params = { prompt: "Inspect", model_slot: "read-review" };
    await expect(harness.tools.get("spawn_swarm_agents")!.execute("external", { agents: [params], completion_group: { delivery: "all-settled" } }, new AbortController().signal, undefined, makeCtx())).rejects.toThrow("External harnesses do not support completion_group.");
    expect(teams.teamExists("session-test-session")).toBe(false);
  });

  it("routes an external favorite slot outside Herdr to the external runner", async () => {
    configureTierHarness("read-review"); vi.stubEnv("HERDR_ENV", "");
    const command = path.join(root, "fake-claude");
    fs.writeFileSync(command, `#!${process.execPath}
const fs = require("fs");
const prompt = fs.readFileSync(0, "utf8");
const field = key => prompt.split("\\n").find(line => line.startsWith(key + ": ")).slice(key.length + 2);
const marker = { runId: field("Run ID"), outcome: "succeeded" };
for (const [file, data] of [[field("Report file"), { ...marker, content: "Process report", artifacts: [] }], [field("Completion file"), marker]]) {
  fs.writeFileSync(file + ".tmp", JSON.stringify(data), { mode: 0o600 }); fs.renameSync(file + ".tmp", file);
}
`, { mode: 0o700 });
    vi.mocked(externalProfiles.resolveExternalHarness).mockReturnValue({ name: "claude-review", kind: "claude", command, args: [], instructions: "Read source" });
    const pane = vi.fn(async () => { throw new Error("unexpected pane"); });
    let reportContent: string | undefined;
    const external = vi.fn(async (_team: string, member: Member, prompt: string) => {
      const run = createExternalHarnessRun({ profile: member.externalHarness!, cwd: member.cwd, prompt, runId: member.lifecycleRunId!, agentName: "external", transport: { call: pane } });
      try { await run.start(); reportContent = (await run.result).content; } finally {
        await run.stop();
        if (run.reportPath) fs.rmSync(path.dirname(run.reportPath), { recursive: true, force: true });
      }
    }); const harness = registerTools({ runExternalAgent: external });
    const response = await harness.tools.get("spawn_agent")!.execute("external", { name: "external", prompt: "Inspect", model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    expect(response.details.mode).toBe("external-harness");
    expect(external).toHaveBeenCalledOnce();
    await expect(external.mock.results[0].value).resolves.toBeUndefined();
    expect(reportContent).toBe("Process report");
    expect(pane).not.toHaveBeenCalled();
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it.each(["single", "single-writer", "swarm", "trusted"])("continues with fresh identity and current authority through %s", async mode => {
    writeFavoriteLevels(); const saved = await savedContinuation();
    vi.spyOn(sourceIdentity, "captureSourceIdentity").mockResolvedValue(checkpointSource());
    const harness = registerTools(); const ctx = makeCtx(); const team = "session-test-session";
    await harness.tools.get("spawn_agent")!.execute("original", { name: "original", model_slot: "write-feature", prompt: "Other active work", metadata: { operationId: "same-operation" } }, new AbortController().signal, undefined, ctx);
    const old = (await teams.readConfig(team)).members.find(member => member.name === "original")!;
    const inbox = paths.inboxPath(team, old.name); fs.mkdirSync(path.dirname(inbox), { recursive: true }); fs.writeFileSync(inbox, "old mailbox");
    fs.writeFileSync(paths.claimsPath(team), JSON.stringify({ "src/auth.ts": { agent: old.name, path: "src/auth.ts", since: 1 } }));
    const params = { name: "original", model_slot: mode === "single-writer" ? "write-feature" : "read-analyze", prompt: "Recheck my fixes", continue_from: saved.id,
      checks: [{ name: "current", command: "current check", timeoutSeconds: 1 }], repair: { maxAttempts: 0 }, operation_id: "same-operation" };
    if (mode === "trusted") await harness.emitAsync("pi-extended-teams:orchestration-request", { requestId: "continue", type: "spawn_teammate_once", params: { ...params, team_name: team }, ctx });
    else await harness.tools.get(mode === "swarm" ? "spawn_swarm_agents" : "spawn_agent")!.execute("continue", mode === "swarm" ? { completion_group: { delivery: "all-settled" }, agents: [params] } : params, new AbortController().signal, undefined, ctx);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2);
    const [, next, prompt] = harness.runReadAgentInProcess.mock.calls[1];
    expect(next.name).toMatch(/^original-[a-f0-9-]+$/); expect(next.name).not.toBe(old.name);
    expect(next.lifecycleRunId).not.toBe(old.lifecycleRunId);
    expect(next).toMatchObject({ modelSlot: params.model_slot, role: mode === "single-writer" ? "write" : "read", prompt: params.prompt, assignedChecks: params.checks, repairPolicy: undefined,
      checkpointAssignment: { originalPrompt: saved.assignment.original, parent: saved, policy: { inputs: ["src"], retentionDays: 30, decisions: [] } } });
    expect(prompt).toContain(saved.id); expect(prompt.endsWith(params.prompt)).toBe(true);
    expect(fs.readFileSync(inbox, "utf8")).toBe("old mailbox");
    expect(JSON.parse(fs.readFileSync(paths.claimsPath(team), "utf8"))["src/auth.ts"].agent).toBe(old.name);
    expect(await claimFiles(team, next.name, ["src/auth.ts"])).toEqual({ granted: [], conflicts: [{ path: "src/auth.ts", heldBy: old.name }] });
    await claimFiles(team, next.name, ["src/fix.ts"]);
    expect(JSON.parse(fs.readFileSync(paths.claimsPath(team), "utf8"))["src/fix.ts"].agent).toBe(next.name);
    expect(harness.shutdownTeammate).not.toHaveBeenCalled();
    if (mode === "swarm") {
      await harness.tools.get("spawn_swarm_agents")!.execute("continue", { completion_group: { delivery: "all-settled" }, agents: [params] }, new AbortController().signal, undefined, ctx);
      expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2);
    }
  });

  it.each(["before", "during-capture"])("rejects continuation mailbox collisions %s admission", async timing => {
    writeFavoriteLevels(); const saved = await savedContinuation(); const harness = registerTools(); const ctx = makeCtx();
    await harness.tools.get("spawn_agent")!.execute("blocker", { name: "blocker", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, ctx);
    vi.spyOn(continuationRecipients, "freshContinuationName").mockReturnValue("collision");
    const inbox = paths.inboxPath("session-test-session", "collision");
    const retain = () => { fs.mkdirSync(path.dirname(inbox), { recursive: true }); fs.writeFileSync(inbox, "retained"); };
    if (timing === "before") retain();
    vi.spyOn(sourceIdentity, "captureSourceIdentity").mockImplementation(async () => { retain(); return checkpointSource(); });
    await expect(harness.tools.get("spawn_agent")!.execute("continue", { name: "original", prompt: "Recheck", model_slot: "read-review", continue_from: saved.id }, new AbortController().signal, undefined, ctx)).rejects.toThrow(/unused|continuation/i);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce(); expect(harness.shutdownTeammate).not.toHaveBeenCalled();
    expect(fs.readFileSync(inbox, "utf8")).toBe("retained");
  });

  it.each(["missing", "deleted", "expired", "corrupt", "incompatible"])("isolates %s continuation records from ordinary admission", async mode => {
    writeFavoriteLevels(); const saved = await savedContinuation(); const file = checkpointPath(saved.id);
    if (mode === "missing") fs.unlinkSync(file);
    if (mode === "deleted") await retireCheckpoint(saved.id, "deleted");
    if (mode === "expired") fs.writeFileSync(file, JSON.stringify({ ...saved, createdAt: saved.createdAt - 31 * 86_400_000, expiresAt: saved.expiresAt - 31 * 86_400_000 }));
    if (mode === "corrupt") fs.writeFileSync(file, "{corrupt");
    if (mode === "incompatible") fs.writeFileSync(file, JSON.stringify({ ...saved, version: 2 }));
    const capture = vi.spyOn(sourceIdentity, "captureSourceIdentity"); const harness = registerTools(); const ctx = makeCtx(); const tool = harness.tools.get("spawn_agent")!;
    await expect(tool.execute("continue", { name: "original", prompt: "Recheck", model_slot: "read-review", continue_from: saved.id }, new AbortController().signal, undefined, ctx)).rejects.toThrow(/checkpoint.*(unavailable|deleted|expired|corrupt|incompatible)/i);
    expect(teams.teamExists("session-test-session")).toBe(false); expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
    await tool.execute("ordinary", { name: "ordinary", prompt: "Work", model_slot: "read-review", metadata: { continue_from: saved.id } }, new AbortController().signal, undefined, ctx);
    const [, member, prompt] = harness.runReadAgentInProcess.mock.calls[0];
    expect(member.checkpointAssignment).toBeUndefined(); expect(prompt).toBe(`${member.peerPlan}\n\nWork`);
    expect(capture).not.toHaveBeenCalled(); expect(ctx.sessionManager.buildContextEntries).not.toHaveBeenCalled();
  });

  it.each(["deleted", "cancelled"])("drains past a %s queued continuation without source work or execution", async mode => {
    writeFavoriteLevels(); writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const saved = await savedContinuation(); const capture = vi.spyOn(sourceIdentity, "captureSourceIdentity").mockResolvedValue(checkpointSource());
    const harness = registerTools(); const ctx = makeCtx(); const tool = harness.tools.get("spawn_agent")!; const controller = new AbortController();
    await tool.execute("blocker", { name: "blocker", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, ctx);
    vi.spyOn(continuationRecipients, "freshContinuationName").mockReturnValue("successor");
    await tool.execute("continue", { name: "original", prompt: "Recheck", model_slot: "read-review", continue_from: saved.id }, controller.signal, undefined, ctx);
    if (mode === "deleted") await retireCheckpoint(saved.id, "deleted"); else controller.abort();
    await tool.execute("next", { name: "next", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, ctx);
    let launched!: (member: Member) => void; const started = new Promise<Member>(resolve => { launched = resolve; });
    harness.runReadAgentInProcess.mockImplementationOnce((_team, member) => { launched(member); return new Promise<void>(() => {}); });
    harness.completions.get("blocker")!(); expect((await started).name).toBe("next");
    expect(capture).not.toHaveBeenCalled(); expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2);
    expect((await teams.readConfig("session-test-session")).members.some(member => member.name === "successor")).toBe(false);
  });

  it("revalidates continuation source after queue delay", async () => {
    writeFavoriteLevels(); writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const saved = await savedContinuation(); const capture = vi.spyOn(sourceIdentity, "captureSourceIdentity").mockResolvedValue(checkpointSource());
    const harness = registerTools(); const ctx = makeCtx(); const tool = harness.tools.get("spawn_agent")!;
    await tool.execute("blocker", { name: "blocker", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, ctx);
    const queued = await tool.execute("continue", { name: "original", prompt: "Recheck", model_slot: "read-review", continue_from: saved.id }, new AbortController().signal, undefined, ctx);
    expect(queued.details.queued).toBe(true); expect(capture).not.toHaveBeenCalled();
    capture.mockResolvedValue(checkpointSource("b".repeat(64)));
    let launched!: (member: Member) => void; const started = new Promise<Member>(resolve => { launched = resolve; });
    harness.runReadAgentInProcess.mockImplementationOnce((_team, member) => { launched(member); return new Promise<void>(() => {}); });
    harness.completions.get("blocker")!(); const next = await started;
    expect(next.checkpointAssignment?.sourceBefore?.fingerprint).toBe("b".repeat(64));
    expect(next.checkpointAssignment?.revalidation).toEqual([expect.objectContaining({ reportId: saved.reportId, required: true })]);
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-extended-teams-public-agents-"));
    teamsRoot = path.join(root, "teams");
    tasksRoot = path.join(root, "tasks");
    fs.mkdirSync(teamsRoot, { recursive: true });
    fs.mkdirSync(tasksRoot, { recursive: true });
    installPathSpies();
    vi.spyOn(os, "homedir").mockReturnValue(root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  });

  it("registers the public spawn and status tools from team-tools", () => {
    const { tools } = registerTools();

    expect(Array.from(tools.keys()).sort()).toEqual(["get_agent_status", "spawn_agent", "spawn_swarm_agents"]);
  });

  it("shares all canonical batch assignments at first launch and preserves them through queueing", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const result = await harness.tools.get("spawn_swarm_agents")!.execute("peers", {
      defaults: { model_slot: "read-review" },
      agents: [{ name: "api-reader", prompt: "Read API contracts in src/api" }, { prompt: "Read callers in src/client; depends on api-reader" }],
    }, new AbortController().signal, undefined, makeCtx());
    const secondName = result.details.spawned[1].name;
    const [, firstMember, firstPrompt] = harness.runReadAgentInProcess.mock.calls[0];
    expect(firstMember.prompt).toBe("Read API contracts in src/api");
    expect(firstMember.peerPlan).toContain(secondName);
    expect(firstPrompt).toContain("Read callers in src/client; depends on api-reader");
    expect(firstPrompt).toContain("api-reader");
    harness.completions.get("api-reader")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    const [, secondMember, secondPrompt] = harness.runReadAgentInProcess.mock.calls[1];
    expect(secondMember.peerPlan).toBe(firstMember.peerPlan);
    expect(secondPrompt).toContain(firstMember.peerPlan!);
  });

  it("rejects duplicate canonical peer names before starting a batch", async () => {
    writeFavoriteLevels();
    const harness = registerTools();
    await expect(harness.tools.get("spawn_swarm_agents")!.execute("duplicate-plan", {
      defaults: { model_slot: "read-review" }, agents: [{ name: "same", prompt: "A" }, { name: "same", prompt: "B" }],
    }, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/duplicate/i);
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("persists fixed group slots and actual run identities before launching a batch", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 2, queueOverflow: true } });
    const { tools, runReadAgentInProcess, onCompletionGroupUse } = registerTools();
    const create = CompletionGroup.create;
    vi.spyOn(CompletionGroup, "create").mockImplementation(async options => {
      expect(onCompletionGroupUse).toHaveBeenCalledOnce();
      return create(options);
    });
    const launch = runReadAgentInProcess.getMockImplementation();
    if (!launch) throw new Error("Missing test launch boundary");
    const snapshots: CompletionGroupState[] = [];
    runReadAgentInProcess.mockImplementation((team, member, prompt, ctx, options) => {
      if (member.completionGroup) snapshots.push(new CompletionGroup(team, member.completionGroup.groupId).read());
      return launch(team, member, prompt, ctx, options);
    });
    const result = await tools.get("spawn_swarm_agents")!.execute("grouped", {
      completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" },
      agents: [{ name: "one", prompt: "First" }, { name: "two", prompt: "Second" }],
    }, new AbortController().signal, undefined, makeCtx());
    expect(snapshots).toHaveLength(2);
    for (const [index, [, member]] of runReadAgentInProcess.mock.calls.entries()) {
      expect(snapshots[index]).toMatchObject({ sealed: false });
      expect(snapshots[index].members[index]).toMatchObject({ status: "running", runId: member.lifecycleRunId, slotId: member.completionGroup?.slotId });
    }
    const g = new CompletionGroup(result.details.session, result.details.completionGroup.groupId);
    expect(g.read()).toMatchObject({ sealed: true, members: [{ status: "running" }, { status: "running" }] });
  });

  it("settles rejected and cancelled queued group slots without launching them", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const { tools, teamToolsRuntime, runReadAgentInProcess } = registerTools();
    const result = await tools.get("spawn_swarm_agents")!.execute("mixed-group", {
      completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" },
      agents: [{ name: "one", prompt: "Work" }, { name: "queued", prompt: "Work" },
        { name: "invalid", prompt: "Work", repair: { maxAttempts: 1 } }],
    }, new AbortController().signal, undefined, makeCtx());
    expect(result.details.completionGroup).toBeDefined();
    const g = new CompletionGroup(result.details.session, result.details.completionGroup.groupId);
    expect(g.read().members.map(m => m.status)).toEqual(["running", "queued", "rejected"]);
    expect(await teamToolsRuntime.cancelQueuedAgent(result.details.session, "queued")).toBe(true);
    expect(g.read().members.map(m => m.status)).toEqual(["running", "cancelled", "rejected"]);
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
  });

  it("reserves a queued name once across concurrent grouped batches", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const { tools, shutdown } = registerTools();
    await tools.get("spawn_agent")!.execute("busy", { name: "busy", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    const apply = CompletionGroup.prototype.apply;
    let arrivals = 0;
    let release!: () => void;
    const queuedTogether = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(CompletionGroup.prototype, "apply").mockImplementation(async function(this: CompletionGroup, event) {
      await apply.call(this, event);
      if (event.type === "queued") {
        if (++arrivals === 2) release();
        await queuedTogether;
      }
    });
    const params = { completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" }, agents: [{ name: "same", prompt: "Work" }] };
    const results = await Promise.all(["first", "second"].map(id => tools.get("spawn_swarm_agents")!.execute(id, params, new AbortController().signal, undefined, makeCtx())));
    await shutdown();
    expect(results.map(result => result.details.spawned.length).sort()).toEqual([0, 1]);
    expect(results.flatMap(result => result.details.failed)).toHaveLength(1);
  });

  it("settles the exact queued admission when cancellation contends with its journal binding", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const params = {
      completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" },
      agents: [{ name: "busy", prompt: "Work" }, { name: "queued", prompt: "Work" }],
    };
    const swarm = harness.tools.get("spawn_swarm_agents")!;
    const result = await swarm.execute("cancel-binding", params, new AbortController().signal, undefined, makeCtx());
    const g = new CompletionGroup(result.details.session, result.details.completionGroup.groupId);
    const queued = g.read().members[1];
    const busyResult = createReportResult(g.teamName, "busy", g.read().members[0].runId!, { outcome: "succeeded" });
    await appendTeamReportEvent(g.teamName, { agentName: "busy", status: "completed", source: "read-agent",
      report: "Busy assignment completed", result: busyResult, completionGroup: g.binding(0) });
    await g.recordReport(g.binding(0).slotId, busyResult, "completed");

    const bindingStarted = Promise.withResolvers<void>();
    const bindingGate = Promise.withResolvers<void>();
    const cancellationContended = Promise.withResolvers<void>();
    const rolledBack = Promise.withResolvers<string>();
    const withLock = locks.withLock;
    let heldAdmission = false;
    vi.spyOn(locks, "withLock").mockImplementation((lockPath, change, retries) => {
      if (lockPath !== g.journalPath || heldAdmission) return withLock(lockPath, change, retries);
      heldAdmission = true;
      return withLock(lockPath, async () => {
        bindingStarted.resolve();
        await bindingGate.promise;
        return change();
      }, retries);
    });
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      try { return write(file, data, options); }
      catch (error) {
        if (file === `${g.journalPath}.lock` && (error as NodeJS.ErrnoException).code === "EEXIST") {
          cancellationContended.resolve();
        }
        throw error;
      }
    });
    const remove = teams.removeMemberMatchingRun;
    vi.spyOn(teams, "removeMemberMatchingRun").mockImplementation(async (team, name, run) => {
      const removed = await remove(team, name, run);
      if (name === "queued") rolledBack.resolve(run);
      return removed;
    });

    harness.completions.get("busy")!();
    await bindingStarted.promise;
    expect(g.read().members[1]).toEqual(queued);
    const cancelling = Promise.resolve(harness.teamToolsRuntime.cancelQueuedAgent(g.teamName, "queued"))
      .then(value => ({ value }), error => ({ error: String(error) }));
    try {
      // The real lock has rejected cancellation's exclusive create while admission
      // still holds it, before publishing running. No await-order guess or sleep.
      await cancellationContended.promise;
      expect(g.read().members[1].runId).toBeUndefined();
    } finally {
      bindingGate.resolve();
    }
    const cancellation = await cancelling;
    const runId = await rolledBack.promise;
    expect.soft(cancellation).toEqual({ value: true });
    const restored = new CompletionGroup(g.teamName, g.groupId).read();
    expect.soft(restored.members[1]).toMatchObject({ status: "cancelled", slotId: queued.slotId, queueId: queued.queueId, runId });
    expect.soft(restored.deliveries).toMatchObject([{ kind: "settled", status: "enqueued" }]);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect((await teams.readConfig(g.teamName)).members.some(member => member.name === "queued")).toBe(false);
    const indexes = (await messaging.readInbox(g.teamName, "team-lead", false, false)).filter(message => message.metadata?.completionGroup);
    expect.soft(indexes).toHaveLength(1);
    if (indexes[0]) expect(JSON.parse(indexes[0].text).members[1]).toMatchObject({ status: "cancelled", runId });
    const replay = await swarm.execute("cancel-binding", params, new AbortController().signal, undefined, makeCtx());
    expect(replay.details.idempotent).toBe(true);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    await harness.shutdown();
  });

  it.each(["replacement", "late-failure"])("settles grouped queues after %s without losing the early failure decision", async condition => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const params = { completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" },
      agents: [{ name: "busy", prompt: "Work" }, { name: "queued", prompt: "Work" }] };
    const result = await harness.tools.get("spawn_swarm_agents")!.execute("late-queue", params, new AbortController().signal, undefined, makeCtx());
    const g = new CompletionGroup(result.details.session, result.details.completionGroup.groupId);
    if (condition === "replacement") {
      await harness.tools.get("spawn_agent")!.execute("replace", { name: "queued", prompt: "Other work", model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
      expect(harness.teamToolsRuntime.cancelQueuedAgent(result.details.session, "queued")).toBe(true);
    } else {
      vi.spyOn(teams, "addMember").mockRejectedValueOnce(new Error("Late admission failure"));
      const markEnqueued = CompletionGroup.prototype.markEnqueued;
      const notified = new Promise<void>(resolve => {
        vi.spyOn(CompletionGroup.prototype, "markEnqueued").mockImplementationOnce(async function(this: CompletionGroup, id) {
          await markEnqueued.call(this, id);
          resolve();
        });
      });
      harness.completions.get("busy")!();
      await notified;
    }
    await harness.shutdown();
    expect(g.read().members[1].status).toBe(condition === "replacement" ? "cancelled" : "rejected");
    expect(await g.prepareDeliveries()).toEqual([]);
    const indexes = (await messaging.readInbox(result.details.session, "team-lead", false, false)).filter(message => message.metadata?.completionGroup);
    expect(indexes).toHaveLength(condition === "replacement" ? 0 : 1);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
  });

  it("does not relaunch a replayed batch or accept a changed assignment", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess, shutdownTeammate } = registerTools();
    const swarm = tools.get("spawn_swarm_agents")!;
    const params = { completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" }, agents: [{ prompt: "Original" }] };
    const first = await swarm.execute("same-batch", params, new AbortController().signal, undefined, makeCtx());
    const replay = await swarm.execute("same-batch", params, new AbortController().signal, undefined, makeCtx());
    expect(first.details.completionGroup).toBeDefined();
    expect(replay.details.completionGroup.groupId).toBe(first.details.completionGroup.groupId);
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect(shutdownTeammate).not.toHaveBeenCalled();
    await expect(swarm.execute("same-batch", { ...params, agents: [{ prompt: "Different" }] },
      new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/binding/i);
  });

  it("refuses missing group history still referenced by an admitted member", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    const swarm = tools.get("spawn_swarm_agents")!;
    const params = { completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" }, agents: [{ name: "one", prompt: "Work" }] };
    const first = await swarm.execute("lost-group", params, new AbortController().signal, undefined, makeCtx());
    expect(first.details.completionGroup).toBeDefined();
    const g = new CompletionGroup(first.details.session, first.details.completionGroup.groupId);
    fs.unlinkSync(g.journalPath);
    await expect(swarm.execute("lost-group", params, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/unavailable/i);
    expect(fs.existsSync(g.journalPath)).toBe(false);
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
  });

  it("preserves a queued-only group when its journal is missing on replay", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    await harness.tools.get("spawn_agent")!.execute("busy", { name: "busy", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    const swarm = harness.tools.get("spawn_swarm_agents")!;
    const params = { completion_group: { delivery: "all-settled" }, agents: [{ name: "queued", prompt: "Work", model_slot: "read-review" }] };
    const first = await swarm.execute("queued-only", params, new AbortController().signal, undefined, makeCtx());
    const group = new CompletionGroup(first.details.session, first.details.completionGroup.groupId);
    const journal = fs.readFileSync(group.journalPath);
    fs.unlinkSync(group.journalPath);
    try {
      await expect(swarm.execute("queued-only", params, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/unavailable/i);
      expect(fs.existsSync(group.journalPath)).toBe(false);
      expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    } finally {
      fs.writeFileSync(group.journalPath, journal);
      await harness.shutdown();
    }
  });

  it.each(["report", "inbox", "session"])("refuses missing group history referenced only by archived %s ownership", async reference => {
    writeFavoriteLevels();
    const harness = registerTools();
    let entries: unknown[] = [];
    const ctx = { ...makeCtx(), sessionManager: { ...makeCtx().sessionManager, getBranch: () => entries } };
    const swarm = harness.tools.get("spawn_swarm_agents")!;
    const params = { completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" }, agents: [{ name: "one", prompt: "Work" }] };
    const first = await swarm.execute("archived-group", params, new AbortController().signal, undefined, ctx);
    const binding = first.details.completionGroup;
    const g = new CompletionGroup(first.details.session, binding.groupId);
    if (reference === "report") await appendTeamReportEvent(first.details.session, { agentName: "one", status: "completed",
      source: "read-agent", report: "Full saved report", completionGroup: g.binding(0) });
    else if (reference === "inbox") {
      await messaging.sendPlainMessage(first.details.session, "system", "team-lead", "Saved index", "Saved index", undefined,
        { metadata: { completionGroup: binding } });
      const inbox = JSON.parse(fs.readFileSync(path.join(teamsRoot, first.details.session, "inboxes", "team-lead.json"), "utf8"));
      expect(inbox[0].metadata.completionGroup.groupId).toBe(binding.groupId);
    } else entries = [{ message: { details: { completionGroup: binding } } }];
    await teams.removeMember(first.details.session, "one");
    harness.runningReadAgents.clear();
    fs.unlinkSync(g.journalPath);
    await expect(swarm.execute("archived-group", params, new AbortController().signal, undefined, ctx)).rejects.toThrow(/unavailable/i);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(g.journalPath)).toBe(false);
  });

  it("records suppression separately and ignores agent metadata claiming group authority", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    const result = await tools.get("spawn_swarm_agents")!.execute("suppressed-group", {
      completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" },
      agents: [{ name: "one", prompt: "Work", metadata: { piPromptPlanning: { version: 1 } } }],
    }, new AbortController().signal, undefined, makeCtx());
    expect(result.details.completionGroup).toBeDefined();
    const g = new CompletionGroup(result.details.session, result.details.completionGroup.groupId);
    expect(g.read().members[0].suppressed).toBe(true);
    await tools.get("spawn_agent")!.execute("ordinary", {
      name: "ordinary", prompt: "Work", model_slot: "read-review", metadata: { completionGroup: g.binding(0) },
    }, new AbortController().signal, undefined, makeCtx());
    expect(runReadAgentInProcess.mock.calls[1][1].completionGroup).toBeUndefined();
  });

  it("cancels outstanding grouped queue entries on session shutdown", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const { tools, shutdown, runReadAgentInProcess } = registerTools();
    const result = await tools.get("spawn_swarm_agents")!.execute("shutdown-group", {
      completion_group: { delivery: "all-settled" }, defaults: { model_slot: "read-review" },
      agents: [{ name: "one", prompt: "Work" }, { name: "queued", prompt: "Work" }],
    }, new AbortController().signal, undefined, makeCtx());
    expect(result.details.completionGroup).toBeDefined();
    await shutdown();
    const g = new CompletionGroup(result.details.session, result.details.completionGroup.groupId);
    expect(g.read().members[1]).toMatchObject({ status: "cancelled" });
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
  });

  it.each(["read-review", "write-feature"])("captures checkpoint assignments for an admitted %s run", async model_slot => {
    writeFavoriteLevels();
    const capture = vi.spyOn(sourceIdentity, "captureSourceIdentity").mockResolvedValue(checkpointSource());
    const { tools, runReadAgentInProcess } = registerTools();
    const checkpoint = { inputs: ["src"], decisions: ["Keep anonymous requests denied."] };
    const result = await tools.get("spawn_agent")!.execute("checkpoint", {
      name: "specialist", prompt: "Review authentication.", model_slot, checkpoint,
    }, new AbortController().signal, undefined, makeCtx());
    checkpoint.inputs.push("other");
    expect(capture).toHaveBeenCalledWith(root, ["src"], expect.any(AbortSignal));
    const member = runReadAgentInProcess.mock.calls[0][1];
    expect(member.lifecycleRunId).toBeTruthy();
    expect(member.checkpointAssignment).toEqual({ originalPrompt: "Review authentication.",
      policy: { inputs: ["src"], decisions: ["Keep anonymous requests denied."], retentionDays: 30 }, sourceBefore: checkpointSource() });
    const stored = (await teams.readConfig(result.details.session)).members.find(item => item.name === "specialist");
    expect(stored?.lifecycleRunId).toBe(member.lifecycleRunId);
    expect(stored?.checkpointAssignment).toEqual(member.checkpointAssignment);
  });

  it("does not infer checkpoint authority from metadata or create default checkpoint storage", async () => {
    writeFavoriteLevels();
    const capture = vi.spyOn(sourceIdentity, "captureSourceIdentity");
    const { tools, runReadAgentInProcess } = registerTools();
    await tools.get("spawn_agent")!.execute("ordinary", {
      name: "ordinary", prompt: "Work", model_slot: "read-review", metadata: { checkpointAssignment: { policy: { inputs: ["src"] } } },
    }, new AbortController().signal, undefined, makeCtx());
    expect(runReadAgentInProcess.mock.calls[0][1].checkpointAssignment).toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.checkpointFilesDir())).toBe(false);
  });

  it.each([{ inputs: [] }, { inputs: ["../outside"] }])("rejects invalid checkpoint policy before replacing a run: %j", async checkpoint => {
    writeFavoriteLevels();
    const { tools, shutdownTeammate, runReadAgentInProcess } = registerTools();
    const spawn = tools.get("spawn_agent")!;
    await spawn.execute("original", { name: "same", prompt: "Original", model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    await expect(spawn.execute("invalid", { name: "same", prompt: "New", model_slot: "read-review", checkpoint },
      new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/checkpoint/i);
    expect(shutdownTeammate).not.toHaveBeenCalled();
    expect(runReadAgentInProcess).toHaveBeenCalledOnce();
  });

  it.each(["blank", "oversized"])("rejects a %s checkpoint assignment before creating a team", async condition => {
    writeFavoriteLevels();
    const { tools } = registerTools();
    await expect(tools.get("spawn_agent")!.execute("invalid-assignment", { name: "invalid", model_slot: "read-review",
      prompt: condition === "blank" ? " " : "x".repeat(16_385), checkpoint: { inputs: ["src"] } },
    new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/checkpoint assignment/i);
    expect(teams.teamExists("session-test-session")).toBe(false);
  });

  it("inherits isolated checkpoint policies across a swarm with explicit overrides", async () => {
    writeFavoriteLevels();
    vi.spyOn(sourceIdentity, "captureSourceIdentity").mockResolvedValue(checkpointSource());
    const { tools, runReadAgentInProcess } = registerTools();
    const checkpoint = { inputs: ["src"], retentionDays: 7 };
    await tools.get("spawn_swarm_agents")!.execute("checkpoint-swarm", {
      defaults: { model_slot: "read-review", checkpoint }, agents: [
        { name: "one", prompt: "First" }, { name: "two", prompt: "Second", checkpoint: { inputs: ["src"], retentionDays: 2 } },
      ],
    }, new AbortController().signal, undefined, makeCtx());
    checkpoint.retentionDays = 365;
    expect(runReadAgentInProcess.mock.calls.map(([, member]) => member.checkpointAssignment?.policy.retentionDays)).toEqual([7, 2]);
    expect(runReadAgentInProcess.mock.calls.map(([, member]) => member.checkpointAssignment?.originalPrompt)).toEqual(["First", "Second"]);
  });

  it("captures checkpoint source when queued work launches, not when it is queued", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const capture = vi.spyOn(sourceIdentity, "captureSourceIdentity").mockResolvedValue(checkpointSource());
    const harness = registerTools();
    const spawn = harness.tools.get("spawn_agent")!;
    await spawn.execute("busy", { name: "busy", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    const checkpoint = { inputs: ["src"] };
    const queued = await spawn.execute("queued", { name: "queued", prompt: "Review", model_slot: "read-review", checkpoint },
      new AbortController().signal, undefined, makeCtx());
    expect(queued.details.queued).toBe(true);
    expect(capture).not.toHaveBeenCalled();
    checkpoint.inputs.push("other");
    capture.mockResolvedValue(checkpointSource("b".repeat(64)));
    harness.completions.get("busy")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    await harness.shutdown();
    expect(capture).toHaveBeenCalledWith(root, ["src"], expect.any(AbortSignal));
    expect(harness.runReadAgentInProcess.mock.calls[1][1].checkpointAssignment?.sourceBefore?.fingerprint).toBe("b".repeat(64));
  });

  it.each(["shutdown", "tool", "stop"])("cancels checkpoint preparation on %s without a late launch", async reason => {
    writeFavoriteLevels();
    const harness = registerTools();
    const controller = new AbortController();
    let entered!: () => void;
    let release = () => {};
    let sourceSignal: AbortSignal | undefined;
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(sourceIdentity, "captureSourceIdentity").mockImplementation((_cwd, _inputs, signal) => {
      sourceSignal = signal;
      entered();
      return new Promise((resolve, reject) => {
        release = () => resolve(checkpointSource());
        signal?.addEventListener("abort", () => reject(new Error("Checkpoint preparation cancelled")), { once: true });
      });
    });
    const pending = harness.tools.get("spawn_agent")!.execute("preparing", {
      name: "preparing", prompt: "Review", model_slot: "read-review", checkpoint: { inputs: ["src"] },
    }, controller.signal, undefined, makeCtx()).then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    try {
      expect(await Promise.race([started.then(() => true), pending.then(() => false)])).toBe(true);
      if (reason === "shutdown") await harness.shutdown();
      else if (reason === "tool") controller.abort();
      else expect(await harness.teamToolsRuntime.cancelQueuedAgent("session-test-session", "preparing")).toBe(true);
      expect(sourceSignal?.aborted).toBe(true);
      expect((await pending).error).toBeDefined();
      expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
      expect((await teams.readConfig("session-test-session")).members.map(member => member.name)).toEqual(["team-lead"]);
    } finally { release(); await pending; await harness.shutdown(); }
  });

  it("keeps queued checkpoint cancellation authoritative after a late source result", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    let entered!: () => void;
    let release!: (source: sourceIdentity.SourceIdentity) => void;
    let signal: AbortSignal | undefined;
    const started = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(sourceIdentity, "captureSourceIdentity").mockImplementation((_cwd, _inputs, capturedSignal) => {
      signal = capturedSignal; entered(); return new Promise(resolve => { release = resolve; });
    });
    const spawn = harness.tools.get("spawn_agent")!;
    await spawn.execute("busy", { name: "busy", prompt: "Work", model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    await spawn.execute("queued", { name: "queued", prompt: "Review", model_slot: "read-review", checkpoint: { inputs: ["src"] } },
      new AbortController().signal, undefined, makeCtx());
    harness.completions.get("busy")!();
    await started;
    const cancelled = harness.teamToolsRuntime.cancelQueuedAgent("session-test-session", "queued");
    expect(signal?.aborted).toBe(true);
    release(checkpointSource());
    expect(await cancelled).toBe(true);
    await harness.shutdown();
    expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce();
    expect((await teams.readConfig("session-test-session")).members.map(member => member.name)).toEqual(["team-lead"]);
  });

  it("releases checkpoint admission capacity when source capture fails", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: false } });
    vi.spyOn(sourceIdentity, "captureSourceIdentity").mockRejectedValue(new Error("source moved"));
    const { tools, runReadAgentInProcess } = registerTools();
    const spawn = tools.get("spawn_agent")!;
    const request = { name: "same", prompt: "Review", model_slot: "read-review" };
    await expect(spawn.execute("failed", { ...request, checkpoint: { inputs: ["src"] } }, new AbortController().signal, undefined, makeCtx()))
      .rejects.toThrow("source moved");
    const result = await spawn.execute("retry", request, new AbortController().signal, undefined, makeCtx());
    expect(result.details.queued).toBe(false);
    expect(runReadAgentInProcess).toHaveBeenCalledOnce();
  });

  it("reserves the recipient while its checkpoint source is being captured", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess, shutdownTeammate } = registerTools();
    const spawn = tools.get("spawn_agent")!;
    const request = { name: "same", prompt: "Review", model_slot: "read-review" };
    vi.spyOn(sourceIdentity, "captureSourceIdentity").mockImplementation(async () => {
      await expect(spawn.execute("collision", request, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/admission.*in progress/i);
      return checkpointSource();
    });
    await spawn.execute("first", { ...request, checkpoint: { inputs: ["src"] } }, new AbortController().signal, undefined, makeCtx());
    expect(runReadAgentInProcess).toHaveBeenCalledOnce();
    expect(shutdownTeammate).not.toHaveBeenCalled();
  });

  it("routes trusted checkpoint admission through the same in-process assignment owner", async () => {
    writeFavoriteLevels();
    vi.spyOn(sourceIdentity, "captureSourceIdentity").mockResolvedValue(checkpointSource());
    teams.createTeam("session-test-session", "test-session", "lead", "", "provider/model");
    const harness = registerTools();
    await harness.emitAsync("pi-extended-teams:orchestration-request", { requestId: "trusted", type: "spawn_teammate_once",
      params: { team_name: "session-test-session", name: "trusted", prompt: "Review", model_slot: "reading-default",
        checkpoint: { inputs: ["src"] }, checks: [{ name: "tests", command: "check", timeoutSeconds: 2 }], repair: { maxAttempts: 1 } } });
    expect(harness.piEventEmit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response", expect.objectContaining({ ok: true }));
    expect(harness.runReadAgentInProcess.mock.calls[0][1]).toMatchObject({ modelSlot: "read-review", assignedChecks: [{ name: "tests" }],
      repairPolicy: { maxAttempts: 1 }, checkpointAssignment: { originalPrompt: "Review", sourceBefore: checkpointSource() } });
  });

  it("binds only explicit lead check and repair policies to the admitted run", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    const checks = [{ name: "tests", command: "authorized command", timeoutSeconds: 2 }];
    const repair = { maxAttempts: 1 };
    const spawn = tools.get("spawn_agent")!;
    await spawn.execute("checked", { name: "checked", prompt: "Work", model_slot: "read-review", checks, repair }, new AbortController().signal, undefined, makeCtx());
    await spawn.execute("ordinary", { name: "ordinary", prompt: "Work", model_slot: "read-review", metadata: { assignedChecks: checks, repairPolicy: repair } }, new AbortController().signal, undefined, makeCtx());
    checks[0].command = "changed after admission";
    repair.maxAttempts = 5;
    expect(runReadAgentInProcess.mock.calls[0][1]).toMatchObject({
      assignedChecks: [{ name: "tests", command: "authorized command", timeoutSeconds: 2 }], repairPolicy: { maxAttempts: 1 },
    });
    expect(runReadAgentInProcess.mock.calls[1][1].assignedChecks).toBeUndefined();
    expect(runReadAgentInProcess.mock.calls[1][1].repairPolicy).toBeUndefined();
    expect((await teams.readConfig("session-test-session")).members.find(member => member.name === "checked")?.repairPolicy)
      .toEqual({ maxAttempts: 1 });
    expect(spawn.parameters.properties.repair.properties.maxAttempts.maximum).toBe(5);
  });

  it("inherits swarm check and repair policies with explicit disable overrides", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    const checks = [{ name: "tests", command: "authorized command", timeoutSeconds: 2 }];
    const result = await tools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { model_slot: "read-review", checks, repair: { maxAttempts: 1 } },
      agents: [
        { name: "checked", prompt: "Work" },
        { name: "ordinary", prompt: "Work", checks: [], repair: { maxAttempts: 0 } },
        { name: "incompatible", prompt: "Work", checks: [] },
      ],
    }, new AbortController().signal, undefined, makeCtx());
    expect(runReadAgentInProcess.mock.calls[0][1]).toMatchObject({ assignedChecks: checks, repairPolicy: { maxAttempts: 1 } });
    expect(runReadAgentInProcess.mock.calls[1][1].assignedChecks).toBeUndefined();
    expect(runReadAgentInProcess.mock.calls[1][1].repairPolicy).toBeUndefined();
    expect(result.details.failed).toEqual([{ name: "incompatible", error: expect.stringMatching(/repair.*checks/i) }]);
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(2);
  });

  it.each([
    { repair: { maxAttempts: 1 } },
    { checks: [{ name: "tests", command: "check", timeoutSeconds: 2 }], repair: { maxAttempts: 6 } },
  ])("rejects invalid repair admission before launching: %j", async policy => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    await expect(tools.get("spawn_agent")!.execute("invalid", {
      name: "invalid", prompt: "Work", model_slot: "read-review", ...policy,
    }, new AbortController().signal, undefined, makeCtx())).rejects.toThrow(/repair/i);
    expect(runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("retains an isolated repair policy through queued admission", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const spawn = harness.tools.get("spawn_agent")!;
    const signal = new AbortController().signal;
    await spawn.execute("busy", { name: "busy", prompt: "Work", model_slot: "read-review" }, signal, undefined, makeCtx());
    const repair = { maxAttempts: 1 };
    const queued = await spawn.execute("queued", {
      name: "queued", prompt: "Work", model_slot: "read-review", repair,
      checks: [{ name: "tests", command: "check", timeoutSeconds: 2 }],
    }, signal, undefined, makeCtx());
    expect(queued.details.queued).toBe(true);
    repair.maxAttempts = 5;
    harness.completions.get("busy")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    expect(harness.runReadAgentInProcess.mock.calls[1][1]).toMatchObject({ name: "queued", repairPolicy: { maxAttempts: 1 } });
  });

  it.each([
    { checks: [{ name: "tests", command: "unauthorized command", timeoutSeconds: 2 }] },
    { repair: { maxAttempts: 1 } },
    { checkpoint: { inputs: ["src"] } },
  ])("refuses verification authority through a nested child's spawn tool: %j", async forbidden => {
    writeFavoriteLevels();
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const nested = harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session", parent, parentRunId: parent.lifecycleRunId!, outerCtx: makeCtx(),
    }).find(tool => tool.name === "spawn_agent")!;
    await expect(nested.execute("child", {
      name: "child", prompt: "Inspect", model_slot: "read-review", ...forbidden,
    })).rejects.toThrow(/checks|repair|checkpoint/);
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("includes queued edit agents in one-shot status snapshots", async () => {
    const { tools } = registerTools();
    teams.createTeam("session-test-session", "test-session", "lead-agent", "Pi session agents", "provider/model");
    await writeQueue.enqueueWriteSpawn("session-test-session", {
      name: "queued-writer",
      prompt: "edit the claimed file",
      cwd: root,
      modelSlot: "write-patch",
    });

    const result = await tools.get("get_agent_status")!.execute("status", {}, new AbortController().signal, undefined, makeCtx());

    expect(result.details.statuses).toEqual([
      expect.objectContaining({ name: "queued-writer", role: "write", phase: "queued", queuePosition: 1 }),
    ]);
  });

  it("publishes all canonical intent tiers, compatibility aliases, and agent-friendly defaults", () => {
    const { tools } = registerTools();
    const spawn = tools.get("spawn_agent")!;
    const swarm = tools.get("spawn_swarm_agents")!;
    const spawnSlot = spawn.parameters.properties.model_slot;
    const swarmDefaultSlot = swarm.parameters.properties.defaults.properties.model_slot;
    const swarmAgentSlot = swarm.parameters.properties.agents.items.properties.model_slot;
    const spawnNestedOptIn = spawn.parameters.properties.allow_nested_read_agents;
    const swarmDefaultNestedOptIn = swarm.parameters.properties.defaults.properties.allow_nested_read_agents;
    const swarmAgentNestedOptIn = swarm.parameters.properties.agents.items.properties.allow_nested_read_agents;
    const spawnSessionContext = spawn.parameters.properties.session_context;
    const swarmDefaultSessionContext = swarm.parameters.properties.defaults.properties.session_context;
    const swarmAgentSessionContext = swarm.parameters.properties.agents.items.properties.session_context;

    expect(FAVORITE_MODEL_SLOTS.filter((slot) => slot.startsWith("read-"))).toHaveLength(4);
    expect(FAVORITE_MODEL_SLOTS.filter((slot) => slot.startsWith("write-"))).toHaveLength(4);
    expect(spawnSlot.enum).toEqual(ACCEPTED_FAVORITE_MODEL_SLOTS);
    expect(spawnSlot.default).toBe("read-review");
    expect(swarmDefaultSlot.enum).toEqual(ACCEPTED_FAVORITE_MODEL_SLOTS);
    expect(swarmAgentSlot.enum).toEqual(ACCEPTED_FAVORITE_MODEL_SLOTS);
    expect(spawnNestedOptIn.default).toBe(false);
    expect(swarmDefaultNestedOptIn.default).toBe(false);
    expect(swarmAgentNestedOptIn.default).toBe(false);
    expect(spawnSessionContext.enum).toEqual(["none", "lazy"]);
    expect(spawnSessionContext.default).toBe("none");
    expect(swarmDefaultSessionContext.enum).toEqual(["none", "lazy"]);
    expect(swarmAgentSessionContext.enum).toEqual(["none", "lazy"]);
    expect(spawnSessionContext.description).toContain("on demand");
    expect(spawnNestedOptIn.description).toContain("write-feature/write-critical");
    expect(spawnSlot.description).toContain("read-review is the normal default");
    expect(spawnSlot.description).toContain("write-system owns a cross-cutting integration");
    expect(spawn.description).toContain("read-analyze for connected explanation/root cause");
    expect(spawn.description).toContain("relevant goal, decisions, prior attempts");
    expect(spawn.description).toContain("session_context=lazy");
    expect(spawn.description).toContain("end the turn so the automatic report can resume you");
    expect(spawn.description).toContain("One get_agent_status snapshot is allowed");
    expect(swarm.description).toContain("delegation-locked");
    expect(swarm.description).toContain("automatic reports");
  });

  it("spawn_agent creates an implicit current-session group and starts an in-process read agent by level", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess, adoptTeamAsLead, sessionCtx } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    const result = await tools.get("spawn_agent")!.execute("spawn", {
      name: "reader",
      prompt: "inspect one",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);

    expect(result.details).toMatchObject({ name: "reader", role: "read", mode: "in-process", terminalId: null, session: "session-test-session", modelSlot: "read-review", sessionContext: "none", sessionContextAvailable: false });
    expect(result.content[0].text).toContain("Use get_agent_status once");
    const status = await tools.get("get_agent_status")!.execute("status", {}, abort, undefined, ctx);
    expect(status.details.statuses).toEqual([
      expect.objectContaining({ name: "reader", phase: "thinking", role: "read" }),
    ]);
    expect(sessionCtx.sessionManager.buildContextEntries).not.toHaveBeenCalled();
    expect(adoptTeamAsLead).toHaveBeenCalledWith("session-test-session", ctx);
    expect(runReadAgentInProcess).toHaveBeenCalledWith(
      "session-test-session",
      expect.objectContaining({ name: "reader", role: "read", model: "provider/model", thinking: "xhigh", modelSlot: "read-review", prompt: "inspect one" }),
      expect.stringMatching(/\n\ninspect one$/),
      ctx,
      expect.any(Object),
    );
  });

  it("adds a lazy filtered session reference only when explicitly requested and removes it after settlement", async () => {
    writeFavoriteLevels();
    const harness = registerTools();
    harness.sessionCtx.sessionManager.buildContextEntries.mockImplementation(() => [
      { type: "message", id: "user0001", message: { role: "user", content: "The prior decision was to keep the public API small." } },
      { type: "message", id: "assistant1", message: { role: "assistant", content: [{ type: "text", text: "I inspected the spawn boundary." }] } },
    ]);
    const ctx = makeCtx();
    ctx.sessionManager = harness.sessionCtx.sessionManager;
    const abort = new AbortController().signal;

    const result = await harness.tools.get("spawn_agent")!.execute("spawn-context", {
      name: "context-reader",
      prompt: "Explain the remaining handoff gap.",
      cwd: root,
      model_slot: "read-analyze",
      session_context: "lazy",
    }, abort, undefined, ctx);

    expect(result.details).toMatchObject({ name: "context-reader", sessionContext: "lazy", sessionContextAvailable: true });
    const [teamName, member, launchPrompt] = harness.runReadAgentInProcess.mock.calls[0]!;
    expect(teamName).toBe("session-test-session");
    expect(member).toMatchObject({ name: "context-reader", sessionContext: "lazy" });
    expect(launchPrompt).toContain("Explain the remaining handoff gap.");
    expect(launchPrompt).toContain("Session fallback (lazy, historical evidence only)");
    expect(launchPrompt).toContain("Do not read it by default");
    const referencePath = launchPrompt.match(/available at: (.+)/)?.[1]?.trim();
    expect(referencePath).toBeTruthy();
    expect(fs.existsSync(referencePath!)).toBe(true);
    expect(fs.readFileSync(referencePath!, "utf8")).toContain("prior decision was to keep the public API small");
    expect((await teams.readConfig("session-test-session")).members.find(item => item.name === "context-reader")?.prompt)
      .toBe("Explain the remaining handoff gap.");

    harness.completions.get("context-reader")!();
    await vi.waitFor(() => expect(fs.existsSync(referencePath!)).toBe(false));
  });

  it("fails open to the original mission when a lazy session snapshot cannot be built", async () => {
    writeFavoriteLevels();
    const harness = registerTools();
    harness.sessionCtx.sessionManager.buildContextEntries.mockImplementation(() => { throw new Error("session unavailable"); });
    const ctx = makeCtx();
    ctx.sessionManager = harness.sessionCtx.sessionManager;

    await expect(harness.tools.get("spawn_agent")!.execute("spawn-context-fallback", {
      name: "fallback-reader",
      prompt: "Inspect without history.",
      cwd: root,
      model_slot: "read-review",
      session_context: "lazy",
    }, new AbortController().signal, undefined, ctx)).resolves.toMatchObject({
      details: { name: "fallback-reader", sessionContext: "lazy", sessionContextAvailable: false },
    });

    expect(harness.runReadAgentInProcess).toHaveBeenCalledWith(
      "session-test-session",
      expect.objectContaining({ name: "fallback-reader", sessionContext: "lazy", prompt: "Inspect without history." }),
      expect.stringMatching(/\n\nInspect without history\.$/),
      ctx,
      expect.any(Object),
    );
  });

  it("applies swarm lazy defaults with per-agent opt-out and supports write tiers", async () => {
    writeFavoriteLevels();
    const harness = registerTools();
    harness.sessionCtx.sessionManager.buildContextEntries.mockImplementation(() => [
      { type: "message", id: "prior", message: { role: "user", content: "Prior decision" } },
    ]);
    const ctx = makeCtx();
    ctx.sessionManager = harness.sessionCtx.sessionManager;
    const swarm = await harness.tools.get("spawn_swarm_agents")!.execute("swarm-context", {
      defaults: { model_slot: "read-review", cwd: root, session_context: "lazy" },
      agents: [
        { name: "swarm-lazy", prompt: "Use fallback only if blocked." },
        { name: "swarm-none", prompt: "Work independently.", session_context: "none" },
      ],
    }, new AbortController().signal, undefined, ctx);

    expect(swarm.details.spawned).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "swarm-lazy", sessionContext: "lazy", sessionContextAvailable: true }),
      expect.objectContaining({ name: "swarm-none", sessionContext: "none", sessionContextAvailable: false }),
    ]));
    expect(harness.runReadAgentInProcess.mock.calls.find(call => call[1].name === "swarm-lazy")?.[2])
      .toContain("Session fallback (lazy, historical evidence only)");
    expect(harness.runReadAgentInProcess.mock.calls.find(call => call[1].name === "swarm-none")?.[2])
      .toMatch(/\n\nWork independently\.$/);

    const write = await harness.tools.get("spawn_agent")!.execute("write-context", {
      name: "writer-context",
      prompt: "Edit only the claimed file.",
      cwd: root,
      model_slot: "write-patch",
      session_context: "lazy",
    }, new AbortController().signal, undefined, ctx);
    expect(write.details).toMatchObject({ role: "write", sessionContext: "lazy", sessionContextAvailable: true });
    const writerStatus = await harness.tools.get("get_agent_status")!.execute("writer-status", {
      agent_name: "writer-context",
    }, new AbortController().signal, undefined, ctx);
    expect(writerStatus.details.statuses).toEqual([
      expect.objectContaining({ name: "writer-context", role: "write", phase: "thinking" }),
    ]);
    expect(harness.runReadAgentInProcess.mock.calls.find(call => call[1].name === "writer-context")?.[2])
      .toContain("Session fallback (lazy, historical evidence only)");
  });

  it("removes lazy references after synchronous and asynchronous launch failures", async () => {
    writeFavoriteLevels();
    const harness = registerTools();
    harness.sessionCtx.sessionManager.buildContextEntries.mockImplementation(() => [
      { type: "message", id: "prior", message: { role: "user", content: "Prior decision" } },
    ]);
    const ctx = makeCtx();
    ctx.sessionManager = harness.sessionCtx.sessionManager;
    let synchronousPath = "";
    harness.runReadAgentInProcess.mockImplementationOnce((_team, _member, prompt) => {
      synchronousPath = prompt.match(/available at: (.+)/)?.[1]?.trim() || "";
      throw new Error("synchronous launch failure");
    });
    await expect(harness.tools.get("spawn_agent")!.execute("sync-failure", {
      name: "sync-failure",
      prompt: "Inspect.",
      cwd: root,
      model_slot: "read-review",
      session_context: "lazy",
    }, new AbortController().signal, undefined, ctx)).rejects.toThrow("synchronous launch failure");
    expect(synchronousPath).not.toBe("");
    expect(fs.existsSync(synchronousPath)).toBe(false);

    let asynchronousPath = "";
    harness.runReadAgentInProcess.mockImplementationOnce((_team, _member, prompt) => {
      asynchronousPath = prompt.match(/available at: (.+)/)?.[1]?.trim() || "";
      return Promise.reject(new Error("asynchronous launch failure"));
    });
    await expect(harness.tools.get("spawn_agent")!.execute("async-failure", {
      name: "async-failure",
      prompt: "Inspect.",
      cwd: root,
      model_slot: "read-review",
      session_context: "lazy",
    }, new AbortController().signal, undefined, ctx)).resolves.toMatchObject({
      details: { sessionContextAvailable: true },
    });
    await vi.waitFor(() => expect(fs.existsSync(asynchronousPath)).toBe(false));
  });

  it("launches current-session spawn_agent requests with fallback model and nested-read opt-in", async () => {
    const harness = registerTools();
    const ctx = makeCtx();

    await harness.emitAsync("pi-extended-teams:orchestration-request", {
      requestId: "current-session-writer",
      type: "spawn_agent",
      params: {
        name: "current-session-writer",
        prompt: "Implement the claimed change.",
        cwd: root,
        model_slot: "write-critical",
        allow_nested_read_agents: true,
      },
      ctx,
    });

    expect(harness.piEventEmit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response", expect.objectContaining({
      requestId: "current-session-writer",
      type: "spawn_agent",
      ok: true,
      details: expect.objectContaining({
        name: "current-session-writer",
        role: "write",
        model: "provider/model",
        modelSource: "current",
        session: "session-test-session",
      }),
      content: expect.any(Array),
    }));
    const member = harness.runReadAgentInProcess.mock.calls[0]![1];
    expect(member).toMatchObject({
      name: "current-session-writer",
      delegationDepth: 0,
      allowNestedReadAgents: true,
      modelSlot: "write-critical",
    });
    expect(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent: member,
      parentRunId: member.lifecycleRunId!,
      outerCtx: ctx,
    })).not.toEqual([]);
  });

  it("forwards nested-read opt-in through named-team spawn_teammate_once requests", async () => {
    writeFavoriteLevels();
    const harness = registerTools();
    const ctx = makeCtx();
    teams.createTeam("named-team", "test-session", "lead-agent", "Named team", "provider/model");

    await harness.emitAsync("pi-extended-teams:orchestration-request", {
      requestId: "named-team-writer",
      type: "spawn_teammate_once",
      params: {
        team_name: "named-team",
        name: "named-team-writer",
        prompt: "Implement the claimed change.",
        cwd: root,
        model_slot: "write-critical",
        allow_nested_read_agents: true,
      },
      ctx,
    });

    expect(harness.piEventEmit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response", expect.objectContaining({
      requestId: "named-team-writer",
      type: "spawn_teammate_once",
      ok: true,
      details: expect.objectContaining({ agentId: "named-team-writer@named-team", role: "write" }),
      content: expect.any(Array),
    }));
    expect(harness.runReadAgentInProcess.mock.calls[0]![1]).toMatchObject({
      name: "named-team-writer",
      delegationDepth: 0,
      allowNestedReadAgents: true,
      modelSlot: "write-critical",
    });
  });

  it("uses the locked session pair for ensure_team defaults", async () => {
    const sessionPair = { model: "session/model", thinking: "xhigh" };
    writeGlobalSettings({ allowedModelChoices: [sessionPair] });
    const harness = registerTools();
    const ctx: any = makeCtx();
    ctx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(sessionPair));
    ctx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "provider", id: "model", reasoning: true },
      { provider: "session", id: "model", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ]);

    await harness.emitAsync("pi-extended-teams:orchestration-request", {
      requestId: "ensure-session", type: "ensure_team",
      params: { team_name: "session-policy-team", default_model_slot: "read-review" }, ctx,
    });

    expect((await teams.readConfig("session-policy-team")).defaultModel).toBe("session/model");


    await harness.emitAsync("pi-extended-teams:orchestration-request", {
      requestId: "ensure-direct-empty", type: "ensure_team",
      params: { team_name: "direct-empty-team", default_model_slot: "read-review", model: "" }, ctx,
    });
    expect(harness.piEventEmit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response", expect.objectContaining({
      requestId: "ensure-direct-empty",
      ok: false,
      error: expect.stringContaining("must use default_model_slot only"),
    }));
  });

  it("canonicalizes persisted legacy model slots when reusing an existing member", async () => {
    const { runReadAgentInProcess, emitAsync, piEventEmit } = registerTools();
    const ctx = makeCtx();
    teams.createTeam("session-test-session", "test-session", "lead-agent", "Pi session agents", "provider/model");
    await teams.addMember("session-test-session", {
      agentId: "writer@session-test-session",
      name: "writer",
      agentType: "teammate",
      role: "write",
      model: "provider/model",
      thinking: "high",
      modelSlot: "writing-hard",
      joinedAt: Date.now(),
      tmuxPaneId: "%1",
      cwd: root,
      subscriptions: [],
      isActive: true,
    });

    await emitAsync("pi-extended-teams:orchestration-request", {
      requestId: "reuse-writer",
      type: "spawn_teammate_once",
      params: {
        team_name: "session-test-session",
        name: "writer",
        prompt: "continue existing work",
        cwd: root,
        model_slot: "writing-hard",
      },
      ctx,
    });

    expect(piEventEmit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response", expect.objectContaining({
      requestId: "reuse-writer",
      ok: true,
      details: expect.objectContaining({
        existing: true,
        idempotent: true,
        requestedModelSlot: "write-system",
        modelSlot: "write-system",
        role: "write",
      }),
    }));
    expect(runReadAgentInProcess).not.toHaveBeenCalled();
    expect((await teams.readConfig("session-test-session")).members.find((member) => member.name === "writer")?.modelSlot).toBe("writing-hard");
  });

  it("canonicalizes legacy requested slots and re-resolves queued writers from the current policy", async () => {
    writeGlobalSettings({ favoriteModels: {} });
    const { runReadAgentInProcess, emitAsync, piEventEmit } = registerTools();
    const ctx: any = makeCtx();
    ctx.thinkingLevel = "high";
    teams.createTeam("session-test-session", "test-session", "lead-agent", "Pi session agents", "provider/team-default");
    await writeQueue.enqueueWriteSpawn("session-test-session", {
      name: "writer",
      prompt: "continue queued work",
      cwd: root,
      modelSlot: "writing-hard",
    });

    await emitAsync("pi-extended-teams:orchestration-request", {
      requestId: "reuse-queued-writer",
      type: "spawn_teammate_once",
      params: {
        team_name: "session-test-session",
        name: "writer",
        prompt: "continue queued work",
        cwd: root,
        model_slot: "writing-hard",
      },
      ctx,
    });

    expect(piEventEmit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response", expect.objectContaining({
      requestId: "reuse-queued-writer",
      ok: true,
      details: expect.objectContaining({
        queued: true,
        existing: true,
        idempotent: true,
        requestedModelSlot: "write-system",
        modelSlot: "write-system",
        model: "provider/model",
        thinking: "high",
        modelSource: "current",
        role: "write",
      }),
    }));
    expect(runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("rejects a public same-name spawn during quarantine and succeeds after old settlement", async () => {
    vi.useFakeTimers();
    try {
      writeFavoriteLevels();
      const { tools, runningReadAgents, runReadAgentInProcess, shutdownTeammate } = registerTools();
      const ctx = makeCtx();
      const abort = new AbortController().signal;
      const params = {
        name: "reader",
        prompt: "inspect one",
        cwd: root,
        model_slot: "read-review",
      };

      await tools.get("spawn_agent")!.execute("spawn-1", params, abort, undefined, ctx);
      const oldState = runningReadAgents.get("session-test-session:reader")!;
      let settleDelivery!: () => void;
      oldState.messageDeliveryTail = new Promise<void>((resolve) => { settleDelivery = resolve; });
      oldState.session = {
        hasExtensionHandlers: vi.fn(() => false),
        clearQueue: vi.fn(() => ({ steering: [], followUp: [] })),
        abort: vi.fn(async () => {}),
        dispose: vi.fn(),
      } as any;
      const lifecycle = createLifecycleRuntime({
        isTeammate: false,
        terminal: null,
        runningReadAgents,
        readAgentKey: (teamName, agentName) => `${teamName}:${agentName}`,
        isCurrentReadAgentRun: (key, state) => runningReadAgents.get(key) === state,
        renderReadAgentStatus: vi.fn(),
        drainWriteQueue: vi.fn(async () => {}),
        getSessionCwd: () => root,
        getTeamName: () => "session-test-session",
      });
      shutdownTeammate.mockImplementation(lifecycle.shutdownTeammate as any);
      // Simulate an inactive-update implementation that reports success without
      // writing. Matching removal closes admission, but the run fence must stay.
      vi.spyOn(teams, "updateMember").mockResolvedValueOnce();

      const retry = tools.get("spawn_agent")!.execute("spawn-2", params, abort, undefined, ctx);
      const retryRejection = expect(retry).rejects.toThrow("Retry after lifecycle cleanup settles");
      await vi.advanceTimersByTimeAsync(NESTED_SESSION_TEARDOWN_TIMEOUT_MS);
      await retryRejection;
      expect(oldState.teardownState).toBe("quarantined");
      expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
      expect(runningReadAgents.get("session-test-session:reader")).toBe(oldState);
      expect((await teams.readConfig("session-test-session")).members.some(member => member.name === "reader")).toBe(false);
      await expect(readLifecycleTombstone("session-test-session", "reader")).resolves.toMatchObject({
        status: "occupied",
        tombstone: { runId: oldState.runId },
      });

      await expect(tools.get("spawn_agent")!.execute("spawn-fenced", params, abort, undefined, ctx))
        .rejects.toThrow("lifecycle-quarantined");
      expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
      expect(runningReadAgents.get("session-test-session:reader")).toBe(oldState);

      settleDelivery();
      await oldState.teardownFinalizationPromise;
      expect(runningReadAgents.has("session-test-session:reader")).toBe(false);
      expect((await teams.readConfig("session-test-session")).members.some(member => member.name === "reader")).toBe(false);
      await expect(readLifecycleTombstone("session-test-session", "reader")).resolves.toEqual({ status: "absent" });

      await expect(tools.get("spawn_agent")!.execute("spawn-3", params, abort, undefined, ctx)).resolves.toMatchObject({
        details: { name: "reader", role: "read" },
      });
      expect(runReadAgentInProcess).toHaveBeenCalledTimes(2);
      expect(runningReadAgents.get("session-test-session:reader")?.runId).not.toBe(oldState.runId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts legacy public/settings aliases and normalizes spawned members", async () => {
    writeGlobalSettings({
      favoriteModels: {
        "reading-fast": { model: "provider/model", thinking: "low" },
      },
    });
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    const result = await tools.get("spawn_agent")!.execute("spawn", {
      name: "fast-reader",
      prompt: "inspect quickly",
      cwd: root,
      model_slot: "reading-fast",
    }, abort, undefined, ctx);

    expect(result.details).toMatchObject({ modelSource: "favorite-slot", modelSlot: "read-collect" });
    expect(runReadAgentInProcess).toHaveBeenCalledWith(
      "session-test-session",
      expect.objectContaining({ name: "fast-reader", model: "provider/model", thinking: "low", modelSlot: "read-collect", prompt: "inspect quickly" }),
      expect.stringMatching(/\n\ninspect quickly$/),
      ctx,
      expect.any(Object),
    );
  });

  it("requires a model_slot but falls back to the current session model for an unconfigured tier", async () => {
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx: any = makeCtx();
    ctx.thinkingLevel = "high";
    const abort = new AbortController().signal;

    await expect(tools.get("spawn_agent")!.execute("spawn", {
      name: "missing-level",
      prompt: "inspect quickly",
      cwd: root,
    }, abort, undefined, ctx)).rejects.toThrow(/requires a model_slot intent tier/);

    const result = await tools.get("spawn_agent")!.execute("spawn", {
      name: "unset-level",
      prompt: "inspect quickly",
      cwd: root,
      model_slot: "reading-fast",
    }, abort, undefined, ctx);

    expect(result.details).toMatchObject({ model: "provider/model", thinking: "high", modelSlot: "read-collect", modelSource: "current" });
    expect(runReadAgentInProcess).toHaveBeenCalledWith(
      "session-test-session",
      expect.objectContaining({ name: "unset-level", model: "provider/model", thinking: "high", modelSlot: "read-collect", prompt: "inspect quickly" }),
      expect.stringMatching(/\n\ninspect quickly$/),
      ctx,
      expect.any(Object),
    );
  });


  it("does not substitute a team default when an unconfigured tier has no lead model", async () => {
    writeGlobalSettings({ favoriteModels: {} });
    const { emitAsync, piEventEmit, runReadAgentInProcess } = registerTools();
    const ctx: any = makeCtx();
    ctx.model = undefined;
    ctx.thinkingLevel = "high";
    teams.createTeam("named-team", "test-session", "lead-agent", "Named team", "provider/team-default");

    await emitAsync("pi-extended-teams:orchestration-request", {
      requestId: "missing-lead-model",
      type: "spawn_teammate_once",
      params: { team_name: "named-team", name: "reader", prompt: "inspect", cwd: root, model_slot: "read-review" },
      ctx,
    });

    expect(piEventEmit).toHaveBeenCalledWith("pi-extended-teams:orchestration-response", expect.objectContaining({
      requestId: "missing-lead-model",
      ok: false,
      error: expect.stringContaining("current lead model is unavailable"),
    }));
    expect(runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("fails closed when an unconfigured tier has no lead thinking level", async () => {
    writeGlobalSettings({ favoriteModels: {} });
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx: any = makeCtx();
    ctx.thinkingLevel = undefined;

    await expect(tools.get("spawn_agent")!.execute("missing-lead-thinking", {
      name: "reader", prompt: "inspect", cwd: root, model_slot: "read-review",
    }, new AbortController().signal, undefined, ctx)).rejects.toThrow("current lead thinking level is unavailable");

    expect(runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("uses a locked session pair before a global favorite", async () => {
    const sessionPair = { model: "session/model", thinking: "xhigh" };
    writeGlobalSettings({
      allowedModelChoices: [sessionPair],
      favoriteModels: { "read-review": { model: "provider/model", thinking: "low" } },
    });
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx: any = makeCtx();
    ctx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(sessionPair));
    ctx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "provider", id: "model", reasoning: true },
      { provider: "session", id: "model", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ]);

    const result = await tools.get("spawn_agent")!.execute("session", {
      name: "session-reader", prompt: "inspect", cwd: root, model_slot: "read-review",
    }, new AbortController().signal, undefined, ctx);

    expect(result.details).toMatchObject({ model: "session/model", thinking: "xhigh", modelSource: "session" });
    expect(runReadAgentInProcess.mock.calls[0][1]).toMatchObject({ model: "session/model", thinking: "xhigh" });
  });

  it("keeps the global favorite when no session policy is locked", async () => {
    writeGlobalSettings({ favoriteModels: { "read-review": { model: "provider/model", thinking: "low" } } });
    const { tools } = registerTools();

    const result = await tools.get("spawn_agent")!.execute("favorite", {
      name: "favorite-reader", prompt: "inspect", cwd: root, model_slot: "read-review",
    }, new AbortController().signal, undefined, makeCtx());

    expect(result.details).toMatchObject({ model: "provider/model", thinking: "low", modelSource: "favorite-slot" });
  });

  it("fails closed when a locked session pair is revoked, unavailable, or unsupported", async () => {
    const sessionPair = { model: "session/model", thinking: "xhigh" };
    const spawn = async (settings: any, available: any[], expected: RegExp) => {
      writeGlobalSettings(settings);
      const { tools, runReadAgentInProcess } = registerTools();
      const ctx: any = makeCtx();
      ctx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(sessionPair));
      ctx.modelRegistry.getAvailable.mockResolvedValue(available);
      await expect(tools.get("spawn_agent")!.execute("session", {
        name: "session-reader", prompt: "inspect", cwd: root, model_slot: "read-review",
      }, new AbortController().signal, undefined, ctx)).rejects.toThrow(expected);
      expect(runReadAgentInProcess).not.toHaveBeenCalled();
    };

    await spawn({ allowedModelChoices: [] }, [{ provider: "session", id: "model", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }], /no longer approved/);
    await spawn({ allowedModelChoices: [sessionPair] }, [], /resolved model "session\/model" is not available/);
    await spawn({ allowedModelChoices: [sessionPair] }, [{ provider: "session", id: "model", reasoning: true }], /Thinking level "xhigh" is not available/);
  });

  it("rejects direct model, thinking, or role selection", async () => {
    writeFavoriteLevels();
    const { tools } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    await expect(tools.get("spawn_agent")!.execute("spawn", {
      name: "conflict-reader",
      prompt: "inspect quickly",
      cwd: root,
      model_slot: "reading-fast",
      thinking: "high",
    }, abort, undefined, ctx)).rejects.toThrow(/must use model_slot only.*thinking/);

    await expect(tools.get("spawn_agent")!.execute("spawn", {
      name: "role-reader",
      role: "read",
      prompt: "inspect quickly",
      cwd: root,
      model_slot: "reading-fast",
    }, abort, undefined, ctx)).rejects.toThrow(/must use model_slot only.*role/);

    await expect(tools.get("spawn_agent")!.execute("spawn", {
      name: "model-reader",
      model: "provider/model",
      prompt: "inspect quickly",
      cwd: root,
      model_slot: "reading-fast",
    }, abort, undefined, ctx)).rejects.toThrow(/must use model_slot only.*model/);
  });


  it.each(["read-review", "write-feature"])("reserves concurrent admission and drains %s overflow once", async (model_slot) => {
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true }, writeAgents: { maxConcurrent: 1, queueOverflow: true } });
    teams.createTeam("session-test-session", "test-session", "lead-agent", "", "provider/model");
    const harness = registerTools();
    const originalAdd = teams.addMember;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(teams, "addMember").mockImplementation(async (team, member) => {
      if (member.name === "first") await gate;
      return originalAdd(team, member);
    });
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot }, new AbortController().signal, undefined, makeCtx());
    const first = spawn("first");
    await vi.waitFor(() => expect(teams.addMember).toHaveBeenCalledOnce());
    const second = await spawn("second");
    expect(second.details).toMatchObject({ queued: true, mode: "in-process" });
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
    release();
    expect((await first).details.queued).toBe(false);
    harness.completions.get("first")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    expect(harness.runReadAgentInProcess.mock.calls.map(call => call[1].name)).toEqual(["first", "second"]);
    await harness.shutdown();
  });

  it("revalidates the current locked policy before a queued agent launches", async () => {
    const sessionPair = { model: "session/model", thinking: "xhigh" };
    writeGlobalSettings({ allowedModelChoices: [sessionPair] });
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const ctx: any = makeCtx();
    ctx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(sessionPair));
    ctx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "provider", id: "model", reasoning: true },
      { provider: "session", id: "model", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ]);
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, {
      name, prompt: name, cwd: root, model_slot: "read-review",
    }, new AbortController().signal, undefined, ctx);

    await spawn("blocker");
    expect((await spawn("queued")).details).toMatchObject({ queued: true, model: "session/model", thinking: "xhigh", modelSource: "session" });
    writeGlobalSettings({ allowedModelChoices: [] });
    harness.completions.get("blocker")!();

    await vi.waitFor(async () => {
      const status = await harness.tools.get("get_agent_status")!.execute("status", { agent_name: "queued" }, new AbortController().signal, undefined, ctx);
      expect(status.details.statuses[0]).toMatchObject({ phase: "failed", error: expect.stringContaining("no longer approved") });
    });
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
  });


  it("launches a queued agent with the same reloaded context used to re-resolve its policy", async () => {
    const oldPair = { model: "session/old", thinking: "xhigh" };
    const newPair = { model: "session/new", thinking: "high" };
    writeGlobalSettings({ allowedModelChoices: [oldPair, newPair] });
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });

    const freshCtx: any = makeCtx();
    freshCtx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(newPair));
    freshCtx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "provider", id: "model", reasoning: true },
      { provider: "session", id: "new", reasoning: true },
    ]);
    const harness = registerTools({ isHostAttached: () => true, getSessionCtx: () => freshCtx });

    const oldCtx: any = makeCtx();
    oldCtx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(oldPair));
    oldCtx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "provider", id: "model", reasoning: true },
      { provider: "session", id: "old", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ]);
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, {
      name, prompt: name, cwd: root, model_slot: "read-review",
    }, new AbortController().signal, undefined, oldCtx);

    await spawn("blocker");
    expect((await spawn("queued")).details).toMatchObject({ queued: true, model: "session/old", thinking: "xhigh" });
    harness.completions.get("blocker")!();

    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    expect(harness.runReadAgentInProcess.mock.calls[1][1]).toMatchObject({ model: "session/new", thinking: "high" });
    expect(harness.runReadAgentInProcess.mock.calls[1][3]).toBe(freshCtx);
  });

  it.each([
    ["read-review", "write-feature", "read"],
    ["write-feature", "read-review", "write"],
  ])("preserves %s capacity when a conflicting same-name admission fails", async (firstSlot, conflictingSlot, firstRole) => {
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true }, writeAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const originalAdd = teams.addMember;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(teams, "addMember").mockImplementation(async (team, member) => {
      if (member.name === "same") {
        if (member.role !== firstRole) throw new Error("conflicting role reached roster admission");
        await gate;
      }
      return originalAdd(team, member);
    });
    const spawn = (name: string, model_slot: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot }, new AbortController().signal, undefined, makeCtx());
    const first = spawn("same", firstSlot);
    try {
      await vi.waitFor(() => expect(teams.addMember).toHaveBeenCalledOnce());
      const conflict = await spawn("same", conflictingSlot).catch(error => error);
      const third = await spawn("third", firstSlot);
      expect(third.details.queued).toBe(true);
      expect(conflict).toBeInstanceOf(Error);
      expect(conflict.message).toMatch(/already.*admission/);
      expect(teams.addMember).toHaveBeenCalledOnce();
      expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
      release();
      await first;
      expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce();
      harness.completions.get("same")!();
      await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
      expect(harness.runReadAgentInProcess.mock.calls.map(call => call[1].name)).toEqual(["same", "third"]);
    } finally {
      release();
      await first;
      await harness.shutdown();
    }
  });

  it("keeps both accepted requests when concurrent spawns create the session group", async () => {
    writeProjectSettings({ writeAgents: { maxConcurrent: 2, queueOverflow: true } });
    const harness = registerTools();
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot: "write-feature" }, new AbortController().signal, undefined, makeCtx());
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const slowCtx = makeCtx();
    slowCtx.modelRegistry.getAvailable.mockImplementationOnce(async () => {
      await gate;
      return [{ provider: "provider", id: "model" }];
    });
    const second = harness.tools.get("spawn_agent")!.execute("second", { name: "second", prompt: "second", model_slot: "write-feature" }, new AbortController().signal, undefined, slowCtx);
    await vi.waitFor(() => expect(slowCtx.modelRegistry.getAvailable).toHaveBeenCalled());
    const first = await spawn("first");
    release();
    const results = [first, await second];
    expect(results.every(result => result.details.queued === false)).toBe(true);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2);
    expect((await teams.readConfig("session-test-session")).members.map(member => member.name).sort()).toEqual(["first", "second", "team-lead"]);
    await harness.shutdown();
  });

  it("rolls back a writer whose runner rejects synchronous launch and releases capacity", async () => {
    writeProjectSettings({ writeAgents: { maxConcurrent: 1, queueOverflow: false } });
    const harness = registerTools();
    harness.runReadAgentInProcess.mockImplementationOnce(() => { throw new Error("runner unavailable"); });
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot: "write-feature" }, new AbortController().signal, undefined, makeCtx());
    await expect(spawn("failed")).rejects.toThrow("runner unavailable");
    expect((await teams.readConfig("session-test-session")).members.map(member => member.name)).toEqual(["team-lead"]);
    expect((await spawn("next")).details.queued).toBe(false);
    await harness.shutdown();
  });

  it("rejects writer overflow when disabled", async () => {
    writeProjectSettings({ writeAgents: { maxConcurrent: 1, queueOverflow: false } });
    const harness = registerTools();
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot: "write-feature" }, new AbortController().signal, undefined, makeCtx());
    await spawn("first");
    await expect(spawn("second")).rejects.toThrow(/capacity.*queueOverflow is disabled/i);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce();
    await harness.shutdown();
  });

  it("starts eligible work past quarantine while retaining the fenced request", async () => {
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    await spawn("first");
    await spawn("fenced");
    await spawn("eligible");
    const fencePath = paths.lifecycleTombstonePath("session-test-session", "fenced");
    fs.mkdirSync(path.dirname(fencePath), { recursive: true });
    fs.writeFileSync(fencePath, "{corrupt");
    harness.completions.get("first")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    expect(harness.runReadAgentInProcess.mock.calls[1][1].name).toBe("eligible");
    const status = await harness.tools.get("get_agent_status")!.execute("status", { agent_name: "fenced" }, new AbortController().signal, undefined, makeCtx());
    expect(status.details.statuses[0]).toMatchObject({ name: "fenced", phase: "quarantined", queuePosition: 1, error: expect.stringContaining("tombstone could not be read") });
    expect(fs.readFileSync(fencePath, "utf8")).toBe("{corrupt");
    await harness.shutdown();
  });

  it.each(["cancel", "shutdown"])("never launches queued work after %s during admission", async (action) => {
    writeProjectSettings({ writeAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot: "write-feature" }, new AbortController().signal, undefined, makeCtx());
    await spawn("first");
    await spawn("queued");
    const originalAdd = teams.addMember;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(teams, "addMember").mockImplementation(async (team, member) => {
      if (member.name === "queued") await gate;
      return originalAdd(team, member);
    });
    harness.completions.get("first")!();
    await vi.waitFor(() => expect(teams.addMember).toHaveBeenCalledOnce());
    const rollback = vi.spyOn(teams, "removeMemberMatchingRun");
    if (action === "cancel") expect(harness.teamToolsRuntime.cancelQueuedAgent("session-test-session", "queued")).toBe(true);
    else await harness.shutdown();
    release();
    await vi.waitFor(() => expect(rollback).toHaveBeenCalledOnce());
    await vi.waitFor(async () => expect((await teams.readConfig("session-test-session")).members.some(member => member.name === "queued")).toBe(false));
    expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce();
    await harness.shutdown();
  });

  it.each(["read-review", "write-feature"])("stops %s through active teardown during the queued launch handoff", async (model_slot) => {
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true }, writeAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const teamName = "session-test-session";
    const ctx = makeCtx();
    const signal = new AbortController().signal;
    registerTaskRuntimeTools({ registerTool: (tool: RegisteredTool) => harness.tools.set(tool.name, tool) }, {
      isTeammate: false, terminal: null, runningReadAgents: harness.runningReadAgents,
      readAgentKey: (team, name) => `${team}:${name}`, getTeamName: () => teamName,
      cancelQueuedAgent: harness.teamToolsRuntime.cancelQueuedAgent,
      shutdownTeammate: harness.shutdownTeammate,
    });
    let stopAfterLaunch!: () => void;
    const stopped = new Promise<any>((resolve, reject) => {
      stopAfterLaunch = () => queueMicrotask(() => {
        void harness.tools.get("stop_teammate")!.execute("stop", { agent_name: "queued" }, signal, undefined, ctx).then(resolve, reject);
      });
    });
    const run = harness.runReadAgentInProcess.getMockImplementation()!;
    harness.runReadAgentInProcess.mockImplementation((...args) => {
      const launch = run(...args);
      if (args[1].name === "queued") stopAfterLaunch();
      return launch;
    });
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot }, signal, undefined, ctx);
    try {
      await spawn("first");
      expect((await spawn("queued")).details.queued).toBe(true);
      harness.completions.get("first")!();
      const result = await stopped;
      expect(result.details.stopped).toBe(true);
      expect(harness.shutdownTeammate).toHaveBeenCalledWith(teamName, harness.runReadAgentInProcess.mock.calls[1][1]);
      expect(harness.runningReadAgents.has(`${teamName}:queued`)).toBe(false);
    } finally {
      await harness.shutdown();
      harness.completions.get("first")?.();
      harness.completions.get("queued")?.();
    }
  });

  it("drains capacity released while an unrelated admission is failing", async () => {
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true }, writeAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const spawn = (name: string, model_slot: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot }, new AbortController().signal, undefined, makeCtx());
    await spawn("reader", "read-review");
    await spawn("writer", "write-feature");
    await spawn("queued-reader", "read-review");
    await spawn("failed-writer", "write-feature");
    const originalAdd = teams.addMember;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(teams, "addMember").mockImplementation(async (team, member) => {
      if (member.name === "failed-writer") {
        await gate;
        throw new Error("writer admission failed");
      }
      return originalAdd(team, member);
    });
    harness.completions.get("writer")!();
    await vi.waitFor(() => expect(teams.addMember).toHaveBeenCalledOnce());
    harness.completions.get("reader")!();
    await vi.waitFor(() => expect(harness.runningReadAgents.size).toBe(0));
    release();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(3));
    expect(harness.runReadAgentInProcess.mock.calls[2][1].name).toBe("queued-reader");
    await harness.shutdown();
  });

  it.each(["admission", "launch"])("keeps a visible failed %s when notification delivery fails and continues other work", async (failurePoint) => {
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    await spawn("first");
    await spawn("failed");
    await spawn("eligible");
    const originalAdd = teams.addMember;
    vi.spyOn(teams, "addMember").mockImplementation(async (team, member) => {
      if (member.name === "failed" && failurePoint === "admission") throw new Error("admission unavailable");
      return originalAdd(team, member);
    });
    const run = harness.runReadAgentInProcess.getMockImplementation()!;
    harness.runReadAgentInProcess.mockImplementation((...args) => {
      if (args[1].name === "failed" && failurePoint === "launch") throw new Error("admission unavailable");
      return run(...args);
    });
    vi.spyOn(messaging, "sendPlainMessage").mockRejectedValue(new Error("inbox unavailable"));
    harness.completions.get("first")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(failurePoint === "admission" ? 2 : 3));
    const status = await harness.tools.get("get_agent_status")!.execute("status", { agent_name: "failed" }, new AbortController().signal, undefined, makeCtx());
    expect(status.details.statuses[0]).toMatchObject({ phase: "failed", error: "admission unavailable" });
    expect(harness.runReadAgentInProcess.mock.calls.at(-1)![1].name).toBe("eligible");
    await harness.shutdown();
  });

  it("can cancel a queued request retained after its launch fails into quarantine", async () => {
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const teamName = "session-test-session";
    const spawn = (name: string) => harness.tools.get("spawn_agent")!.execute(name, { name, prompt: name, model_slot: "read-review" }, new AbortController().signal, undefined, makeCtx());
    await spawn("first");
    await spawn("failed");
    await spawn("eligible");
    const run = harness.runReadAgentInProcess.getMockImplementation()!;
    harness.runReadAgentInProcess.mockImplementation((...args) => {
      if (args[1].name === "failed") {
        const fencePath = paths.lifecycleTombstonePath(teamName, "failed");
        fs.mkdirSync(path.dirname(fencePath), { recursive: true });
        fs.writeFileSync(fencePath, "{corrupt");
        throw new Error("launch unavailable");
      }
      return run(...args);
    });
    try {
      harness.completions.get("first")!();
      await vi.waitFor(() => expect(harness.runningReadAgents.has(`${teamName}:eligible`)).toBe(true));
      expect(harness.teamToolsRuntime.cancelQueuedAgent(teamName, "failed")).toBe(true);
    } finally {
      await harness.shutdown();
      harness.completions.get("eligible")?.();
    }
  });

  it("queues read agents at the configured cap behind spawn_agent", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const { tools, completions, runReadAgentInProcess } = registerTools();
    const ctx = makeCtx();
    ctx.sessionManager.buildContextEntries.mockImplementation(() => [
      { type: "message", id: "prior", message: { role: "user", content: "Queue-time context" } },
    ]);
    const abort = new AbortController().signal;

    const first = await tools.get("spawn_agent")!.execute("spawn-1", {
      name: "reader-1",
      prompt: "inspect one",
      cwd: root,
      model_slot: "reading-fast",
    }, abort, undefined, ctx);
    const second = await tools.get("spawn_agent")!.execute("spawn-2", {
      name: "reader-2",
      prompt: "inspect two",
      cwd: root,
      model_slot: "reading-fast",
      session_context: "lazy",
    }, abort, undefined, ctx);

    expect(first.details).toMatchObject({ queued: false, role: "read", mode: "in-process" });
    expect(second.details).toMatchObject({ queued: true, role: "read", queuePosition: 1, sessionContext: "lazy", sessionContextAvailable: null });
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect(ctx.sessionManager.buildContextEntries).not.toHaveBeenCalled();

    completions.get("reader-1")!();
    await vi.waitFor(() => expect(runReadAgentInProcess).toHaveBeenCalledTimes(2));
    expect(runReadAgentInProcess.mock.calls[1][1]).toMatchObject({ name: "reader-2", role: "read", sessionContext: "lazy" });
    expect(runReadAgentInProcess.mock.calls[1][2]).toContain("Session fallback (lazy, historical evidence only)");
  });

  it("drains one queued read only after the completed run's finalization releases capacity", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const { tools, runningReadAgents, runReadAgentInProcess } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    let resolveRun!: () => void;
    let resolveFinalization!: () => void;

    runReadAgentInProcess.mockImplementationOnce((teamName: string, member: Member) => {
      const key = `${teamName}:${member.name}`;
      const state = {
        ...makeRunningAgent(teamName, member),
        teardownFinalizationPromise: new Promise<void>((resolve) => { resolveFinalization = resolve; }),
      } as any;
      runningReadAgents.set(key, state);
      return new Promise<void>((resolve) => { resolveRun = resolve; });
    });

    await tools.get("spawn_agent")!.execute("spawn-1", {
      name: "reader-1",
      prompt: "inspect one",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    await tools.get("spawn_agent")!.execute("spawn-2", {
      name: "reader-2",
      prompt: "inspect two",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);

    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
    resolveRun();
    await Promise.resolve();
    await Promise.resolve();
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);

    runningReadAgents.delete("session-test-session:reader-1");
    await teams.removeMember("session-test-session", "reader-1");
    resolveFinalization();

    await vi.waitFor(() => expect(runReadAgentInProcess).toHaveBeenCalledTimes(2));
    expect(runReadAgentInProcess.mock.calls[1][1]).toMatchObject({ name: "reader-2", role: "read" });
  });

  it("reserves queued read capacity before an async runner registers its running state", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const { tools, runningReadAgents, runReadAgentInProcess, emit } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    let resolveARun!: () => void;
    let resolveAFinalization!: () => void;
    let allowBRegistration!: () => void;
    let resolveBRun!: () => void;
    let resolveBFinalization!: () => void;
    const aRun = new Promise<void>((resolve) => { resolveARun = resolve; });
    const aFinalization = new Promise<void>((resolve) => { resolveAFinalization = resolve; });
    const bRegistrationGate = new Promise<void>((resolve) => { allowBRegistration = resolve; });
    const bRun = new Promise<void>((resolve) => { resolveBRun = resolve; });
    const bFinalization = new Promise<void>((resolve) => { resolveBFinalization = resolve; });

    runReadAgentInProcess.mockImplementation((teamName: string, member: Member) => {
      const key = `${teamName}:${member.name}`;
      if (member.name === "reader-a") {
        runningReadAgents.set(key, {
          ...makeRunningAgent(teamName, member),
          teardownFinalizationPromise: aFinalization,
        } as any);
        return aRun;
      }
      if (member.name === "reader-b") {
        return (async () => {
          await bRegistrationGate;
          runningReadAgents.set(key, {
            ...makeRunningAgent(teamName, member),
            teardownFinalizationPromise: bFinalization,
          } as any);
          await bRun;
        })();
      }
      runningReadAgents.set(key, makeRunningAgent(teamName, member));
      return new Promise<void>(() => {});
    });

    for (const name of ["reader-a", "reader-b", "reader-c"]) {
      await tools.get("spawn_agent")!.execute(`spawn-${name}`, {
        name,
        prompt: `inspect ${name}`,
        cwd: root,
        model_slot: "read-review",
      }, abort, undefined, ctx);
    }

    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);
    resolveARun();
    await Promise.resolve();
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(1);

    runningReadAgents.delete("session-test-session:reader-a");
    await teams.removeMember("session-test-session", "reader-a");
    resolveAFinalization();

    await vi.waitFor(() => expect(runReadAgentInProcess).toHaveBeenCalledTimes(2));
    expect(runReadAgentInProcess.mock.calls.map(call => call[1].name)).toEqual(["reader-a", "reader-b"]);
    expect(runningReadAgents.has("session-test-session:reader-b")).toBe(false);
    const respond = vi.fn();
    emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
    expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 0, queued: 1 });

    allowBRegistration();
    await vi.waitFor(() => expect(runningReadAgents.has("session-test-session:reader-b")).toBe(true));
    resolveBRun();
    await Promise.resolve();
    await Promise.resolve();
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(2);

    runningReadAgents.delete("session-test-session:reader-b");
    await teams.removeMember("session-test-session", "reader-b");
    resolveBFinalization();

    await vi.waitFor(() => expect(runReadAgentInProcess).toHaveBeenCalledTimes(3));
    expect(runReadAgentInProcess.mock.calls[2][1]).toMatchObject({ name: "reader-c", role: "read" });
  });

  it("reports running and queued child agents only for the matching Pi session", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const { tools, emit } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    await tools.get("spawn_agent")!.execute("spawn-1", {
      name: "reader-1",
      prompt: "inspect one",
      cwd: root,
      model_slot: "reading-fast",
    }, abort, undefined, ctx);
    await tools.get("spawn_agent")!.execute("spawn-2", {
      name: "reader-2",
      prompt: "inspect two",
      cwd: root,
      model_slot: "reading-fast",
    }, abort, undefined, ctx);

    const matching: any[] = [];
    emit("pi-extended-teams:child-agent-lifecycle-probe", {
      sessionId: "test-session",
      respond: (snapshot: any) => matching.push(snapshot),
    });
    expect(matching).toEqual([{ sessionId: "test-session", running: 1, queued: 1 }]);

    const mismatched: any[] = [];
    emit("pi-extended-teams:child-agent-lifecycle-probe", {
      sessionId: "other-session",
      respond: (snapshot: any) => mismatched.push(snapshot),
    });
    expect(mismatched).toEqual([]);
  });

  it("unsubscribes the lifecycle probe listener idempotently during reload shutdown", async () => {
    teams.createTeam("session-test-session", "test-session", "lead-agent", "", "provider/model");
    const { emit, shutdown, eventUnsubscribes } = registerTools();
    const respond = vi.fn();
    const payload = { sessionId: "test-session", respond };

    emit("pi-extended-teams:child-agent-lifecycle-probe", payload);
    expect(respond).toHaveBeenCalledTimes(1);

    await shutdown();
    await shutdown();
    emit("pi-extended-teams:child-agent-lifecycle-probe", payload);

    expect(eventUnsubscribes.get("pi-extended-teams:child-agent-lifecycle-probe")).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("spawn_swarm_agents requires every agent to name a level but falls back for unconfigured tiers", async () => {
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx: any = makeCtx();
    ctx.thinkingLevel = "high";
    const abort = new AbortController().signal;

    await expect(tools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { cwd: root },
      agents: [
        { name: "missing-level", prompt: "inspect a" },
      ],
    }, abort, undefined, ctx)).rejects.toThrow(/requires a model_slot intent tier/);

    const result = await tools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { cwd: root, model_slot: "read-review" },
      agents: [
        { name: "a", prompt: "inspect a" },
        { name: "b", prompt: "inspect b", model_slot: "read-critical" },
      ],
    }, abort, undefined, ctx);

    expect(result.details.spawned).toEqual([
      expect.objectContaining({ name: "a", model: "provider/model", thinking: "high", modelSlot: "read-review", modelSource: "current" }),
      expect.objectContaining({ name: "b", model: "provider/model", thinking: "high", modelSlot: "read-critical", modelSource: "current" }),
    ]);
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(2);
  });

  it("spawn_swarm_agents applies default and per-agent levels", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    const result = await tools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { cwd: root, model_slot: "read-review" },
      agents: [
        { name: "a", prompt: "inspect a" },
        { name: "b", prompt: "inspect b", model_slot: "read-critical" },
      ],
    }, abort, undefined, ctx);

    expect(result.details.spawned).toHaveLength(2);
    expect(runReadAgentInProcess.mock.calls[0][1]).toMatchObject({ name: "a", thinking: "xhigh", modelSlot: "read-review" });
    expect(runReadAgentInProcess.mock.calls[1][1]).toMatchObject({ name: "b", thinking: "xhigh", modelSlot: "read-critical" });
  });

  it("spawn_swarm_agents applies default and per-agent favorite model slots", async () => {
    writeGlobalSettings({
      favoriteModels: {
        "reading-fast": { model: "provider/model", thinking: "low" },
        "reading-hard": { model: "provider/model", thinking: "xhigh" },
      },
    });
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    const result = await tools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { cwd: root, model_slot: "reading-fast" },
      agents: [
        { name: "a", prompt: "inspect a" },
        { name: "b", prompt: "inspect b", model_slot: "reading-hard" },
      ],
    }, abort, undefined, ctx);

    expect(result.details.spawned).toHaveLength(2);
    expect(runReadAgentInProcess.mock.calls[0][1]).toMatchObject({ name: "a", thinking: "low", modelSlot: "read-collect" });
    expect(runReadAgentInProcess.mock.calls[1][1]).toMatchObject({ name: "b", thinking: "xhigh", modelSlot: "read-critical" });
  });

  it("uses locked session pairs for swarm preflight and members", async () => {
    const reviewPair = { model: "session/review", thinking: "high" };
    const criticalPair = { model: "session/critical", thinking: "xhigh" };
    writeGlobalSettings({ allowedModelChoices: [reviewPair, criticalPair] });
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx: any = makeCtx();
    ctx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(reviewPair, { "read-critical": criticalPair }));
    ctx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "provider", id: "model", reasoning: true },
      { provider: "session", id: "review", reasoning: true },
      { provider: "session", id: "critical", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ]);

    const result = await tools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { cwd: root, model_slot: "read-review" },
      agents: [{ name: "review", prompt: "review" }, { name: "critical", prompt: "critical", model_slot: "read-critical" }],
    }, new AbortController().signal, undefined, ctx);

    expect(result.details.spawned).toEqual([
      expect.objectContaining({ name: "review", model: "session/review", thinking: "high", modelSource: "session" }),
      expect.objectContaining({ name: "critical", model: "session/critical", thinking: "xhigh", modelSource: "session" }),
    ]);
    expect(runReadAgentInProcess).toHaveBeenCalledTimes(2);
  });

  it("spawn_swarm_agents rejects per-agent direct model/thinking even with a default level", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    await expect(tools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { cwd: root, model_slot: "reading-fast" },
      agents: [
        { name: "a", prompt: "inspect a" },
        { name: "b", prompt: "inspect b", model: "provider/model", thinking: "xhigh" },
      ],
    }, abort, undefined, ctx)).rejects.toThrow(/must use model_slot only.*model.*thinking/);

    expect(runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("spawn_swarm_agents rejects direct defaults even when an agent supplies a level", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    await expect(tools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { cwd: root, model: "provider/model", thinking: "low" },
      agents: [
        { name: "a", prompt: "inspect a", model_slot: "reading-hard" },
      ],
    }, abort, undefined, ctx)).rejects.toThrow(/must use model_slot only.*model.*thinking/);

    expect(runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("spawn_swarm_agents gives unnamed agents unique names across swarms", async () => {
    writeFavoriteLevels();
    const { tools, shutdownTeammate } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    const first = await tools.get("spawn_swarm_agents")!.execute("swarm-1", {
      defaults: { cwd: root, model_slot: "read-review" },
      agents: [{ prompt: "inspect one" }, { prompt: "inspect two" }],
    }, abort, undefined, ctx);
    const second = await tools.get("spawn_swarm_agents")!.execute("swarm-2", {
      defaults: { cwd: root, model_slot: "read-review" },
      agents: [{ prompt: "inspect three" }, { prompt: "inspect four" }],
    }, abort, undefined, ctx);

    const names = [...first.details.spawned, ...second.details.spawned].map((item: any) => item.name);
    expect(new Set(names).size).toBe(4);
    expect(names.every((name: string) => name.startsWith("agent-"))).toBe(true);
    expect(shutdownTeammate).not.toHaveBeenCalled();
  });

  it("stamps public agents at depth zero and honors only the dedicated single/default/per-agent opt-in", async () => {
    writeFavoriteLevels();
    const { tools, runReadAgentInProcess } = registerTools();
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    await tools.get("spawn_agent")!.execute("single-default", {
      name: "single-default",
      prompt: "implement without delegation",
      cwd: root,
      model_slot: "write-feature",
      metadata: { allowNestedReadAgents: true, delegationDepth: 99 },
    }, abort, undefined, ctx);
    await tools.get("spawn_agent")!.execute("single-opt-in", {
      name: "single-opt-in",
      prompt: "implement with read helpers",
      cwd: root,
      model_slot: "write-critical",
      allow_nested_read_agents: true,
    }, abort, undefined, ctx);
    await tools.get("spawn_swarm_agents")!.execute("swarm-opt-in", {
      defaults: {
        cwd: root,
        model_slot: "write-feature",
        allow_nested_read_agents: true,
      },
      agents: [
        { name: "swarm-inherited", prompt: "inherit delegation" },
        { name: "swarm-disabled", prompt: "disable delegation", allow_nested_read_agents: false },
      ],
    }, abort, undefined, ctx);

    const spawnedMembers = runReadAgentInProcess.mock.calls.map((call) => call[1]);
    expect(spawnedMembers).toHaveLength(4);
    expect(spawnedMembers[0]).toMatchObject({
      name: "single-default",
      delegationDepth: 0,
      allowNestedReadAgents: false,
      metadata: { allowNestedReadAgents: true, delegationDepth: 99 },
    });
    expect(spawnedMembers[1]).toMatchObject({
      name: "single-opt-in",
      delegationDepth: 0,
      allowNestedReadAgents: true,
    });
    expect(spawnedMembers[2]).toMatchObject({
      name: "swarm-inherited",
      delegationDepth: 0,
      allowNestedReadAgents: true,
    });
    expect(spawnedMembers[3]).toMatchObject({
      name: "swarm-disabled",
      delegationDepth: 0,
      allowNestedReadAgents: false,
    });
  });

  it("uses the current session policy for nested read children", async () => {
    const sessionPair = { model: "session/model", thinking: "xhigh" };
    writeGlobalSettings({ allowedModelChoices: [sessionPair] });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const outerCtx: any = makeCtx();
    outerCtx.sessionManager.getEntries.mockReturnValue(lockedSessionModelPolicy(sessionPair));
    outerCtx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "provider", id: "model", reasoning: true },
      { provider: "session", id: "model", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ]);
    const nestedTools = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session", parent, parentRunId: parent.lifecycleRunId!, outerCtx,
    }).map((tool: any) => [tool.name, tool]));

    const result = await nestedTools.get("spawn_agent")!.execute("nested-session", {
      name: "nested-session", prompt: "inspect", model_slot: "read-review",
    });

    expect(result.details).toMatchObject({ model: "session/model", thinking: "xhigh", modelSource: "session" });
  });

  it("creates restricted child tools only for a live canonical opted-in parent and rejects non-read or extra fields", async () => {
    writeFavoriteLevels();
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const outerCtx = makeCtx();
    const binding = {
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx,
    };
    const nestedTools = new Map(harness.teamToolsRuntime.createNestedReadAgentTools(binding).map((tool: any) => [tool.name, tool]));

    expect(Array.from(nestedTools.keys()).sort()).toEqual(["get_agent_status", "spawn_agent", "spawn_swarm_agents"]);
    expect(nestedTools.get("spawn_agent")!.parameters.properties.model_slot.enum).toEqual(NESTED_READ_MODEL_SLOTS);
    expect(nestedTools.get("spawn_swarm_agents")!.parameters.properties.defaults.properties.model_slot.enum).toEqual(NESTED_READ_MODEL_SLOTS);
    expect(nestedTools.get("spawn_swarm_agents")!.parameters.properties.agents.items.properties.model_slot.enum).toEqual(NESTED_READ_MODEL_SLOTS);

    for (const ineligibleParent of [
      { ...parent, allowNestedReadAgents: false, metadata: { allowNestedReadAgents: true, allow_nested_read_agents: true } },
      { ...parent, delegationDepth: 1 },
      { ...parent, modelSlot: "write-patch" },
      { ...parent, modelSlot: "write-system" },
      { ...parent, role: "read" as const, modelSlot: "read-critical" },
    ]) {
      expect(harness.teamToolsRuntime.createNestedReadAgentTools({ ...binding, parent: ineligibleParent })).toEqual([]);
    }

    await expect(nestedTools.get("spawn_agent")!.execute("write-tier", {
      name: "writer-child",
      prompt: "do not admit",
      model_slot: "write-feature",
    })).rejects.toThrow("requires a canonical read-* model_slot");
    await expect(nestedTools.get("spawn_agent")!.execute("legacy-read-tier", {
      name: "legacy-child",
      prompt: "do not admit",
      model_slot: "reading-fast",
    })).rejects.toThrow("requires a canonical read-* model_slot");
    await expect(nestedTools.get("spawn_agent")!.execute("cwd-override", {
      name: "escaped-child",
      prompt: "do not admit",
      model_slot: "read-review",
      cwd: path.join(root, "elsewhere"),
    })).rejects.toThrow("accepts only name, prompt, model_slot");
    await expect(nestedTools.get("spawn_agent")!.execute("session-context-override", {
      name: "context-child",
      prompt: "do not admit",
      model_slot: "read-review",
      session_context: "lazy",
    })).rejects.toThrow("accepts only name, prompt, model_slot");
    await expect(nestedTools.get("spawn_swarm_agents")!.execute("invalid-swarm", {
      defaults: { model_slot: "read-review" },
      agents: [
        { name: "valid", prompt: "would be valid" },
        { name: "invalid", prompt: "must reject whole request", model_slot: "write-critical" },
      ],
    })).rejects.toThrow("requires a canonical read-* model_slot");
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();

    harness.runningReadAgents.get("session-test-session:writer")!.runId = "replacement-run";
    await expect(nestedTools.get("spawn_agent")!.execute("stale-parent", {
      name: "stale-child",
      prompt: "do not admit",
      model_slot: "read-collect",
    })).rejects.toThrow("bound parent lifecycle is not active");
  });

  it("defers nested spawning across reload and uses the reattached root instead of the old context", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 8, queueOverflow: true } });
    let attached = false;
    let reconnect!: () => void;
    const ready = new Promise<void>(resolve => { reconnect = resolve; });
    const currentContext = makeCtx();
    const harness = registerTools({ isHostAttached: () => attached, waitForHost: () => ready,
      getSessionCtx: () => attached ? currentContext : undefined });
    const parent = await admitNestedReadParent(harness);
    const tools = harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session", parent, parentRunId: parent.lifecycleRunId!,
      outerCtx: new Proxy({}, { get() { throw new Error("Stale host context"); } }),
    });
    const spawn = tools.find(tool => tool.name === "spawn_agent")!;
    const pending = spawn.execute("nested", { name: "after-reload", prompt: "Continue investigating", model_slot: "read-review" });
    await Promise.resolve();
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
    expect(harness.runningReadAgents.get("session-test-session:writer")?.runId).toBe(parent.lifecycleRunId);
    attached = true;
    reconnect();
    expect((await pending).details).toMatchObject({ name: "after-reload", queued: false });
    expect(harness.runReadAgentInProcess).toHaveBeenCalledExactlyOnceWith("session-test-session",
      expect.objectContaining({ parentLifecycleRunId: parent.lifecycleRunId, prompt: "Continue investigating" }), expect.stringMatching(/\n\nContinue investigating$/), currentContext, expect.any(Object));
  });

  it("admits single and swarm children with forced parent provenance and never replaces a duplicate", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 8, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const outerCtx = makeCtx();
    const nestedTools = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx,
    }).map((tool: any) => [tool.name, tool]));

    const single = await nestedTools.get("spawn_agent")!.execute("single", {
      name: "child-one",
      prompt: "inspect one",
      model_slot: "read-critical",
    });
    expect(single.details).toMatchObject({ name: "child-one", role: "read", queued: false, modelSlot: "read-critical" });
    expect(JSON.stringify(single.content)).toContain("Use get_agent_status once");
    expect(harness.runReadAgentInProcess).toHaveBeenLastCalledWith(
      "session-test-session",
      expect.objectContaining({
        name: "child-one",
        role: "read",
        cwd: root,
        modelSlot: "read-critical",
        delegationDepth: 1,
        allowNestedReadAgents: false,
        parentAgentName: "writer",
        parentLifecycleRunId: parent.lifecycleRunId,
        requestedBy: "writer",
        helperKind: "read_helper",
      }),
      expect.stringContaining("inspect one"),
      outerCtx,
      expect.any(Object),
    );

    await expect(nestedTools.get("spawn_agent")!.execute("duplicate", {
      name: "child-one",
      prompt: "replace one",
      model_slot: "read-review",
    })).rejects.toThrow("nested delegation cannot replace an existing run");
    expect(harness.shutdownTeammate).not.toHaveBeenCalled();

    const swarm = await nestedTools.get("spawn_swarm_agents")!.execute("swarm", {
      defaults: { model_slot: "read-collect" },
      agents: [
        { name: "child-two", prompt: "inspect two" },
        { name: "child-three", prompt: "inspect three", model_slot: "read-analyze" },
        { name: "child-four", prompt: "inspect four", model_slot: "read-review" },
      ],
    });
    expect(swarm.details.failed).toEqual([]);
    expect(swarm.details.spawned).toHaveLength(3);
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(4);
    for (const [, child, launchPrompt] of harness.runReadAgentInProcess.mock.calls.slice(1)) {
      expect(child.peerPlan).toContain("writer");
      for (const name of ["child-two", "child-three", "child-four"]) expect(launchPrompt).toContain(name);
      expect(launchPrompt).toContain(child.peerPlan!);
    }

    const childCalls = harness.runReadAgentInProcess.mock.calls.map((call) => call[1]);
    expect(childCalls.map((child) => child.name)).toEqual(["child-one", "child-two", "child-three", "child-four"]);
    expect(childCalls.map((child) => child.modelSlot)).toEqual(["read-critical", "read-collect", "read-analyze", "read-review"]);
    expect(childCalls.every((child) => child.delegationDepth === 1
      && child.parentAgentName === "writer"
      && child.parentLifecycleRunId === parent.lifecycleRunId
      && child.cwd === root)).toBe(true);
  });

  it("registers an immediate child before launch so a fast completion cannot be lost", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 8, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const identity = {
      teamName: "session-test-session",
      parentName: parent.name,
      parentRunId: parent.lifecycleRunId!,
    };
    harness.runReadAgentInProcess.mockImplementationOnce(() => Promise.resolve());
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: identity.teamName,
      parent,
      parentRunId: identity.parentRunId,
      outerCtx: makeCtx(),
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;

    await nestedSpawn.execute("fast", {
      name: "fast-child",
      prompt: "finish immediately",
      model_slot: "read-collect",
    });

    await vi.waitFor(() => expect(harness.pendingChildController.pendingCount(identity)).toBe(0));
    expect(harness.runReadAgentInProcess).toHaveBeenCalledOnce();
    expect(harness.pendingChildController.trackedParentCount()).toBe(1);
    expect(harness.pendingChildController.forgetParent(identity)).toBe(true);
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);
  });

  it("denies nested spawning immediately when the live parent recipient closes", async () => {
    writeFavoriteLevels();
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const nestedTools = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: makeCtx(),
    }).map((tool: any) => [tool.name, tool]));
    const parentState = harness.runningReadAgents.get("session-test-session:writer")!;
    const spawn = nestedTools.get("spawn_agent")!;

    parentState.messageDeliveryClosed = true;
    await expect(spawn.execute("closed-delivery", {
      name: "closed-delivery-child",
      prompt: "must not start after delivery closes",
      model_slot: "read-review",
    })).rejects.toThrow("bound parent lifecycle is not active");
    parentState.messageDeliveryClosed = false;

    parentState.persistedRecipientClosed = true;
    await expect(spawn.execute("closed-recipient", {
      name: "closed-recipient-child",
      prompt: "must not start after recipient closes",
      model_slot: "read-review",
    })).rejects.toThrow("bound parent lifecycle is not active");

    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
  });

  it("denies and removes a queued nested child when recipient closure precedes capacity drain", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;

    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold read capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedTools = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool]));
    const queued = await nestedTools.get("spawn_agent")!.execute("queued-child", {
      name: "queued-child",
      prompt: "wait for admission",
      model_slot: "read-collect",
    });
    expect(queued.details).toMatchObject({ name: "queued-child", queued: true, role: "read" });

    harness.runningReadAgents.get("session-test-session:writer")!.persistedRecipientClosed = true;
    harness.completions.get("capacity-blocker")!();

    await vi.waitFor(() => {
      const respond = vi.fn();
      harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
      expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 1, queued: 0 });
    });
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect((await teams.readConfig("session-test-session")).members.some((member) => member.name === "queued-child")).toBe(false);
  });

  it("drops a queued child immediately when its exact parent run closes", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    const identity = {
      teamName: "session-test-session",
      parentName: parent.name,
      parentRunId: parent.lifecycleRunId!,
    };

    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold read capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: identity.teamName,
      parent,
      parentRunId: identity.parentRunId,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;
    await nestedSpawn.execute("queued", {
      name: "drop-on-close",
      prompt: "must never promote",
      model_slot: "read-collect",
    });
    expect(harness.pendingChildController.pendingCount(identity)).toBe(1);

    const lifecycle = createLifecycleRuntime({
      isTeammate: false,
      terminal: null,
      runningReadAgents: harness.runningReadAgents,
      readAgentKey: (teamName: string, agentName: string) => `${teamName}:${agentName}`,
      isCurrentReadAgentRun: (key, state) => harness.runningReadAgents.get(key) === state,
      renderReadAgentStatus: vi.fn(),
      releaseAllClaimsForAgent: vi.fn(async () => []),
      drainWriteQueue: vi.fn(async () => {}),
      getSessionCwd: () => root,
      getTeamName: () => identity.teamName,
      onTeammateClosing: (teamName, member) => {
        harness.pendingChildController.cancelParent({
          teamName,
          parentName: member.name,
          parentRunId: member.lifecycleRunId!,
        });
      },
      onTeammateSettled: (teamName, member) => {
        harness.pendingChildController.forgetParent({
          teamName,
          parentName: member.name,
          parentRunId: member.lifecycleRunId!,
        });
      },
    });
    await expect(lifecycle.shutdownTeammate(identity.teamName, parent)).resolves.toMatchObject({
      status: "settled",
      finalized: true,
      removedMember: true,
    });

    const respond = vi.fn();
    harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
    expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 1, queued: 0 });
    expect(harness.pendingChildController.pendingCount(identity)).toBe(0);
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);
    expect(harness.runReadAgentInProcess.mock.calls.some(call => call[1].name === "drop-on-close")).toBe(false);
  });

  it("keeps a queued acceptance across capacity promotion and rekeys it to the assigned exact run", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    const identity = {
      teamName: "session-test-session",
      parentName: parent.name,
      parentRunId: parent.lifecycleRunId!,
    };

    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold read capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: identity.teamName,
      parent,
      parentRunId: identity.parentRunId,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;
    await nestedSpawn.execute("queued", {
      name: "promoted-child",
      prompt: "wait then run",
      model_slot: "read-collect",
    });
    expect(harness.pendingChildController.pendingCount(identity)).toBe(1);

    harness.completions.get("capacity-blocker")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    const promoted = (await teams.readConfig(identity.teamName)).members.find(member => member.name === "promoted-child")!;
    expect(promoted.lifecycleRunId).toBeTruthy();
    expect(harness.pendingChildController.pendingCount(identity)).toBe(1);
    expect(harness.pendingChildController.settleChildRun({
      ...identity,
      childName: promoted.name,
      childRunId: "stale-run",
    })).toBe(false);
    expect(harness.pendingChildController.pendingCount(identity)).toBe(1);

    harness.completions.get("promoted-child")!();
    await vi.waitFor(() => expect(harness.pendingChildController.pendingCount(identity)).toBe(0));
    expect(harness.pendingChildController.trackedParentCount()).toBe(1);
    expect(harness.pendingChildController.forgetParent(identity)).toBe(true);
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);
  });

  it("rechecks parent authorization at queued lead admission and hard-stops delegation", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    const identity = {
      teamName: "session-test-session",
      parentName: parent.name,
      parentRunId: parent.lifecycleRunId!,
    };

    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold read capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedTools = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool]));
    const queued = await nestedTools.get("spawn_agent")!.execute("queued-child", {
      name: "queued-child",
      prompt: "wait for admission",
      model_slot: "read-collect",
    });
    expect(queued.details).toMatchObject({ name: "queued-child", queued: true, role: "read" });
    const status = await nestedTools.get("get_agent_status")!.execute("status", {});
    expect(status.details.statuses).toEqual([
      expect.objectContaining({ name: "queued-child", phase: "queued", queuePosition: 1 }),
    ]);
    await expect(nestedTools.get("spawn_agent")!.execute("queued-duplicate", {
      name: "queued-child",
      prompt: "must not replace queued work",
      model_slot: "read-review",
    })).rejects.toThrow("nested delegation cannot replace an existing run");
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect(harness.pendingChildController.pendingCount(identity)).toBe(1);

    const parentState = harness.runningReadAgents.get("session-test-session:writer")!;
    parentState.stopRequested = true;
    parentState.teardownState = "stopping";
    harness.completions.get("capacity-blocker")!();

    await vi.waitFor(() => {
      const respond = vi.fn();
      harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
      expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 1, queued: 0 });
    });
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect((await teams.readConfig("session-test-session")).members.some((member) => member.name === "queued-child")).toBe(false);
    expect(harness.pendingChildController.pendingCount(identity)).toBe(0);
    await expect(nestedTools.get("spawn_agent")!.execute("after-stop", {
      name: "after-stop",
      prompt: "must not start",
      model_slot: "read-review",
    })).rejects.toThrow("bound parent lifecycle is not active");
  });

  it("rolls back only a deferred direct child admission when parent closure starts during add", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 8, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: makeCtx(),
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;
    const originalAddMember = teams.addMember;
    let markAddStarted!: () => void;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    let releaseAdd!: () => void;
    const addGate = new Promise<void>((resolve) => { releaseAdd = resolve; });
    vi.spyOn(teams, "addMember").mockImplementation(async (teamName, member) => {
      if (member.name === "racing-child") {
        markAddStarted();
        await addGate;
      }
      return originalAddMember(teamName, member);
    });

    const spawning = nestedSpawn.execute("racing-child", {
      name: "racing-child",
      prompt: "must lose to parent closure",
      model_slot: "read-review",
    });
    await addStarted;
    harness.runningReadAgents.get("session-test-session:writer")!.messageDeliveryClosed = true;
    const closing = closePersistedRecipient(
      "session-test-session",
      "writer",
      parent.lifecycleRunId!,
      { role: "write", removeOnFailure: true }
    );
    releaseAdd();

    await expect(spawning).rejects.toThrow("bound parent lifecycle is not active");
    await closing;
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
    expect((await teams.readConfig("session-test-session")).members.some((member) => member.name === "racing-child")).toBe(false);
  });

  it("blocks immediate admission when successful parent stop wins before the first acceptance without leaking resources", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 8, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const identity = {
      teamName: "session-test-session",
      parentName: parent.name,
      parentRunId: parent.lifecycleRunId!,
    };
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: identity.teamName,
      parent,
      parentRunId: identity.parentRunId,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;
    let markModelLookupStarted!: () => void;
    const modelLookupStarted = new Promise<void>((resolve) => { markModelLookupStarted = resolve; });
    let releaseModels!: (models: any[]) => void;
    ctx.modelRegistry.getAvailable.mockImplementation(() => {
      markModelLookupStarted();
      return new Promise<any[]>((resolve) => { releaseModels = resolve; });
    });

    const spawning = nestedSpawn.execute("preaccept-direct", {
      name: "preaccept-direct",
      prompt: "must never be admitted",
      model_slot: "read-collect",
    });
    await modelLookupStarted;
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);

    const lifecycle = createLifecycleRuntime({
      isTeammate: false,
      terminal: null,
      runningReadAgents: harness.runningReadAgents,
      readAgentKey: (teamName, agentName) => `${teamName}:${agentName}`,
      isCurrentReadAgentRun: (key, state) => harness.runningReadAgents.get(key) === state,
      renderReadAgentStatus: vi.fn(),
      releaseAllClaimsForAgent: vi.fn(async () => []),
      drainWriteQueue: vi.fn(async () => {}),
      getSessionCwd: () => root,
      getTeamName: () => identity.teamName,
      onTeammateClosing: () => { harness.pendingChildController.cancelParent(identity); },
      onTeammateSettled: () => { harness.pendingChildController.forgetParent(identity); },
    });
    await expect(lifecycle.shutdownTeammate(identity.teamName, parent)).resolves.toMatchObject({
      status: "settled",
      finalized: true,
      removedMember: true,
    });
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);

    releaseModels([{ provider: "provider", id: "model" }]);
    await expect(spawning).rejects.toThrow("bound parent lifecycle is not active");
    expect(harness.runReadAgentInProcess).not.toHaveBeenCalled();
    expect((await teams.readConfig(identity.teamName)).members.some(member => member.name === "preaccept-direct")).toBe(false);
    const respond = vi.fn();
    harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
    expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 0, queued: 0 });
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);
  });

  it("rejects a queued request when successful parent stop wins before the first acceptance", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    const identity = {
      teamName: "session-test-session",
      parentName: parent.name,
      parentRunId: parent.lifecycleRunId!,
    };
    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;
    let markModelLookupStarted!: () => void;
    const modelLookupStarted = new Promise<void>((resolve) => { markModelLookupStarted = resolve; });
    let releaseModels!: (models: any[]) => void;
    ctx.modelRegistry.getAvailable.mockImplementation(() => {
      markModelLookupStarted();
      return new Promise<any[]>((resolve) => { releaseModels = resolve; });
    });

    const spawning = nestedSpawn.execute("precommit-child", {
      name: "precommit-child",
      prompt: "must not enter the queue",
      model_slot: "read-collect",
    });
    await modelLookupStarted;
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);
    const lifecycle = createLifecycleRuntime({
      isTeammate: false,
      terminal: null,
      runningReadAgents: harness.runningReadAgents,
      readAgentKey: (teamName, agentName) => `${teamName}:${agentName}`,
      isCurrentReadAgentRun: (key, state) => harness.runningReadAgents.get(key) === state,
      renderReadAgentStatus: vi.fn(),
      releaseAllClaimsForAgent: vi.fn(async () => []),
      drainWriteQueue: vi.fn(async () => {}),
      getSessionCwd: () => root,
      getTeamName: () => identity.teamName,
      onTeammateClosing: () => { harness.pendingChildController.cancelParent(identity); },
      onTeammateSettled: () => { harness.pendingChildController.forgetParent(identity); },
    });
    await expect(lifecycle.shutdownTeammate(identity.teamName, parent)).resolves.toMatchObject({
      status: "settled",
      finalized: true,
      removedMember: true,
    });
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);
    releaseModels([{ provider: "provider", id: "model" }]);

    await expect(spawning).rejects.toThrow("bound parent lifecycle is not active");
    const respond = vi.fn();
    harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
    expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 1, queued: 0 });
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect((await teams.readConfig(identity.teamName)).members.some(member => member.name === "precommit-child")).toBe(false);
    expect(harness.pendingChildController.trackedParentCount()).toBe(0);
  });

  it("rolls back a queued child when parent closure starts during drain admission", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;
    await nestedSpawn.execute("drain-child", {
      name: "drain-child",
      prompt: "wait for drain",
      model_slot: "read-collect",
    });

    const originalAddMember = teams.addMember;
    let markAddStarted!: () => void;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    let releaseAdd!: () => void;
    const addGate = new Promise<void>((resolve) => { releaseAdd = resolve; });
    vi.spyOn(teams, "addMember").mockImplementation(async (teamName, member) => {
      if (member.name === "drain-child") {
        markAddStarted();
        await addGate;
      }
      return originalAddMember(teamName, member);
    });

    harness.completions.get("capacity-blocker")!();
    await addStarted;
    harness.runningReadAgents.get("session-test-session:writer")!.messageDeliveryClosed = true;
    const closing = closePersistedRecipient(
      "session-test-session",
      "writer",
      parent.lifecycleRunId!,
      { role: "write", removeOnFailure: true }
    );
    releaseAdd();
    await closing;

    await vi.waitFor(() => {
      const respond = vi.fn();
      harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
      expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 1, queued: 0 });
    });
    expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(1);
    expect((await teams.readConfig("session-test-session")).members.some((member) => member.name === "drain-child")).toBe(false);
  });

  it("admits exactly one same-name request at capacity and launches it once", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;

    const settled = await Promise.allSettled([
      nestedSpawn.execute("same-name-a", { name: "same-name", prompt: "first", model_slot: "read-review" }),
      nestedSpawn.execute("same-name-b", { name: "same-name", prompt: "second", model_slot: "read-review" }),
    ]);
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((settled.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<any>).value.details)
      .toMatchObject({ name: "same-name", queued: true });
    expect((settled.find((result) => result.status === "rejected") as PromiseRejectedResult).reason.message)
      .toContain("nested delegation cannot replace an existing run");

    harness.completions.get("capacity-blocker")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    expect(harness.runReadAgentInProcess.mock.calls.filter((call) => call[1].name === "same-name")).toHaveLength(1);
  });

  it("rejects a stale same-name queue request after a direct winner releases its reservation", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;

    const originalFindQueuedWriteSpawn = writeQueue.findQueuedWriteSpawn;
    let lookupCount = 0;
    let markWinnerLookupReached!: () => void;
    const winnerLookupReached = new Promise<void>((resolve) => { markWinnerLookupReached = resolve; });
    let markLoserLookupReached!: () => void;
    const loserLookupReached = new Promise<void>((resolve) => { markLoserLookupReached = resolve; });
    let releaseLoserLookup!: () => void;
    const loserLookupGate = new Promise<void>((resolve) => { releaseLoserLookup = resolve; });
    vi.spyOn(writeQueue, "findQueuedWriteSpawn").mockImplementation(async (...args) => {
      const result = await originalFindQueuedWriteSpawn(...args);
      lookupCount += 1;
      if (lookupCount === 1) {
        markWinnerLookupReached();
        await loserLookupReached;
      } else if (lookupCount === 2) {
        markLoserLookupReached();
        await loserLookupGate;
      }
      return result;
    });

    const winnerPromise = nestedSpawn.execute("same-name-direct", {
      name: "same-name-transfer",
      prompt: "start directly",
      model_slot: "read-review",
    });
    await winnerLookupReached;
    const loserPromise = nestedSpawn.execute("same-name-stale", {
      name: "same-name-transfer",
      prompt: "must not queue from a stale roster",
      model_slot: "read-review",
    });
    await loserLookupReached;

    const settled = await Promise.allSettled([
      winnerPromise.finally(releaseLoserLookup),
      loserPromise,
    ]);
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((settled.find((result) => result.status === "fulfilled") as PromiseFulfilledResult<any>).value.details)
      .toMatchObject({ name: "same-name-transfer", queued: false });
    expect((settled.find((result) => result.status === "rejected") as PromiseRejectedResult).reason.message)
      .toContain("nested delegation cannot replace an existing run");

    const activeRespond = vi.fn();
    harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond: activeRespond });
    expect(activeRespond).toHaveBeenCalledWith({ sessionId: "test-session", running: 2, queued: 0 });
    expect(harness.runReadAgentInProcess.mock.calls.filter((call) => call[1].name === "same-name-transfer")).toHaveLength(1);

    harness.completions.get("same-name-transfer")!();
    await vi.waitFor(() => {
      const completedRespond = vi.fn();
      harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond: completedRespond });
      expect(completedRespond).toHaveBeenCalledWith({ sessionId: "test-session", running: 1, queued: 0 });
    });
    expect(harness.runReadAgentInProcess.mock.calls.filter((call) => call[1].name === "same-name-transfer")).toHaveLength(1);
  });

  it("preserves a concurrent enqueue while the current queue head is draining", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;
    await nestedSpawn.execute("queued-one", { name: "queued-one", prompt: "first", model_slot: "read-review" });

    const originalAddMember = teams.addMember;
    let markAddStarted!: () => void;
    const addStarted = new Promise<void>((resolve) => { markAddStarted = resolve; });
    let releaseAdd!: () => void;
    const addGate = new Promise<void>((resolve) => { releaseAdd = resolve; });
    vi.spyOn(teams, "addMember").mockImplementation(async (teamName, member) => {
      if (member.name === "queued-one") {
        markAddStarted();
        await addGate;
      }
      return originalAddMember(teamName, member);
    });

    harness.completions.get("capacity-blocker")!();
    await addStarted;
    const queuedTwo = await harness.tools.get("spawn_agent")!.execute("queued-two", {
      name: "queued-two",
      prompt: "second",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    expect(queuedTwo.details).toMatchObject({ queued: true, queuePosition: 2 });
    releaseAdd();

    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(2));
    const respond = vi.fn();
    harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
    expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 2, queued: 1 });

    harness.completions.get("queued-one")!();
    await vi.waitFor(() => expect(harness.runReadAgentInProcess).toHaveBeenCalledTimes(3));
    expect(harness.runReadAgentInProcess.mock.calls[2][1].name).toBe("queued-two");
  });

  it("scopes nested child snapshots to the exact parent lifecycle run", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const sibling = await admitNestedReadParent(harness, { name: "writer-two" });
    const ctx = makeCtx();
    const nestedTools = (member: Member) => new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent: member,
      parentRunId: member.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool]));

    await nestedTools(parent).get("spawn_agent")!.execute("owned-running", {
      name: "owned-running", prompt: "run", model_slot: "read-collect",
    });
    await nestedTools(parent).get("spawn_agent")!.execute("owned-queued", {
      name: "owned-queued", prompt: "queue", model_slot: "read-review",
    });
    await nestedTools(sibling).get("spawn_agent")!.execute("sibling-queued", {
      name: "sibling-queued", prompt: "queue", model_slot: "read-review",
    });

    expect(harness.teamToolsRuntime.nestedChildSnapshot({
      teamName: "session-test-session", parent, parentRunId: parent.lifecycleRunId!, outerCtx: ctx,
    })).toEqual({ running: 1, queued: 1 });
    expect(harness.teamToolsRuntime.nestedChildSnapshot({
      teamName: "session-test-session", parent, parentRunId: "old-run", outerCtx: ctx,
    })).toEqual({ running: 0, queued: 0 });
  });

  it("releases a queued nested-name reservation when the item is dropped", async () => {
    writeFavoriteLevels();
    writeProjectSettings({ readAgents: { maxConcurrent: 1, queueOverflow: true } });
    const harness = registerTools();
    const parent = await admitNestedReadParent(harness);
    const ctx = makeCtx();
    const abort = new AbortController().signal;
    await harness.tools.get("spawn_agent")!.execute("blocker", {
      name: "capacity-blocker",
      prompt: "hold capacity",
      cwd: root,
      model_slot: "read-review",
    }, abort, undefined, ctx);
    const nestedSpawn = new Map(harness.teamToolsRuntime.createNestedReadAgentTools({
      teamName: "session-test-session",
      parent,
      parentRunId: parent.lifecycleRunId!,
      outerCtx: ctx,
    }).map((tool: any) => [tool.name, tool])).get("spawn_agent")!;
    await nestedSpawn.execute("reserved-child", {
      name: "reserved-child",
      prompt: "queued request",
      model_slot: "read-review",
    });
    const duplicate: Member = {
      agentId: "reserved-child@session-test-session",
      name: "reserved-child",
      agentType: "teammate",
      role: "read",
      model: "provider/model",
      thinking: "xhigh",
      modelSlot: "read-review",
      joinedAt: Date.now(),
      tmuxPaneId: "",
      cwd: root,
      subscriptions: [],
    };
    await teams.addMember("session-test-session", duplicate);

    harness.completions.get("capacity-blocker")!();
    await vi.waitFor(() => {
      const respond = vi.fn();
      harness.emit(CHILD_AGENT_LIFECYCLE_PROBE, { sessionId: "test-session", respond });
      expect(respond).toHaveBeenCalledWith({ sessionId: "test-session", running: 1, queued: 0 });
    });
    await teams.removeMemberMatchingRun("session-test-session", duplicate.name, duplicate.lifecycleRunId!);

    await expect(nestedSpawn.execute("reserved-child-retry", {
      name: "reserved-child",
      prompt: "reservation must be reusable",
      model_slot: "read-review",
    })).resolves.toMatchObject({ details: { name: "reserved-child", queued: false } });
    expect(harness.runReadAgentInProcess.mock.calls.filter((call) => call[1].name === "reserved-child")).toHaveLength(1);
  });
});
