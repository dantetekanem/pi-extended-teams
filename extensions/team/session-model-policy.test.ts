import { describe, expect, it } from "vitest";
import {
  FAVORITE_MODEL_SLOTS,
  type AllowedModelChoice,
  type CanonicalFavoriteModelSlot,
} from "../../src/utils/settings.js";
import {
  SESSION_MODEL_POLICY_ENTRY_TYPE,
  SessionModelPolicyLockedError,
  clearSessionModelPolicy,
  isSessionModelMappingAllowed,
  normalizeSessionModelMapping,
  reduceSessionModelPolicy,
  resolveSessionModelSlot,
  setSessionModelPolicy,
} from "./session-model-policy.js";

const allowed: readonly AllowedModelChoice[] = [
  { model: "anthropic/claude-haiku", thinking: "low" },
  { model: "openai/gpt-5", thinking: "xhigh" },
  { model: "anthropic/claude-sonnet", thinking: "high" },
];

const completeMapping = Object.fromEntries(
  FAVORITE_MODEL_SLOTS.map((slot, index) => [slot, allowed[index % allowed.length]])
);

const entry = (data: unknown) => ({ type: "custom", customType: SESSION_MODEL_POLICY_ENTRY_TYPE, data });

function mappingWithPair(pair: AllowedModelChoice): Record<CanonicalFavoriteModelSlot, AllowedModelChoice> {
  return Object.fromEntries(FAVORITE_MODEL_SLOTS.map((slot) => [slot, pair])) as Record<CanonicalFavoriteModelSlot, AllowedModelChoice>;
}

describe("session model policy", () => {
  it("normalizes a complete canonical mapping and allows pair reuse", () => {
    const proposed = { ...completeMapping, "read-collect": { model: " anthropic/claude-haiku:high ", thinking: " low " } };

    expect(normalizeSessionModelMapping(proposed, allowed)).toEqual(completeMapping);
    expect(Object.keys(proposed)).toHaveLength(8);
  });

  it("rejects partial, legacy, extra, malformed, unallowed, and empty-allow-list mappings", () => {
    const partial = { ...completeMapping };
    delete partial["write-critical"];
    const legacy = { ...completeMapping };
    delete legacy["read-collect"];
    legacy["reading-fast"] = completeMapping["read-collect"];

    for (const mapping of [
      {},
      partial,
      legacy,
      { ...completeMapping, extra: completeMapping["read-collect"] },
      { ...completeMapping, "read-collect": { model: "anthropic/claude-haiku" } },
      { ...completeMapping, "read-collect": { model: "anthropic/claude-haiku", thinking: "max" } },
      { ...completeMapping, "read-collect": { model: "provider/unapproved", thinking: "low" } },
    ]) {
      expect(normalizeSessionModelMapping(mapping, allowed)).toBeNull();
    }

    expect(normalizeSessionModelMapping(completeMapping, [])).toBeNull();
    expect(() => setSessionModelPolicy({ locked: false, mapping: {} }, completeMapping, [])).toThrow(
      "Session model mapping must contain all eight canonical tiers exactly once and use only allowed model/thinking pairs."
    );
  });

  it("reduces durable sets, deduplicates replayed entries, and resolves canonical and legacy slots", () => {
    const set = setSessionModelPolicy({ locked: false, mapping: {} }, completeMapping, allowed);
    const policy = reduceSessionModelPolicy([entry(set), entry(set)], allowed);

    expect(policy).toEqual({ locked: true, mapping: completeMapping });
    expect(resolveSessionModelSlot(policy, "reading-fast")).toEqual(completeMapping["read-collect"]);
    expect(resolveSessionModelSlot(policy, "read-review")).toEqual(completeMapping["read-review"]);
    expect(resolveSessionModelSlot(policy, "unknown")).toBeNull();
  });

  it("reconstructs a revoked mapping, then fails closed for launches until clear", () => {
    const set = setSessionModelPolicy({ locked: false, mapping: {} }, completeMapping, allowed);
    const revokedAllowed = allowed.filter((choice) => choice.model !== "openai/gpt-5");
    const policy = reduceSessionModelPolicy([entry(set)], revokedAllowed);

    expect(policy).toEqual({ locked: true, mapping: completeMapping });
    expect(isSessionModelMappingAllowed(policy.mapping, revokedAllowed)).toBe(false);
    expect(() => resolveSessionModelSlot(policy, "read-review", revokedAllowed)).toThrow(
      "Session model mapping is no longer approved by the current allowed model choices. Clear it before launching agents."
    );

    const unlocked = reduceSessionModelPolicy([entry(set), entry(clearSessionModelPolicy())], revokedAllowed);
    expect(unlocked).toEqual({ locked: false, mapping: {} });
    expect(() => setSessionModelPolicy(unlocked, completeMapping, revokedAllowed)).toThrow(
      "Session model mapping must contain all eight canonical tiers exactly once and use only allowed model/thinking pairs."
    );
  });

  it("ignores malformed and future entries and retains the first complete set while locked", () => {
    const first = entry({ version: 1, action: "set", mapping: completeMapping });
    const replacement = entry({ version: 1, action: "set", mapping: mappingWithPair(allowed[2]) });
    const policy = reduceSessionModelPolicy([
      { type: "custom", customType: SESSION_MODEL_POLICY_ENTRY_TYPE, data: { version: 2, action: "clear" } },
      entry({ version: 1, action: "set", mapping: { ...completeMapping, "read-collect": { model: "bad", thinking: "low" } } }),
      first,
      replacement,
      entry({ version: 1, action: "unknown" }),
    ], allowed);

    expect(policy).toEqual({ locked: true, mapping: completeMapping });
    expect(() => setSessionModelPolicy(policy, mappingWithPair(allowed[2]), allowed)).toThrow(SessionModelPolicyLockedError);
  });

  it("unlocks after a versioned clear and permits a new complete configured set", () => {
    const first = entry(setSessionModelPolicy({ locked: false, mapping: {} }, completeMapping, allowed));
    const unlocked = reduceSessionModelPolicy([first, entry(clearSessionModelPolicy())], allowed);
    const replacementMapping = mappingWithPair(allowed[1]);
    const replacement = setSessionModelPolicy(unlocked, replacementMapping, allowed);

    expect(unlocked).toEqual({ locked: false, mapping: {} });
    expect(reduceSessionModelPolicy([first, entry(clearSessionModelPolicy()), entry(replacement)], allowed)).toEqual({
      locked: true,
      mapping: replacementMapping,
    });
  });
});
