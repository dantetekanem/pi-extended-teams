import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_HANGING_MS } from "../../src/orchestration/status-projection";
import {
  ROSTER_CHANGED_EVENT, ROSTER_SNAPSHOT_REQUEST_EVENT, ROSTER_SNAPSHOT_VERSION,
  type RosterChangedEvent, type RosterSnapshot, type RosterTerminalEntry,
} from "../../src/orchestration/types";
import { createReportResult } from "../../src/results/report-result";
import { onLifecycleTombstoneChanged, onLifecycleTombstoneCleared, withLifecycleTombstoneLock, type LifecycleTombstoneLock } from "../../src/utils/lifecycle-tombstone";
import type { Member, TeamReportEvent } from "../../src/utils/models";
import * as paths from "../../src/utils/paths";
import type { RunningReadAgent } from "../runtime/types";
import {
  buildRosterSnapshot, createRosterObserver, MAX_PROGRESS_CHARS, MAX_RECENT_TERMINAL, MAX_ROSTER_ENTRIES,
  MAX_SUMMARY_CHARS, readRosterDiskState, rosterTerminalEntryFromReport,
  type CreateRosterObserverOptions, type RosterDiskState, type RosterHost, type RosterQueuedInput,
} from "./roster-observer";

function bus() {
  const events = new EventEmitter();
  const host: RosterHost = { events: {
    emit: (name, payload) => { events.emit(name, payload); },
    on: (name, callback) => { events.on(name, callback); return () => events.off(name, callback); },
  } };
  return host;
}

function pull(host: RosterHost, sessionId = "root", version: unknown = ROSTER_SNAPSHOT_VERSION, previous?: RosterSnapshot) {
  const payload = { sessionId, version, result: previous };
  host.events.emit(ROSTER_SNAPSHOT_REQUEST_EVENT, payload);
  return payload.result;
}

const NOW = AGENT_HANGING_MS * 2;
const member = (name: string, extras: Partial<Member> = {}): Member => ({
  agentId: `${name}@team`, name, agentType: "teammate", role: "read", joinedAt: NOW - 100,
  lifecycleRunId: `run:${name}`, tmuxPaneId: "", cwd: "/private/repo", subscriptions: [], ...extras,
});
const agent = (name: string, extras: Partial<RunningReadAgent> = {}): RunningReadAgent => ({
  runId: `run:${name}`, name, teamName: "team", startedAt: NOW - 100, lastActivityAt: NOW - 100,
  status: "starting", tokensUsed: 0, recentEvents: [], role: "read", ...extras,
}) as RunningReadAgent;
const queue = (name: string, extras: Partial<RosterQueuedInput> = {}): RosterQueuedInput => ({
  id: name, name, role: "write", queuedAt: NOW - 500, ...extras,
});
const disk = (teamName = "team", extras: Partial<RosterDiskState> = {}): RosterDiskState => ({
  teamName, members: [], runtimes: new Map(), fences: new Map(), terminalAlive: new Map(),
  legacyQueued: [], recentReports: [], reconciledAt: NOW, ...extras,
});
const fence = (name: string, phase: "closing" | "cleanup_failed" = "closing", runId = `run:${name}`) => ({
  status: "occupied" as const, tombstone: {
    version: 1 as const, team: "team", agent: name, role: "read" as const, ownerPid: process.pid, extensionInstanceId: "owner",
    runId, phase, reason: "/private/fence-reason", error: "/private/fence-error", timestamps: { createdAt: 1, updatedAt: 2 },
  },
});
const report = (agentName: string, extras: Partial<TeamReportEvent> = {}): TeamReportEvent => ({
  id: `report:${agentName}`, status: "completed", teamName: "team", agentName, source: "read-agent",
  report: "FULL REPORT /private/report-body", reportPath: "/private/report-file", createdAt: NOW, ...extras,
});
const transition = (name: string, extras: Partial<RosterTerminalEntry> = {}): RosterTerminalEntry => ({
  id: name, name, role: "read", status: "cancelled", completedAt: NOW, ...extras,
});

const cleanup = new Set<() => void>();
afterEach(() => {
  for (const stop of cleanup) stop();
  cleanup.clear();
  vi.useRealTimers();
});

function harness(initialTeam?: string, extra: Partial<CreateRosterObserverOptions> = {}) {
  let session = "root";
  let team = initialTeam;
  let time = NOW;
  let pending = 0;
  let queued: RosterQueuedInput[] = [];
  const workers = new Map<string, RunningReadAgent>();
  const host = bus();
  const readDisk = extra.readDiskState ?? vi.fn(async (name: string) => disk(name));
  const observer = createRosterObserver({
    getTeamName: () => team, getPendingAdmissionCount: () => pending,
    runningReadAgents: workers, listPublicQueuedSpawns: () => queued,
    now: () => time, readDiskState: readDisk, ...extra,
  });
  cleanup.add(observer.deactivate);
  const context = { sessionManager: { getSessionId: () => session } };
  return {
    observer, host, context, workers, readDisk, snapshot: () => pull(host)!,
    setTeam: (name?: string) => { team = name; observer.notifyTeamChanged(); },
    setSession: (id: string) => { session = id; },
    setTime: (next: number) => { time = next; },
    setPending: (count: number) => { pending = count; },
    setQueue: (...next: RosterQueuedInput[]) => { queued = next; },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

const projection = (input: Omit<Parameters<typeof buildRosterSnapshot>[0], "sessionId" | "now"> = {}) =>
  buildRosterSnapshot({ sessionId: "root", teamName: "team", now: NOW, ...input });

describe("roster observer root bus", () => {
  it("provides a cold, headless, ready empty baseline and publishes once on activation", () => {
    const { observer, host, context } = harness();
    const pushes: RosterChangedEvent[] = [];
    const queried: Array<RosterSnapshot | undefined> = [];
    host.events.on(ROSTER_CHANGED_EVENT, event => {
      pushes.push(event as RosterChangedEvent);
      queried.push(pull(host));
    });
    expect(pull(host)).toBeUndefined();
    expect(observer.attach(host, context)).toBe(true);
    expect(pull(host)).toMatchObject({
      sessionId: "root", teamName: null, revision: 1, completeness: "ready",
      counts: { outstanding: 0, attention: 0 }, entries: [], recent: [], truncated: false,
    });
    expect(pushes).toHaveLength(0);
    observer.activate();
    observer.activate();
    expect(pushes).toEqual([{ version: 1, sessionId: "root", teamName: null, revision: 1 }]);
    expect(queried[0]?.revision).toBe(pushes[0].revision);
  });

  it("leaves requests alone before attach, for the wrong version or root, and after detach/deactivate", () => {
    const { observer, host, context, setSession } = harness();
    const sentinel = projection({ teamName: null });
    expect(pull(host, "root", 1, sentinel)).toBe(sentinel);
    expect(observer.attach(host, context)).toBe(true);
    expect(pull(host, "other", 1, sentinel)).toBe(sentinel);
    expect(pull(host, "root", 2, sentinel)).toBe(sentinel);
    setSession("other");
    expect(pull(host, "root", 1, sentinel)).toBe(sentinel);
    expect(observer.attach(bus(), context)).toBe(false);
    setSession("root");
    observer.detach();
    expect(pull(host, "root", 1, sentinel)).toBe(sentinel);
    observer.attach(host, context);
    observer.deactivate();
    expect(pull(host, "root", 1, sentinel)).toBe(sentinel);
    setSession("other");
    expect(observer.attach(host, context)).toBe(true);
    expect(pull(host, "other")?.sessionId).toBe("other");
  });

  it("deep-clones pulls and catches throwing push listeners", () => {
    const { observer, host, context, workers, snapshot } = harness("team");
    observer.attach(host, context);
    workers.set("x", agent("x", { contextUsage: { contextWindow: 100, percent: null, tokens: null } }));
    observer.recordTerminalTransition("team", transition("y"));
    host.events.on(ROSTER_CHANGED_EVENT, () => { throw new Error("Untrusted companion"); });
    expect(() => observer.activate()).not.toThrow();
    const first = snapshot();
    first.entries[0].contextUsage!.contextWindow = 999;
    first.entries[0].name = "corrupt";
    first.counts.outstanding = 777;
    first.recent[0].name = "corrupt";
    const next = snapshot();
    expect(next.entries[0].name).toBe("x");
    expect(next.entries[0].contextUsage?.contextWindow).toBe(100);
    expect(next.recent[0].name).toBe("y");
    expect(next.counts.outstanding).toBe(1);
  });

  it("isolates observation errors from lifecycle callers", async () => {
    const getTeamName = vi.fn(() => "team");
    const { observer, host, context } = harness("team", { getTeamName });
    observer.attach(host, context);
    observer.activate();
    await observer.reconcileNow();
    getTeamName.mockImplementation(() => { throw new Error("Unavailable team"); });
    expect(() => observer.notifyLifecycleChanged()).not.toThrow();
    expect(() => observer.notifyTeamChanged()).not.toThrow();
    expect(() => observer.recordTerminalTransition("team", transition("stopped"))).not.toThrow();

    context.sessionManager.getSessionId = () => { throw new Error("Detached host"); };
    expect(() => observer.notifyActivityChanged()).not.toThrow();
    expect(() => observer.notifyLifecycleChanged()).not.toThrow();
  });

  it("shows debounced activity even when a synchronous pull committed the revision first", async () => {
    vi.useFakeTimers();
    const { observer, host, context, workers, snapshot, setTime } = harness("team");
    const pushes = vi.fn();
    host.events.on(ROSTER_CHANGED_EVENT, pushes);
    const worker = agent("x", { status: "working" });
    workers.set("x", worker);
    observer.attach(host, context);
    observer.activate();
    await observer.reconcileNow();
    pushes.mockClear();
    worker.latestProgress = "Finishing check";
    observer.notifyActivityChanged();
    observer.notifyActivityChanged();
    const revision = snapshot().revision;
    expect(pushes).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(pushes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision }));
    observer.notifyActivityChanged();
    setTime(NOW + 500);
    await vi.advanceTimersByTimeAsync(150);
    expect(pushes).toHaveBeenCalledTimes(1);
    expect(snapshot()).toMatchObject({ revision, observedAt: NOW + 500 });
  });

  it("does not poll while unattached, inactive, idle, or only running native workers", async () => {
    vi.useFakeTimers();
    let nextDisk = disk();
    const readDiskState = vi.fn(async () => nextDisk);
    const { observer, host, context, workers, setTeam } = harness(undefined, { readDiskState, reconcileIntervalMs: 500 });
    await vi.advanceTimersByTimeAsync(1000);
    observer.attach(host, context);
    await vi.advanceTimersByTimeAsync(1000);
    observer.activate();
    await vi.advanceTimersByTimeAsync(1000);
    expect(readDiskState).not.toHaveBeenCalled();
    setTeam("team");
    await observer.reconcileNow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(readDiskState).toHaveBeenCalledTimes(1);
    workers.set("native", agent("native"));
    nextDisk = disk("team", { members: [member("native")] });
    observer.notifyLifecycleChanged();
    await vi.advanceTimersByTimeAsync(1000);
    expect(readDiskState).toHaveBeenCalledTimes(2);
    nextDisk = disk("team", { members: [member("native"), member("terminal", { tmuxPaneId: "pane" })] });
    observer.notifyLifecycleChanged();
    await vi.advanceTimersByTimeAsync(600);
    expect(readDiskState).toHaveBeenCalledTimes(4);
    observer.detach();
    await vi.advanceTimersByTimeAsync(2000);
    expect(readDiskState).toHaveBeenCalledTimes(4);
  });

  it("retries a failed initial disk read for an adopted idle team and stops once ready", async () => {
    vi.useFakeTimers();
    const readDiskState = vi.fn(async (name: string) => disk(name))
      .mockRejectedValueOnce(new SyntaxError("Partial config.json write"));
    const { observer, host, context, setTeam, snapshot } = harness(undefined, { readDiskState, reconcileIntervalMs: 500 });
    const pushes = vi.fn();
    host.events.on(ROSTER_CHANGED_EVENT, pushes);
    observer.attach(host, context);
    observer.activate();
    setTeam("team");
    await observer.reconcileNow();
    const partial = snapshot();
    expect(readDiskState).toHaveBeenCalledExactlyOnceWith("team");
    expect(partial).toMatchObject({ teamName: "team", completeness: "partial", counts: { outstanding: 0 } });
    pushes.mockClear();

    await vi.advanceTimersByTimeAsync(499);
    expect(readDiskState).toHaveBeenCalledTimes(1);
    expect(pushes).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(readDiskState).toHaveBeenCalledTimes(2);
    expect(snapshot()).toMatchObject({ completeness: "ready", counts: { outstanding: 0 }, revision: partial.revision + 1 });
    expect(pushes).toHaveBeenCalledExactlyOnceWith({
      version: ROSTER_SNAPSHOT_VERSION, sessionId: "root", teamName: "team", revision: partial.revision + 1,
    });

    await vi.advanceTimersByTimeAsync(1000);
    expect(readDiskState).toHaveBeenCalledTimes(2);
    expect(pushes).toHaveBeenCalledTimes(1);
  });

  it("discards obsolete reads across re-attachment and A→B→A switches without losing recent history", async () => {
    const old = deferred<RosterDiskState>();
    const firstA = deferred<RosterDiskState>();
    const oldB = deferred<RosterDiskState>();
    const readDiskState = vi.fn(async (_teamName: string) => disk())
      .mockImplementationOnce(() => old.promise)
      .mockImplementationOnce(() => firstA.promise)
      .mockImplementationOnce(() => oldB.promise)
      .mockResolvedValueOnce(disk("team", { legacyQueued: [queue("current")] }));
    const { observer, host, context, setTeam } = harness("team", { readDiskState });
    const oldPush = vi.fn();
    host.events.on(ROSTER_CHANGED_EVENT, oldPush);
    observer.attach(host, context);
    observer.activate();
    observer.recordTerminalTransition("team", transition("kept"));
    const original = pull(host)!;
    const oldRead = observer.reconcileNow();
    await Promise.resolve();
    observer.detach();
    expect(oldPush).toHaveBeenCalledTimes(2);
    expect(pull(host)).toBeUndefined();
    const reloaded = bus();
    const newPush = vi.fn();
    reloaded.events.on(ROSTER_CHANGED_EVENT, newPush);
    observer.attach(reloaded, context);
    observer.activate();
    const staleA = observer.reconcileNow();
    expect(pull(reloaded)).toMatchObject({ revision: original.revision, recent: [{ name: "kept" }] });
    expect(newPush).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    setTeam("other");
    const staleB = observer.reconcileNow();
    await Promise.resolve();
    setTeam("team");
    await observer.reconcileNow();
    const recent = pull(reloaded)!;
    old.resolve(disk("team", { legacyQueued: [queue("stale-root")] }));
    firstA.resolve(disk("team", { legacyQueued: [queue("old-a")] }));
    oldB.resolve(disk("other", { legacyQueued: [queue("old-b")] }));
    await Promise.all([oldRead, staleA, staleB]);
    expect(pull(reloaded)).toEqual(recent);
    expect(recent).toMatchObject({ teamName: "team", completeness: "ready", entries: [{ name: "current" }], recent: [{ name: "kept" }] });
    expect(oldPush).toHaveBeenCalledTimes(2);
    expect(newPush.mock.calls.map(([event]) => event.revision)).toEqual([original.revision, original.revision + 1, original.revision + 2, original.revision + 3]);
  });

  it("does not consult private-team state or emit work for prompt builders", () => {
    const readDiskState = vi.fn(async () => null);
    const listPublicQueuedSpawns = vi.fn(() => [queue("private")]);
    const getPendingAdmissionCount = vi.fn(() => 8);
    const { observer, host, context, workers } = harness("prompt-build-private", { readDiskState, listPublicQueuedSpawns, getPendingAdmissionCount });
    workers.set("private", agent("private", { teamName: "prompt-build-private" }));
    observer.attach(host, context);
    observer.activate();
    observer.recordTerminalTransition("prompt-build-private", transition("private"));
    expect(pull(host)).toMatchObject({ teamName: null, entries: [], recent: [], completeness: "ready", counts: { outstanding: 0 } });
    expect(readDiskState).not.toHaveBeenCalled();
    expect(listPublicQueuedSpawns).not.toHaveBeenCalled();
    expect(getPendingAdmissionCount).not.toHaveBeenCalled();
  });
});

describe("roster snapshot projection", () => {
  it("counts the lifecycle from pending through stopping until proven terminal, preserving lineage through teardown", async () => {
    let nextDisk = disk("team", { members: [member("team-lead", { agentType: "lead" })] });
    const { observer, host, context, workers, snapshot, setPending, setQueue } = harness("team", { readDiskState: async () => nextDisk });
    const lineage = { parentAgentName: "parent", parentRunId: "run:parent", groupId: "group" };
    observer.attach(host, context);
    observer.activate();
    await observer.reconcileNow();
    const notify = () => observer.notifyLifecycleChanged({ reconcileDisk: false });

    setPending(1);
    notify();
    expect(snapshot().counts).toMatchObject({ pendingAdmissions: 1, outstanding: 1 });
    setPending(0);
    setQueue(queue("child", { role: "read", ...lineage }));
    notify();
    expect(snapshot()).toMatchObject({ counts: { queued: 1, outstanding: 1 }, entries: [{ id: "queue:child", phase: "queued", ...lineage }] });

    setQueue();
    const worker = Object.assign(agent("child"), lineage);
    workers.set("child", worker);
    notify();
    expect(snapshot().entries).toMatchObject([{ id: "run:child", phase: "starting", source: "in-process", ...lineage }]);
    nextDisk = disk("team", { members: [member("child", { model: "disk-owned", parentAgentName: "parent", parentLifecycleRunId: "run:parent", completionGroup: { groupId: "group", slotId: "slot" } })] });
    worker.status = "working";
    worker.activeToolName = "read";
    worker.latestProgress = "Checking scope";
    await observer.reconcileNow();
    expect(snapshot()).toMatchObject({ counts: { active: 1, outstanding: 1 }, entries: [{ phase: "working", activeToolName: "read", progress: "Checking scope", model: "disk-owned", ...lineage }] });

    worker.teardownState = "stopping";
    nextDisk = disk("team", { fences: new Map([["child", fence("child")]]) });
    observer.recordTerminalTransition("team", transition("child", { runId: worker.runId, status: "completed", ...lineage }));
    await observer.reconcileNow();
    expect(snapshot()).toMatchObject({ counts: { stopping: 1, outstanding: 1 }, entries: [{ phase: "stopping", ...lineage }], recent: [] });
    workers.delete("child");
    nextDisk = disk();
    await observer.reconcileNow();
    expect(snapshot()).toMatchObject({ counts: { outstanding: 0 }, entries: [], recent: [{ id: worker.runId, status: "completed", ...lineage }] });
  });

  it("preserves unrelated fences and same-name queued entries, without double-counting launch handoff", () => {
    const snap = projection({
      diskState: disk("team", { fences: new Map([["reserved", fence("reserved")], ["running", fence("running", "closing", "old-run")]]) }),
      runningReadAgents: new Map([["running", agent("running")]]),
      publicQueued: [queue("reserved"), queue("running", { launchCommitted: true, runId: "run:running" })],
    });
    expect(snap.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "run:reserved", source: "fence", kind: "stopping" }),
      expect.objectContaining({ id: "queue:reserved", source: "queue", blockedBy: "fence" }),
      expect.objectContaining({ id: "old-run", source: "fence", kind: "stopping" }),
      expect.objectContaining({ id: "run:running", source: "in-process", kind: "active" }),
    ]));
    expect(snap.counts).toMatchObject({ active: 1, stopping: 2, queued: 1, outstanding: 4 });
  });

  it.each([false, true])("classifies dead fence owners with a roster member: %s", hasMember => {
    const closing = fence("stranded");
    closing.tombstone.ownerPid = process.pid + 1;
    const diskState = disk("team", {
      members: hasMember ? [member("stranded")] : [], fences: new Map([["stranded", closing]]),
    });
    const isPidAlive = vi.fn(() => false);
    const orphan = projection({ diskState, isPidAlive });
    expect(isPidAlive).toHaveBeenCalledExactlyOnceWith(closing.tombstone.ownerPid);
    expect(orphan).toMatchObject({
      counts: { outstanding: 0, attention: 1, stopping: 0 },
      entries: [{ kind: "attention", phase: "quarantined", health: "quarantined", errorClass: "quarantined" }],
    });
    const stopping = {
      counts: { outstanding: 1, attention: 0, stopping: 1 },
      entries: [{ kind: "stopping", phase: "stopping", health: "stopping" }],
    };
    expect(projection({ diskState, isPidAlive: () => true })).toMatchObject(stopping);
    isPidAlive.mockClear();
    expect(projection({
      diskState, isPidAlive, runningReadAgents: new Map([["stranded", agent("stranded")]]),
    })).toMatchObject(stopping);
    expect(isPidAlive).not.toHaveBeenCalled();
  });

  it("sets attention without inflating outstanding and rejects mismatched run telemetry", () => {
    const snap = projection({
      diskState: disk("team", {
        members: [member("dead"), member("unknown"), member("replacement")],
        terminalAlive: new Map([["dead", false]]),
        fences: new Map([["corrupt", { status: "corrupt", error: "/private/tombstone" }]]),
        runtimes: new Map([["replacement", { teamName: "team", agentName: "replacement", lifecycleRunId: "old", lastHeartbeatAt: NOW, tokensUsed: 999, latestProgress: "OLD RUN" }]]),
      }),
      runningReadAgents: new Map([
        ["quarantine", agent("quarantine", { teardownState: "quarantined" })],
        ["persist", agent("persist", { teardownState: "persistence_failed" })],
        ["stall", agent("stall", { lastActivityAt: 1 })],
        ["replacement", agent("replacement", { status: "working" })],
      ]),
    });
    expect(snap.counts).toMatchObject({ attention: 6, outstanding: 1 });
    expect(snap.entries.map(({ name, phase, errorClass }) => ({ name, phase, errorClass }))).toEqual([
      { name: "replacement", phase: "working", errorClass: undefined },
      { name: "corrupt", phase: "quarantined", errorClass: "corrupt-fence" },
      { name: "dead", phase: "dead", errorClass: "dead" },
      { name: "persist", phase: "persistence-failed", errorClass: "persistence-failed" },
      { name: "quarantine", phase: "quarantined", errorClass: "quarantined" },
      { name: "stall", phase: "stalled", errorClass: "stalled" },
      { name: "unknown", phase: "unknown", errorClass: undefined },
    ]);
    expect(snap.entries[0]).toMatchObject({ tokensUsed: 0, progress: undefined });
  });

  it("dedupes terminal evidence by run or queue ID, not by agent name", async () => {
    const readDiskState = async () => disk("team", { recentReports: [rosterTerminalEntryFromReport(report("same", {
      result: createReportResult("team", "same", "run:done", { outcome: "blocked" }), summary: "Explicit durable label",
    }))] });
    const { observer, host, context, snapshot } = harness("team", { readDiskState });
    observer.attach(host, context);
    observer.activate();
    observer.recordTerminalTransition("team", transition("same", { runId: "run:done", status: "completed" }));
    observer.recordTerminalTransition("team", transition("same", { runId: "run:stop", outcome: "cancelled" }));
    observer.recordTerminalTransition("team", transition("same", { queueId: "cancel-queue" }));
    observer.recordTerminalTransition("team", transition("same", { queueId: "cancel-queue", summary: "Queued cancellation" }));
    observer.recordTerminalTransition("team", transition("same", { queueId: "failed-queue", status: "failed", outcome: "failed" }));
    await observer.reconcileNow();
    expect(snapshot().recent).toMatchObject([
      { id: "queue:cancel-queue", status: "cancelled", summary: "Queued cancellation" },
      { id: "queue:failed-queue", status: "failed", outcome: "failed" },
      { id: "run:done", status: "completed", outcome: "blocked", summary: "Explicit durable label" },
      { id: "run:stop", status: "cancelled", outcome: "cancelled" },
    ]);
  });

  it("publishes explicit captions only, caps collections and reports uncapped counts", () => {
    const long = `${"x".repeat(170)}\n second line `;
    const publicQueued = Array.from({ length: MAX_ROSTER_ENTRIES + 5 }, (_, index) => queue(`q${index}`));
    const recent = Array.from({ length: MAX_RECENT_TERMINAL + 8 }, (_, index) => report(`reports-${index}`, { createdAt: index }));
    const snap = projection({
      publicQueued,
      runningReadAgents: new Map([["x", agent("x", {
        status: "working", latestAssistantSnippet: "SECRET ASSISTANT EXCERPT",
        latestProgress: `  Explicit\n progress ${long}`, progressUpdatedAt: 10,
        recentEvents: ["SECRET TRANSCRIPT"], lastError: { message: "/private/raw-error", timestamp: 49 },
        tokensUsed: Infinity, contextUsage: { tokens: 1, contextWindow: NaN, percent: 0 },
      })]]),
      diskState: disk("team", {
        members: [member("x", { prompt: "SECRET PROMPT" })],
        recentReports: [...recent, report("summary", { summary: ` Explicit\n label ${long}` }), report("no-label")].map(rosterTerminalEntryFromReport),
      }),
    });
    expect(snap.truncated).toBe(true);
    expect(snap.entries).toHaveLength(MAX_ROSTER_ENTRIES);
    expect(snap.counts).toMatchObject({ active: 1, queued: MAX_ROSTER_ENTRIES + 5, outstanding: MAX_ROSTER_ENTRIES + 6 });
    expect(snap.entries[0]).toMatchObject({
      progress: `Explicit progress ${"x".repeat(MAX_PROGRESS_CHARS - "Explicit progress ".length)}`,
      progressUpdatedAt: 10, errorClass: "runtime-error", tokensUsed: undefined, contextUsage: undefined,
    });
    expect(snap.recent).toHaveLength(MAX_RECENT_TERMINAL);
    expect(snap.recent[0]).toMatchObject({ name: "no-label", summary: undefined });
    expect(snap.recent[1].summary).toBe(`Explicit label ${"x".repeat(MAX_SUMMARY_CHARS - "Explicit label ".length)}`);
    expect(JSON.stringify(snap)).not.toMatch(/SECRET|FULL REPORT|\/private\//);
  });
});

describe("lifecycle tombstone invalidation", () => {
  it("emits once per mutating lock after release, only emits clear on clear, and isolates bad observers", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "roster-tombstone-"));
    const file = path.join(root, "fence.json");
    const mock = vi.spyOn(paths, "lifecycleTombstonePath").mockReturnValue(file);
    const changed = vi.fn((..._args: unknown[]) => fs.existsSync(`${file}.lock`));
    const cleared = vi.fn();
    const removeThrower = onLifecycleTombstoneChanged(() => { throw new Error("stale observer"); });
    const removeChanged = onLifecycleTombstoneChanged(changed);
    const removeCleared = onLifecycleTombstoneCleared(cleared);
    const mutate = <T,>(action: (lock: LifecycleTombstoneLock) => T) =>
      withLifecycleTombstoneLock("team", "agent", async lock => action(lock));
    const info = { team: "team", agent: "agent", runId: "run", role: "read" as const, reason: "closed", extensionInstanceId: "owner" };
    try {
      await mutate(lock => lock.occupy(info));
      await mutate(lock => lock.occupy(info));
      expect(await mutate(lock => lock.updateMatching("other", { phase: "timed_out" }))).toBeNull();
      expect(await mutate(lock => lock.clearMatching("other"))).toBe(false);
      await mutate(lock => lock.updateMatching("run", { phase: "timed_out" }));
      expect(cleared).not.toHaveBeenCalled();
      expect(await mutate(lock => lock.clearMatching("run"))).toBe(true);
      expect(changed.mock.calls).toEqual(Array.from({ length: 3 }, () => ["team", "agent", "run"]));
      expect(changed.mock.results.map(result => result.value)).toEqual([false, false, false]);
      expect(cleared).toHaveBeenCalledExactlyOnceWith("team", "agent", "run");
      removeChanged();
      await mutate(lock => lock.occupy(info));
      expect(changed).toHaveBeenCalledTimes(3);
    } finally {
      removeThrower();
      removeChanged();
      removeCleared();
      mock.mockRestore();
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("read-only default disk reconciler", () => {
  it("caches only bounded projected reports and rereads when mtime or size changes", async () => {
    const teamName = `roster-report-cache-${randomUUID()}`;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "roster-report-cache-"));
    const file = path.join(root, "reports.json");
    const reportPath = vi.spyOn(paths, "reportEventsPath").mockReturnValue(file);
    const readFile = vi.spyOn(fsPromises, "readFile");
    const readCount = () => readFile.mock.calls.filter(([name]) => name === file).length;
    const read = (previous?: RosterDiskState) => readRosterDiskState(teamName, null, () => NOW, previous);
    const write = (reports: unknown, mtime: number) => {
      fs.writeFileSync(file, JSON.stringify(reports));
      fs.utimesSync(file, mtime, mtime);
    };
    try {
      const reports = Array.from({ length: MAX_RECENT_TERMINAL * 5 }, (_, index) => report(`agent-${index}`, {
        teamName, createdAt: index, metadata: { initialPrompt: "SECRET PROMPT" },
      }));
      write(reports, 10);
      const first = await read();
      expect(first.recentReports).toHaveLength(MAX_RECENT_TERMINAL * 4);
      expect(first.recentReports[0]).toMatchObject({ name: reports.at(-1)!.agentName });
      expect(JSON.stringify(first)).not.toMatch(/FULL REPORT|SECRET PROMPT|initialPrompt|reportPath/);
      expect((await read(first)).recentReports).toBe(first.recentReports);
      expect(readCount()).toBe(1);

      write(reports, 20);
      const touched = await read(first);
      expect(touched.recentReports).not.toBe(first.recentReports);
      expect(readCount()).toBe(2);

      write([reports[0]], 20);
      const resized = await read(touched);
      expect(resized.recentReports).toMatchObject([{ name: reports[0].agentName }]);
      expect(readCount()).toBe(3);
    } finally {
      readFile.mockRestore();
      reportPath.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not create any directory for a nonexistent team", async () => {
    const name = `roster-observer-test-${randomUUID()}`;
    const dir = paths.teamDir(name);
    expect(fs.existsSync(dir)).toBe(false);
    const { observer, host, context } = harness(name, { readDiskState: undefined });
    observer.attach(host, context);
    observer.activate();
    await observer.reconcileNow();
    expect(pull(host)).toMatchObject({ teamName: name, completeness: "ready", entries: [] });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("reads persisted members, both legacy queues, reports, and fences without taking locks", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "roster-observer-"));
    const mocks = [
      vi.spyOn(paths, "configPath").mockReturnValue(path.join(root, "config.json")),
      vi.spyOn(paths, "writeQueuePath").mockReturnValue(path.join(root, "write-queue.json")),
      vi.spyOn(paths, "readHelperQueuePath").mockReturnValue(path.join(root, "read-helper-queue.json")),
      vi.spyOn(paths, "reportEventsPath").mockReturnValue(path.join(root, "reports.json")),
      vi.spyOn(paths, "runtimeStatusPath").mockImplementation((_teamName, name) => path.join(root, `runtime-${name}.json`)),
      vi.spyOn(paths, "lifecycleTombstonePath").mockImplementation((_teamName, name) => path.join(root, "fences", `${name}.json`)),
    ];
    const write = (file: string, data: unknown) => fs.writeFileSync(path.join(root, file), JSON.stringify(data));
    try {
      fs.mkdirSync(path.join(root, "fences"));
      write("config.json", { members: [member("team-lead", { agentType: "lead" }), member("terminal", {
        tmuxPaneId: "pane", herdrPaneId: "wrong-pane", prompt: "SECRET MEMBER PROMPT", metadata: { initialPrompt: "SECRET METADATA PROMPT" },
      })] });
      write("runtime-terminal.json", { lifecycleRunId: "run:terminal", teamName: "team", agentName: "terminal", ready: true, latestProgress: "Disk progress", tokensUsed: 12 });
      write("write-queue.json", [{ id: "w", name: "fenced", requestedAt: 1 }]);
      write("read-helper-queue.json", [{ id: "r", name: "legacy-reader", requester: "parent", requestedAt: 2 }]);
      write("reports.json", [report("done", { metadata: { initialPrompt: "SECRET REPORT PROMPT" } })]);
      write("fences/fenced.json", fence("fenced", "cleanup_failed").tombstone);
      // A lock file left by another process must not be consulted or altered by the observer.
      write("config.json.lock", { pid: process.pid, token: "independent-owner", acquiredAt: NOW });
      const before = fs.readdirSync(root, { recursive: true });
      const isAlive = vi.fn((pane: string) => pane === "pane");
      const { observer, host, context } = harness("team", { readDiskState: undefined, terminal: { isAlive } });
      observer.attach(host, context);
      observer.activate();
      await observer.reconcileNow();
      expect(pull(host)).toMatchObject({ completeness: "ready", entries: [
        { id: "run:terminal", source: "terminal", progress: "Disk progress", tokensUsed: 12 },
        { id: "queue:w", blockedBy: "fence" }, { id: "queue:r", parentAgentName: "parent" },
        { id: "run:fenced", errorClass: "quarantined" },
      ], recent: [{ name: "done", summary: undefined }] });
      expect(isAlive).toHaveBeenCalledExactlyOnceWith("pane");
      const state = await readRosterDiskState("team", null, () => NOW);
      expect(JSON.stringify(state)).not.toMatch(/FULL REPORT|SECRET|initialPrompt/);
      expect(fs.readdirSync(root, { recursive: true })).toEqual(before);
      expect(JSON.parse(fs.readFileSync(path.join(root, "config.json.lock"), "utf-8")).token).toBe("independent-owner");

      const good = pull(host)!;
      const config = fs.readFileSync(path.join(root, "config.json"), "utf-8");
      fs.writeFileSync(path.join(root, "config.json"), "{");
      await observer.reconcileNow();
      expect(pull(host)).toEqual(good);

      fs.writeFileSync(path.join(root, "config.json"), config);
      fs.writeFileSync(path.join(root, "runtime-terminal.json"), "");
      await observer.reconcileNow();
      expect(pull(host)).toEqual(good);

      // Genuine disappearance is not treated as a partial write.
      fs.unlinkSync(path.join(root, "runtime-terminal.json"));
      await observer.reconcileNow();
      expect(pull(host)!.entries.find(entry => entry.name === "terminal")?.progress).toBeUndefined();
      fs.unlinkSync(path.join(root, "config.json"));
      await observer.reconcileNow();
      expect(pull(host)!.entries.some(entry => entry.name === "terminal")).toBe(false);
    } finally {
      for (const mock of mocks) mock.mockRestore();
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});
