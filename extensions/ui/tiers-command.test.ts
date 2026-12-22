import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerTiersCommand } from "./tiers-command.js";

let directory: string;
const saved = () => JSON.parse(fs.readFileSync(path.join(directory, "settings.json"), "utf8"));
const theme = { fg: (_name: string, text: string) => text, bg: (_name: string, text: string) => text, bold: (text: string) => text };
const KEYS = { left: "\x1b[D", right: "\x1b[C", up: "\x1b[A", down: "\x1b[B", tab: "\t", escape: "\x1b" };

function setup(mode = "text") {
  let command: any, screen: any;
  registerTiersCommand({ registerCommand: (_name: string, value: any) => { command = value; } });
  const ctx = {
    mode,
    modelRegistry: { getAvailable: async () => [{ provider: "openai-codex", id: "gpt-6-luna", reasoning: true }, { provider: "openai-codex", id: "gpt-6.2-sol", reasoning: true }] },
    ui: {
      notify: vi.fn(),
      custom: (factory: any) => new Promise<void>(resolve => { screen = factory({ requestRender() {}, terminal: { rows: 44, columns: 120 } }, theme, {}, resolve); }),
    },
  };
  const run = async (args: string) => { await command.handler(args, ctx); return ctx.ui.notify.mock.calls.at(-1) as [string, string]; };
  const open = async () => { const closed = command.handler("", ctx); await vi.waitFor(() => expect(screen).toBeDefined()); return { closed, press: (...keys: string[]) => keys.forEach(key => screen.handleInput(key)), text: () => screen.render(120).join("\n") as string }; };
  return { run, open };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "pet-tiers-"));
  vi.stubEnv("PI_EXTENDED_TEAMS_DIR", directory);
  fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify({ keep: true, externalHarnesses: { haiku: { kind: "claude", args: ["--model", "claude-haiku-5-5"] } } }));
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(directory, { recursive: true, force: true }); });

describe("/agents-tiers", () => {
  it("adds, reorders and removes the models of a tier", async () => {
    const { run } = setup();
    expect(await run("add fast openai-codex/gpt-6-luna low")).toEqual([expect.stringContaining("Added to fast: luna"), "info"]);
    await run("add fast harness:haiku");
    expect(saved()).toMatchObject({ keep: true, tiers: { fast: [{ name: "luna", model: "openai-codex/gpt-6-luna", thinking: "low" }, { name: "haiku", harness: "haiku" }] } });
    expect((await run("first fast haiku"))[0]).toBe("fast now starts with haiku.");
    expect(saved().tiers.fast.map((model: any) => model.name)).toEqual(["haiku", "luna"]);
    await run("remove fast haiku");
    expect(saved().tiers.fast.map((model: any) => model.name)).toEqual(["luna"]);
    const [text] = await run("");
    expect(text).toContain("luna  openai-codex/gpt-6-luna · low · OpenAI");
  });

  it.each([
    ["add fast openai/unknown low", "openai/unknown is not available here"],
    ["add fast openai-codex/gpt-6-luna enormous", "must be one of"],
    ["add huge openai-codex/gpt-6-luna low", "Usage:"],
    ["remove fast luna", 'fast has no model "luna"'],
    ["whatever", "Usage:"],
  ])("explains why it cannot %s", async (args, message) => {
    expect(await setup().run(args)).toEqual([expect.stringContaining(message), "warning"]);
    expect(saved()).not.toHaveProperty("tiers");
  });

  it("shows what the main agent is told", async () => {
    const { run } = setup();
    await run("add mid openai-codex/gpt-6.2-sol medium");
    const [text] = await run("status");
    expect(text).toContain("- mid: sol");
    expect(text).toContain("Saved choices: 0");
  });

  it("changes tiers from the picker", async () => {
    const { open } = setup("tui");
    const { closed, press, text } = await open();
    expect(text()).toContain("Agent tiers");
    // Down to mid, across to the models, then the last one: sol.
    press(KEYS.down, KEYS.right, KEYS.down, KEYS.down, " ");
    expect(saved().tiers.mid).toEqual([{ name: "sol", model: "openai-codex/gpt-6.2-sol", thinking: "medium" }]);
    press(KEYS.right, KEYS.down);
    expect(saved().tiers.mid[0].thinking).toBe("high");
    press(..."haiku", " ");
    expect(saved().tiers.mid.map((model: any) => model.name)).toEqual(["sol", "haiku"]);
    press(KEYS.tab);
    expect(saved().tiers.mid.map((model: any) => model.name)).toEqual(["haiku", "sol"]);
    expect(text()).toContain('models matching "haiku"');
    press(" ");
    expect(saved().tiers.mid.map((model: any) => model.name)).toEqual(["sol"]);
    // Coming back to a tier, its own models are at the top.
    press(..."\x7f\x7f\x7f\x7f\x7f".split(""), KEYS.left, KEYS.left, KEYS.up, KEYS.down);
    expect(text()).toMatch(/models +│ effort[^\n]*\n[^\n]*1 openai-codex\/gpt-6\.2-sol/);
    press(KEYS.escape);
    await closed;
  });
});
