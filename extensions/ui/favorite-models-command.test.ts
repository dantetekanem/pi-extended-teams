import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerFavoriteModelsCommand } from "./favorite-models-command.js";
import { globalSettingsPath } from "../../src/utils/settings";
import * as externalProfiles from "../../src/utils/external-harness-config";

let homeDir: string;

function setupCommand() {
  const commands = new Map<string, any>();
  const pi = { registerCommand: vi.fn((name: string, command: any) => commands.set(name, command)) };
  registerFavoriteModelsCommand(pi);
  const ctx = {
    modelRegistry: {
      getAvailable: vi.fn(async (): Promise<any[]> => [{ provider: "provider", id: "model", reasoning: true }]),
    },
    ui: { notify: vi.fn() },
  };
  return { commands, ctx, pi };
}

function testTheme() {
  return {
    fg: (_name: string, value: string) => value,
    bg: (_name: string, value: string) => value,
    bold: (value: string) => value,
    inverse: (value: string) => value,
  };
}

beforeEach(() => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-favorite-models-"));
  vi.spyOn(os, "homedir").mockReturnValue(homeDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

describe("/agents-favorite-models", () => {
  it.each(["text", "tui"])("resolves a valid fallback profile in %s output using its tier", async mode => {
    const file = globalSettingsPath(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      favoriteModels: {
        "write-critical": { harness: "fallback" },
        "write-system": { model: "provider/model", thinking: "high" },
      },
      externalHarnesses: { fallback: { kind: "claude", nativeFallback: true } },
    }));
    fs.writeFileSync(path.join(homeDir, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    vi.stubEnv("PATH", homeDir);
    const { commands, ctx } = setupCommand();
    const command = commands.get("agents-favorite-models");
    const profile = "claude · CLI defaults (fallback)";

    if (mode === "text") {
      await command.handler("", ctx);
      expect(ctx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining(`- write-critical: ${profile}`),
        "info",
      );
      return;
    }

    let rendered = "";
    const custom = async (factory: any) => {
      const component = factory(
        { requestRender: vi.fn(), terminal: { rows: 40 } },
        testTheme(),
        {},
        vi.fn(),
      );
      for (let index = 0; index < 7; index++) {
        component.handleInput("\x1b[B");
      }
      rendered = component.render(220).join("\n");
    };
    await command.handler("", { ...ctx, mode: "tui", ui: { ...ctx.ui, custom } });
    expect(rendered).toContain(`write-critical  ${profile}`);
    expect(rendered).toContain(`Selected write-critical: ${profile}`);
  });

  it("shows a harness binding, preserves it while editing other slots, and switches back to Pi on model selection", async () => {
    const file = globalSettingsPath(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ favoriteModels: { "write-critical": { harness: "opus" } } }));
    vi.spyOn(externalProfiles, "resolveExternalHarness").mockReturnValue({
      name: "opus", kind: "claude", command: "/bin/claude",
      args: ["--model", "claude-opus-5-5", "--effort", "max"], instructions: "",
    });
    const { commands, ctx } = setupCommand();
    const saved = () => JSON.parse(fs.readFileSync(file, "utf8")).favoriteModels;
    const custom = async (factory: any) => {
      const component = factory({ requestRender: vi.fn(), terminal: { rows: 40 } }, testTheme(), {}, vi.fn());
      component.handleInput("\x1b[C");
      component.handleInput("\x1b[B");
      expect(saved()["write-critical"].harness).toBe("opus");
      component.handleInput("\x1b[D");
      for (let index = 0; index < 7; index++) component.handleInput("\x1b[B");
      expect(component.render(220).join("\n")).toContain("claude-opus-5-5 --effort max");
      component.handleInput("\x1b[C");
      component.handleInput("\x1b[C");
      component.handleInput("\x1b[A");
      expect(saved()["write-critical"].harness).toBe("opus");
      component.handleInput("\x1b[D");
      component.handleInput("\x1b[B");
      expect(saved()["write-critical"]).toEqual({ model: "provider/model", thinking: "high" });
    };

    await commands.get("agents-favorite-models").handler("", { ...ctx, mode: "tui", ui: { ...ctx.ui, custom } });
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("keeps the picker usable and preserves an invalid binding when editing another tier", async () => {
    const file = globalSettingsPath(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ favoriteModels: { "write-critical": { harness: 123 } } }));
    const { commands, ctx } = setupCommand();
    const custom = vi.fn(async (factory: any) => {
      const component = factory({ requestRender: vi.fn(), terminal: { rows: 40 } }, testTheme(), {}, vi.fn());
      component.handleInput("\x1b[C");
      component.handleInput("\x1b[B");
      const saved = JSON.parse(fs.readFileSync(file, "utf8")).favoriteModels;
      expect(saved["read-collect"]).toEqual({ model: "provider/model", thinking: "high" });
      expect(saved["write-critical"]).toEqual({ model: null, thinking: null, harness: "" });
    });
    await commands.get("agents-favorite-models").handler("", { ...ctx, mode: "tui", ui: { ...ctx.ui, custom } });
    expect(custom).toHaveBeenCalledOnce();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it("registers and displays empty slots", async () => {
    const { commands, ctx } = setupCommand();

    await commands.get("agents-favorite-models").handler("", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("read-collect: (empty)"), "info");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("write-critical: (empty)"), "info");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Saved in:"), "info");
  });

  it.each(["\x1b", "\x03", "\r"])("autosaves model and thinking changes before closing with %j", async exitKey => {
    const { commands } = setupCommand();
    const notify = vi.fn();
    const requestRender = vi.fn();
    const custom = vi.fn(async (factory: any) => {
      const closed = vi.fn();
      const component = factory({ requestRender, terminal: { rows: 30 } }, testTheme(), {}, closed);
      const saved = () => JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8")).favoriteModels;

      component.handleInput("\x1b[C");
      component.handleInput("\x1b[B");
      expect(saved()["read-collect"]).toEqual({ model: "provider/model", thinking: "high" });
      component.handleInput("\x1b[C");
      component.handleInput("\x1b[A");
      expect(saved()["read-collect"]).toEqual({ model: "provider/model", thinking: "medium" });
      component.handleInput(exitKey);
      expect(closed).toHaveBeenCalledTimes(1);
    });
    const ctx = {
      mode: "tui",
      modelRegistry: {
        getAvailable: vi.fn(async () => [{ provider: "provider", id: "model", reasoning: true }]),
      },
      ui: { notify, custom },
    };

    await commands.get("agents-favorite-models").handler("", ctx);
    await custom.mock.results[0].value;

    const raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.favoriteModels["read-collect"]).toEqual({ model: "provider/model", thinking: "medium" });
    expect(custom).toHaveBeenCalled();
  });

  it("autosaves clearing one slot and all slots without waiting for exit", async () => {
    const { commands, ctx } = setupCommand();
    const command = commands.get("agents-favorite-models");
    await command.handler("set read-collect provider/model high", ctx);
    await command.handler("set read-review provider/model medium", ctx);
    const custom = vi.fn(async (factory: any) => {
      const component = factory({ requestRender: vi.fn(), terminal: { rows: 30 } }, testTheme(), {}, vi.fn());
      const saved = () => JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8")).favoriteModels;
      component.handleInput("\x1b[3~");
      expect(saved()).toEqual({ "read-review": { model: "provider/model", thinking: "medium" } });
      component.handleInput("\x01");
      expect(saved()).toEqual({});
      component.handleInput("\x1b");
      expect(saved()).toEqual({});
    });
    await command.handler("", { ...ctx, mode: "tui", ui: { ...ctx.ui, custom } });
    await custom.mock.results[0].value;
  });

  it("keeps the saved state on autosave failure and allows retry", async () => {
    const { commands, ctx } = setupCommand();
    const custom = vi.fn(async (factory: any) => {
      const component = factory({ requestRender: vi.fn(), terminal: { rows: 30 } }, testTheme(), {}, vi.fn());
      vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw new Error("disk full"); });
      component.handleInput("\x1b[C");
      component.handleInput("\x1b[B");
      expect(component.render(120).join("\n")).toContain("Could not save changes: disk full");
      component.handleInput("\x1b[C");
      component.handleInput("\x1b[A");
      expect(component.render(120).join("\n")).toContain("Pick a scoped model for read-collect");
      component.handleInput("\x1b[D");
      component.handleInput("\x1b[B");
      component.handleInput("\x1b");
    });
    await commands.get("agents-favorite-models").handler("", { ...ctx, mode: "tui", ui: { ...ctx.ui, custom } });
    await custom.mock.results[0].value;
    expect(JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8")).favoriteModels).toEqual({
      "read-collect": { model: "provider/model", thinking: "high" },
    });
  });

  it.each(["slots", "models", "thinking"].flatMap(column =>
    ["claude", "HIGH", "llama", "jkq", "openai", "OPENAI-CODEX/GPT"].map(query => ({ column, query })),
  ))("filters displayed model names from $column with $query without moving focus", async ({ column, query }) => {
    const { commands, ctx } = setupCommand();
    const model = query.toLowerCase().startsWith("openai") ? "openai-codex/gpt-5.6" : `z-provider/${query.toLowerCase()}`;
    const [provider, id] = model.split("/");
    ctx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "a-provider", id: "unrelated", reasoning: true },
      { provider, id, reasoning: true },
    ]);
    const closed = vi.fn();
    const custom = async (factory: any) => {
      const component = factory({ requestRender: vi.fn(), terminal: { rows: 30 } }, testTheme(), {}, closed);
      if (column !== "slots") component.handleInput("\x1b[C");
      if (column === "thinking") component.handleInput("\x1b[C");
      for (const character of `${query}x`) component.handleInput(character);
      component.handleInput("\x7f");
      if (column === "slots") component.handleInput("\x1b[C");
      if (column === "thinking") component.handleInput("\x1b[D");
      component.handleInput("\x1b[B");
      component.handleInput("\r");
      return closed.mock.lastCall?.[0];
    };
    await commands.get("agents-favorite-models").handler("", { ...ctx, mode: "tui", ui: { ...ctx.ui, custom } });
    expect(closed).toHaveBeenCalledTimes(1);
    const raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.favoriteModels).toEqual({ "read-collect": { model, thinking: "high" } });
  });

  it("uses only arrows to navigate blocks and selections before closing", async () => {
    const { commands, ctx } = setupCommand();
    const closed = vi.fn();
    const custom = async (factory: any) => {
      const component = factory({ requestRender: vi.fn(), terminal: { rows: 30 } }, testTheme(), {}, closed);
      for (const key of ["j", "l", "q", "k", "h", "Q", "J", "K", "L", "H", "\t"]) component.handleInput(key);
      for (let index = 0; index < 10; index += 1) component.handleInput("\x7f");
      component.handleInput("\x1b[C"); // models
      component.handleInput("\x1b[B"); // first model
      component.handleInput("\x1b[Z"); // shift-tab does not move focus
      component.handleInput("\x1b[C"); // thinking
      component.handleInput("\x1b[A"); // high -> medium
      for (const key of ["j", "k", "h", "l", "q", "Q"]) component.handleInput(key);
      for (let index = 0; index < 6; index += 1) component.handleInput("\x7f");
      component.handleInput("\x1b[D"); // models
      component.handleInput("\x1b[D"); // slots
      component.handleInput("\x1b[B"); // read-review
      component.handleInput("\x1b[C"); // models
      component.handleInput("\x1b[B");
      component.handleInput("\r");
      return closed.mock.lastCall?.[0];
    };
    await commands.get("agents-favorite-models").handler("", { ...ctx, mode: "tui", ui: { ...ctx.ui, custom } });
    expect(closed).toHaveBeenCalledTimes(1);
    const raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.favoriteModels).toEqual({
      "read-collect": { model: "provider/model", thinking: "medium" },
      "read-review": { model: "provider/model", thinking: "high" },
    });
  });

  it("applies the calibrated thinking default for all eight canonical tiers", async () => {
    const { commands } = setupCommand();
    const custom = vi.fn(async (factory: any) => {
      const component = factory(
        { requestRender: vi.fn(), terminal: { rows: 30 } },
        testTheme(),
        {},
        vi.fn(),
      );

      component.handleInput("\x1b[C");
      for (let index = 0; index < 8; index += 1) {
        component.handleInput("\x1b[B");
        if (index < 7) {
          component.handleInput("\x1b[D");
          component.handleInput("\x1b[B");
          component.handleInput("\x1b[C");
        }
      }
      component.handleInput("\r");
    });
    const ctx = {
      mode: "tui",
      modelRegistry: {
        getAvailable: vi.fn(async () => [{
          provider: "provider",
          id: "model",
          reasoning: true,
          thinkingLevelMap: { xhigh: "xhigh", max: "max" },
        }]),
      },
      ui: { notify: vi.fn(), custom },
    };

    await commands.get("agents-favorite-models").handler("", ctx);

    const raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.favoriteModels).toEqual({
      "read-collect": { model: "provider/model", thinking: "high" },
      "read-review": { model: "provider/model", thinking: "xhigh" },
      "read-analyze": { model: "provider/model", thinking: "medium" },
      "read-critical": { model: "provider/model", thinking: "xhigh" },
      "write-patch": { model: "provider/model", thinking: "max" },
      "write-feature": { model: "provider/model", thinking: "medium" },
      "write-system": { model: "provider/model", thinking: "high" },
      "write-critical": { model: "provider/model", thinking: "max" },
    });
  });

  it("shows max only when the selected Pi model advertises it", async () => {
    const { commands } = setupCommand();
    const custom = vi.fn(async (factory: any) => {
      const component = factory(
        { requestRender: vi.fn(), terminal: { rows: 30 } },
        testTheme(),
        {},
        vi.fn(),
      );

      component.handleInput("\x1b[C");
      component.handleInput("\x1b[B");
      component.handleInput("\x1b[C");
      const rendered = component.render(120).join("\n");
      expect(rendered).toContain("  max");
      expect(rendered).not.toContain("  xhigh");
    });
    const ctx = {
      mode: "tui",
      modelRegistry: {
        getAvailable: vi.fn(async () => [{
          provider: "provider",
          id: "max-model",
          reasoning: true,
          thinkingLevelMap: { max: "max", xhigh: null },
        }]),
      },
      ui: { notify: vi.fn(), custom },
    };

    await commands.get("agents-favorite-models").handler("", ctx);
    await custom.mock.results[0].value;
  });

  it("hides opt-in levels that the selected Pi model does not advertise", async () => {
    const { commands } = setupCommand();
    const custom = vi.fn(async (factory: any) => {
      const component = factory(
        { requestRender: vi.fn(), terminal: { rows: 30 } },
        testTheme(),
        {},
        vi.fn(),
      );

      component.handleInput("\x1b[C");
      component.handleInput("\x1b[B");
      component.handleInput("\x1b[C");
      const rendered = component.render(120).join("\n");
      expect(rendered).not.toContain("  max");
      expect(rendered).not.toContain("  xhigh");
    });
    const ctx = {
      mode: "tui",
      modelRegistry: {
        getAvailable: vi.fn(async () => [{ provider: "provider", id: "standard-model", reasoning: true }]),
      },
      ui: { notify: vi.fn(), custom },
    };

    await commands.get("agents-favorite-models").handler("", ctx);
    await custom.mock.results[0].value;
  });

  it("preserves saved favorites when changing thinking on an empty slot", async () => {
    const { commands, ctx: cli } = setupCommand();
    await commands.get("agents-favorite-models").handler("set read-review provider/model high", cli);
    const notify = vi.fn();
    const custom = vi.fn(async (factory: any) => {
      const component = factory({ requestRender: vi.fn(), terminal: { rows: 30 } }, testTheme(), {}, vi.fn());

      component.handleInput("\x1b[C");
      component.handleInput("\x1b[C"); // focus thinking with no model selected
      component.handleInput("\x1b[B");
      expect(component.render(120).join("\n")).toContain("Pick a scoped model for read-collect before choosing thinking.");
      component.handleInput("\x1b");
    });
    const ctx = {
      mode: "tui",
      modelRegistry: {
        getAvailable: vi.fn(async () => [{ provider: "provider", id: "model", reasoning: true }]),
      },
      ui: { notify, custom },
    };

    await commands.get("agents-favorite-models").handler("", ctx);
    await custom.mock.results[0].value;

    const raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.favoriteModels).toEqual({ "read-review": { model: "provider/model", thinking: "high" } });
  });

  it("sets and clears canonical tiers while accepting legacy CLI aliases", async () => {
    const { commands, ctx } = setupCommand();
    const command = commands.get("agents-favorite-models");

    await command.handler("set reading-fast provider/model high", ctx);

    let raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.favoriteModels["read-collect"]).toEqual({ model: "provider/model", thinking: "high" });
    expect(raw.favoriteModels).not.toHaveProperty("reading-fast");
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Set read-collect to provider/model · high.", "info");

    await command.handler("clear reading-fast", ctx);

    raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.favoriteModels).not.toHaveProperty("read-collect");
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Cleared read-collect.", "info");
  });

  it("accepts max only for a Pi model that advertises it", async () => {
    const { commands, ctx } = setupCommand();
    ctx.modelRegistry.getAvailable.mockResolvedValue([{
      provider: "provider",
      id: "max-model",
      reasoning: true,
      thinkingLevelMap: { max: "max" },
    }]);

    await commands.get("agents-favorite-models").handler("set read-critical provider/max-model max", ctx);

    const raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.favoriteModels["read-critical"]).toEqual({ model: "provider/max-model", thinking: "max" });
  });

  it("rejects max when the Pi model does not advertise it", async () => {
    const { commands, ctx } = setupCommand();

    await commands.get("agents-favorite-models").handler("set read-critical provider/model max", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining('Thinking level "max" is not available for provider/model'),
      "warning",
    );
    expect(fs.existsSync(globalSettingsPath(homeDir))).toBe(false);
  });

  it("warns for invalid input without writing settings", async () => {
    const { commands, ctx } = setupCommand();

    await commands.get("agents-favorite-models").handler("set bad-slot provider/model low", ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Unknown slot"), "warning");
    expect(fs.existsSync(globalSettingsPath(homeDir))).toBe(false);
  });
});

describe("/agents-favorite-models presets", () => {
  const LEFT = "\x1b[D";
  const RIGHT = "\x1b[C";
  const UP = "\x1b[A";
  const DOWN = "\x1b[B";

  function writeSettings(raw: unknown): void {
    const file = globalSettingsPath(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(raw));
  }

  const saved = () => JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));

  async function openPicker(drive: (component: any) => void, models = [
    { provider: "provider", id: "model", reasoning: true },
    { provider: "provider", id: "other", reasoning: true },
  ]) {
    const { commands, ctx } = setupCommand();
    ctx.modelRegistry.getAvailable.mockResolvedValue(models);
    // The command reports thrown errors as notifications; rethrow assertion failures from the drive.
    let failure: unknown;
    const custom = vi.fn(async (factory: any) => {
      try {
        drive(factory({ requestRender: vi.fn(), terminal: { rows: 40 } }, testTheme(), {}, vi.fn()));
      } catch (error) {
        failure = error;
      }
    });
    await commands.get("agents-favorite-models").handler("", { ...ctx, mode: "tui", ui: { ...ctx.ui, custom } });
    if (failure) throw failure;
    expect(custom).toHaveBeenCalledOnce();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    return ctx;
  }

  it("creates a preset from the presets column without touching base favorites", async () => {
    writeSettings({ favoriteModels: { "read-review": { model: "provider/model", thinking: "high" } } });
    await openPicker(component => {
      const initial = component.render(220).join("\n");
      expect(initial).toContain("Presets: none configured");
      expect(initial).toContain("Editing base favorites.");
      component.handleInput(LEFT);
      component.handleInput(DOWN); // economy
      component.handleInput(DOWN); // balanced
      component.handleInput(DOWN); // quality
      component.handleInput(UP); // balanced
      expect(saved()).not.toHaveProperty("presets");
      expect(component.render(220).join("\n")).toContain("Editing preset balanced · not defined yet");
      component.handleInput(RIGHT); // slots
      component.handleInput(RIGHT); // models
      component.handleInput(DOWN);
      expect(saved().presets).toEqual({
        balanced: { favoriteModels: { "read-collect": { model: "provider/model", thinking: "high" } } },
      });
      const rendered = component.render(220).join("\n");
      expect(rendered).toContain("Presets: auto · default balanced");
      expect(rendered).toContain("› balanced ●");
    });
    expect(saved().favoriteModels).toEqual({ "read-review": { model: "provider/model", thinking: "high" } });
  });

  it("shows inherited tiers, overrides them in the preset, and reverts with delete", async () => {
    writeSettings({
      favoriteModels: { "read-collect": { model: "provider/model", thinking: "high" } },
      presets: {
        economy: { favoriteModels: { "read-review": { model: "provider/other", thinking: "low" } } },
        quality: { extends: "economy", favoriteModels: {} },
      },
    });
    await openPicker(component => {
      component.handleInput(LEFT);
      for (let index = 0; index < 3; index++) component.handleInput(DOWN); // quality
      component.handleInput(RIGHT); // slots
      let rendered = component.render(220).join("\n");
      expect(rendered).toContain("Editing preset quality (extends economy)");
      expect(rendered).toContain("read-collect  ↳ provider/model · high");
      expect(rendered).toContain("read-review  ↳ provider/other · low");
      expect(rendered).toContain("Selected read-collect: provider/model · high (inherited)");

      component.handleInput(RIGHT); // models
      component.handleInput(RIGHT); // thinking
      component.handleInput(UP); // high -> medium creates an override from the inherited model
      expect(saved().presets.quality.favoriteModels).toEqual({
        "read-collect": { model: "provider/model", thinking: "medium" },
      });
      rendered = component.render(220).join("\n");
      expect(rendered).toContain("read-collect  provider/model · medium");

      component.handleInput("\x1b[3~");
      expect(saved().presets.quality).toEqual({ extends: "economy", favoriteModels: {} });
      expect(component.render(220).join("\n")).toContain("read-collect  ↳ provider/model · high");
    });
    expect(saved().favoriteModels).toEqual({ "read-collect": { model: "provider/model", thinking: "high" } });
    expect(saved().presets.economy.favoriteModels).toEqual({ "read-review": { model: "provider/other", thinking: "low" } });
  });

  it("does not create an override when thinking is already at the end of an inherited tier", async () => {
    writeSettings({
      favoriteModels: { "read-collect": { model: "provider/model", thinking: "high" } },
      presets: { economy: { favoriteModels: {} } },
    });
    await openPicker(component => {
      component.handleInput(LEFT);
      component.handleInput(DOWN); // economy
      component.handleInput(RIGHT);
      component.handleInput(RIGHT);
      component.handleInput(RIGHT); // thinking
      component.handleInput(DOWN); // high is the last supported level
      expect(saved().presets.economy.favoriteModels).toEqual({});
    });
  });

  it("keeps a base harness tier locked inside presets", async () => {
    writeSettings({
      favoriteModels: { "read-collect": { harness: "opus" } },
      presets: { economy: { favoriteModels: {} } },
    });
    await openPicker(component => {
      component.handleInput(LEFT);
      component.handleInput(DOWN); // economy
      component.handleInput(RIGHT);
      component.handleInput(RIGHT); // models
      component.handleInput(DOWN);
      const rendered = component.render(220).join("\n");
      expect(rendered).toContain("read-collect is bound to an external harness in the base favorites");
      expect(rendered).toContain("read-collect  (base) harness opus");
      expect(saved().presets.economy.favoriteModels).toEqual({});
    });
  });

  it("returns to base favorites and still edits them after visiting a preset", async () => {
    writeSettings({ presets: { economy: { favoriteModels: {} } } });
    await openPicker(component => {
      component.handleInput(LEFT);
      component.handleInput(DOWN);
      component.handleInput(UP); // back to base
      component.handleInput(RIGHT);
      component.handleInput(RIGHT);
      component.handleInput(DOWN);
      expect(component.render(220).join("\n")).toContain("Editing base favorites (inherited by every preset).");
    });
    expect(saved().favoriteModels).toEqual({ "read-collect": { model: "provider/model", thinking: "high" } });
    expect(saved().presets.economy.favoriteModels).toEqual({});
  });

  it("sets, clears, and lists preset tiers from the text command", async () => {
    const { commands, ctx } = setupCommand();
    const command = commands.get("agents-favorite-models");

    await command.handler("set read-collect provider/model high --preset quality", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Set read-collect in preset quality to provider/model · high.", "info");
    expect(saved().presets.quality.favoriteModels).toEqual({ "read-collect": { model: "provider/model", thinking: "high" } });
    expect(saved().favoriteModels ?? {}).toEqual({});

    await command.handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(
      expect.stringContaining("- quality: read-collect provider/model · high"),
      "info",
    );

    await command.handler("clear --preset=quality read-collect", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Cleared read-collect in preset quality.", "info");
    expect(saved().presets.quality.favoriteModels).toEqual({});

    await command.handler("set read-collect provider/model high --preset fast", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Unknown preset "fast"'), "warning");
  });
});
