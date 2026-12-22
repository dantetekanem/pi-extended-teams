import fs from "node:fs";
import { Box, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@mariozechner/pi-tui";
import { globalSettingsPath, loadSettings, setGlobalTier, THINKING_LEVEL_NAMES, type ThinkingLevelName } from "../../src/utils/settings";
import { harnessId, isTier, readTiers, TIERS, type Tier, type TierModel } from "../../src/choice/tiers";
import { clampThinkingLevel, getSupportedThinkingLevels } from "../../src/utils/thinking-levels";
import { createChoiceRuntime } from "../choice/choice-runtime";
import { getAvailableModels, type AvailableRegisteredModel } from "../internal/model-selection";

/** Something a tier can run on: a model Pi is signed in to, or a program of the user's such as Claude Code. */
interface Runnable { key: string; label: string; registered?: AvailableRegisteredModel; harness?: string }
const EFFORT_BY_TIER: Record<Tier, ThinkingLevelName> = { fast: "high", mid: "medium", high: "high", max: "max" };
const SUBSCRIPTION_NAMES: Record<string, string> = { openai: "OpenAI", claude: "Claude", gemini: "Gemini", "antigravity-other": "Antigravity" };

const USAGE = [
  "Usage:",
  "  /agents-tiers                                          choose the models of each tier",
  "  /agents-tiers status                                   what the main agent is told, and what you alone see",
  "  /agents-tiers add <tier> <provider/model> <effort>     add a Pi model",
  "  /agents-tiers add <tier> harness:<profile>             add an external program's profile",
  "  /agents-tiers first <tier> <name>                      use it when the main agent names none",
  "  /agents-tiers remove <tier> <name>",
  `Tiers: ${TIERS.join(", ")}. Effort: ${THINKING_LEVEL_NAMES.join(", ")}.`,
].join("\n");

const qualified = (model: AvailableRegisteredModel) => `${model.provider}/${model.model}`;
const payer = (model: TierModel) => (model.subscription ? SUBSCRIPTION_NAMES[model.subscription] ?? model.subscription : "API key");
const describe = (model: TierModel) => `${model.name}  ${model.id}${model.thinking ? ` · ${model.thinking}` : ""} · ${payer(model)}`;

function harnessProfiles(): Record<string, unknown> {
  try {
    const raw = JSON.parse(fs.readFileSync(globalSettingsPath(), "utf8")) as { externalHarnesses?: unknown };
    return typeof raw.externalHarnesses === "object" && raw.externalHarnesses !== null ? raw.externalHarnesses as Record<string, unknown> : {};
  } catch { return {}; }
}

async function runnables(ctx: any): Promise<Runnable[]> {
  const programs = Object.entries(harnessProfiles()).flatMap(([harness, profile]) => {
    const { kind, args } = (profile ?? {}) as { kind?: unknown; args?: unknown };
    if (typeof kind !== "string") return [];
    return [{ key: `harness:${harness}`, harness, label: `${harnessId(kind, Array.isArray(args) ? args.map(String) : [])} (${harness})` }];
  });
  const registered = (await getAvailableModels(ctx)).map(model => ({ key: qualified(model), label: qualified(model), registered: model }));
  return [...programs, ...registered.sort((a, b) => a.key.localeCompare(b.key))];
}

const keyOf = (model: TierModel) => (model.harness ? `harness:${model.harness}` : model.model ?? "");
/** Through the same reader the spawn uses, so a name shown here is the name the main agent can use. */
const withAdded = (tier: Tier, models: TierModel[], entry: { model?: string; thinking?: string; harness?: string }): TierModel[] =>
  readTiers({ [tier]: [...models, entry] }, {}, harnessProfiles())[tier];

function overview(): string {
  const { tiers } = loadSettings();
  return ["Models by tier. The first is used when the main agent names none.", ...TIERS.flatMap(tier => [`${tier}:`, ...(tiers[tier].length ? tiers[tier].map(model => `  ${describe(model)}`) : ["  (none: uses the model of the chat that starts the agent)"])]), "", USAGE, "", `Saved in: ${globalSettingsPath()}`].join("\n");
}

const pad = (value: string, width: number) => { const cut = truncateToWidth(value, width, "…", true); return `${cut}${" ".repeat(Math.max(0, width - visibleWidth(cut)))}`; };

async function showPicker(ctx: any): Promise<void> {
  const options = await runnables(ctx);
  const report = createChoiceRuntime();
  let status = report.report();
  const tiers = structuredClone(loadSettings().tiers);
  return ctx.ui.custom((tui: any, theme: any, _keys: any, done: () => void) => {
    let column = 0, tierIndex = 0, cursor = 0, filter = "", notice = "";
    void report.refresh().then(() => { status = report.report(); tui.requestRender(); });
    const tier = () => TIERS[tierIndex];
    // The tier's own models come first. The order is set on arriving, so adding one does not move the list under the cursor.
    let ordered = options;
    const arrive = () => {
      const place = new Map(tiers[tier()].map((model, index) => [keyOf(model), index]));
      ordered = [...options].sort((a, b) => (place.get(a.key) ?? options.length) - (place.get(b.key) ?? options.length));
    };
    arrive();
    const shown = () => ordered.filter(option => option.label.toLowerCase().includes(filter.toLowerCase()));
    const current = () => shown()[cursor];
    const chosen = () => tiers[tier()].find(model => keyOf(model) === current()?.key);
    const save = (models: TierModel[]) => {
      try { setGlobalTier(tier(), models); tiers[tier()] = models; notice = ""; status = report.report(); }
      catch (error) { notice = `Could not save: ${error instanceof Error ? error.message : String(error)}`; }
    };
    const toggle = () => {
      const option = current(), have = chosen(), models = tiers[tier()];
      if (!option) return;
      if (have) return save(models.filter(model => model !== have));
      save(withAdded(tier(), models, option.harness ? { harness: option.harness } : { model: option.key, thinking: clampThinkingLevel(option.registered!, EFFORT_BY_TIER[tier()]) }));
    };
    const effort = (step: number) => {
      const have = chosen(), registered = current()?.registered;
      if (!have) { notice = "Add the model with space first."; return; }
      if (!registered) { notice = "This program's profile sets its effort."; return; }
      const levels = getSupportedThinkingLevels(registered), at = levels.indexOf(have.thinking as ThinkingLevelName);
      const thinking = levels[Math.max(0, Math.min(levels.length - 1, at + step))];
      if (thinking) save(tiers[tier()].map(model => (model === have ? { ...model, thinking } : model)));
    };
    const move = (step: number) => {
      if (column === 0) { tierIndex = Math.max(0, Math.min(TIERS.length - 1, tierIndex + step)); cursor = 0; notice = ""; arrive(); }
      else if (column === 1) cursor = Math.max(0, Math.min(shown().length - 1, cursor + step));
      else effort(step);
    };
    const render = (width: number): string[] => {
      const margin = Math.min(6, Math.floor(width * .06)), inner = Math.max(40, width - margin * 2);
      const widths = [Math.max(20, Math.floor(inner * .3)), 0, 12]; widths[1] = Math.max(20, inner - widths[0] - widths[2] - 6);
      const rows = Math.max(6, Math.min(16, (tui.terminal?.rows ?? 24) - 18)), list = shown(), top = Math.max(0, Math.min(cursor - Math.floor(rows / 2), list.length - rows));
      const title = (label: string, index: number) => (index === column ? theme.fg("accent", theme.bold(label)) : theme.fg("muted", label));
      const left = [title("tier", 0), ...TIERS.flatMap((name, index) => [`${index === tierIndex ? "›" : " "} ${name}`, theme.fg("dim", `    ${tiers[name].map(model => model.name).join(", ") || "same as this chat"}`)])];
      const middle = [title(filter ? `models matching "${filter}"` : "models", 1), ...(list.length ? list.slice(top, top + rows).map((option, index) => {
        const place = tiers[tier()].findIndex(model => keyOf(model) === option.key);
        const text = `${index + top === cursor ? "›" : " "} ${place < 0 ? "·" : place + 1} ${option.label}`;
        return place < 0 ? text : theme.fg("success", text);
      }) : ["  No model matches."])];
      const have = chosen(), registered = current()?.registered;
      const right = [title("effort", 2), ...(have && registered ? getSupportedThinkingLevels(registered).map(level => `${level === have.thinking ? "›" : " "} ${level}`) : [have ? "  its own" : "  -"])];
      const cells = [left, middle, right];
      const lines = [
        theme.fg("accent", theme.bold("Agent tiers")),
        theme.fg("dim", "←/→ column · ↑/↓ move · space add or remove · tab make first · type to filter · esc done. Saved as you go."), "",
        ...Array.from({ length: Math.max(...cells.map(cell => cell.length)) }, (_, row) => cells.map((cell, index) => pad(cell[row] ?? "", widths[index])).join(" │ ")), "",
        ...(notice ? [theme.fg("warning", notice), ""] : []),
        ...status.split("\n").map(line => theme.fg("dim", line)),
      ].flatMap(line => wrapTextWithAnsi(line, inner));
      const height = Math.max(1, tui.terminal?.rows ?? 24);
      return Array.from({ length: height }, (_, index) => `${" ".repeat(margin)}${lines[index - 1] ?? ""}`);
    };
    const handleInput = (data: string) => {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.enter)) return done();
      if (matchesKey(data, Key.left)) column = Math.max(0, column - 1);
      else if (matchesKey(data, Key.right)) column = Math.min(2, column + 1);
      else if (matchesKey(data, Key.up)) move(-1);
      else if (matchesKey(data, Key.down)) move(1);
      else if (matchesKey(data, Key.tab)) { const have = chosen(); if (have) save([have, ...tiers[tier()].filter(model => model !== have)]); }
      else if (data === " ") { column = 1; toggle(); }
      else if (matchesKey(data, Key.backspace)) { filter = filter.slice(0, -1); cursor = 0; }
      else if (data.length === 1 && data.charCodeAt(0) > 32) { filter += data; cursor = 0; column = 1; }
      tui.requestRender();
    };
    const box = new Box(0, 0, (text: string) => text.split("\x1b[0m").map(part => theme.bg("toolPendingBg", part)).join("\x1b[0m"));
    box.addChild({ render, invalidate() {} });
    return { render: (width: number) => box.render(width), invalidate: () => box.invalidate(), handleInput };
  }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center", margin: 0 } });
}

async function change(action: string, args: string[], ctx: any): Promise<string> {
  const [tier, what, effort] = args;
  if (!isTier(tier) || !what) throw new Error(USAGE);
  const models = loadSettings().tiers[tier];
  if (action === "add") {
    const option = (await runnables(ctx)).find(({ key }) => key === what);
    if (!option) throw new Error(`${what} is not available here. Use a model Pi is signed in to, or harness:<profile> from externalHarnesses.`);
    const levels = option.registered ? getSupportedThinkingLevels(option.registered) : [];
    if (option.registered && !levels.includes(effort as ThinkingLevelName)) throw new Error(`Effort for ${what} must be one of: ${levels.join(", ")}.`);
    const next = withAdded(tier, models, option.harness ? { harness: option.harness } : { model: what, thinking: effort });
    if (next.length === models.length) throw new Error(`${tier} already has ${what}.`);
    setGlobalTier(tier, next);
    return `Added to ${tier}: ${describe(next.at(-1)!)}`;
  }
  const have = models.find(model => model.name === what.toLowerCase());
  if (!have) throw new Error(`${tier} has no model "${what}". It has: ${models.map(model => model.name).join(", ") || "none"}.`);
  const rest = models.filter(model => model !== have);
  setGlobalTier(tier, action === "first" ? [have, ...rest] : rest);
  return action === "first" ? `${tier} now starts with ${have.name}.` : `Removed ${have.name} from ${tier}.`;
}

export async function openTiers(ctx: any): Promise<void> {
  if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") return showPicker(ctx);
  ctx.ui.notify(overview(), "info");
}

export function registerTiersCommand(pi: any): void {
  pi.registerCommand("agents-tiers", {
    description: "Choose the models of each agent tier, and see what is left of each subscription.",
    handler: async (args: string, ctx: any) => {
      const [action, ...rest] = args.trim().split(/\s+/).filter(Boolean);
      try {
        if (!action) return await openTiers(ctx);
        if (action === "status") {
          const choices = createChoiceRuntime();
          await choices.refresh();
          return ctx.ui.notify(choices.report(), "info");
        }
        if (!["add", "remove", "first"].includes(action)) throw new Error(USAGE);
        ctx.ui.notify(await change(action, rest, ctx), "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      }
    },
  });
}
