import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { projectAgentStatus, projectLifecycleFence } from "../../src/orchestration/status-projection";
import {
  ROSTER_CHANGED_EVENT, ROSTER_SNAPSHOT_REQUEST_EVENT, ROSTER_SNAPSHOT_VERSION,
  type RosterAgentEntry, type RosterChangedEvent, type RosterContextUsage, type RosterCounts,
  type RosterSnapshot, type RosterSnapshotRequest, type RosterTerminalEntry,
} from "../../src/orchestration/types";
import { readLifecycleTombstoneSnapshot, type LifecycleTombstoneReadResult } from "../../src/utils/lifecycle-tombstone";
import type { Member, TeamConfig, TeamReportEvent } from "../../src/utils/models";
import * as paths from "../../src/utils/paths";
import type { QueuedReadHelperRequest } from "../../src/utils/read-helper-queue";
import type { AgentRuntimeStatus } from "../../src/utils/runtime";
import type { QueuedWriteSpawn } from "../../src/utils/write-queue";
import type { RunningReadAgent } from "../runtime/types";

export const MAX_ROSTER_ENTRIES = 256;
export const MAX_RECENT_TERMINAL = 20;
const MAX_CACHED_REPORTS = MAX_RECENT_TERMINAL * 4;
export const MAX_PROGRESS_CHARS = 120;
export const MAX_SUMMARY_CHARS = 160;
export const DEFAULT_ACTIVITY_DEBOUNCE_MS = 150;
export const DEFAULT_DISK_RECONCILE_DEBOUNCE_MS = 100;
export const DEFAULT_RECONCILE_INTERVAL_MS = 5000;

export interface RosterQueuedInput {
  id: string;
  name: string;
  role: string;
  queuedAt: number;
  model?: string;
  modelSlot?: string;
  thinking?: string;
  parentAgentName?: string;
  parentRunId?: string;
  groupId?: string;
  runId?: string;
  launchCommitted?: boolean;
}

export interface RosterHost {
  events: {
    on(name: string, handler: (payload: unknown) => void): (() => void) | void;
    emit(name: string, payload: unknown): void;
  };
}

export interface RosterContext {
  sessionManager: { getSessionId(): string };
}

type Fence = Exclude<LifecycleTombstoneReadResult, { status: "absent" }>;
type PidProbe = (pid: number) => boolean;

export interface RosterDiskState {
  teamName: string;
  members: Member[];
  runtimes: Map<string, AgentRuntimeStatus | null>;
  fences: Map<string, Fence>;
  terminalAlive: Map<string, boolean | null>;
  legacyQueued: RosterQueuedInput[];
  recentReports: readonly RosterTerminalEntry[];
  reportVersion?: { mtimeMs: number; size: number };
  reconciledAt: number;
}

export interface CreateRosterObserverOptions {
  getTeamName: () => string | undefined;
  runningReadAgents: Map<string, RunningReadAgent>;
  listPublicQueuedSpawns: (teamName: string) => RosterQueuedInput[];
  getPendingAdmissionCount: (teamName: string | undefined) => number;
  readDiskState?: (teamName: string) => Promise<RosterDiskState | null>;
  terminal?: { isAlive?(paneId: string): boolean } | null;
  now?: () => number;
  isPidAlive?: PidProbe;
  activityDebounceMs?: number;
  diskReconcileDebounceMs?: number;
  reconcileIntervalMs?: number;
}

export interface BuildRosterSnapshotInput {
  sessionId: string;
  teamName?: string | null;
  now: number;
  revision?: number;
  diskState?: RosterDiskState | null;
  runningReadAgents?: ReadonlyMap<string, RunningReadAgent>;
  publicQueued?: readonly RosterQueuedInput[];
  pendingAdmissions?: number;
  terminalTransitions?: readonly RosterTerminalEntry[];
  isPidAlive?: PidProbe;
}

const publicTeamName = (name?: string | null): string | null => name && !name.startsWith("prompt-build-") ? name : null;
const text = (input: unknown): string | undefined => typeof input === "string" && input.length ? input : undefined;
const finite = (input: unknown): number | undefined => typeof input === "number" && Number.isFinite(input) ? input : undefined;
const singleLine = (input: unknown, limit: number): string | undefined => text(input)?.replace(/\s+/g, " ").trim().slice(0, limit).trimEnd() || undefined;
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const stableId = (runId: string | undefined, queueId: string | undefined, fallback: string) => runId ?? (queueId ? `queue:${queueId}` : fallback);

function finiteContextUsage(input: RosterContextUsage | undefined): RosterContextUsage | undefined {
  if (!input) return undefined;
  const contextWindow = finite(input.contextWindow);
  const tokens = input.tokens === null ? null : finite(input.tokens);
  const percent = input.percent === null ? null : finite(input.percent);
  return contextWindow === undefined || tokens === undefined || percent === undefined ? undefined : { tokens, contextWindow, percent };
}

function terminalProjection(entry: RosterTerminalEntry): RosterTerminalEntry {
  const runId = text(entry.runId);
  const queueId = text(entry.queueId);
  const outcome = entry.outcome;
  return {
    id: stableId(runId, queueId, entry.id), runId, queueId,
    name: entry.name, role: entry.role, status: entry.status,
    outcome: outcome === "succeeded" || outcome === "blocked" || outcome === "failed" || outcome === "cancelled" ? outcome : undefined,
    summary: singleLine(entry.summary, MAX_SUMMARY_CHARS), model: text(entry.model), modelSlot: text(entry.modelSlot),
    thinking: text(entry.thinking), parentAgentName: text(entry.parentAgentName), parentRunId: text(entry.parentRunId),
    groupId: text(entry.groupId), startedAt: finite(entry.startedAt), completedAt: entry.completedAt,
    elapsedMs: finite(entry.elapsedMs), tokensUsed: finite(entry.tokensUsed),
  };
}

/** Project only wire-safe fields from a durable report, never its content or artifact paths. */
export function rosterTerminalEntryFromReport(report: TeamReportEvent): RosterTerminalEntry {
  return terminalProjection({
    id: report.id, runId: report.result?.runId, name: report.agentName,
    role: text(report.role) ?? (report.source === "read-agent" || report.source === "external-harness" ? "read" : "write"),
    status: report.status, outcome: report.result?.outcome, summary: report.summary,
    model: report.model, modelSlot: report.modelSlot, thinking: report.thinking,
    parentAgentName: report.requestedBy ?? text(report.metadata?.parentAgentName),
    parentRunId: text(report.metadata?.parentLifecycleRunId) ?? text(report.metadata?.parentRunId),
    groupId: report.completionGroup?.groupId,
    startedAt: report.startedAt, completedAt: report.createdAt, elapsedMs: report.elapsedMs, tokensUsed: report.tokensUsed,
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves that the owner is gone; EPERM still means it exists.
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isOrphanedStop(fence: Fence | undefined, phase: RosterAgentEntry["phase"], probe: PidProbe): boolean {
  return phase === "stopping" && fence?.status === "occupied"
    && fence.tombstone.ownerPid !== process.pid && !probe(fence.tombstone.ownerPid);
}

function memberEntry(teamName: string, member: Member, activity: RunningReadAgent | undefined, disk: RosterDiskState | undefined, now: number, terminalAlive: boolean | null, probe: PidProbe): RosterAgentEntry {
  const runId = text(member.lifecycleRunId);
  const namedFence = disk?.fences.get(member.name);
  // An unrelated or corrupt fence is its own assignment; it cannot speak for this run.
  const fence = namedFence?.status === "occupied" && namedFence.tombstone.runId === runId ? namedFence : undefined;
  const { state, runtime, alive, health, phase: projectedPhase } = projectAgentStatus({
    member, activity, runtime: disk?.runtimes.get(member.name) ?? null, fence: fence ?? { status: "absent" }, terminalAlive, now,
  });
  const fencedPhase = projectedPhase === "stopping" || projectedPhase === "quarantined" || projectedPhase === "persistence-failed";
  const orphaned = !activity && isOrphanedStop(fence, projectedPhase, probe);
  const phase = orphaned ? "quarantined" : !fencedPhase && alive === false ? "dead" : projectedPhase;
  const kind = phase === "stopping" ? "stopping"
    : phase === "quarantined" || phase === "persistence-failed" || phase === "stalled" || phase === "unknown" || phase === "dead"
      ? "attention" : "active";
  const source = state?.externalControl ? "external-harness" : state ? "in-process"
    : member.tmuxPaneId || member.herdrPaneId || member.agentType === "terminal" ? "terminal" : fence ? "fence" : "terminal";
  const errorClass = phase === "persistence-failed" ? "persistence-failed" : phase === "quarantined" ? "quarantined"
    : phase === "stalled" ? "stalled" : phase === "dead" ? "dead"
      : state?.lastError || runtime?.lastError ? "runtime-error" : undefined;
  const inProcess = source === "in-process" ? activity : undefined;
  const exactRuntime = runId ? runtime : undefined;
  const progressSource = state?.latestProgress != null ? state : runtime;
  const progress = singleLine(progressSource?.latestProgress, MAX_PROGRESS_CHARS);
  return {
    id: runId ?? (text(member.agentId) ?? `${member.name}@${teamName}`), runId, name: member.name,
    role: text(member.role) ?? text(activity?.role) ?? "write", source, kind, phase, health: orphaned ? "quarantined" : health,
    model: text(member.model) ?? text(activity?.model), modelSlot: text(member.modelSlot) ?? text(activity?.modelSlot),
    thinking: text(member.thinking) ?? text(activity?.thinking),
    parentAgentName: text(member.parentAgentName) ?? text(activity?.parentAgentName),
    parentRunId: text(member.parentLifecycleRunId) ?? text(activity?.parentRunId),
    groupId: text(member.completionGroup?.groupId) ?? text(activity?.groupId),
    activeToolName: text(inProcess?.activeToolName?.trim()), progress,
    progressUpdatedAt: progress ? finite(progressSource?.progressUpdatedAt) : undefined,
    awaitingReply: activity?.awaitingReply ? true : undefined, errorClass,
    startedAt: finite(member.joinedAt) ?? finite(state?.startedAt) ?? finite(runtime?.startedAt),
    lastActivityAt: finite(state?.lastActivityAt) ?? finite(runtime?.lastActivityAt),
    tokensUsed: finite(inProcess?.tokensUsed) ?? finite(exactRuntime?.tokensUsed),
    contextUsage: finiteContextUsage(inProcess?.contextUsage) ?? finiteContextUsage(exactRuntime?.contextUsage),
  };
}

function orderRecent(a: RosterTerminalEntry, b: RosterTerminalEntry) {
  return b.completedAt - a.completedAt || compareText(a.id, b.id);
}

function mergeTerminal(previous: RosterTerminalEntry | undefined, next: RosterTerminalEntry): RosterTerminalEntry {
  if (!previous) return next;
  const [older, newer] = previous.completedAt <= next.completedAt ? [previous, next] : [next, previous];
  const result = { ...older };
  // Keep explicit metadata (especially lineage) when the newer surface lacks it.
  return Object.assign(result, Object.fromEntries(Object.entries(newer).filter(([, value]) => value !== undefined)));
}

/** Build an allowlisted projection of the live overlay and the last matching disk read. */
export function buildRosterSnapshot(input: BuildRosterSnapshotInput): RosterSnapshot {
  const teamName = publicTeamName(input.teamName);
  const disk = teamName && input.diskState?.teamName === teamName ? input.diskState : undefined;
  const entries: RosterAgentEntry[] = [];
  const counts: RosterCounts = { active: 0, queued: 0, stopping: 0, attention: 0, pendingAdmissions: 0, outstanding: 0 };
  // Admissions can exist before team creation. Suppress them only for an explicitly private team.
  if (teamName || !input.teamName) counts.pendingAdmissions = Math.max(0, Math.floor(finite(input.pendingAdmissions) ?? 0));
  const terminal = new Map<string, RosterTerminalEntry>();
  if (teamName) {
    const probe = input.isPidAlive ?? isPidAlive;
    const workers = new Map<string, RunningReadAgent>();
    const identity = (name: string, runId?: string) => JSON.stringify([name, runId]);
    for (const agent of input.runningReadAgents?.values() ?? []) {
      if (agent.teamName === teamName && agent.name !== "team-lead" && agent.teardownState !== "finalized") {
        workers.set(identity(agent.name, agent.runId), agent);
      }
    }
    const represented = new Set<string>();
    for (const member of disk?.members ?? []) {
      if (member.agentType === "lead" || member.name === "team-lead") continue;
      const key = identity(member.name, member.lifecycleRunId);
      if (represented.has(key)) continue;
      represented.add(key);
      entries.push(memberEntry(teamName, member, workers.get(key), disk, input.now, disk?.terminalAlive.get(member.name) ?? null, probe));
      workers.delete(key);
    }
    for (const agent of workers.values()) {
      const key = identity(agent.name, agent.runId);
      represented.add(key);
      entries.push(memberEntry(teamName, {
        name: agent.name, lifecycleRunId: agent.runId, joinedAt: agent.startedAt,
        agentId: agent.runId, agentType: "teammate", tmuxPaneId: "", cwd: "", subscriptions: [],
        role: agent.role === "write" ? "write" : "read",
      }, agent, disk, input.now, null, probe));
    }
    const activeRunIds = new Set(entries.flatMap(entry => entry.runId ? [entry.runId] : []));
    const fencedNames = new Set<string>();
    for (const entry of entries) {
      if (entry.phase === "stopping" || entry.phase === "quarantined" || entry.phase === "persistence-failed") fencedNames.add(entry.name);
    }
    for (const [name, fence] of disk?.fences ?? []) {
      if (name === "team-lead") continue;
      fencedNames.add(name);
      const occupied = fence.status === "occupied" ? fence.tombstone : undefined;
      if (occupied && represented.has(identity(name, occupied.runId))) continue;
      const runId = occupied?.runId;
      const { phase: projectedPhase } = projectLifecycleFence({ lifecycleRunId: runId }, fence);
      const phase = isOrphanedStop(fence, projectedPhase, probe) ? "quarantined" : projectedPhase;
      const kind = phase === "stopping" ? "stopping" : "attention";
      entries.push({
        id: runId ?? `fence:${name}`, runId, name, role: occupied?.role ?? "read", source: "fence", kind,
        phase, health: phase === "stopping" ? "stopping" : "quarantined",
        errorClass: fence.status === "corrupt" ? "corrupt-fence" : phase === "quarantined" ? "quarantined" : undefined,
      });
    }
    const queuedIds = new Set<string>();
    for (const [isPublic, queue] of [[true, input.publicQueued ?? []], [false, disk?.legacyQueued ?? []]] as const) {
      for (const item of queue) {
        if (item.name === "team-lead" || queuedIds.has(item.id)) continue;
        queuedIds.add(item.id);
        if (isPublic && item.launchCommitted && item.runId && activeRunIds.has(item.runId)) continue;
        entries.push({
          id: `queue:${item.id}`, queueId: item.id, runId: text(item.runId), name: item.name, role: item.role,
          source: "queue", kind: "queued", phase: "queued", health: "queued",
          model: text(item.model), modelSlot: text(item.modelSlot), thinking: text(item.thinking),
          parentAgentName: text(item.parentAgentName), parentRunId: text(item.parentRunId), groupId: text(item.groupId),
          queuedAt: finite(item.queuedAt), blockedBy: fencedNames.has(item.name) ? "fence" : "capacity",
        });
      }
    }
    const currentRuns = new Set(entries.map(entry => entry.runId));
    const addTerminal = (entry: RosterTerminalEntry) => {
      if (entry.name !== "team-lead" && (!entry.runId || !currentRuns.has(entry.runId))) {
        terminal.set(entry.id, mergeTerminal(terminal.get(entry.id), entry));
      }
    };
    for (const entry of disk?.recentReports ?? []) addTerminal(entry);
    for (const entry of input.terminalTransitions ?? []) addTerminal(terminalProjection(entry));
  }
  for (const { kind } of entries) counts[kind]++;
  counts.outstanding = counts.active + counts.queued + counts.stopping + counts.pendingAdmissions;
  const order = { active: 0, stopping: 1, queued: 2, attention: 3 };
  entries.sort((a, b) => order[a.kind] - order[b.kind] || compareText(a.name, b.name) || compareText(a.id, b.id));
  return {
    version: ROSTER_SNAPSHOT_VERSION, sessionId: input.sessionId, teamName,
    revision: input.revision ?? 0, observedAt: input.now, completeness: teamName && !disk ? "partial" : "ready",
    counts, entries: entries.slice(0, MAX_ROSTER_ENTRIES), truncated: entries.length > MAX_ROSTER_ENTRIES,
    recent: [...terminal.values()].sort(orderRecent).slice(0, MAX_RECENT_TERMINAL),
  };
}

export function cloneRosterSnapshot(snapshot: RosterSnapshot): RosterSnapshot {
  return structuredClone(snapshot);
}

// Lock-based readers create .lock files and may recreate a disappearing team directory.
// Observer reads must not take those locks or create anything, even on absence races.
async function readJson<T>(file: string, retry = true): Promise<T | null> {
  try { return JSON.parse(await fs.readFile(file, "utf-8")) as T; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if (error instanceof SyntaxError && retry) {
      // Lock-free readers can land between truncate and write. If the second
      // read also fails, let reconciliation keep the last complete observation.
      await delay(15);
      return readJson<T>(file, false);
    }
    throw error;
  }
}

async function readFenceNames(teamName: string): Promise<string[]> {
  const dir = path.dirname(paths.lifecycleTombstonePath(teamName, "placeholder"));
  try {
    return (await fs.readdir(dir)).filter(name => /^[a-zA-Z0-9_-]+\.json$/.test(name)).map(name => name.slice(0, -5));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function readRecentReports(teamName: string, previous: RosterDiskState | undefined): Promise<Pick<RosterDiskState, "recentReports" | "reportVersion">> {
  const file = paths.reportEventsPath(teamName);
  let stat;
  try { stat = await fs.stat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { recentReports: [] };
    throw error;
  }
  const { mtimeMs, size } = stat;
  if (previous?.teamName === teamName && previous.reportVersion?.mtimeMs === mtimeMs && previous.reportVersion.size === size) {
    return { recentReports: previous.recentReports, reportVersion: previous.reportVersion };
  }
  const reports = await readJson<TeamReportEvent[]>(file);
  if (!reports) return { recentReports: [] };
  const recentReports = Array.isArray(reports) ? reports
    .filter(report => text(report?.id) && text(report?.agentName) && report.agentName !== "team-lead"
      && report.teamName === teamName && finite(report.createdAt) !== undefined && (report.status === "completed" || report.status === "failed"))
    .map(rosterTerminalEntryFromReport).sort(orderRecent).slice(0, MAX_CACHED_REPORTS) : [];
  return { recentReports, reportVersion: { mtimeMs, size } };
}

export async function readRosterDiskState(
  teamName: string, terminal: CreateRosterObserverOptions["terminal"], now: () => number, previous?: RosterDiskState,
): Promise<RosterDiskState> {
  const [config, writes, helpers, reports, fenceNames] = await Promise.all([
    readJson<TeamConfig>(paths.configPath(teamName)),
    readJson<QueuedWriteSpawn[]>(paths.writeQueuePath(teamName)),
    readJson<QueuedReadHelperRequest[]>(paths.readHelperQueuePath(teamName)),
    readRecentReports(teamName, previous),
    readFenceNames(teamName),
  ]);
  const members = Array.isArray(config?.members) ? config.members
    .filter(member => member?.agentType !== "lead" && member?.name !== "team-lead" && /^[a-zA-Z0-9_-]+$/.test(text(member?.name) ?? ""))
    .map(({ prompt: _prompt, metadata: _metadata, ...member }) => member) : [];
  const runtimes = new Map(await Promise.all(members.map(async ({ name }) => {
    const record = await readJson<AgentRuntimeStatus>(paths.runtimeStatusPath(teamName, name));
    const action = record?.currentAction;
    return [name, record?.agentName === name && record.teamName === teamName
      && (action === undefined || ["starting", "thinking", "working", "finishing", "done"].includes(action)) ? record : null] as const;
  })));
  const fences = new Map<string, Fence>();
  for (const name of fenceNames) {
    const fence = readLifecycleTombstoneSnapshot(teamName, name);
    if (fence.status !== "absent") fences.set(name, fence);
  }
  const terminalAlive = new Map<string, boolean | null>();
  for (const member of members) {
    const pane = text(member.tmuxPaneId);
    if (pane && terminal?.isAlive) {
      try { terminalAlive.set(member.name, terminal.isAlive(pane) === true); }
      catch { terminalAlive.set(member.name, null); }
    }
  }
  const legacyQueued: RosterQueuedInput[] = [];
  for (const item of Array.isArray(writes) ? writes : []) {
    if (text(item?.id) && text(item?.name)) legacyQueued.push({ id: item.id, name: item.name, role: "write", modelSlot: item.modelSlot, queuedAt: item.requestedAt });
  }
  for (const item of Array.isArray(helpers) ? helpers : []) {
    if (text(item?.id) && text(item?.name)) legacyQueued.push({ id: item.id, name: item.name, role: "read", modelSlot: item.modelSlot, queuedAt: item.requestedAt, parentAgentName: item.requester });
  }
  return { teamName, members, runtimes, fences, terminalAlive, legacyQueued, ...reports, reconciledAt: now() };
}

export function createRosterObserver(options: CreateRosterObserverOptions) {
  const now = options.now ?? Date.now;
  const readDisk = options.readDiskState ?? ((teamName: string) => readRosterDiskState(teamName, options.terminal, now, diskCache));
  const transitions = new Map<string, Map<string, RosterTerminalEntry>>();
  let rootSessionId: string | undefined;
  let host: RosterHost | undefined;
  let context: RosterContext | undefined;
  let unsubscribe: (() => void) | undefined;
  let activated = false;
  let generation = 0;
  let teamGeneration = 0;
  let readSequence = 0;
  let team: string | null = null;
  let diskCache: RosterDiskState | undefined;
  let diskRead: Promise<void> | undefined;
  let signature: string | undefined;
  let committed: RosterSnapshot | undefined;
  let revision = 0;
  let publishedRevision = 0;
  let activityTimer: ReturnType<typeof setTimeout> | undefined;
  let diskTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;

  const attached = () => !!host && !!context && context.sessionManager.getSessionId() === rootSessionId;
  const synchronizeTeam = (next: string | null) => {
    if (next === team) return;
    team = next;
    teamGeneration++;
    diskCache = undefined;
    diskRead = undefined;
    clearTimeout(diskTimer);
    clearTimeout(pollTimer);
    diskTimer = pollTimer = undefined;
  };
  const evaluate = () => {
    const rawTeam = options.getTeamName();
    synchronizeTeam(publicTeamName(rawTeam));
    const next = buildRosterSnapshot({
      sessionId: rootSessionId!, teamName: rawTeam, now: now(), diskState: diskCache,
      runningReadAgents: options.runningReadAgents, publicQueued: team ? options.listPublicQueuedSpawns(team) : undefined,
      pendingAdmissions: rawTeam && !team ? 0 : options.getPendingAdmissionCount(team ?? undefined),
      terminalTransitions: team ? [...transitions.get(team)?.values() ?? []] : undefined,
      isPidAlive: options.isPidAlive,
    });
    const { revision: _revision, observedAt: _observedAt, ...semantic } = next;
    const nextSignature = JSON.stringify(semantic);
    if (!committed || nextSignature !== signature) {
      signature = nextSignature;
      committed = { ...next, revision: ++revision };
    } else {
      committed = { ...committed, observedAt: next.observedAt };
    }
    return committed;
  };
  const publish = (snapshot: RosterSnapshot, baseline = false) => {
    if (!activated || (!baseline && snapshot.revision <= publishedRevision)) return;
    publishedRevision = snapshot.revision;
    const event: RosterChangedEvent = {
      version: ROSTER_SNAPSHOT_VERSION, sessionId: snapshot.sessionId, teamName: snapshot.teamName, revision: snapshot.revision,
    };
    try { host?.events.emit(ROSTER_CHANGED_EVENT, event); }
    catch { /* Observers must never interfere with lifecycle work. */ }
  };

  const shouldPoll = () => {
    if (!activated || !team || !attached()) return false;
    // Inspect the full disk cache, not only the bounded public snapshot.
    if (diskCache?.fences.size || diskCache?.legacyQueued.length) return true;
    const localRuns = new Set<string>();
    for (const agent of options.runningReadAgents.values()) {
      if (agent.teamName !== team || agent.name === "team-lead" || agent.teardownState === "finalized") continue;
      if (agent.externalControl || agent.teardownState === "quarantined" || agent.teardownState === "persistence_failed") return true;
      localRuns.add(agent.runId);
    }
    return !!diskCache?.members.some(member => member.agentType !== "lead" && member.name !== "team-lead"
      && (!member.lifecycleRunId || !localRuns.has(member.lifecycleRunId)))
      || (!diskCache && !!committed?.counts.outstanding);
  };
  const schedulePoll = () => {
    if (!shouldPoll()) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
      return;
    }
    if (pollTimer || diskRead || diskTimer) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      bestEffort(() => { void reconcileNow(); });
    }, options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS);
    pollTimer.unref?.();
  };
  const bestEffort = (observe: () => void) => {
    try { observe(); }
    catch { /* Observer failures must never interfere with lifecycle work. */ }
  };
  const refresh = () => bestEffort(() => {
    if (!activated || !attached()) return;
    publish(evaluate());
    schedulePoll();
  });
  function reconcileNow(): Promise<void> {
    if (!activated || !attached()) {
      clearTimeout(diskTimer);
      diskTimer = undefined;
      return Promise.resolve();
    }
    synchronizeTeam(publicTeamName(options.getTeamName()));
    if (!team) return Promise.resolve();
    // A queued mutation invalidation needs a fresh read, not the previous read already in flight.
    if (diskRead && !diskTimer) return diskRead;
    clearTimeout(diskTimer);
    clearTimeout(pollTimer);
    diskTimer = pollTimer = undefined;
    const capturedTeam = team;
    const capturedGeneration = generation;
    const capturedTeamGeneration = teamGeneration;
    const sequence = ++readSequence;
    const current = () => activated && generation === capturedGeneration && teamGeneration === capturedTeamGeneration
      && sequence === readSequence && attached() && publicTeamName(options.getTeamName()) === capturedTeam;
    const read = async () => {
      try {
        if (!current()) return;
        const state = await readDisk(capturedTeam);
        if (current() && state?.teamName === capturedTeam) diskCache = state;
      } catch { /* Keep the last matching observation when disk is temporarily unavailable. */ }
      finally {
        if (diskRead === pending) diskRead = undefined;
      }
      bestEffort(() => { if (current()) refresh(); });
    };
    const pending = Promise.resolve().then(read);
    diskRead = pending;
    return pending;
  }
  const scheduleDisk = () => {
    if (!activated || !attached() || !team || diskTimer) return;
    diskTimer = setTimeout(() => bestEffort(() => { void reconcileNow(); }), options.diskReconcileDebounceMs ?? DEFAULT_DISK_RECONCILE_DEBOUNCE_MS);
    diskTimer.unref?.();
  };
  const detach = () => {
    generation++;
    activated = false;
    host = context = undefined;
    diskRead = undefined;
    clearTimeout(activityTimer);
    clearTimeout(diskTimer);
    clearTimeout(pollTimer);
    activityTimer = diskTimer = pollTimer = undefined;
    const remove = unsubscribe;
    unsubscribe = undefined;
    try { remove?.(); } catch { /* Generation guard still silences old listeners. */ }
  };

  return {
    attach(nextHost: RosterHost, nextContext: RosterContext): boolean {
      const nextRoot = nextContext.sessionManager.getSessionId();
      if (rootSessionId !== undefined && rootSessionId !== nextRoot) return false;
      detach();
      rootSessionId = nextRoot;
      context = nextContext;
      host = nextHost;
      const attachment = generation;
      const remove = nextHost.events.on(ROSTER_SNAPSHOT_REQUEST_EVENT, (payload) => {
        if (!payload || typeof payload !== "object" || generation !== attachment || !attached()) return;
        const request = payload as Partial<RosterSnapshotRequest>;
        if (request.version === ROSTER_SNAPSHOT_VERSION && request.sessionId === rootSessionId) {
          // Pulls may commit a fresh semantic revision, but never recursively publish from a query.
          request.result = cloneRosterSnapshot(evaluate());
        }
      });
      if (typeof remove === "function") unsubscribe = remove;
      return true;
    },
    activate(): void {
      if (activated || !attached()) return;
      activated = true;
      publish(evaluate(), true);
      void reconcileNow();
    },
    detach,
    deactivate(): void {
      detach();
      rootSessionId = undefined;
      synchronizeTeam(null);
      transitions.clear();
      committed = signature = undefined;
      publishedRevision = revision = 0;
    },
    notifyActivityChanged(): void {
      bestEffort(() => {
        if (!activated || !attached() || activityTimer) return;
        activityTimer = setTimeout(() => { activityTimer = undefined; refresh(); }, options.activityDebounceMs ?? DEFAULT_ACTIVITY_DEBOUNCE_MS);
        activityTimer.unref?.();
      });
    },
    notifyLifecycleChanged({ reconcileDisk = true }: { reconcileDisk?: boolean } = {}): void {
      bestEffort(() => {
        refresh();
        if (reconcileDisk) scheduleDisk();
      });
    },
    notifyTeamChanged(): void {
      bestEffort(() => {
        synchronizeTeam(publicTeamName(options.getTeamName()));
        refresh();
        void reconcileNow();
      });
    },
    recordTerminalTransition(teamName: string, entry: RosterTerminalEntry, { publish = true }: { publish?: boolean } = {}): void {
      bestEffort(() => {
        if (!rootSessionId || !publicTeamName(teamName) || entry.name === "team-lead") return;
        const next = terminalProjection(entry);
        const ring = transitions.get(teamName) ?? new Map<string, RosterTerminalEntry>();
        ring.set(next.id, mergeTerminal(ring.get(next.id), next));
        if (ring.size > MAX_RECENT_TERMINAL) {
          const oldest = [...ring.values()].sort(orderRecent).at(-1);
          if (oldest) ring.delete(oldest.id);
        }
        transitions.set(teamName, ring);
        if (publish) refresh();
      });
    },
    reconcileNow,
  };
}
