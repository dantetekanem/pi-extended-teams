import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Member } from "../../src/utils/models";
import { readTiers } from "../../src/choice/tiers";
import { createChoiceRuntime, type RunQuotaCommand } from "./choice-runtime";

const start = Date.parse("2026-12-22T16:00:00Z"), hour = 3_600_000;
const profiles = { haiku: { kind: "claude", args: ["--model", "claude-haiku-5-5"] }, neon: { kind: "agy", args: ["--model", "gemini-4-neon", "--effort", "high"] } };
const several = readTiers({
  fast: [{ model: "openai-codex/gpt-6-luna", thinking: "high" }, { harness: "haiku" }], mid: [{ model: "openai-codex/gpt-6.2-sol", thinking: "medium" }],
  high: [{ model: "openai-codex/gpt-6.3-astra", thinking: "high" }, { harness: "neon" }],
}, {}, profiles);
const answer = (openai: number, claude = 90) => JSON.stringify({ plans: [
  { id: "openai", name: "OpenAI", at: start, windows: [{ id: "7d", leftPercent: openai, resetAt: start + 100 * hour }] },
  { id: "claude", name: "Claude", at: start, windows: [{ id: "7d", leftPercent: claude, resetAt: start + 45 * hour }] },
  { id: "unused", name: "Unused", at: start, windows: [{ id: "7d", leftPercent: 5, resetAt: start + 45 * hour }] },
] });
const member = (extra: Partial<Member> = {}) => ({ name: "one", role: "write", modelSlot: "write-system", lifecycleRunId: `run-${Math.random()}`, model: undefined,
  externalHarness: { name: "neon", ...profiles.neon }, ...extra }) as unknown as Member;

describe("choice runtime", () => {
  let directory: string, now: number, run: ReturnType<typeof vi.fn<RunQuotaCommand>>;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "choice-runtime-")); now = start; run = vi.fn<RunQuotaCommand>(async () => answer(64)); });
  afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });
  const make = (tiers = several, command: string[] | null = ["quota", "--json"]) => createChoiceRuntime({ directory, now: () => now, run, settings: () => ({ tiers, quota: { command } }) });
  const end = (runtime: ReturnType<typeof make>, target: Member, ended: "finished" | "failed" | "stopped", ms = 2000) => {
    runtime.track(target); now += ms; runtime.settled(target, { startedAt: now - ms, ended, tokens: 100 });
  };

  it("tells the subscriptions in use and the models of each tier, once", async () => {
    const runtime = make();
    await runtime.refresh();
    const text = runtime.message()?.content;
    expect(text).toContain("- OpenAI: 64% of the week left");
    expect(text).toContain("- fast: luna (OpenAI), haiku (Claude)");
    expect(text).not.toContain("Unused");
    expect(text).toContain("- haiku (outside Pi): no checks");
    expect(text).toContain("- neon (Antigravity): read only files you name");
    expect(runtime.message()).toBeUndefined();
    runtime.forget();
    expect(runtime.message()?.content).toBe(text);
  });

  it("speaks again when a subscription moved, not for one point", async () => {
    const runtime = make();
    await runtime.refresh();
    runtime.message();
    now += 6 * 60_000; run.mockResolvedValue(answer(63)); await runtime.refresh();
    expect(runtime.news()).toBeUndefined();
    now += 6 * 60_000; run.mockResolvedValue(answer(38)); await runtime.refresh();
    expect(runtime.news()).toContain("38% of the week left");
  });

  it("reads at most every five minutes, and once for callers at the same time", async () => {
    const runtime = make();
    await Promise.all([runtime.refresh(), runtime.refresh(), runtime.refresh()]);
    await runtime.refresh();
    await make().refresh();
    expect(run).toHaveBeenCalledTimes(1);
    now += 6 * 60_000;
    await runtime.refresh();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("works without quota: models only, and nothing at all when there is no choice", async () => {
    const byKey = make(several, null);
    await byKey.refresh();
    expect(run).not.toHaveBeenCalled();
    expect(byKey.message()?.content).not.toContain("Subscriptions");
    expect(make(readTiers({ mid: [{ model: "deepseek/v4", thinking: "high" }] }, {}, {}), null).message()).toBeUndefined();
  });

  it("survives a broken quota command and keeps the last reading", async () => {
    const runtime = make();
    await runtime.refresh();
    now += 6 * 60_000; run.mockRejectedValue(new Error("signed out")); await runtime.refresh();
    now += 6 * 60_000; run.mockResolvedValue("not json"); await runtime.refresh();
    expect(runtime.message()?.content).toContain("64% of the week left");
    now += 13 * hour;
    expect(make().message()?.content).not.toContain("Subscriptions");
  });

  it("warns about a model that does not start, in this session and in the next one", () => {
    const runtime = make(several, null);
    runtime.message();
    end(runtime, member(), "failed"); expect(runtime.news()).toBeUndefined();
    end(runtime, member(), "failed"); expect(runtime.news()).toContain("Neon failed to start 2 times in a row");
    expect(make(several, null).message()?.content).toContain("Neon failed to start");
    expect(make(readTiers({ high: several.high.slice(0, 1), fast: several.fast }, {}, profiles), null).message()?.content).not.toContain("Neon");
  });

  it("links a replacement by name, and says when it knows no such agent", () => {
    const runtime = make(several, null);
    const first = member({ name: "Form-Checks" });
    end(runtime, first, "finished", 60_000);
    const earlier = runtime.runNamed("form-checks");
    expect(earlier).toBe(first.lifecycleRunId);
    expect(runtime.runNamed("someone-else")).toBeUndefined();
    runtime.replaced(earlier!);
    const saved = fs.readFileSync(path.join(directory, "2026-12.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(saved.map(line => line.type)).toEqual(["job", "replaced"]);
    expect(JSON.stringify(saved)).not.toMatch(/form-checks/i);
  });

  it("never fails a spawn because the history cannot be written", () => {
    const runtime = make(several, null);
    fs.rmSync(directory, { recursive: true, force: true });
    fs.writeFileSync(directory, "a file where the folder should be");
    expect(() => runtime.replaced("run")).not.toThrow();
  });

  it("records a run once, and only one it was told to follow", () => {
    const runtime = make(several, null), known = member(), helper = member();
    end(runtime, known, "finished");
    runtime.settled(known, { startedAt: now, ended: "finished", tokens: 1 });
    runtime.settled(helper, { startedAt: now, ended: "finished", tokens: 1 });
    expect(runtime.report()).toContain("Saved choices: 1 ");
  });
});
