/**
 * What became of the main agent's choices. One short line for each agent that ended, in a file only this Mac holds.
 * It keeps no prompt, answer, file, folder, project or agent name, and it is never sent anywhere.
 */
import fs from "node:fs";
import path from "node:path";
import type { Tier } from "./tiers";

export type Ended = "finished" | "failed" | "stopped";
export interface ChoiceJob {
  type: "job";
  /** The run's random id, which only links a later replacement to this line. */
  id: string;
  tier: Tier;
  model: string;
  subscription: string | null;
  canEdit: boolean;
  startedAt: number;
  endedAt: number;
  /** Tokens it wrote, or null when an external program does not say. */
  tokens: number | null;
  ended: Ended;
  /** Percent of the subscription's week left when it started and when it ended. */
  weekLeft: [number, number] | null;
}
export type ScoredJob = ChoiceJob & { replaced: boolean };

export const RULES = { deadMs: 10_000, deadRuns: 2, testAfterMs: 6 * 3_600_000, lastJobs: 20, enoughJobs: 8, gap: 0.2, maxLines: 3 } as const;

const month = (at: number) => new Date(at).toISOString().slice(0, 7);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isJob = (value: Record<string, unknown>): boolean => value.type === "job" && typeof value.id === "string" && typeof value.tier === "string"
  && typeof value.model === "string" && typeof value.startedAt === "number" && typeof value.endedAt === "number"
  && (value.ended === "finished" || value.ended === "failed" || value.ended === "stopped");

export class ChoiceLog {
  private cache: { key: string; jobs: ScoredJob[] } | undefined;
  constructor(private readonly directory: string) {}

  private file(at: number) { return path.join(this.directory, `${month(at)}.jsonl`); }

  private append(value: object, at: number) {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // One small write to a file opened for appending, so several Pi sessions can share it.
    fs.appendFileSync(this.file(at), `${JSON.stringify(value)}\n`, { mode: 0o600 });
  }

  add(job: Omit<ChoiceJob, "type">): void {
    const { id, tier, model, subscription, canEdit, startedAt, endedAt, tokens, ended, weekLeft } = job;
    this.append({ type: "job", id, tier, model, subscription, canEdit, startedAt, endedAt, tokens, ended, weekLeft }, endedAt);
  }

  replaced(id: string, at: number): void { this.append({ type: "replaced", id, at }, at); }

  /** This month and the one before, oldest first. */
  jobs(now: number): ScoredJob[] {
    const previous = new Date(now);
    previous.setUTCDate(0);
    const files = [this.file(previous.getTime()), this.file(now)];
    const key = files.map(file => { const stat = fs.statSync(file, { throwIfNoEntry: false }); return stat ? `${stat.size}:${stat.mtimeMs}` : "-"; }).join("|");
    if (this.cache?.key === key) return this.cache.jobs;
    const jobs = new Map<string, ScoredJob>(), replaced = new Set<string>();
    for (const file of files) {
      let content = "";
      try { content = fs.readFileSync(file, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      for (const line of content.split("\n")) {
        let value: unknown;
        try { value = JSON.parse(line); } catch { continue; }
        if (!isObject(value) || typeof value.id !== "string") continue;
        if (value.type === "replaced") replaced.add(value.id);
        else if (isJob(value)) jobs.set(value.id, { ...(value as unknown as ChoiceJob), replaced: false });
      }
    }
    for (const id of replaced) { const job = jobs.get(id); if (job) job.replaced = true; }
    this.cache = { key, jobs: [...jobs.values()].sort((a, b) => a.endedAt - b.endedAt) };
    return this.cache.jobs;
  }
}

export const neverStarted = (job: ChoiceJob): boolean => job.ended === "failed" && job.endedAt - job.startedAt <= RULES.deadMs;
const worked = (job: ScoredJob) => job.ended === "finished" && !job.replaced;
/** The user's own stop says nothing about the choice, unless the main agent then had the job done again. */
const counts = (job: ScoredJob) => job.ended !== "stopped" || job.replaced;

const ago = (ms: number) => { const hours = ms / 3_600_000; return hours < 1 ? "under an hour" : hours < 48 ? `${Math.round(hours)} h` : `${Math.round(hours / 24)} days`; };
const title = (word: string) => word[0].toUpperCase() + word.slice(1);

/** Map.groupBy, which Node 20 does not have. */
function grouped<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item); else groups.set(keyOf(item), [item]);
  }
  return groups;
}

export interface Lesson { key: string; model?: string; text: string }

/** What the main agent reads before it chooses: nothing unless something is wrong. `jobs` are oldest first. */
export function lessons(jobs: readonly ScoredJob[], now: number, nameOf: (id: string) => string): Lesson[] {
  const found: Lesson[] = [], dead = new Set<string>(), counted = jobs.filter(counts);
  for (const [model, runs] of grouped(counted, job => job.model)) {
    // Only an agent that finished clears it. One that fails after minutes proves nothing.
    const fails = runs.slice(runs.findLastIndex(job => job.ended === "finished") + 1).filter(neverStarted).length;
    if (fails < RULES.deadRuns) continue;
    dead.add(model);
    const since = now - runs.at(-1)!.endedAt, test = since >= RULES.testAfterMs;
    found.push({ key: `${test ? "test" : "skip"}:${model}`, model, text: `${title(nameOf(model))} failed to start ${fails} times in a row (last ${ago(since)} ago). ${test ? "Before you use it again, test it with one agent." : "Skip it for now."}` });
  }
  for (const [tier, runs] of grouped(counted.filter(job => !dead.has(job.model) && !neverStarted(job)), job => job.tier)) {
    const scores = [...grouped(runs, job => job.model)].flatMap(([model, all]) => {
      const last = all.slice(-RULES.lastJobs);
      return last.length < RULES.enoughJobs ? [] : [{ model, of: last.length, good: last.filter(worked).length }];
    }).sort((a, b) => b.good / b.of - a.good / a.of);
    const best = scores[0], worst = scores.at(-1);
    if (!best || !worst || best.good / best.of - worst.good / worst.of < RULES.gap) continue;
    found.push({ key: `score:${tier}:${scores.map(score => score.model).join(">")}`, text: `${title(tier)}: ${scores.map((score, index) => `${title(nameOf(score.model))} ${index ? "" : "worked first time in "}${score.good} of ${score.of}`).join(", ")}.` });
  }
  return found.slice(0, RULES.maxLines);
}

const middle = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/** For the user only. Shown to the main agent, sizes moved it up a tier as often as down. */
export function sizes(jobs: readonly ScoredJob[], order: readonly Tier[]): string[] {
  const done = jobs.filter(job => job.ended === "finished" && job.tokens !== null);
  return order.slice(1).flatMap((tier, index) => [true, false].flatMap(canEdit => {
    const below = order[index], same = (at: Tier) => done.filter(job => job.tier === at && job.canEdit === canEdit);
    const lower = same(below).slice(-50), last = same(tier).slice(-RULES.lastJobs);
    if (lower.length < RULES.enoughJobs || last.length < RULES.enoughJobs) return [];
    const time = middle(lower.map(job => job.endedAt - job.startedAt)), tokens = middle(lower.map(job => job.tokens ?? 0));
    const small = last.filter(job => job.endedAt - job.startedAt <= time && (job.tokens ?? 0) <= tokens).length;
    return small * 2 >= last.length ? [`${title(tier)} ${canEdit ? "editing" : "reading"} jobs: ${small} of the last ${last.length} were no bigger than a usual ${title(below)} one.`] : [];
  }));
}
