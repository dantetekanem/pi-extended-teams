import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createCombinedSessionCost, recordedSessionCost, recordedUsageEntries, COST_ENTRY_TYPE, type SessionCostBreakdown } from "./session-cost.js";

const usage = (total: number) => ({ cost: { total } });
const message = (role: string, total?: number) => ({ type: "message", message: { role, ...(total === undefined ? {} : { usage: usage(total) }) } });
function harness() {
  const handlers = new Map<string, Function>();
  const entries: any[] = [];
  let root = "root-a";
  const events = new EventEmitter();
  const pi = {
    events: {
      emit: vi.fn((name, data) => events.emit(name, data)),
      on: (name: string, handler: (...args: any[]) => void) => {
        events.on(name, handler);
        return () => events.off(name, handler);
      },
    },
    on: (event: string, handler: Function) => handlers.set(event, handler),
    appendEntry: vi.fn((customType, data) => { entries.push({ type: "custom", customType, data }); }),
  };
  const ctx = { sessionManager: { getEntries: () => entries, getSessionId: () => root } };
  const cost = createCombinedSessionCost(pi as any);
  handlers.get("session_start")!({}, ctx);
  return { cost, entries, pi, ctx, handlers, switchTo: (id: string) => { root = id; handlers.get("session_start")!({}, ctx); } };
}

function reloadedHost(entries: any[], root: string) {
  const handlers = new Map<string, Function>();
  const events = new EventEmitter();
  const pi = {
    events: { emit: vi.fn((name, data) => events.emit(name, data)), on: (name: string, handler: (...args: any[]) => void) => {
      events.on(name, handler);
      return () => events.off(name, handler);
    } },
    on: (event: string, handler: Function) => handlers.set(event, handler),
    appendEntry: vi.fn((customType, data) => entries.push({ type: "custom", customType, data })),
  };
  return { pi, handlers, ctx: { sessionManager: { getEntries: () => entries, getSessionId: () => root } } };
}

function breakdown(pi: Pick<ReturnType<typeof harness>["pi"], "events">, sessionId = "root-a") {
  const request: { sessionId: string; result?: SessionCostBreakdown } = { sessionId };
  pi.events.emit("pi-extended-teams:cost-breakdown-request", request);
  return request.result;
}

describe("read-only session cost breakdown", () => {
  it("reconciles own and finalized run costs without replay, child or nested double counting", () => {
    const h = harness();
    h.entries.push(message("assistant", 1));
    const telemetry = {
      schemaVersion: 1 as const, agentName: "reviewer", role: "read" as const,
      startedAt: 10, completedAt: 20, modelSlot: "read-review",
      entries: [{ type: "usage" as const, usage: usage(200) }],
    };
    h.cost.begin("root-a", "team", "parent").settle({ childSessionId: "child", costUsd: 2, telemetry }, "completed");
    h.cost.begin("root-a", "nested", "helper").settle({ childSessionId: "nested-child", costUsd: 3 }, "failed");
    h.cost.begin("root-a", "team", "duplicate").settle({ childSessionId: "child", costUsd: 2 }, "completed");
    h.cost.begin("root-a", "team", "self").settle({ childSessionId: "root-a", costUsd: 1 }, "completed");
    h.cost.begin("root-a", "team", "handoff").exclude();
    h.cost.begin("root-a", "team", "free").settle({ childSessionId: "free-child", costUsd: 0 }, "cancelled");
    h.entries.push(...structuredClone(h.entries.filter(entry => entry.type === "custom")));

    const result = breakdown(h.pi)!;
    expect(result).toMatchObject({ usd: 6, complete: true, own: { usd: 1, complete: true } });
    expect(result.runs).toHaveLength(6);
    expect(result.runs[0]).toEqual({
      rootSessionId: "root-a", teamName: "team", lifecycleRunId: "parent", phase: "final",
      childSessionId: "child", agentName: "reviewer", modelSlot: "read-review", costUsd: 2, accounting: "included",
    });
    expect(result.runs.map(run => run.accounting)).toEqual(["included", "included", "duplicate", "duplicate", "excluded", "included"]);
    const reconciled = result.runs.reduce((usd, run) => usd + (run.accounting === "included" ? run.costUsd! : 0), result.own.usd);
    expect(reconciled).toBe(result.usd);
    expect(h.cost.total()).toEqual({ usd: result.usd, complete: result.complete });
    const aggregate = { sessionId: "root-a", result: undefined };
    h.pi.events.emit("pi-extended-teams:cost-request", aggregate);
    expect(aggregate.result).toEqual(h.cost.total());

    h.switchTo("fork-b");
    expect(breakdown(h.pi)).toBeUndefined();
    expect(breakdown(h.pi, "fork-b")?.runs[0].rootSessionId).toBe("root-a");
    expect(breakdown(h.pi, "fork-b")?.usd).toBe(h.cost.total().usd);
  });

  it("surfaces model, thinking and preset attribution from read and write telemetry", () => {
    const h = harness();
    const base = { schemaVersion: 1 as const, startedAt: 1, completedAt: 2, entries: [] };
    h.cost.begin("root-a", "team", "reader").settle({ childSessionId: "reader-child", costUsd: 1, telemetry: {
      ...base, agentName: "reader", role: "read", modelSlot: "read-review", model: "cheap/reviewer", thinking: "low",
      preset: "economy", presetSource: "manual",
    } }, "completed");
    h.cost.begin("root-a", "team", "writer").settle({ childSessionId: "writer-child", costUsd: 2, telemetry: {
      ...base, agentName: "writer", role: "write", modelSlot: "write-critical", model: "strong/writer", thinking: "xhigh",
      preset: "critical", presetSource: "auto", initialPreset: "balanced", escalationReason: "security",
    } }, "completed");
    h.cost.begin("root-a", "team", "legacy").settle({ childSessionId: "legacy-child", costUsd: 3, telemetry: {
      ...base, agentName: "legacy", role: "read", modelSlot: "read-review", preset: { private: true } as any,
    } }, "completed");

    const [reader, writer, legacy] = breakdown(h.pi)!.runs;
    expect(reader).toMatchObject({ model: "cheap/reviewer", thinking: "low", preset: "economy", presetSource: "manual" });
    expect(reader).not.toHaveProperty("initialPreset");
    expect(writer).toMatchObject({
      agentName: "writer", modelSlot: "write-critical", model: "strong/writer", thinking: "xhigh",
      preset: "critical", presetSource: "auto", initialPreset: "balanced", escalationReason: "security",
    });
    for (const field of ["preset", "model", "thinking", "presetSource"]) expect(legacy).not.toHaveProperty(field);
  });

  it("distinguishes pending, unknown, legacy, malformed and unpersisted evidence", () => {
    const h = harness();
    h.entries.push({ type: "compaction" });
    h.cost.begin("root-a", "team", "pending");
    h.cost.begin("root-a", "team", "unknown").settle(undefined, "failed");
    h.cost.begin("root-a", "team", "legacy").settle({ childSessionId: "legacy-child", costUsd: 2 }, "completed");
    const failed = h.cost.begin("root-a", "team", "unpersisted");
    h.pi.appendEntry.mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    failed.settle({ childSessionId: "retry-child", costUsd: 3 }, "completed");
    h.entries.push({ type: "custom", customType: COST_ENTRY_TYPE, data: { phase: "final", costUsd: -1 } });

    const result = breakdown(h.pi)!;
    expect(result).toMatchObject({ usd: 2, complete: false, own: { usd: 0, complete: false } });
    expect(result.runs.map(run => [run.lifecycleRunId, run.phase, run.costUsd, run.accounting])).toEqual([
      ["pending", "pending", null, "incomplete"], ["unknown", "final", null, "incomplete"],
      ["legacy", "final", 2, "included"], ["unpersisted", "final", 3, "incomplete"],
    ]);
    expect(result.runs[2].agentName).toBeUndefined();
    expect(h.cost.total()).toEqual({ usd: result.usd, complete: result.complete });
  });

  it("marks malformed receipts and read failures incomplete even without pending runs", () => {
    const h = harness();
    h.entries.push({ type: "custom", customType: COST_ENTRY_TYPE, data: { phase: "final" } });
    expect(breakdown(h.pi)).toEqual({ usd: 0, complete: false, own: { usd: 0, complete: true }, runs: [] });
    h.ctx.sessionManager.getEntries = () => { throw new Error("unreadable"); };
    expect(breakdown(h.pi)).toEqual({ usd: 0, complete: false, own: { usd: 0, complete: false }, runs: [] });
  });

  it("returns only detached scalar fields and never writes or emits a change while queried", () => {
    const h = harness();
    h.entries.push({ type: "message", message: { role: "assistant", usage: usage(1), content: "private transcript" } });
    h.cost.begin("root-a", "team", "private").settle({ childSessionId: "child", costUsd: 2, telemetry: {
      schemaVersion: 1, agentName: "helper", role: "read", startedAt: 1, completedAt: 2,
      modelSlot: { arguments: "private arguments" }, entries: [{ content: "private transcript" }],
    } as any }, "completed");
    const original = structuredClone(h.entries);
    h.pi.appendEntry.mockClear();
    h.pi.events.emit.mockClear();

    const result = breakdown(h.pi)!;
    expect(result.runs).toEqual([{
      rootSessionId: "root-a", teamName: "team", lifecycleRunId: "private", phase: "final",
      childSessionId: "child", costUsd: 2, accounting: "included", agentName: "helper",
    }]);
    result.runs[0].costUsd = 999;
    result.own.usd = 999;
    result.runs.push(result.runs[0]);
    expect(breakdown(h.pi)).toMatchObject({ usd: 3, own: { usd: 1 }, runs: [{ costUsd: 2 }] });
    expect(h.entries).toEqual(original);
    expect(h.pi.appendEntry).not.toHaveBeenCalled();
    expect(h.pi.events.emit.mock.calls.map(call => call[0])).toEqual([
      "pi-extended-teams:cost-breakdown-request", "pi-extended-teams:cost-breakdown-request",
    ]);
  });

  it("replays after reload, rejects other roots and old hosts, and isolates session switches", () => {
    const h = harness();
    const run = h.cost.begin("root-a", "team", "reload");
    h.cost.detach();
    run.settle({ childSessionId: "child", costUsd: 2 }, "completed");
    expect(breakdown(h.pi)).toBeUndefined();
    const other = reloadedHost([], "other-root");
    expect(h.cost.attach(other.pi as any, other.ctx as any)).toBe(false);
    expect(breakdown(other.pi, "other-root")).toBeUndefined();
    const fresh = reloadedHost(h.entries, "root-a");
    expect(h.cost.attach(fresh.pi as any, fresh.ctx as any)).toBe(true);
    expect(breakdown(h.pi)).toBeUndefined();
    expect(breakdown(fresh.pi, "other-root")).toBeUndefined();
    const saved = breakdown(fresh.pi);
    expect(saved).toMatchObject({ usd: 2, complete: true, runs: [{ lifecycleRunId: "reload" }] });
    h.cost.detach();
    expect(h.cost.attach(fresh.pi as any, fresh.ctx as any)).toBe(true);
    expect(breakdown(fresh.pi)).toEqual(saved);
    h.cost.deactivate();
    expect(breakdown(fresh.pi)).toBeUndefined();

    const restarted = createCombinedSessionCost(fresh.pi as any);
    fresh.handlers.get("session_start")!({}, fresh.ctx);
    expect(breakdown(fresh.pi)).toEqual(saved);
    const unrelated = reloadedHost([], "root-b");
    fresh.handlers.get("session_start")!({}, unrelated.ctx);
    expect(breakdown(fresh.pi)).toBeUndefined();
    expect(breakdown(fresh.pi, "root-b")).toEqual({ usd: 0, complete: true, own: { usd: 0, complete: true }, runs: [] });
    restarted.deactivate();
  });
});

describe("combined Pi-recorded session cost", () => {
  it("serves live totals only to the current session's display, including incomplete and replayed costs", () => {
    const h = harness();
    const query = (sessionId = "root-a") => {
      const request = { sessionId, result: undefined };
      h.pi.events.emit("pi-extended-teams:cost-request", request);
      return request.result;
    };
    h.entries.push(message("assistant", 1));
    const run = h.cost.begin("root-a", "team", "display");
    expect(query()).toEqual({ usd: 1, complete: false });
    run.settle({ childSessionId: "child", costUsd: 2 }, "completed");
    expect(query()).toEqual({ usd: 3, complete: true });
    h.entries.push(message("assistant", 4));
    h.handlers.get("turn_end")!({}, h.ctx);
    expect(query()).toEqual({ usd: 7, complete: true });
    h.switchTo("fork-b");
    expect(query()).toBeUndefined();
    expect(query("fork-b")).toEqual({ usd: 7, complete: true });
    h.cost.deactivate();
    expect(query("fork-b")).toBeUndefined();
  });

  it("sums all own assistant/tool/summary usage, never retained tails or custom subtotals", () => {
    const entries = [message("assistant", 1), message("toolResult", 2), message("toolResult"),
      { type: "compaction", usage: usage(3), retainedTail: [message("assistant", 90)] },
      { type: "branch_summary", usage: usage(4) }, { type: "custom", usage: usage(100) }];
    const original = structuredClone(entries);
    expect(recordedSessionCost(entries)).toEqual({ usd: 10, complete: true });
    expect(entries).toEqual(original);
    for (const entry of [message("assistant"), message("assistant", -1), message("assistant", Infinity),
      { type: "compaction" }, { type: "branch_summary" }]) {
      expect(recordedSessionCost([entry])).toEqual({ usd: 0, complete: false });
    }
    expect(recordedSessionCost([message("assistant", 0)])).toEqual({ usd: 0, complete: true });
  });

  it("includes Pi 1.4 standalone usage in own cost without descending into nested calls", () => {
    expect(recordedSessionCost([{ type: "usage", kind: "cache-warm", provider: "p", model: "m", usage: usage(2),
      nestedCalls: [{ usage: usage(100) }] }])).toEqual({ usd: 2, complete: true });
    expect(recordedSessionCost([{ type: "usage" }])).toEqual({ usd: 0, complete: false });
  });

  it("extracts only native usage evidence, preserving mixed models and unknown legacy summaries", () => {
    const entries = [
      { id: "a", type: "message", timestamp: "entry-time", parentId: "private", message: {
        role: "assistant", provider: "p", model: "first", responseModel: "observed", timestamp: 10, durationMs: 5,
        stopReason: "stop", content: "private", headers: { secret: "private" }, usage: {
          input: 2, output: 3, reasoning: 1, cacheRead: 0, cacheWrite: null, totalTokens: 5,
          cost: { input: 0.1, output: 0.2, total: 0.3, secret: "private" }, nestedCalls: [{ private: true }] } } },
      { id: "b", type: "usage", timestamp: "later", kind: "cache-warm", provider: "p", model: "second",
        usage: { input: -1, output: Infinity, totalTokens: "9", cost: { total: 2 } }, note: "private" },
      { id: "c", type: "message", message: { role: "toolResult", content: "private", model: "not-proven", usage: usage(4) } },
      { id: "d", type: "compaction", retainedTail: [message("assistant", 99)] },
      { id: "e", type: "branch_summary", usage: usage(5) },
      message("toolResult"), message("user", 99), { type: "custom", customType: COST_ENTRY_TYPE, usage: usage(99) },
    ];
    const original = structuredClone(entries);
    expect(recordedUsageEntries(entries)).toEqual([
      { id: "a", type: "message", timestamp: "entry-time", message: { role: "assistant", provider: "p", model: "first",
        responseModel: "observed", timestamp: 10, durationMs: 5, stopReason: "stop", usage: {
          input: 2, output: 3, reasoning: 1, cacheRead: 0, cacheWrite: null, totalTokens: 5,
          cost: { input: 0.1, output: 0.2, total: 0.3 } } } },
      { id: "b", type: "usage", timestamp: "later", kind: "cache-warm", provider: "p", model: "second", usage: { cost: { total: 2 } } },
      { id: "c", type: "message", message: { role: "toolResult", usage: usage(4) } },
      { id: "d", type: "compaction" }, { id: "e", type: "branch_summary", usage: usage(5) },
    ]);
    expect(entries).toEqual(original);
  });

  it("deduplicates public-entry replay by root/team/run and child session while counting new runs and nested own spend", () => {
    const h = harness();
    h.entries.push(message("assistant", 1));
    const run = h.cost.begin("root-a", "team", "run-1");
    expect(h.cost.total()).toEqual({ usd: 1, complete: false });
    run.settle({ childSessionId: "child-a", costUsd: 2 }, "completed");
    run.settle({ childSessionId: "child-a", costUsd: 2 }, "completed");
    h.cost.begin("root-a", "team", "run-2").settle({ childSessionId: "child-b", costUsd: 3 }, "failed");
    h.cost.begin("root-a", "nested-team", "run-3").settle({ childSessionId: "child-c", costUsd: 4 }, "cancelled");
    h.cost.begin("root-a", "team", "run-4").settle({ childSessionId: "child-a", costUsd: 2 }, "completed");
    expect(h.cost.total()).toEqual({ usd: 10, complete: true });
    h.entries.push(...structuredClone(h.entries.filter(entry => entry.type === "custom")));
    h.switchTo("fork-b");
    expect(h.cost.total()).toEqual({ usd: 10, complete: true });
    expect(h.entries.filter(entry => entry.customType === COST_ENTRY_TYPE).every(entry => entry.data.rootSessionId === "root-a")).toBe(true);
    h.cost.begin("fork-b", "team", "run-1").settle({ childSessionId: "child-d", costUsd: 5 }, "completed");
    expect(h.cost.total()).toEqual({ usd: 15, complete: true });
  });

  it("keeps missing snapshots and failed final persistence incomplete, and reconciles failed pending writes", () => {
    const h = harness();
    h.cost.begin("root-a", "team", "zero").settle({ childSessionId: "zero-child", costUsd: 0 }, "completed");
    expect(h.cost.total()).toEqual({ usd: 0, complete: true });
    h.cost.begin("root-a", "team", "unknown").settle(undefined, "failed");
    const run = h.cost.begin("root-a", "team", "pending");
    h.pi.appendEntry.mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    run.settle({ childSessionId: "child", costUsd: 2 }, "completed");
    h.switchTo("root-a");
    expect(h.cost.total()).toEqual({ usd: 0, complete: false });
    h.pi.appendEntry.mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    const unpersisted = h.cost.begin("root-a", "team", "unpersisted");
    expect(h.cost.total().complete).toBe(false);
    unpersisted.settle({ childSessionId: "recovered", costUsd: 3 }, "completed");
    expect(h.cost.total()).toEqual({ usd: 3, complete: false });
  });

  it("retains detached admissions until matching attach and settlement", () => {
    const h = harness();
    h.cost.detach();
    h.pi.appendEntry.mockImplementation(() => { throw new Error("old host used"); });
    h.ctx.sessionManager.getEntries = () => { throw new Error("old context used"); };
    h.ctx.sessionManager.getSessionId = () => { throw new Error("old context used"); };

    const run = h.cost.begin("root-a", "team", "detached");
    const fresh = reloadedHost(h.entries, "root-a");
    h.cost.attach(fresh.pi as any, fresh.ctx as any);
    expect(h.cost.total()).toEqual({ usd: 0, complete: false });
    expect(fresh.pi.appendEntry).not.toHaveBeenCalled();

    run.settle({ childSessionId: "child", costUsd: 2 }, "completed");
    expect(h.cost.total()).toEqual({ usd: 2, complete: true });
    expect(fresh.pi.appendEntry.mock.calls.filter(call => call[1].lifecycleRunId === "detached")).toHaveLength(1);
    h.cost.detach();
    h.cost.attach(fresh.pi as any, fresh.ctx as any);
    expect(fresh.pi.appendEntry.mock.calls.filter(call => call[1].lifecycleRunId === "detached")).toHaveLength(1);
  });

  it("replays only the first detached terminal receipt on attach", () => {
    const h = harness();
    h.cost.detach();
    h.pi.appendEntry.mockImplementation(() => { throw new Error("old host used"); });
    h.ctx.sessionManager.getEntries = () => { throw new Error("old context used"); };
    h.ctx.sessionManager.getSessionId = () => { throw new Error("old context used"); };

    const run = h.cost.begin("root-a", "team", "detached-terminal");
    const telemetry = { schemaVersion: 1 as const, agentName: "helper", role: "read" as const,
      startedAt: 10, completedAt: 20, parentLifecycleRunId: "writer-run", modelSlot: "read-review",
      entries: recordedUsageEntries([{ id: "usage-1", type: "usage", model: "observed", usage: usage(3) }]) };
    run.settle({ childSessionId: "child", costUsd: 3, telemetry }, "completed");
    run.settle({ childSessionId: "later", costUsd: 99 }, "failed");
    const fresh = reloadedHost(h.entries, "root-a");
    h.cost.attach(fresh.pi as any, fresh.ctx as any);
    expect(h.cost.total()).toEqual({ usd: 3, complete: true });
    expect(fresh.pi.appendEntry).toHaveBeenCalledExactlyOnceWith(COST_ENTRY_TYPE,
      expect.objectContaining({ lifecycleRunId: "detached-terminal", phase: "final", outcome: "completed", costUsd: 3, telemetry }));
    h.cost.detach();
    h.cost.attach(fresh.pi as any, fresh.ctx as any);
    expect(fresh.pi.appendEntry).toHaveBeenCalledOnce();
  });

  it("detaches from invalidated hosts, restores matching roots once, and deactivates finally", () => {
    const h = harness();
    const run = h.cost.begin("root-a", "team", "reload");
    const retry = h.cost.begin("root-a", "team", "retry");
    h.pi.appendEntry.mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    retry.settle({ childSessionId: "retry-child", costUsd: 3 }, "completed");
    h.cost.detach();
    h.pi.appendEntry.mockImplementation(() => { throw new Error("old host used"); });
    h.ctx.sessionManager.getEntries = () => { throw new Error("old context used"); };
    h.ctx.sessionManager.getSessionId = () => { throw new Error("old context used"); };
    run.settle({ childSessionId: "child", costUsd: 2 }, "completed");
    const fresh = reloadedHost(h.entries, "root-a");
    h.cost.attach(fresh.pi as any, fresh.ctx as any);
    expect(h.cost.total()).toEqual({ usd: 5, complete: true });
    expect(fresh.pi.appendEntry.mock.calls.filter(call => call[1].lifecycleRunId === "reload")).toHaveLength(1);
    expect(fresh.pi.appendEntry.mock.calls.find(call => call[1].lifecycleRunId === "retry")?.[1].phase).toBe("final");
    h.cost.detach();
    h.cost.attach(fresh.pi as any, fresh.ctx as any);
    expect(fresh.pi.appendEntry.mock.calls.filter(call => call[1].lifecycleRunId === "reload")).toHaveLength(1);
    h.cost.detach();
    h.cost.attach(reloadedHost(h.entries, "other-root").pi as any, reloadedHost(h.entries, "other-root").ctx as any);
    expect(h.cost.total()).toEqual({ usd: 0, complete: false });
    h.cost.deactivate();
    expect(h.cost.total()).toEqual({ usd: 0, complete: false });
  });

  it("persists detached terminal cost even when the initial receipt was never appended", () => {
    const h = harness();
    h.pi.appendEntry.mockImplementationOnce(() => { throw new Error("initial write failed"); });
    const run = h.cost.begin("root-a", "team", "initially-unpersisted");
    h.cost.detach();
    run.settle({ childSessionId: "child", costUsd: 4 }, "completed");
    const fresh = reloadedHost(h.entries, "root-a");
    h.cost.attach(fresh.pi as any, fresh.ctx as any);
    expect(h.cost.total()).toEqual({ usd: 4, complete: true });
    expect(fresh.pi.appendEntry).toHaveBeenCalledExactlyOnceWith(COST_ENTRY_TYPE,
      expect.objectContaining({ lifecycleRunId: "initially-unpersisted", phase: "final", costUsd: 4 }));
    h.cost.detach();
    h.cost.attach(fresh.pi as any, fresh.ctx as any);
    expect(fresh.pi.appendEntry).toHaveBeenCalledOnce();
  });

  it("binds callbacks to their origin, excludes terminal handoffs, and refreshes only on post-persistence events", () => {
    const h = harness();
    const late = h.cost.begin("root-a", "team", "late");
    h.cost.begin("root-a", "team", "terminal").exclude();
    const before = h.pi.appendEntry.mock.calls.length;
    h.switchTo("root-b");
    late.settle({ childSessionId: "late-child", costUsd: 100 }, "cancelled");
    expect(h.pi.appendEntry).toHaveBeenCalledTimes(before);
    h.cost.begin("root-a", "team", "stale-nested").settle({ childSessionId: "stale", costUsd: 1 }, "completed");
    expect(h.pi.appendEntry).toHaveBeenCalledTimes(before);
    h.entries.length = 0;
    h.switchTo("root-b");
    expect(h.cost.total()).toEqual({ usd: 0, complete: true });
    expect(h.handlers.has("message_end")).toBe(false);
    for (const event of ["turn_end", "agent_end", "session_compact", "session_tree"]) {
      h.entries.push(message("assistant", 1));
      h.pi.events.emit.mockClear();
      h.handlers.get(event)!({}, h.ctx);
      expect(h.pi.events.emit).toHaveBeenCalledWith("pi-extended-teams:cost-changed", undefined);
    }
    expect(h.cost.total()).toEqual({ usd: 4, complete: true });
    const pending = h.cost.begin("root-b", "team", "shutdown");
    h.cost.deactivate();
    pending.settle({ childSessionId: "shutdown-child", costUsd: 20 }, "cancelled");
    expect(h.entries.filter(entry => entry.data?.lifecycleRunId === "shutdown")).toHaveLength(1);
  });
});
