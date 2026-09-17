import {
  FAVORITE_MODEL_SLOTS,
  normalizeFavoriteModelSlot,
  type CanonicalFavoriteModelSlot,
  type AllowedModelChoice,
} from "../../src/utils/settings";
import { normalizeQualifiedModel } from "../../src/utils/model-resolution";
import { THINKING_LEVEL_NAMES, type ThinkingLevelName } from "../../src/utils/thinking-levels";

export const SESSION_MODEL_POLICY_ENTRY_TYPE = "pi-extended-teams-session-model-policy-v1";

export interface SessionModelPolicySetEntry {
  version: 1;
  action: "set";
  mapping: SessionModelMapping;
}

export interface SessionModelPolicyClearEntry {
  version: 1;
  action: "clear";
}

export type SessionModelPolicyEntry = SessionModelPolicySetEntry | SessionModelPolicyClearEntry;
export type SessionModelMapping = Record<CanonicalFavoriteModelSlot, SessionModelPair>;

export interface SessionModelPair {
  model: string;
  thinking: ThinkingLevelName;
}

export interface SessionModelPolicy {
  locked: boolean;
  mapping: Partial<SessionModelMapping>;
}

export class SessionModelPolicyLockedError extends Error {
  constructor() {
    super("Session model mapping is locked. Clear it before setting another mapping.");
    this.name = "SessionModelPolicyLockedError";
  }
}

const EMPTY_POLICY: SessionModelPolicy = { locked: false, mapping: {} };
const thinkingLevels = new Set<string>(THINKING_LEVEL_NAMES);

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizePair(value: unknown): SessionModelPair | null {
  const raw = object(value);
  if (!raw || typeof raw.model !== "string" || typeof raw.thinking !== "string") return null;
  const model = normalizeQualifiedModel(raw.model);
  const thinking = raw.thinking.trim();
  return model && thinkingLevels.has(thinking) ? { model, thinking: thinking as ThinkingLevelName } : null;
}

function normalizeStructuralSessionModelMapping(value: unknown): SessionModelMapping | null {
  const raw = object(value);
  if (!raw || Object.keys(raw).length !== FAVORITE_MODEL_SLOTS.length) return null;

  const mapping = {} as SessionModelMapping;
  for (const [slot, candidate] of Object.entries(raw)) {
    if (!FAVORITE_MODEL_SLOTS.includes(slot as CanonicalFavoriteModelSlot)) return null;
    const pair = normalizePair(candidate);
    if (!pair) return null;
    mapping[slot as CanonicalFavoriteModelSlot] = pair;
  }
  return mapping;
}

function allowedPairKeys(allowed: readonly AllowedModelChoice[]): Set<string> {
  return new Set(
    allowed
      .map((choice) => normalizePair(choice))
      .filter((pair): pair is SessionModelPair => pair !== null)
      .map((pair) => `${pair.model}\u0000${pair.thinking}`)
  );
}

/** Returns whether a complete mapping contains only pairs from the current global allowlist. */
export function isSessionModelMappingAllowed(
  value: unknown,
  allowed: readonly AllowedModelChoice[]
): value is SessionModelMapping {
  const mapping = normalizeStructuralSessionModelMapping(value);
  if (!mapping || allowed.length === 0) return false;
  const allowedPairs = allowedPairKeys(allowed);
  return FAVORITE_MODEL_SLOTS.every((slot) => allowedPairs.has(`${mapping[slot].model}\u0000${mapping[slot].thinking}`));
}

/** Normalizes a complete proposal only when every key is canonical and every pair is an allowed exact pair. */
export function normalizeSessionModelMapping(
  value: unknown,
  allowed: readonly AllowedModelChoice[]
): SessionModelMapping | null {
  const mapping = normalizeStructuralSessionModelMapping(value);
  return mapping && isSessionModelMappingAllowed(mapping, allowed) ? mapping : null;
}

/** Parses only this module's current versioned custom-entry payload. */
export function parseSessionModelPolicyEntry(value: unknown): SessionModelPolicyEntry | null {
  const raw = object(value);
  if (!raw || raw.version !== 1 || (raw.action !== "set" && raw.action !== "clear")) return null;
  if (raw.action === "clear") return { version: 1, action: "clear" };
  return object(raw.mapping) ? { version: 1, action: "set", mapping: raw.mapping as SessionModelMapping } : null;
}

/** Reconstructs one current policy from durable session entries. Malformed and unknown-version entries are ignored. */
export function reduceSessionModelPolicy(
  entries: readonly unknown[],
  allowed: readonly AllowedModelChoice[]
): SessionModelPolicy {
  let policy = EMPTY_POLICY;
  for (const value of entries) {
    const entry = object(value);
    if (!entry || entry.type !== "custom" || entry.customType !== SESSION_MODEL_POLICY_ENTRY_TYPE) continue;
    const event = parseSessionModelPolicyEntry(entry.data);
    if (!event) continue;
    if (event.action === "clear") {
      policy = EMPTY_POLICY;
      continue;
    }
    const mapping = normalizeStructuralSessionModelMapping(event.mapping);
    if (mapping && !policy.locked) policy = { locked: true, mapping };
  }
  return policy;
}

/** Creates a durable set event, rejecting a replacement until a clear event is reduced first. */
export function setSessionModelPolicy(
  policy: SessionModelPolicy,
  mapping: unknown,
  allowed: readonly AllowedModelChoice[]
): SessionModelPolicySetEntry {
  if (policy.locked) throw new SessionModelPolicyLockedError();
  const normalized = normalizeSessionModelMapping(mapping, allowed);
  if (!normalized) throw new Error("Session model mapping must contain all eight canonical tiers exactly once and use only allowed model/thinking pairs.");
  return { version: 1, action: "set", mapping: normalized };
}

export function clearSessionModelPolicy(): SessionModelPolicyClearEntry {
  return { version: 1, action: "clear" };
}

/** Returns the session override for a requested canonical tier or accepted legacy tier alias. */
export function resolveSessionModelSlot(
  policy: SessionModelPolicy,
  slot: unknown,
  allowed?: readonly AllowedModelChoice[]
): SessionModelPair | null {
  if (allowed && policy.locked && !isSessionModelMappingAllowed(policy.mapping, allowed)) {
    throw new Error("Session model mapping is no longer approved by the current allowed model choices. Clear it before launching agents.");
  }
  const canonical = normalizeFavoriteModelSlot(slot);
  return canonical ? policy.mapping[canonical] ?? null : null;
}
