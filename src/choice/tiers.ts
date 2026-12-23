/**
 * The four tiers. A tier says how hard a job is; every tier can hold several models, and the main agent chooses.
 * Runs, saved checkpoints and older callers still identify a run by its `read-*` or `write-*` slot, so a tier and
 * the permission to edit map onto one slot here and nowhere else.
 */
export const TIERS = ["fast", "mid", "high", "max"] as const;
export type Tier = (typeof TIERS)[number];

const SLOTS = {
  fast: { read: "read-collect", edit: "write-patch" },
  mid: { read: "read-review", edit: "write-feature" },
  high: { read: "read-analyze", edit: "write-system" },
  max: { read: "read-critical", edit: "write-critical" },
} as const;
export type TierSlot = (typeof SLOTS)[Tier]["read" | "edit"];

export interface TierModel {
  /** What the main agent calls it, unique inside its tier. */
  name: string;
  /** A Pi `provider/model`, or null when an external profile runs it. */
  model: string | null;
  thinking: string | null;
  harness?: string;
  /** Stable identity for the choice log: the Pi model, or `kind/model` for an external profile. */
  id: string;
  /** The subscription it spends, or null when it is paid by API key. */
  subscription: string | null;
}
export type TierModels = Record<Tier, TierModel[]>;

export const isTier = (value: unknown): value is Tier => (TIERS as readonly unknown[]).includes(value);
export const slotFor = (tier: Tier, canEdit: boolean): TierSlot => SLOTS[tier][canEdit ? "edit" : "read"];
export const tierOfSlot = (slot: unknown): Tier | undefined => TIERS.find(tier => SLOTS[tier].read === slot || SLOTS[tier].edit === slot);
/** What people and agents read for a run: "mid", or "mid, can edit". Slots from older versions show as they are. */
export function tierLabel(slot: string | undefined): string | undefined {
  const tier = tierOfSlot(slot);
  return tier ? `${tier}${SLOTS[tier].edit === slot ? ", can edit" : ""}` : slot;
}
export const slotsOf = (tier: Tier): TierSlot[] => [SLOTS[tier].read, SLOTS[tier].edit];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/** `gpt-6.2-sol` is "sol" and `claude-opus-5-6` is "opus": the last word that is not a maker or a version. */
export function shortName(id: string): string {
  const model = id.slice(id.lastIndexOf("/") + 1);
  return model.split("-").filter(word => /^[a-z]+$/i.test(word) && !/^(?:gpt|claude|gemini)$/i.test(word)).at(-1)?.toLowerCase() ?? model.toLowerCase();
}

export function harnessId(kind: string, args: readonly string[]): string {
  const at = args.findIndex(arg => arg === "--model" || arg.startsWith("--model="));
  const model = at < 0 ? "default" : args[at].includes("=") ? args[at].slice(args[at].indexOf("=") + 1) : args[at + 1] ?? "default";
  return `${kind}/${model}`;
}

export function subscriptionOf(id: string): string | null {
  const provider = id.slice(0, id.indexOf("/"));
  if (/^(?:openai-codex|codex)(?:-|$)/.test(provider)) return "openai";
  if (provider === "claude") return "claude";
  if (provider === "google-ai-ultra") return "gemini";
  if (provider === "agy" || provider === "antigravity") return /gemini/i.test(id) ? "gemini" : "antigravity-other";
  return null;
}

type RawFavorite = { model?: string | null; thinking?: string | null; harness?: string } | undefined;

function named(entries: Array<Omit<TierModel, "name"> & { name: string | null }>): TierModel[] {
  const models: TierModel[] = [];
  for (const entry of entries) {
    if (models.some(other => other.id === entry.id && other.thinking === entry.thinking && other.harness === entry.harness)) continue;
    const taken = (name: string) => models.some(other => other.name === name);
    const full = entry.id.slice(entry.id.lastIndexOf("/") + 1).toLowerCase();
    let name = (entry.name ?? shortName(entry.id)).toLowerCase();
    if (taken(name)) name = taken(full) ? `${full}-${entry.thinking ?? models.length + 1}` : full;
    if (!taken(name)) models.push({ ...entry, name });
  }
  return models;
}

function tierModel(raw: RawFavorite & { name?: unknown }, profiles: Record<string, unknown>) {
  const harness = text(raw?.harness);
  if (harness) {
    const profile = profiles[harness];
    if (!isObject(profile) || typeof profile.kind !== "string") return null;
    const args = Array.isArray(profile.args) ? profile.args.filter((arg): arg is string => typeof arg === "string") : [];
    const id = harnessId(profile.kind, args);
    return { name: text(raw?.name), model: null, thinking: null, harness, id, subscription: subscriptionOf(id) };
  }
  const model = text(raw?.model);
  const thinking = text(raw?.thinking);
  return model?.includes("/") && thinking ? { name: text(raw?.name), model, thinking, id: model, subscription: subscriptionOf(model) } : null;
}

/** Models per tier from `tiers`. A tier it leaves out keeps the models its two older slots name, so an update loses nothing. */
export function readTiers(raw: unknown, favorites: Partial<Record<string, RawFavorite>>, externalHarnesses: unknown): TierModels {
  const configured = isObject(raw) ? raw : {};
  const profiles = isObject(externalHarnesses) ? externalHarnesses : {};
  const read = (tier: Tier) => {
    const own = configured[tier];
    const entries = Array.isArray(own) ? own.filter(isObject) : slotsOf(tier).map(slot => favorites[slot]);
    return named(entries.flatMap(entry => (entry ? [tierModel(entry, profiles)] : [])).filter(entry => entry !== null));
  };
  return { fast: read("fast"), mid: read("mid"), high: read("high"), max: read("max") };
}
