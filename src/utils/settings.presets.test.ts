import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PRESET_NAMES,
  clearGlobalFavoriteModels,
  globalSettingsPath,
  isPresetName,
  loadSettings,
  projectSettingsPath,
  replaceGlobalFavoriteModels,
  resolvePreset,
  resolvePresetFavoriteModels,
  setGlobalFavoriteModel,
  setGlobalPresetMode,
} from "./settings";

let homeDir: string;
let projectDir: string;

beforeEach(() => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-preset-home-"));
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-preset-proj-"));
});

afterEach(() => {
  fs.rmSync(homeDir, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value));
}

const writeGlobal = (value: unknown) => writeJson(globalSettingsPath(homeDir), value);
const readGlobal = () => JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
const load = () => loadSettings({ homeDir, projectDir });

const legacy = {
  "read-review": { model: "p/legacy-review", thinking: "medium" },
  "write-critical": { model: null, thinking: null, harness: "claude-opus" },
};

const matrix = {
  favoriteModels: legacy,
  presets: {
    economy: { favoriteModels: { "read-review": { model: "p/cheap", thinking: "low" } } },
    balanced: {},
    quality: {
      extends: "balanced",
      favoriteModels: {
        "read-review": { model: "p/strong", thinking: "high" },
        "write-critical": { model: "p/strong", thinking: "high" },
      },
    },
    critical: { extends: "quality", favoriteModels: { "write-patch": { model: "p/top", thinking: "xhigh" } } },
  },
};

describe("preset names", () => {
  it("exposes the canonical ordered tuple and a guard", () => {
    expect(PRESET_NAMES).toEqual(["economy", "balanced", "quality", "critical"]);
    for (const name of PRESET_NAMES) expect(isPresetName(name)).toBe(true);
    for (const value of ["auto", "Quality", "", null, undefined, 1]) expect(isPresetName(value)).toBe(false);
  });
});

describe("loading presets", () => {
  it("leaves preset fields absent for legacy configs", () => {
    writeGlobal({ favoriteModels: legacy });
    const settings = load();
    expect(settings.presetMode).toBeUndefined();
    expect(settings.defaultPreset).toBeUndefined();
    expect(settings.presets).toBeUndefined();
  });

  it("is global-only and ignores project-level preset fields", () => {
    writeGlobal({ favoriteModels: legacy });
    writeJson(projectSettingsPath(projectDir), {
      presetMode: "manual",
      defaultPreset: "critical",
      presets: { critical: { favoriteModels: { "read-review": { model: "p/x", thinking: "high" } } } },
    });
    const settings = load();
    expect(settings.presetMode).toBeUndefined();
    expect(settings.defaultPreset).toBeUndefined();
    expect(settings.presets).toBeUndefined();
  });

  it("drops invalid names, modes, self-extends, harness entries, and incomplete tiers", () => {
    writeGlobal({
      presetMode: "sometimes",
      defaultPreset: "turbo",
      presets: {
        turbo: { favoriteModels: { "read-review": { model: "p/x", thinking: "high" } } },
        economy: {
          extends: "economy",
          favoriteModels: {
            "read-review": { model: "p/cheap", thinking: "bogus" },
            "read-collect": { model: "p/cheap", thinking: "low", harness: "codex" },
            "write-patch": { model: "no-provider", thinking: "low" },
            "reading-hard": { model: "p/alias", thinking: "minimal" },
            "nope": { model: "p/x", thinking: "low" },
          },
        },
        quality: { extends: "turbo" },
        critical: "nope",
      },
    });
    const settings = load();
    expect(settings.presetMode).toBeUndefined();
    expect(settings.defaultPreset).toBeUndefined();
    expect(settings.presets).toEqual({
      economy: { favoriteModels: { "read-critical": { model: "p/alias", thinking: "minimal" } } },
      quality: { favoriteModels: {} },
    });
  });

  it("drops a harness-bound preset tier", () => {
    writeGlobal({
      presets: { economy: { favoriteModels: { "read-collect": { model: "p/cheap", thinking: "low", harness: "codex" } } } },
    });
    expect(load().presets).toEqual({ economy: { favoriteModels: {} } });
  });
});

describe("resolvePreset", () => {
  it("keeps legacy favorites when no presets exist, even for a valid or manual request", () => {
    writeGlobal({ presetMode: "manual", defaultPreset: "quality", favoriteModels: legacy });
    const settings = load();
    expect(resolvePreset(settings, "critical")).toEqual({ favoriteModels: settings.favoriteModels });
    expect(resolvePreset(settings, "nonsense")).toEqual({ favoriteModels: settings.favoriteModels });
    expect(resolvePreset(settings)).toEqual({ favoriteModels: settings.favoriteModels });
  });

  it("uses balanced by default in auto mode and the configured default when set", () => {
    writeGlobal(matrix);
    expect(resolvePreset(load())).toMatchObject({ preset: "balanced", presetSource: "default" });
    expect(resolvePreset(load(), "auto")).toMatchObject({ preset: "balanced", presetSource: "default" });
    writeGlobal({ ...matrix, presetMode: "auto", defaultPreset: "economy" });
    expect(resolvePreset(load(), null)).toMatchObject({ preset: "economy", presetSource: "default" });
  });

  it("honors a valid request in auto mode and rejects unknown ones", () => {
    writeGlobal(matrix);
    const settings = load();
    expect(resolvePreset(settings, "quality")).toMatchObject({ preset: "quality", presetSource: "auto" });
    expect(() => resolvePreset(settings, "turbo")).toThrow(/Unknown preset "turbo".*economy, balanced, quality, critical/);
    expect(() => resolvePreset(settings, 3)).toThrow(/Unknown preset/);
  });

  it("lets a manual pin win over any request", () => {
    writeGlobal({ ...matrix, presetMode: "manual", defaultPreset: "economy" });
    const settings = load();
    expect(resolvePreset(settings, "critical")).toMatchObject({ preset: "economy", presetSource: "manual" });
    expect(resolvePreset(settings, "turbo")).toMatchObject({ preset: "economy", presetSource: "manual" });
    writeGlobal({ ...matrix, presetMode: "manual" });
    expect(resolvePreset(load(), "critical")).toMatchObject({ preset: "balanced", presetSource: "manual" });
  });

  it("layers legacy < extends chain < own tiers and never replaces legacy harness bindings", () => {
    writeGlobal(matrix);
    const settings = load();
    expect(resolvePreset(settings, "balanced").favoriteModels).toEqual(settings.favoriteModels);
    expect(resolvePreset(settings, "economy").favoriteModels).toEqual({
      "read-review": { model: "p/cheap", thinking: "low" },
      "write-critical": { model: null, thinking: null, harness: "claude-opus" },
    });
    expect(resolvePreset(settings, "critical").favoriteModels).toEqual({
      "read-review": { model: "p/strong", thinking: "high" },
      "write-critical": { model: null, thinking: null, harness: "claude-opus" },
      "write-patch": { model: "p/top", thinking: "xhigh" },
    });
    expect(settings.favoriteModels["read-review"]).toEqual({ model: "p/legacy-review", thinking: "medium" });
  });

  it("treats a valid but undefined preset as an empty overlay", () => {
    writeGlobal({ favoriteModels: legacy, presets: { quality: { extends: "economy" } } });
    const settings = load();
    expect(resolvePreset(settings, "critical")).toEqual({
      preset: "critical",
      presetSource: "auto",
      favoriteModels: settings.favoriteModels,
    });
    expect(resolvePreset(settings, "quality").favoriteModels).toEqual(settings.favoriteModels);
  });

  it("rejects extends cycles with the chain", () => {
    writeGlobal({
      presets: {
        economy: { extends: "quality" },
        balanced: { extends: "economy" },
        quality: { extends: "balanced" },
        critical: {},
      },
    });
    const settings = load();
    expect(() => resolvePreset(settings, "quality")).toThrow(/extends cycle: quality -> balanced -> economy -> quality/);
    expect(() => resolvePresetFavoriteModels(settings, "economy")).toThrow(/extends cycle/);
    expect(resolvePreset(settings, "critical")).toMatchObject({ preset: "critical" });
  });
});

describe("preset persistence", () => {
  it("pins and unpins the mode while keeping defaultPreset and other settings", () => {
    writeGlobal({ favoriteModels: legacy, debug: true, unknownKey: 1 });
    setGlobalPresetMode("quality", { homeDir });
    expect(readGlobal()).toMatchObject({ presetMode: "manual", defaultPreset: "quality", debug: true, unknownKey: 1 });
    setGlobalPresetMode("auto", { homeDir });
    expect(readGlobal()).toMatchObject({ presetMode: "auto", defaultPreset: "quality", favoriteModels: legacy });
    expect(() => setGlobalPresetMode("turbo" as never, { homeDir })).toThrow(/Unknown preset mode "turbo"/);
  });

  it("writes preset tiers without disturbing legacy tiers, extends, or sibling presets", () => {
    writeGlobal({ ...matrix, other: { keep: true } });
    setGlobalFavoriteModel("reading-fast", { model: "p/fast", thinking: "low" }, { homeDir, preset: "quality" });
    let raw = readGlobal();
    expect(raw.favoriteModels).toEqual(legacy);
    expect(raw.other).toEqual({ keep: true });
    expect(raw.presets.economy).toEqual(matrix.presets.economy);
    expect(raw.presets.quality).toEqual({
      extends: "balanced",
      favoriteModels: { ...matrix.presets.quality.favoriteModels, "read-collect": { model: "p/fast", thinking: "low" } },
    });

    setGlobalFavoriteModel("write-patch", { model: "p/new", thinking: "medium" }, { homeDir, preset: "economy" });
    expect(readGlobal().presets.economy.favoriteModels["write-patch"]).toEqual({ model: "p/new", thinking: "medium" });

    clearGlobalFavoriteModels({ homeDir, preset: "quality", slot: "read-review" });
    raw = readGlobal();
    expect(raw.presets.quality.favoriteModels["read-review"]).toBeUndefined();
    expect(raw.presets.quality.favoriteModels["read-collect"]).toBeDefined();
    expect(raw.favoriteModels["read-review"]).toEqual(legacy["read-review"]);

    clearGlobalFavoriteModels({ homeDir, preset: "quality" });
    raw = readGlobal();
    expect(raw.presets.quality).toEqual({ extends: "balanced", favoriteModels: {} });
    expect(raw.favoriteModels).toEqual(legacy);
  });

  it("creates a missing preset and rejects unknown ones", () => {
    writeGlobal({ favoriteModels: legacy });
    setGlobalFavoriteModel("read-review", { model: "p/a", thinking: "high" }, { homeDir, preset: "critical" });
    expect(readGlobal().presets).toEqual({ critical: { favoriteModels: { "read-review": { model: "p/a", thinking: "high" } } } });
    expect(() => setGlobalFavoriteModel("read-review", { model: "p/a", thinking: "high" }, { homeDir, preset: "turbo" as never }))
      .toThrow(/Unknown preset "turbo"/);
    expect(() => clearGlobalFavoriteModels({ homeDir, preset: "turbo" as never })).toThrow(/Unknown preset/);
  });

  it("replaces one preset's own tiers, dropping harness entries and keeping extends", () => {
    writeGlobal(matrix);
    replaceGlobalFavoriteModels({
      "reading-default": { model: "p/r", thinking: "high" },
      "write-critical": { model: null, thinking: null, harness: "claude-opus" },
      "write-patch": { model: "p/w", thinking: "bad" },
    }, { homeDir, preset: "critical" });
    const raw = readGlobal();
    expect(raw.presets.critical).toEqual({ extends: "quality", favoriteModels: { "read-review": { model: "p/r", thinking: "high" } } });
    expect(raw.favoriteModels).toEqual(legacy);
    expect(raw.presets.quality).toEqual(matrix.presets.quality);
  });

  it("keeps legacy replacement behavior without a preset", () => {
    writeGlobal(matrix);
    replaceGlobalFavoriteModels({ "read-review": { model: "p/r", thinking: "high" } }, { homeDir });
    const raw = readGlobal();
    expect(raw.favoriteModels).toEqual({ "read-review": { model: "p/r", thinking: "high" } });
    expect(raw.presets).toEqual(matrix.presets);
  });
});
