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
    mode: "rpc",
    modelRegistry: {
      getAvailable: vi.fn(async (): Promise<any[]> => [{ provider: "provider", id: "model", reasoning: true }]),
    },
    ui: { notify: vi.fn() } as any,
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


  it("adds and removes exact approved pairs while preserving distinct efforts", async () => {
    const { commands, ctx } = setupCommand();
    const command = commands.get("agents-favorite-models");

    await command.handler("allowed add provider/model high", ctx);
    await command.handler("allowed add provider/model medium", ctx);
    await command.handler("allowed add provider/model high", ctx);

    let raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.allowedModelChoices).toEqual([
      { model: "provider/model", thinking: "high" },
      { model: "provider/model", thinking: "medium" },
    ]);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("provider/model · high is already approved.", "info");

    ctx.modelRegistry.getAvailable.mockResolvedValue([]);

    await command.handler("allowed remove provider/model high", ctx);
    raw = JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8"));
    expect(raw.allowedModelChoices).toEqual([{ model: "provider/model", thinking: "medium" }]);
  });

  it("clears approved pairs only after confirmation", async () => {
    const { commands, ctx } = setupCommand();
    const command = commands.get("agents-favorite-models");
    ctx.ui.confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await command.handler("allowed add provider/model high", ctx);

    await command.handler("allowed clear", ctx);
    expect(JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8")).allowedModelChoices).toEqual([{ model: "provider/model", thinking: "high" }]);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Kept approved model/effort pairs.", "info");

    await command.handler("allowed clear", ctx);
    expect(JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8")).allowedModelChoices).toEqual([]);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Cleared all approved model/effort pairs.", "info");
  });

  it("rejects unavailable models and unsupported approved efforts without writing", async () => {
    const { commands, ctx } = setupCommand();
    const command = commands.get("agents-favorite-models");

    await command.handler("allowed add other/model high", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith('Model "other/model" is not available in this Pi session.', "warning");

    await command.handler("allowed add provider/model max", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Thinking level "max" is not available for provider/model'), "warning");
    expect(fs.existsSync(globalSettingsPath(homeDir))).toBe(false);
  });


  it("allows only off effort for a non-reasoning model", async () => {
    const { commands, ctx } = setupCommand();
    ctx.modelRegistry.getAvailable.mockResolvedValue([{ provider: "provider", id: "plain", reasoning: false }]);
    const command = commands.get("agents-favorite-models");

    await command.handler("allowed add provider/plain off", ctx);
    expect(JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8")).allowedModelChoices).toEqual([
      { model: "provider/plain", thinking: "off" },
    ]);

    await command.handler("allowed add provider/plain low", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining('Thinking level "low" is not available'), "warning");
  });


  it("shows approved pairs without opening the picker outside TUI mode", async () => {
    const { commands, ctx } = setupCommand();
    ctx.mode = "rpc";
    ctx.ui.select = vi.fn();

    await commands.get("agents-favorite-models").handler("allowed", ctx);

    expect(ctx.ui.select).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Approved model/effort pairs:\n(none)", "info");
  });

  it("filters scoped models by substring and toggles only supported efforts", async () => {
    const { commands, ctx } = setupCommand();
    ctx.modelRegistry.getAvailable.mockResolvedValue([
      { provider: "other", id: "alpha", reasoning: true },
      { provider: "provider", id: "model", reasoning: true },
    ]);
    const command = commands.get("agents-favorite-models");
    await command.handler("allowed add provider/model high", ctx);
    let rendered = "";
    let noMatch = "";
    ctx.ui.custom = vi.fn(async (factory: any) => new Promise((resolve) => {
      const component = factory({ requestRender: vi.fn() }, testTheme(), {}, resolve);
      for (const key of "delx") component.handleInput(key);
      noMatch = component.render(120).join("\n");
      component.handleInput("\x7f");
      rendered = component.render(120).join("\n");
      component.handleInput("\r");
    }));
    ctx.ui.select = vi.fn(async (_prompt: string, options: string[]) => {
      expect(options).not.toContain("max");
      return "high";
    });
    ctx.ui.confirm = vi.fn().mockResolvedValue(false);
    ctx.mode = "tui";

    await command.handler("allowed", ctx);

    expect(rendered).toContain("Approved model/effort pairs:\nprovider/model · high");
    expect(noMatch).toContain("No scoped models match the filter.");
    expect(rendered).toContain("Filter: del");
    expect(rendered).not.toContain("other/alpha");
    expect(rendered).toContain("→ provider/model");
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Removed provider/model · high.", "info");
    expect(JSON.parse(fs.readFileSync(globalSettingsPath(homeDir), "utf-8")).allowedModelChoices).toEqual([]);
  });
});
