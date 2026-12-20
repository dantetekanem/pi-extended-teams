import { Box, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@mariozechner/pi-tui";
import {
  clearGlobalFavoriteModels,
  FAVORITE_MODEL_SLOTS,
  globalSettingsPath,
  hasConfiguredPresets,
  isPresetName,
  loadSettings,
  normalizeFavoriteModelSlot,
  PRESET_NAMES,
  replaceGlobalFavoriteModels,
  resolvePreset,
  resolvePresetFavoriteModels,
  setGlobalFavoriteModel,
  THINKING_LEVEL_NAMES,
  type CanonicalFavoriteModelSlot,
  type FavoriteModelConfig,
  type PiExtendedTeamsSettings,
  type PresetName,
  type ThinkingLevelName,
} from "../../src/utils/settings";
import { normalizeQualifiedModel } from "../../src/utils/model-resolution";
import { resolveExternalHarness } from "../../src/utils/external-harness-config";
import { clampThinkingLevel, getSupportedThinkingLevels } from "../../src/utils/thinking-levels";
import { getAvailableModels, type AvailableRegisteredModel } from "../internal/model-selection";
import { describePresetMode, registerPresetCommand } from "./preset-command";

interface AvailableModelOption extends AvailableRegisteredModel {
  qualified: string;
}

type FavoriteModelsDraft = Partial<Record<CanonicalFavoriteModelSlot, FavoriteModelConfig>>;
type PickerColumn = "presets" | "slots" | "models" | "thinking";
/** `base` edits the top-level favorites that every preset inherits. */
type PickerScope = "base" | PresetName;

const DEFAULT_THINKING_BY_SLOT: Record<CanonicalFavoriteModelSlot, ThinkingLevelName> = {
  "read-collect": "high",
  "read-review": "xhigh",
  "read-analyze": "medium",
  "read-critical": "xhigh",
  "write-patch": "max",
  "write-feature": "medium",
  "write-system": "high",
  "write-critical": "max",
};

const COLUMNS: PickerColumn[] = ["presets", "slots", "models", "thinking"];
const SLOTS_COLUMN_INDEX = COLUMNS.indexOf("slots");
const SCOPES: PickerScope[] = ["base", ...PRESET_NAMES];

function formatExternalHarness(name: string, modelSlot: CanonicalFavoriteModelSlot): string {
  try {
    const profile = resolveExternalHarness(name, { modelSlot });
    return `${profile.kind} · ${profile.args.join(" ") || "CLI defaults"} (${name})`;
  } catch (error) {
    return `harness ${name} !unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function formatSlot(slot: CanonicalFavoriteModelSlot, config?: FavoriteModelConfig): string {
  if (config?.harness !== undefined) return `- ${slot}: ${formatExternalHarness(config.harness, slot)}`;
  if (!config?.model || !config.thinking) return `- ${slot}: (empty)`;
  return `- ${slot}: ${config.model} · ${config.thinking}`;
}

function usage(): string {
  return [
    "Usage:",
    "  /agents-favorite-models",
    "  /agents-favorite-models set <slot> <provider/model> <thinking> [--preset <preset>]",
    "  /agents-favorite-models clear <slot> [--preset <preset>]",
    "  /agents-favorite-models clear [--preset <preset>]",
    "",
    `Slots: ${FAVORITE_MODEL_SLOTS.join(", ")}`,
    `Thinking: ${THINKING_LEVEL_NAMES.join(", ")}`,
    `Presets: ${PRESET_NAMES.join(", ")} (omit --preset to edit the base favorites; see /agents-preset)`,
  ].join("\n");
}

function formatPresetSummary(settings: PiExtendedTeamsSettings): string[] {
  if (!hasConfiguredPresets(settings)) return [];
  const lines = ["", `Presets (${describePresetMode(settings)}):`];
  for (const preset of PRESET_NAMES) {
    const config = settings.presets?.[preset];
    if (!config) continue;
    const own = config.favoriteModels ?? {};
    const slots = FAVORITE_MODEL_SLOTS.filter((slot) => own[slot]?.model && own[slot]?.thinking);
    const extendsLabel = config.extends ? ` (extends ${config.extends})` : "";
    lines.push(`- ${preset}${extendsLabel}: ${slots.length === 0 ? "no own tiers" : slots.map((slot) => `${slot} ${own[slot]!.model} · ${own[slot]!.thinking}`).join("; ")}`);
  }
  return lines;
}

function formatCurrentSettings(homeDir?: string): string {
  const settings = loadSettings({ homeDir });
  return [
    "Agent favorite models:",
    ...FAVORITE_MODEL_SLOTS.map((slot) => formatSlot(slot, settings.favoriteModels[slot])),
    ...formatPresetSummary(settings),
    "",
    usage(),
    "",
    `Saved in: ${globalSettingsPath(homeDir)}`,
  ].join("\n");
}

/** Remove one `--preset <name>` / `--preset=<name>` flag from the argument list. */
function extractPresetFlag(parts: string[]): { parts: string[]; preset?: PresetName } {
  const rest: string[] = [];
  let preset: PresetName | undefined;
  let seen = false;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    let value: string | undefined;
    if (part === "--preset") {
      value = parts[index + 1];
      index += 1;
    } else if (part.startsWith("--preset=")) {
      value = part.slice("--preset=".length);
    } else {
      rest.push(part);
      continue;
    }
    if (seen) throw new Error("Pass --preset only once.");
    seen = true;
    const normalized = value?.toLowerCase();
    if (!isPresetName(normalized)) {
      throw new Error(`Unknown preset "${value ?? ""}". Use one of: ${PRESET_NAMES.join(", ")}.`);
    }
    preset = normalized;
  }
  return { parts: rest, preset };
}

function normalizeSlot(raw: string | undefined): CanonicalFavoriteModelSlot {
  const slot = normalizeFavoriteModelSlot(raw);
  if (!slot) {
    throw new Error(`Unknown slot "${raw ?? ""}". Use one of: ${FAVORITE_MODEL_SLOTS.join(", ")}.`);
  }
  return slot;
}

function normalizeThinking(raw: string | undefined): ThinkingLevelName {
  if (!raw || !(THINKING_LEVEL_NAMES as readonly string[]).includes(raw)) {
    throw new Error(`Invalid thinking level "${raw ?? ""}". Use one of: ${THINKING_LEVEL_NAMES.join(", ")}.`);
  }
  return raw as ThinkingLevelName;
}

function normalizeModel(raw: string | undefined): string {
  const normalized = raw ? normalizeQualifiedModel(raw) : null;
  if (!normalized) {
    throw new Error("Model must be a fully qualified provider/model string.");
  }
  return normalized;
}

function formatQualifiedModel(model: { provider: string; model: string }): string {
  return `${model.provider}/${model.model}`;
}

function sortAvailableModels(models: AvailableRegisteredModel[]): AvailableModelOption[] {
  return models
    .map((model) => ({ ...model, qualified: formatQualifiedModel(model) }))
    .sort((a, b) => a.qualified.localeCompare(b.qualified));
}

function cloneFavoriteModels(input: FavoriteModelsDraft): FavoriteModelsDraft {
  const draft: FavoriteModelsDraft = {};
  for (const slot of FAVORITE_MODEL_SLOTS) {
    const config = input[slot];
    if (!config || (config.harness === undefined && (!config.model || !config.thinking))) continue;
    draft[slot] = { ...config };
  }
  return draft;
}

function padToWidth(value: string, width: number): string {
  const truncated = truncateToWidth(value, width, "…", true);
  return `${truncated}${" ".repeat(Math.max(0, width - visibleWidth(truncated)))}`;
}

function styledTitle(theme: any, label: string, active: boolean): string {
  const title = active ? `▶ ${label}` : `  ${label}`;
  return active ? theme.inverse(theme.fg("accent", theme.bold(title))) : theme.fg("muted", title);
}

function defaultTheme(theme: any) {
  return {
    accent: (value: string) => theme.fg("accent", value),
    dim: (value: string) => theme.fg("dim", value),
    warning: (value: string) => theme.fg("warning", value),
    success: (value: string) => theme.fg("success", value),
    bold: (value: string) => theme.bold(value),
  };
}

async function loadScopedModels(ctx: any): Promise<AvailableModelOption[]> {
  return sortAvailableModels(await getAvailableModels(ctx));
}

function ownFavoriteModels(settings: PiExtendedTeamsSettings, scope: PickerScope): FavoriteModelsDraft {
  return cloneFavoriteModels(scope === "base" ? settings.favoriteModels : settings.presets?.[scope]?.favoriteModels ?? {});
}

/** Tiers a preset receives from its extends chain and the base favorites, ignoring its own overrides. */
function inheritedFavoriteModels(
  settings: PiExtendedTeamsSettings,
  scope: PickerScope,
): { models: FavoriteModelsDraft; error?: string } {
  if (scope === "base") return { models: {} };
  const presets = {
    ...(settings.presets ?? {}),
    [scope]: { ...(settings.presets?.[scope] ?? {}), favoriteModels: {} },
  };
  try {
    return { models: cloneFavoriteModels(resolvePresetFavoriteModels({ ...settings, presets }, scope)) };
  } catch (error) {
    return {
      models: cloneFavoriteModels(settings.favoriteModels),
      error: `Could not resolve what ${scope} inherits: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function activePreset(settings: PiExtendedTeamsSettings): PresetName | undefined {
  if (!hasConfiguredPresets(settings)) return undefined;
  try {
    return resolvePreset(settings).preset;
  } catch {
    return undefined;
  }
}

async function showFavoriteModelsPicker(ctx: any): Promise<void> {
  const availableModels = await loadScopedModels(ctx);
  const availableSet = new Set(availableModels.map((model) => model.qualified));
  let settings = loadSettings();
  let scopeIndex = 0;
  let draft = ownFavoriteModels(settings, "base");
  let inherited = inheritedFavoriteModels(settings, "base");

  return ctx.ui.custom((tui: any, theme: any, _keybindings: any, done: () => void) => {
    const colors = defaultTheme(theme);
    let selectedSlotIndex = 0;
    let activeColumnIndex = SLOTS_COLUMN_INDEX;
    let modelFilter = "";
    let modelScroll = 0;
    let notice: string | undefined;

    const scope = () => SCOPES[scopeIndex];
    const presetScope = (): PresetName | undefined => {
      const current = scope();
      return current === "base" ? undefined : current;
    };
    const activeColumn = () => COLUMNS[activeColumnIndex];
    const selectedSlot = () => FAVORITE_MODEL_SLOTS[selectedSlotIndex];
    /** Presets never override a tier the base favorites bind to an external harness. */
    const baseHarnessLocked = (slot: CanonicalFavoriteModelSlot) =>
      presetScope() !== undefined && settings.favoriteModels[slot]?.harness !== undefined;
    const isInherited = (slot: CanonicalFavoriteModelSlot) =>
      presetScope() !== undefined && !baseHarnessLocked(slot) && !draft[slot] && inherited.models[slot] !== undefined;
    const effectiveConfig = (slot: CanonicalFavoriteModelSlot): FavoriteModelConfig | undefined =>
      baseHarnessLocked(slot) ? settings.favoriteModels[slot] : draft[slot] ?? inherited.models[slot];
    const selectedConfig = () => effectiveConfig(selectedSlot());
    const selectedModel = () => availableModels.find((model) => model.qualified === selectedConfig()?.model);
    const selectedThinkingLevels = () => {
      const model = selectedModel();
      return model ? getSupportedThinkingLevels(model) : [];
    };
    const filteredModels = () => {
      const filter = modelFilter.trim().toLowerCase();
      if (!filter) return availableModels;
      return availableModels.filter((model) => model.qualified.toLowerCase().includes(filter));
    };
    const lockedNotice = (slot: CanonicalFavoriteModelSlot) =>
      `${slot} is bound to an external harness in the base favorites; presets cannot override it.`;

    const reloadSettings = () => {
      settings = loadSettings();
      inherited = inheritedFavoriteModels(settings, scope());
    };

    const selectScopeByDelta = (delta: number) => {
      const nextIndex = Math.max(0, Math.min(SCOPES.length - 1, scopeIndex + delta));
      if (nextIndex === scopeIndex) return;
      scopeIndex = nextIndex;
      reloadSettings();
      draft = ownFavoriteModels(settings, scope());
      modelScroll = 0;
      notice = undefined;
    };

    const ensureModelVisible = (modelRows: number) => {
      const models = filteredModels();
      const currentModel = selectedConfig()?.model;
      const selectedModelIndex = Math.max(0, models.findIndex((model) => model.qualified === currentModel));
      if (selectedModelIndex < modelScroll) modelScroll = selectedModelIndex;
      if (selectedModelIndex >= modelScroll + modelRows) modelScroll = selectedModelIndex - modelRows + 1;
      modelScroll = Math.max(0, Math.min(modelScroll, Math.max(0, models.length - modelRows)));
    };

    const setModelByDelta = (delta: number) => {
      const models = filteredModels();
      if (models.length === 0) return;
      const slot = selectedSlot();
      if (baseHarnessLocked(slot)) {
        notice = lockedNotice(slot);
        return;
      }
      const current = effectiveConfig(slot);
      const currentIndex = models.findIndex((model) => model.qualified === current?.model);
      const nextIndex = Math.max(0, Math.min(models.length - 1, (currentIndex >= 0 ? currentIndex : delta > 0 ? -1 : models.length) + delta));
      const model = models[nextIndex];
      const currentThinking = normalizeThinking(current?.thinking ?? DEFAULT_THINKING_BY_SLOT[slot]);
      draft[slot] = {
        model: model.qualified,
        thinking: clampThinkingLevel(model, currentThinking),
      };
      notice = undefined;
    };

    const setThinkingByDelta = (delta: number) => {
      const slot = selectedSlot();
      if (baseHarnessLocked(slot)) {
        notice = lockedNotice(slot);
        return;
      }
      const current = effectiveConfig(slot);
      if (current?.harness !== undefined) {
        notice = "Set effort in the external harness profile, not Pi thinking.";
        return;
      }
      if (!current?.model) {
        notice = `Pick a scoped model for ${slot} before choosing thinking.`;
        return;
      }
      const levels = selectedThinkingLevels();
      if (levels.length === 0) {
        notice = `The selected model for ${slot} is unavailable.`;
        return;
      }
      const currentThinking = current.thinking ?? DEFAULT_THINKING_BY_SLOT[slot];
      const currentIndex = Math.max(0, levels.findIndex((thinking) => thinking === currentThinking));
      const nextIndex = Math.max(0, Math.min(levels.length - 1, currentIndex + delta));
      // Hitting the end of the list must not turn an inherited tier into an identical override.
      if (!draft[slot] && levels[nextIndex] === current.thinking) return;
      draft[slot] = {
        model: current.model,
        thinking: levels[nextIndex],
      };
      notice = undefined;
    };

    const clearSelectedSlot = () => {
      delete draft[selectedSlot()];
      notice = undefined;
    };

    const clearAllSlots = () => {
      for (const slot of FAVORITE_MODEL_SLOTS) delete draft[slot];
      notice = undefined;
    };

    const moveColumn = (delta: number) => {
      activeColumnIndex = Math.max(0, Math.min(COLUMNS.length - 1, activeColumnIndex + delta));
    };

    const moveActiveSelection = (delta: number) => {
      if (activeColumn() === "presets") {
        selectScopeByDelta(delta);
        return;
      }
      if (activeColumn() === "slots") {
        selectedSlotIndex = Math.max(0, Math.min(FAVORITE_MODEL_SLOTS.length - 1, selectedSlotIndex + delta));
        return;
      }
      if (activeColumn() === "models") {
        setModelByDelta(delta);
        return;
      }
      setThinkingByDelta(delta);
    };

    const modelRowsForTerminal = () => Math.max(5, Math.min(14, (tui.terminal?.rows ?? 24) - 14));

    const buildPresetRows = (): string[] => {
      const active = activePreset(settings);
      return SCOPES.map((candidate, index) => {
        const pointer = index === scopeIndex ? "›" : " ";
        const marker = candidate !== "base" && candidate === active ? " ●" : "";
        return `${pointer} ${candidate}${marker}`;
      });
    };

    const buildSlotRows = (): string[] => {
      return FAVORITE_MODEL_SLOTS.map((slot, index) => {
        const config = effectiveConfig(slot);
        const selected = index === selectedSlotIndex;
        const pointer = selected ? "›" : " ";
        const inheritedMark = isInherited(slot) ? "↳ " : "";
        if (config?.harness !== undefined) {
          const baseMark = baseHarnessLocked(slot) ? "(base) " : "";
          return `${pointer} ${slot}  ${inheritedMark}${baseMark}${formatExternalHarness(config.harness, slot)}`;
        }
        const model = config?.model ?? "empty";
        const thinking = config?.thinking ?? "unset";
        const unavailable = config?.model && !availableSet.has(config.model) ? " !unavailable" : "";
        return `${pointer} ${slot}  ${inheritedMark}${model} · ${thinking}${unavailable}`;
      });
    };

    const buildModelRows = (rowCount: number): string[] => {
      const models = filteredModels();
      ensureModelVisible(rowCount);
      if (models.length === 0) return [modelFilter ? "No scoped models match the filter." : "No scoped models available."];

      const currentModel = selectedConfig()?.model;
      const window = models.slice(modelScroll, modelScroll + rowCount);
      const rows = window.map((model) => {
        const selected = model.qualified === currentModel;
        return `${selected ? "›" : " "} ${model.qualified}`;
      });
      if (modelScroll > 0) rows.unshift(`… ${modelScroll} more above`);
      const below = models.length - modelScroll - window.length;
      if (below > 0) rows.push(`… ${below} more below`);
      return rows;
    };

    const buildThinkingRows = (): string[] => {
      const config = selectedConfig();
      if (config?.harness !== undefined) return ["Harness-managed"];
      if (!config?.model) return ["  Pick a model first."];
      const levels = selectedThinkingLevels();
      if (levels.length === 0) return ["  Model unavailable."];
      return levels.map((thinking) => `${thinking === config.thinking ? "›" : " "} ${thinking}`);
    };

    const columnRows = (title: string, rows: string[], active: boolean): string[] => {
      return [styledTitle(theme, title, active), ...rows];
    };

    const presetHeaderLine = () => hasConfiguredPresets(settings)
      ? `Presets: ${describePresetMode(settings)} · ● active preset · /agents-preset switches auto or pins one`
      : "Presets: none configured · ← to the presets column and pick one to create it; base favorites apply to every spawn";

    const scopeFooterLine = () => {
      const preset = presetScope();
      if (!preset) {
        return hasConfiguredPresets(settings)
          ? "Editing base favorites (inherited by every preset)."
          : "Editing base favorites.";
      }
      const config = settings.presets?.[preset];
      const parent = config?.extends;
      const extendsLabel = parent ? ` (extends ${parent})` : "";
      const created = config ? "" : " · not defined yet; the first change creates it";
      return `Editing preset ${preset}${extendsLabel}${created} · ↳ inherited from ${parent ?? "base favorites"} · delete reverts a tier to inherited`;
    };

    const render = (width: number): string[] => {
      const margin = Math.floor(width * 0.1);
      const innerWidth = Math.max(1, width - margin * 2);
      const presetWidth = 14;
      const thinkingWidth = 16;
      const slotWidth = Math.max(28, Math.floor(innerWidth * 0.34));
      const modelWidth = Math.max(24, innerWidth - presetWidth - slotWidth - thinkingWidth - 9);
      const modelRowCount = modelRowsForTerminal();
      const presetRows = columnRows("presets", buildPresetRows(), activeColumn() === "presets");
      const slotRows = columnRows("slots", buildSlotRows(), activeColumn() === "slots");
      const modelRows = columnRows(
        "scoped models",
        buildModelRows(modelRowCount),
        activeColumn() === "models",
      );
      const thinkingRows = columnRows("thinking", buildThinkingRows(), activeColumn() === "thinking");
      const bodyRows = Math.max(presetRows.length, slotRows.length, modelRows.length, thinkingRows.length);
      const lines = [
        colors.accent(colors.bold("Agent favorite models")),
        colors.dim(`${availableModels.length} scoped model(s) available from this Pi session · saves to ${globalSettingsPath()}`),
        colors.dim("←/→: move columns · ↑/↓: change selection · type anywhere to filter model names"),
        colors.success("Changes auto-save · esc/enter: leave · delete: clear slot · ctrl+a: clear all"),
        colors.dim(presetHeaderLine()),
        colors.dim("Other harnesses: ask your model to read pi-extended-teams/docs/external-harnesses.md."),
        "",
      ];

      const columns = [presetRows, slotRows, modelRows, thinkingRows];
      const widths = [presetWidth, slotWidth, modelWidth, thinkingWidth];
      for (let index = 0; index < bodyRows; index += 1) {
        const cells = columns.map((rows, column) => {
          const cell = padToWidth(rows[index] ?? "", widths[column] - 2);
          return column === activeColumnIndex ? `${colors.accent("▌ ")}${cell}` : `  ${cell}`;
        });
        lines.push(cells.join(" │ "));
      }

      const slot = selectedSlot();
      const config = selectedConfig();
      lines.push("");
      lines.push(colors.dim(scopeFooterLine()));
      const selection = config?.harness !== undefined
        ? formatExternalHarness(config.harness, slot)
        : `${config?.model ?? "empty"} · ${config?.thinking ?? "unset"}`;
      lines.push(colors.dim(`Selected ${slot}: ${selection}${isInherited(slot) ? " (inherited)" : ""}`));
      if (baseHarnessLocked(slot)) {
        lines.push(colors.dim(lockedNotice(slot)));
      } else if (config?.harness !== undefined) {
        lines.push(colors.dim("Selecting a scoped model switches this tier back to Pi. Edit the external profile for CLI options."));
      }
      if (inherited.error) {
        lines.push(colors.warning(inherited.error));
      }
      if (notice) {
        lines.push(colors.warning(notice));
      }
      if (config?.model && !availableSet.has(config.model)) {
        lines.push(colors.warning("This saved model is not in the scoped model list for the current session."));
      }
      if (modelFilter) {
        lines.push(colors.dim(`Filter: ${modelFilter}  (backspace clears characters)`));
      }

      const content = lines.flatMap((line) => wrapTextWithAnsi(line, innerWidth));
      const height = Math.max(1, tui.terminal?.rows ?? 24);
      const top = Math.max(0, Math.floor((height - content.length) / 2));
      return Array.from({ length: height }, (_, index) => `${" ".repeat(margin)}${content[index - top] ?? ""}`);
    };

    const handleInput = (data: string) => {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.enter) || data === "\r" || data === "\n") {
        done();
        return;
      }
      const previous = cloneFavoriteModels(draft);
      const previousScope = scope();
      if (matchesKey(data, Key.right)) {
        moveColumn(1);
      } else if (matchesKey(data, Key.left)) {
        moveColumn(-1);
      } else if (matchesKey(data, Key.down)) {
        moveActiveSelection(1);
      } else if (matchesKey(data, Key.up)) {
        moveActiveSelection(-1);
      } else if (matchesKey(data, Key.delete)) {
        clearSelectedSlot();
      } else if (matchesKey(data, Key.ctrl("a"))) {
        clearAllSlots();
      } else if (matchesKey(data, Key.backspace)) {
        modelFilter = modelFilter.slice(0, -1);
        modelScroll = 0;
      } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
        modelFilter += data;
        modelScroll = 0;
      }
      // Switching scope loads another draft; only edits within one scope are saved.
      if (scope() === previousScope && JSON.stringify(draft) !== JSON.stringify(previous)) {
        const preset = presetScope();
        try {
          replaceGlobalFavoriteModels(draft, preset ? { preset } : undefined);
          reloadSettings();
        } catch (error) {
          draft = previous;
          notice = `Could not save changes: ${error instanceof Error ? error.message : String(error)}`;
        }
      }
      tui.requestRender();
    };

    // Truncation emits full ANSI resets; repaint the background after each one.
    const box = new Box(0, 0, (text: string) => text.split("\x1b[0m")
      .map(part => theme.bg("toolPendingBg", part)).join("\x1b[0m"));
    box.addChild({ render, invalidate() {} });
    return { render: (width: number) => box.render(width), invalidate: () => box.invalidate(), handleInput };
  }, {
    overlay: true,
    overlayOptions: { width: "100%", maxHeight: "100%", anchor: "center", margin: 0 },
  });
}

export function registerFavoriteModelsCommand(pi: any): void {
  registerPresetCommand(pi);
  pi.registerCommand("agents-favorite-models", {
    description: "View or configure favorite model/thinking slots and presets for spawned agents.",
    handler: async (args: string, ctx: any) => {
      try {
        const { parts, preset } = extractPresetFlag(args.trim().split(/\s+/).filter(Boolean));
        const action = parts[0];
        const scopeLabel = preset ? ` in preset ${preset}` : "";

        if (!action) {
          if (preset) throw new Error(`--preset needs set or clear.\n${usage()}`);
          if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
            await showFavoriteModelsPicker(ctx);
            return;
          }
          ctx.ui.notify(formatCurrentSettings(), "info");
          return;
        }

        if (action === "set") {
          if (parts.length !== 4) throw new Error(`Expected: set <slot> <provider/model> <thinking> [--preset <preset>].\n${usage()}`);
          const slot = normalizeSlot(parts[1]);
          const model = normalizeModel(parts[2]);
          const thinking = normalizeThinking(parts[3]);
          const registeredModel = (await loadScopedModels(ctx)).find((candidate) => candidate.qualified === model);
          if (!registeredModel) throw new Error(`Model "${model}" is not available in this Pi session.`);
          const supportedThinking = getSupportedThinkingLevels(registeredModel);
          if (!supportedThinking.includes(thinking)) {
            throw new Error(
              `Thinking level "${thinking}" is not available for ${model}. Use one of: ${supportedThinking.join(", ")}.`,
            );
          }
          if (preset && loadSettings().favoriteModels[slot]?.harness !== undefined) {
            throw new Error(`${slot} is bound to an external harness in the base favorites; presets cannot override it.`);
          }
          setGlobalFavoriteModel(slot, { model, thinking }, preset ? { preset } : undefined);
          ctx.ui.notify(`Set ${slot}${scopeLabel} to ${model} · ${thinking}.`, "info");
          return;
        }

        if (action === "clear") {
          if (parts.length > 2) throw new Error(`Expected: clear [slot] [--preset <preset>].\n${usage()}`);
          if (parts[1]) {
            const slot = normalizeSlot(parts[1]);
            clearGlobalFavoriteModels(preset ? { slot, preset } : { slot });
            ctx.ui.notify(`Cleared ${slot}${scopeLabel}.`, "info");
          } else {
            clearGlobalFavoriteModels(preset ? { preset } : undefined);
            ctx.ui.notify(preset ? `Cleared all tiers in preset ${preset}.` : "Cleared all agent favorite model slots.", "info");
          }
          return;
        }

        throw new Error(`Unknown action "${action}".\n${usage()}`);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      }
    },
  });
}
