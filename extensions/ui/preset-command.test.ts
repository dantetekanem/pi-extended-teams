import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerFavoriteModelsCommand } from "./favorite-models-command.js";
import { globalSettingsPath } from "../../src/utils/settings";

let homeDir: string;

function writeSettings(raw: unknown): void {
  const file = globalSettingsPath(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(raw));
}

function readSettings(): any {
  return JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
}

function setupCommand() {
  const commands = new Map<string, any>();
  registerFavoriteModelsCommand({ registerCommand: vi.fn((name: string, command: any) => commands.set(name, command)) });
  const notify = vi.fn();
  const run = (args: string) => commands.get("agents-preset").handler(args, { ui: { notify } });
  return { commands, notify, run };
}

beforeEach(() => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-preset-command-"));
  vi.spyOn(os, "homedir").mockReturnValue(homeDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

describe("/agents-preset", () => {
  it("is registered alongside /agents-favorite-models and completes its arguments", () => {
    const { commands } = setupCommand();
    expect(commands.has("agents-favorite-models")).toBe(true);
    const command = commands.get("agents-preset");
    expect(command.getArgumentCompletions("")?.map((item: any) => item.value))
      .toEqual(["auto", "economy", "balanced", "quality", "critical"]);
    expect(command.getArgumentCompletions("q")?.map((item: any) => item.value)).toEqual(["quality"]);
    expect(command.getArgumentCompletions("zzz")).toBeNull();
  });

  it("explains how to create presets when none are configured and refuses to pin one", async () => {
    const { notify, run } = setupCommand();

    await run("");
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("No agent presets are configured"), "info");
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("/agents-favorite-models"), "info");

    await run("quality");
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining("Cannot pin quality: no presets are configured yet."),
      "warning",
    );
    expect(fs.existsSync(globalSettingsPath(homeDir))).toBe(false);
  });

  it("still lets auto reset the mode without presets, with a hint", async () => {
    writeSettings({ presetMode: "manual", defaultPreset: "critical" });
    const { notify, run } = setupCommand();

    await run("auto");

    expect(readSettings()).toMatchObject({ presetMode: "auto", defaultPreset: "critical" });
    expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/auto[\s\S]*No agent presets are configured/), "info");
  });

  it("pins a preset globally, shows the pinned state, and restores auto keeping the default", async () => {
    writeSettings({
      favoriteModels: { "read-collect": { model: "provider/base", thinking: "low" } },
      presets: {
        economy: { favoriteModels: { "read-review": { model: "provider/cheap", thinking: "low" } } },
        quality: { extends: "economy", favoriteModels: { "read-collect": { model: "provider/best", thinking: "high" } } },
      },
    });
    const { notify, run } = setupCommand();

    await run("");
    let state = notify.mock.lastCall?.[0] as string;
    expect(state).toContain("Agent presets: auto · default balanced");
    expect(state).toContain("- balanced: not defined (uses base favorites)  ← active");
    expect(state).toContain("- quality: extends economy, 1 own tier(s)");

    await run("QUALITY");
    expect(readSettings()).toMatchObject({ presetMode: "manual", defaultPreset: "quality" });
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Pinned preset quality for every spawn"), "info");

    await run("");
    state = notify.mock.lastCall?.[0] as string;
    expect(state).toContain("Agent presets: manual · pinned quality");
    expect(state).toContain("Active preset quality (pinned):");
    expect(state).toContain("- read-collect: provider/best · high");
    expect(state).toContain("- read-review: provider/cheap · low");

    await run("auto");
    expect(readSettings()).toMatchObject({ presetMode: "auto", defaultPreset: "quality" });
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("or quality when none is requested"), "info");
  });

  it("notes when the pinned preset is not defined yet", async () => {
    writeSettings({ presets: { economy: { favoriteModels: {} } } });
    const { notify, run } = setupCommand();

    await run("critical");

    expect(readSettings()).toMatchObject({ presetMode: "manual", defaultPreset: "critical" });
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("critical is not defined yet"), "info");
  });

  it("reports an extends cycle instead of failing the status view", async () => {
    writeSettings({
      presets: {
        economy: { extends: "balanced", favoriteModels: {} },
        balanced: { extends: "economy", favoriteModels: {} },
      },
    });
    const { notify, run } = setupCommand();

    await run("");

    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Could not resolve the active preset"), "info");
  });

  it.each(["fast", "quality extra"])("warns for %j without writing settings", async args => {
    writeSettings({ presets: { quality: { favoriteModels: {} } } });
    const before = fs.readFileSync(globalSettingsPath(homeDir), "utf-8");
    const { notify, run } = setupCommand();

    await run(args);

    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Usage:"), "warning");
    expect(fs.readFileSync(globalSettingsPath(homeDir), "utf-8")).toBe(before);
  });
});
