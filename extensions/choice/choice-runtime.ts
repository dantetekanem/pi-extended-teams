import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Member } from "../../src/utils/models";
import { globalSettingsPath, loadSettings, type PiExtendedTeamsSettings } from "../../src/utils/settings";
import { ChoiceLog, lessons, sizes, type Ended, type Lesson } from "../../src/choice/history";
import { parsePlans, planKey, planLine, remember, type QuotaPlan, type QuotaReading } from "../../src/choice/quota";
import { harnessId, shortName, subscriptionOf, tierOfSlot, TIERS } from "../../src/choice/tiers";

const READ_EVERY_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 30_000;
/** A reading older than this says nothing about now. */
const TOO_OLD_MS = 12 * 3_600_000;
export const CHOICES_MESSAGE_TYPE = "pi-extended-teams-choices";

/** What an outside program cannot do, so the main agent does not find out by losing a job. */
const LIMITS: Record<string, string> = {
  agy: "(Antigravity): read only files you name, cannot run commands or list folders, and edits may ask the user first. No checks, repair, checkpoint, read helpers, or session_context.",
  other: "(outside Pi): no checks, repair, checkpoint, read helpers, or completion_group.",
};

export type RunQuotaCommand = (command: readonly string[]) => Promise<string>;
export interface ChoiceRuntimeOptions {
  directory?: string;
  settings?: () => Pick<PiExtendedTeamsSettings, "tiers" | "quota">;
  run?: RunQuotaCommand;
  now?: () => number;
}
export interface RunEnd { startedAt: number; ended: Ended; tokens: number | null }
export type ChoiceRuntime = ReturnType<typeof createChoiceRuntime>;

const runCommand: RunQuotaCommand = ([file, ...args]) => new Promise((resolve, reject) => {
  const child = execFile(file, args, { cwd: os.tmpdir(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  child.stdin?.end();
});

/** The model a run is spending, told the same way before and after an external fallback. */
export const memberModelId = (member: Pick<Member, "model" | "externalHarness">): string | null =>
  member.externalHarness ? harnessId(member.externalHarness.kind, member.externalHarness.args) : member.model ?? null;

/**
 * Everything the main agent gets for choosing agents: the models of each tier, what is left of each subscription, and
 * what went wrong before. It is told only when that changed, at the end of the conversation, so the cached part of the
 * prompt stays cached. No model is called for any of it.
 */
export function createChoiceRuntime(options: ChoiceRuntimeOptions = {}) {
  const directory = options.directory ?? path.join(path.dirname(globalSettingsPath()), "choices");
  const settings = options.settings ?? loadSettings;
  const run = options.run ?? runCommand;
  const clock = options.now ?? Date.now;
  const log = new ChoiceLog(directory);
  const readingFile = path.join(directory, "quota.json");
  const tracked = new WeakMap<Member, { startedLeft: number | null }>();
  const memberByName = new Map<string, Member>();
  let told: string | undefined;
  let refreshing: Promise<void> | undefined;

  function savedReading(): QuotaReading | null {
    try {
      const value = JSON.parse(fs.readFileSync(readingFile, "utf8")) as QuotaReading;
      return Array.isArray(value?.plans) && Array.isArray(value.samples) && typeof value.at === "number" ? value : null;
    } catch { return null; }
  }

  /** What was last read, without the windows that have reset since. */
  function reading(now: number): QuotaReading | null {
    const saved = settings().quota.command ? savedReading() : null;
    if (!saved || now - saved.at > TOO_OLD_MS) return null;
    const plans = saved.plans.map(plan => ({ ...plan, windows: plan.windows.filter(window => window.resetAt > now), models: plan.models.filter(model => model.resetAt > now) }));
    return { ...saved, plans: plans.filter(plan => plan.windows.length) };
  }

  /** Reads the subscriptions again in the background when the last reading is old. Never holds up a turn. */
  function refresh(): Promise<void> {
    const command = settings().quota.command;
    const age = clock() - (savedReading()?.at ?? 0);
    if (!command?.length || (age >= 0 && age < READ_EVERY_MS)) return refreshing ?? Promise.resolve();
    return refreshing ??= (async () => {
      const plans = parsePlans(JSON.parse(await run(command)), clock());
      // Another session may have read while this one waited, so its samples are kept.
      const next = remember(savedReading(), plans, clock());
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temporary = `${readingFile}.${process.pid}`;
      fs.writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(temporary, readingFile);
    })().catch(() => { /* The last reading stays, with its age. */ }).finally(() => { refreshing = undefined; });
  }

  function facts() {
    const now = clock(), { tiers } = settings(), models = TIERS.flatMap(tier => tiers[tier]);
    const nameOf = (id: string) => models.find(model => model.id === id)?.name ?? shortName(id);
    const spent = new Set(models.map(model => model.subscription));
    const quota = reading(now);
    const plans = (quota?.plans ?? []).filter(plan => spent.has(plan.id));
    const known = new Set(models.map(model => model.id));
    // A warning about a model no tier uses any more helps nobody.
    const learned: Lesson[] = lessons(log.jobs(now).filter(job => known.has(job.model)), now, nameOf);
    return { now, tiers, plans, samples: quota?.samples ?? [], learned, nameOf, planName: (id: string | null) => plans.find(plan => plan.id === id)?.name };
  }

  function describe({ now, tiers, plans, samples, learned, planName }: ReturnType<typeof facts>): string {
    const lines = ["Agent choices, for the next agents you spawn. You decide the tier and the model."];
    if (plans.length) lines.push("", "Subscriptions:", ...plans.map(plan => `- ${planLine(plan, samples, now)}`));
    const rows = TIERS.filter(tier => tiers[tier].length).map(tier => `- ${tier}: ${tiers[tier].map(model => `${model.name}${planName(model.subscription) ? ` (${planName(model.subscription)})` : ""}`).join(", ")}`);
    if (rows.length) lines.push("", "Models by tier, first one used when you name none:", ...rows);
    const outside = new Map<string, Set<string>>();
    for (const model of TIERS.flatMap(tier => tiers[tier])) if (model.harness) {
      const kind = model.id.startsWith("agy/") ? "agy" : "other";
      outside.set(kind, (outside.get(kind) ?? new Set()).add(model.name));
    }
    if (outside.size) lines.push("", "Limits:", ...[...outside].map(([kind, names]) => `- ${[...names].join(", ")} ${LIMITS[kind]}`));
    if (learned.length) lines.push("", "From earlier choices:", ...learned.map(lesson => `- ${lesson.text}`));
    return lines.join("\n");
  }

  /** The facts when they are news to this conversation, and undefined when there is nothing to choose or nothing new. */
  function news(): string | undefined {
    try {
      const current = facts();
      if (!current.plans.length && !current.learned.length && TIERS.every(tier => current.tiers[tier].length < 2)) return undefined;
      const key = JSON.stringify([TIERS.map(tier => current.tiers[tier].map(model => model.name)), current.plans.map((plan: QuotaPlan) => planKey(plan, current.samples, current.now)), current.learned.map(lesson => lesson.key)]);
      if (key === told) return undefined;
      told = key;
      return describe(current);
    } catch { return undefined; /* Facts help a choice. They never stop one. */ }
  }

  const weekLeft = (subscription: string | null): number | null =>
    reading(clock())?.plans.find(plan => plan.id === subscription)?.windows.find(window => window.id === "7d")?.left ?? null;

  return {
    refresh,
    news,
    /** The next turn tells everything again: a new session, or a conversation that was summarized or rewound. */
    forget() { told = undefined; },
    message() {
      const content = news();
      return content === undefined ? undefined : { customType: CHOICES_MESSAGE_TYPE, content, display: false };
    },
    track(member: Member) {
      const id = memberModelId(member);
      memberByName.set(member.name.toLowerCase(), member);
      tracked.set(member, { startedLeft: id ? weekLeft(subscriptionOf(id)) : null });
    },
    /** The run of an earlier agent in this session. Ask before starting the new agent, which may take the same name. */
    runNamed: (name: string): string | undefined => memberByName.get(name.trim().toLowerCase())?.lifecycleRunId,
    /** Marks an earlier run's job as done again. The new agent already runs, so a full disk must not fail its spawn. */
    replaced(runId: string): void {
      try { log.replaced(runId, clock()); } catch { /* Only this note is lost. */ }
    },
    settled(member: Member, end: RunEnd, modelId = memberModelId(member)) {
      const start = tracked.get(member), tier = tierOfSlot(member.modelSlot);
      if (!start || !tier || !modelId || !member.lifecycleRunId) return;
      tracked.delete(member);
      const subscription = subscriptionOf(modelId), left = weekLeft(subscription);
      log.add({
        id: member.lifecycleRunId, tier, model: modelId, subscription, canEdit: member.role === "write", startedAt: end.startedAt, endedAt: clock(),
        tokens: end.tokens, ended: end.ended, weekLeft: start.startedLeft === null || left === null ? null : [start.startedLeft, left],
      });
    },
    /** For the user: what the main agent reads, and what only they see. */
    report(): string {
      const current = facts(), jobs = log.jobs(current.now), small = sizes(jobs, TIERS);
      return [describe(current), "", `Saved choices: ${jobs.length} since last month, only on this Mac, in ${directory}`, ...small.map(line => `- ${line} (only you see this)`)].join("\n");
    },
  };
}
