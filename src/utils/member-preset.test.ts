import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, type PiExtendedTeamsSettings } from "./settings";
import { formatPresetLabel, memberPresetFields, settingsForMemberPreset } from "./member-preset";

function presetSettings(overrides: Partial<PiExtendedTeamsSettings> = {}): PiExtendedTeamsSettings {
  return {
    ...DEFAULT_SETTINGS,
    favoriteModels: {
      "read-review": { model: "base/reviewer", thinking: "medium" },
      "write-patch": { model: "base/writer", thinking: "low" },
    },
    presetMode: "manual",
    defaultPreset: "economy",
    presets: {
      economy: { favoriteModels: { "read-review": { model: "cheap/reviewer", thinking: "low" } } },
      quality: { favoriteModels: { "write-patch": { model: "strong/writer", thinking: "high" } } },
    },
    ...overrides,
  };
}

describe("member preset attribution", () => {
  it("copies only present string fields so legacy records keep their shape", () => {
    expect(memberPresetFields(undefined)).toEqual({});
    expect(memberPresetFields({})).toEqual({});
    expect(memberPresetFields({ preset: "", presetSource: 7 as any })).toEqual({});
    expect(memberPresetFields({
      preset: "quality", presetSource: "auto", initialPreset: "balanced", escalationReason: "security",
      ...{ name: "ignored" },
    } as any)).toEqual({ preset: "quality", presetSource: "auto", initialPreset: "balanced", escalationReason: "security" });
  });

  it("formats a compact live label with escalation and manual pins", () => {
    expect(formatPresetLabel({})).toBeUndefined();
    expect(formatPresetLabel({ preset: "quality", presetSource: "auto" })).toBe("quality");
    expect(formatPresetLabel({ preset: "quality", initialPreset: "quality" })).toBe("quality");
    expect(formatPresetLabel({ preset: "critical", initialPreset: "balanced", escalationReason: "security" })).toBe("balanced→critical");
    expect(formatPresetLabel({ preset: "economy", presetSource: "manual" })).toBe("economy (pinned)");
  });
});

describe("settingsForMemberPreset", () => {
  it("keeps legacy favorites for members without an admitted preset", () => {
    const settings = presetSettings();
    expect(settingsForMemberPreset({ cwd: "/x" }, settings)).toBe(settings);
  });

  it("validates against the admitted preset even when the global pin changed after admission", () => {
    const settings = presetSettings();
    const favorites = settingsForMemberPreset({ cwd: "/x", preset: "quality" }, settings).favoriteModels;
    expect(favorites["write-patch"]).toEqual({ model: "strong/writer", thinking: "high" });
    expect(favorites["read-review"]).toEqual({ model: "base/reviewer", thinking: "medium" });
    expect(settings.favoriteModels["write-patch"]).toEqual({ model: "base/writer", thinking: "low" });
  });

  it("falls back to legacy favorites when presets were removed after admission", () => {
    const settings = presetSettings({ presets: undefined, presetMode: undefined, defaultPreset: undefined });
    expect(settingsForMemberPreset({ cwd: "/x", preset: "quality" }, settings).favoriteModels)
      .toEqual(settings.favoriteModels);
  });

  it("rejects an unknown admitted preset instead of silently using base tiers", () => {
    expect(() => settingsForMemberPreset({ cwd: "/x", preset: "turbo" }, presetSettings())).toThrow(/Unknown preset/);
  });
});
