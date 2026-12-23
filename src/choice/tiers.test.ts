import { describe, expect, it } from "vitest";
import { harnessId, readTiers, shortName, slotFor, subscriptionOf, tierLabel, tierOfSlot, TIERS } from "./tiers";

const profiles = {
  opus: { kind: "claude", args: ["--model", "claude-opus-5-6", "--effort", "high"] },
  neon: { kind: "agy", args: ["--model=gemini-4-neon", "--effort", "high"] },
};

describe("tiers", () => {
  it("maps every tier and permission to one slot and back", () => {
    for (const tier of TIERS) for (const canEdit of [true, false]) expect(tierOfSlot(slotFor(tier, canEdit))).toBe(tier);
    expect(slotFor("mid", false)).toBe("read-review");
    expect(slotFor("mid", true)).toBe("write-feature");
    expect(tierOfSlot("unknown")).toBeUndefined();
    expect([tierLabel("read-review"), tierLabel("write-feature"), tierLabel("reading-default"), tierLabel(undefined)]).toEqual(["mid", "mid, can edit", "reading-default", undefined]);
  });

  it("names a model by its last plain word", () => {
    expect(["openai-codex/gpt-6.2-sol", "claude/claude-opus-5-6", "agy/gemini-4-neon", "fireworks/k2"].map(shortName)).toEqual(["sol", "opus", "neon", "k2"]);
  });

  it("knows which subscription a model spends", () => {
    expect(["openai-codex/gpt-6-luna", "openai-codex-1m/gpt-6-astra", "claude/claude-haiku-5-5", "agy/gemini-4-neon", "agy/claude-opus-5-6", "deepseek/v4"].map(subscriptionOf))
      .toEqual(["openai", "openai", "claude", "gemini", "antigravity-other", null]);
    expect(harnessId("claude", [])).toBe("claude/default");
  });

  it("holds several models from several subscriptions in one tier", () => {
    const tiers = readTiers({ high: [{ model: "openai-codex/gpt-6.3-astra", thinking: "high" }, { harness: "opus" }, { harness: "neon", name: "Big Neon" }] }, {}, profiles);
    expect(tiers.high.map(({ name, subscription, id }) => [name, subscription, id])).toEqual([
      ["astra", "openai", "openai-codex/gpt-6.3-astra"], ["opus", "claude", "claude/claude-opus-5-6"], ["big neon", "gemini", "agy/gemini-4-neon"],
    ]);
  });

  it("keeps the models of the older slots for a tier that is not set", () => {
    const sol = { model: "openai-codex/gpt-6.2-sol", thinking: "medium" };
    const tiers = readTiers({ fast: [] }, { "read-review": sol, "write-feature": sol, "write-critical": { harness: "opus" }, "read-collect": sol }, profiles);
    expect(tiers.mid).toHaveLength(1);
    expect(tiers.max.map(model => model.name)).toEqual(["opus"]);
    expect(tiers.fast).toEqual([]);
  });

  it("tells two models with one short name apart and drops what it cannot run", () => {
    const tiers = readTiers({ mid: [
      { model: "openai-codex/gpt-6.2-sol", thinking: "medium" }, { model: "openai-codex/gpt-6.1-sol", thinking: "medium" }, { model: "openai-codex/gpt-6.1-sol", thinking: "high" },
      { model: "no-provider", thinking: "low" }, { harness: "missing" }, { model: "a/b" }, null,
    ] }, {}, profiles);
    expect(tiers.mid.map(model => model.name)).toEqual(["sol", "gpt-6.1-sol", "gpt-6.1-sol-high"]);
  });
});
