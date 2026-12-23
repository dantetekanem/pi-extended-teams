/**
 * What is left of each subscription and where it is heading. Pure: the reading comes from a command the user names in
 * settings, so a setup that pays by API key has no reading and nothing here applies.
 */
const HOUR = 3_600_000;
const WINDOW_HOURS = { "5h": 5, "7d": 168 } as const;
/** A burst fades back to the usual pace: over 30 days, three hours after a busy hour the pace was under half of it. */
const FADE_HOURS = 3;
const SAMPLE_GAP_MS = 5 * 60_000;
const SAMPLE_KEPT_MS = 6 * HOUR;
const SAME_RESET_MS = 10 * 60_000;

export type WindowId = keyof typeof WINDOW_HOURS;
export interface QuotaWindow { id: WindowId; left: number; resetAt: number }
export interface QuotaPlan { id: string; name: string; at: number; windows: QuotaWindow[]; models: Array<{ name: string; left: number; resetAt: number }> }
export interface QuotaSample { at: number; plan: string; window: WindowId; left: number; resetAt: number }
export interface QuotaReading { at: number; plans: QuotaPlan[]; samples: QuotaSample[] }
export interface Outlook { left: number; emptyInHours: number | null; resetInHours: number; leftAtReset: number }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : []);
const time = (value: unknown): number => (typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN);

/** Reads `{ plans: [{ id, name, at, windows: [{ id: "5h" | "7d", leftPercent, resetAt, model? }] }] }`. Anything else is left out. */
export function parsePlans(raw: unknown, now: number): QuotaPlan[] {
  return list(isObject(raw) ? raw.plans : undefined).flatMap(plan => {
    if (typeof plan.id !== "string" || typeof plan.name !== "string") return [];
    const open = list(plan.windows).flatMap(window => {
      const left = window.leftPercent, resetAt = time(window.resetAt);
      return typeof left === "number" && left >= 0 && left <= 100 && resetAt > now ? [{ id: window.id, model: window.model, left, resetAt }] : [];
    });
    const windows = open.flatMap(({ id, model, left, resetAt }) => ((id === "5h" || id === "7d") && !model ? [{ id, left, resetAt } as QuotaWindow] : []));
    const models = open.flatMap(({ model, left, resetAt }) => (typeof model === "string" ? [{ name: model, left, resetAt }] : []));
    const at = time(plan.at);
    return windows.length ? [{ id: plan.id, name: plan.name, at: Number.isFinite(at) ? at : now, windows, models }] : [];
  });
}

/** Adds a reading to the short memory that tells how fast each window is going. */
export function remember(previous: QuotaReading | null, plans: QuotaPlan[], now: number): QuotaReading {
  const samples = (previous?.samples ?? []).filter(sample => now - sample.at <= SAMPLE_KEPT_MS && sample.at <= now);
  for (const plan of plans) for (const window of plan.windows) {
    const last = samples.findLast(sample => sample.plan === plan.id && sample.window === window.id);
    if (last && now - last.at < SAMPLE_GAP_MS) continue;
    samples.push({ at: now, plan: plan.id, window: window.id, left: window.left, resetAt: window.resetAt });
  }
  return { at: now, plans, samples };
}

function paces(plan: QuotaPlan, window: QuotaWindow, samples: QuotaSample[], now: number) {
  // Right after a reset the first percent says nothing about the week, so the pace is taken over at least a day of it.
  const elapsed = Math.max(1, WINDOW_HOURS[window.id] / 7, WINDOW_HOURS[window.id] - (window.resetAt - now) / HOUR);
  const usual = (100 - window.left) / elapsed;
  const hourAgo = samples.findLast(sample => sample.plan === plan.id && sample.window === window.id
    && Math.abs(sample.resetAt - window.resetAt) < SAME_RESET_MS && now - sample.at >= HOUR - SAMPLE_GAP_MS && now - sample.at <= 3 * HOUR);
  const recent = hourAgo ? Math.max(0, hourAgo.left - window.left) / ((now - hourAgo.at) / HOUR) : null;
  return { usual, recent };
}

export const lastHourUse = (plan: QuotaPlan, window: QuotaWindow, samples: QuotaSample[], now: number): number | null => paces(plan, window, samples, now).recent;

export function outlook(plan: QuotaPlan, window: QuotaWindow, samples: QuotaSample[], now: number): Outlook {
  const { usual, recent } = paces(plan, window, samples, now);
  const pace = recent ?? usual;
  const used = (hours: number) => usual * hours + (pace - usual) * FADE_HOURS * (1 - Math.exp(-hours / FADE_HOURS));
  const resetInHours = (window.resetAt - now) / HOUR;
  let emptyInHours: number | null = null;
  if (window.left <= 0) emptyInHours = 0;
  else if (used(resetInHours) >= window.left) {
    let low = 0, high = resetInHours;
    for (let i = 0; i < 40; i++) { const middle = (low + high) / 2; if (used(middle) < window.left) low = middle; else high = middle; }
    emptyInHours = high;
  }
  return { left: window.left, emptyInHours, resetInHours, leftAtReset: Math.max(0, window.left - used(resetInHours)) };
}

export const span = (hours: number): string => {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} min`;
  return hours < 48 ? `${Math.round(hours * 10) / 10} h` : `${Math.round(hours / 24 * 10) / 10} days`;
};

/** One line the main agent can act on, without doing the arithmetic itself. */
export function planLine(plan: QuotaPlan, samples: QuotaSample[], now: number): string {
  const week = plan.windows.find(window => window.id === "7d"), five = plan.windows.find(window => window.id === "5h");
  const parts: string[] = [];
  if (week) {
    const view = outlook(plan, week, samples, now), recent = lastHourUse(plan, week, samples, now);
    parts.push(`${week.left}% of the week left, resets in ${span(view.resetInHours)}`);
    if (recent !== null && recent >= 1) parts.push(`used ${Math.round(recent)}% in the last hour`);
    parts.push(view.emptyInHours === null ? `at this pace ${Math.round(view.leftAtReset)}% would go unused`
      : view.emptyInHours === 0 ? "EMPTY until then" : `at this pace it runs out in ${span(view.emptyInHours)} and stays locked ${span(view.resetInHours - view.emptyInHours)}`);
  }
  if (five) {
    const view = outlook(plan, five, samples, now);
    parts.push(`5-hour window ${five.left}% left${view.emptyInHours === null ? "" : `, ${view.emptyInHours === 0 ? "EMPTY" : `runs out in ${span(view.emptyInHours)}`}, back in ${span(view.resetInHours)}`}`);
  }
  for (const model of plan.models) if (!week || model.left < week.left) parts.push(`${model.name} has its own week with ${model.left}% left`);
  if (now - plan.at > 30 * 60_000) parts.push(`read ${span((now - plan.at) / HOUR)} ago`);
  return `${plan.name}: ${parts.join("; ")}.`;
}

/** Changes only when the main agent should hear about it again: ten points, or running out, or no longer running out. */
export const planKey = (plan: QuotaPlan, samples: QuotaSample[], now: number): string => `${plan.id}:${plan.windows
  .map(window => `${window.id}${Math.ceil(window.left / 10)}${outlook(plan, window, samples, now).emptyInHours === null ? "" : "!"}`).join(",")}`;
