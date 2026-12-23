import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChoiceLog, lessons, sizes, type ChoiceJob, type ScoredJob } from "./history";
import { shortName, TIERS } from "./tiers";

const now = Date.parse("2026-12-22T16:00:00Z"), minute = 60_000;
let id = 0;
const job = (extra: Partial<ScoredJob> = {}): ScoredJob => ({
  type: "job", id: `run-${id++}`, tier: "mid", model: "openai-codex/gpt-6.2-sol", subscription: "openai", canEdit: true,
  startedAt: now - 5 * minute, endedAt: now, tokens: 8000, ended: "finished", weekLeft: null, replaced: false, ...extra,
});
const dead = (extra: Partial<ScoredJob> = {}) => job({ model: "agy/gemini-4-neon", tier: "high", ended: "failed", startedAt: now - 2000, ...extra });
const say = (jobs: ScoredJob[], at = now) => lessons(jobs, at, shortName).map(lesson => lesson.text);
const many = (count: number, make: (index: number) => ScoredJob) => Array.from({ length: count }, (_, index) => make(index));

describe("lessons", () => {
  it("stays silent while nothing is wrong", () => {
    expect(say([])).toEqual([]);
    expect(say(many(40, () => job()))).toEqual([]);
    expect(say([dead()])).toEqual([]);
  });

  it("warns after two failed starts, then asks for a test, then clears once one finishes", () => {
    expect(say([dead(), dead()])).toEqual(["Neon failed to start 2 times in a row (last under an hour ago). Skip it for now."]);
    expect(say([dead(), dead()], now + 7 * 60 * minute)[0]).toContain("test it with one agent");
    expect(say([dead(), dead(), dead({ startedAt: now - 3 * minute })])[0]).toContain("2 times");
    expect(say([dead(), dead(), dead({ ended: "finished" })])).toEqual([]);
  });

  it("works on Node 20, which has no Map.groupBy", () => {
    const { groupBy } = Map;
    Reflect.deleteProperty(Map, "groupBy");
    try { expect(say([dead(), dead()])).toHaveLength(1); } finally { Object.assign(Map, { groupBy }); }
  });

  it("compares models only with enough jobs and a real gap", () => {
    const sonnet = (count: number) => many(count, index => job({ model: "claude/claude-sonnet-5-6", replaced: index % 10 === 0 }));
    const sol = (count: number) => many(count, index => job({ replaced: index % 2 === 0 }));
    expect(say([...sonnet(20), ...sol(20)])).toEqual(["Mid: Sonnet worked first time in 18 of 20, Sol 10 of 20."]);
    expect(say([...sonnet(20), ...sol(7)])).toEqual([]);
  });

  it("does not hold the user's own stop against a model, unless the job was done again", () => {
    const good = many(20, () => job({ model: "claude/claude-sonnet-5-6" }));
    expect(say([...good, ...many(20, () => job({ ended: "stopped" }))])).toEqual([]);
    expect(say([...good, ...many(20, () => job({ ended: "stopped", replaced: true }))])).toHaveLength(1);
  });

  it("tells the user, not the main agent, when jobs were small", () => {
    const jobs = [...many(20, () => job({ tier: "fast", tokens: 9000 })), ...many(20, () => job({ tokens: 4000, startedAt: now - minute }))];
    expect(say(jobs)).toEqual([]);
    expect(sizes(jobs, TIERS)).toEqual(["Mid editing jobs: 20 of the last 20 were no bigger than a usual Fast one."]);
  });
});

describe("choice log", () => {
  let directory: string;
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "choices-")); });
  afterEach(() => { fs.rmSync(directory, { recursive: true, force: true }); });

  it("keeps jobs across months and links a replacement to its job", () => {
    const log = new ChoiceLog(directory), { type: _type, replaced: _replaced, ...record } = job({ id: "old", endedAt: Date.parse("2026-11-30T23:00:00Z") });
    log.add(record);
    log.add({ ...record, id: "new", endedAt: now });
    expect(log.jobs(now).map(({ id, replaced }) => [id, replaced])).toEqual([["old", false], ["new", false]]);
    new ChoiceLog(directory).replaced("old", now);
    expect(log.jobs(now).map(({ id, replaced }) => [id, replaced])).toEqual([["old", true], ["new", false]]);
    expect(log.jobs(Date.parse("2027-01-31T12:00:00Z")).map(({ id }) => id)).toEqual(["new"]);
  });

  it("writes only the fields it names, whatever it is given", () => {
    const { type: _type, replaced: _replaced, ...record } = job({ id: "one" });
    new ChoiceLog(directory).add({ ...record, prompt: "secret", name: "client-x", cwd: "/Users/someone" } as Omit<ChoiceJob, "type">);
    const [file] = fs.readdirSync(directory), saved = fs.readFileSync(path.join(directory, file), "utf8");
    expect(Object.keys(JSON.parse(saved)).sort()).toEqual(["canEdit", "endedAt", "ended", "id", "model", "startedAt", "subscription", "tier", "tokens", "type", "weekLeft"].sort());
    expect(fs.statSync(path.join(directory, file)).mode & 0o077).toBe(0);
  });

  it("skips a broken line", () => {
    fs.writeFileSync(path.join(directory, "2026-12.jsonl"), 'not json\n{"type":"job"}\n[]\n');
    expect(new ChoiceLog(directory).jobs(now)).toEqual([]);
  });
});
