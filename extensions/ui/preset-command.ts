import {
  DEFAULT_PRESET_NAME,
  FAVORITE_MODEL_SLOTS,
  globalSettingsPath,
  hasConfiguredPresets,
  isPresetName,
  loadSettings,
  PRESET_NAMES,
  resolvePreset,
  setGlobalPresetMode,
  type CanonicalFavoriteModelSlot,
  type FavoriteModelConfig,
  type PiExtendedTeamsSettings,
  type PresetName,
} from "../../src/utils/settings";

export function presetUsage(): string {
  return [
    "Usage:",
    "  /agents-preset                 show the preset mode and active preset",
    "  /agents-preset auto            pick each spawn's requested preset (default when omitted)",
    `  /agents-preset <preset>        pin one preset for every spawn: ${PRESET_NAMES.join(", ")}`,
  ].join("\n");
}

export function noPresetsHelp(homeDir?: string): string {
  return [
    "No agent presets are configured, so every spawn uses the base favorite models.",
    "To create presets, open /agents-favorite-models, press ← until the presets column is focused,",
    `choose ${PRESET_NAMES.join(", ")} with ↑/↓, then assign models to its tiers.`,
    `Presets can also be defined under "presets" in ${globalSettingsPath(homeDir)}.`,
  ].join("\n");
}

function ownTierCount(settings: PiExtendedTeamsSettings, preset: PresetName): number {
  const own = settings.presets?.[preset]?.favoriteModels ?? {};
  return FAVORITE_MODEL_SLOTS.filter((slot) => own[slot]?.model && own[slot]?.thinking).length;
}

export function describePresetMode(settings: PiExtendedTeamsSettings): string {
  const defaultPreset = settings.defaultPreset ?? DEFAULT_PRESET_NAME;
  if (settings.presetMode === "manual") return `manual · pinned ${defaultPreset}`;
  return `auto · default ${defaultPreset}`;
}

function formatEffectiveSlot(slot: CanonicalFavoriteModelSlot, config?: FavoriteModelConfig): string {
  if (config?.harness !== undefined) return `  - ${slot}: harness ${config.harness || "(invalid)"}`;
  if (!config?.model || !config.thinking) return `  - ${slot}: (inherits lead session)`;
  return `  - ${slot}: ${config.model} · ${config.thinking}`;
}

export function formatPresetState(settings: PiExtendedTeamsSettings, homeDir?: string): string {
  if (!hasConfiguredPresets(settings)) return [noPresetsHelp(homeDir), "", presetUsage()].join("\n");

  let active: ReturnType<typeof resolvePreset> | undefined;
  let resolutionError: string | undefined;
  try {
    active = resolvePreset(settings);
  } catch (error) {
    resolutionError = error instanceof Error ? error.message : String(error);
  }

  const lines = [`Agent presets: ${describePresetMode(settings)}`];
  for (const preset of PRESET_NAMES) {
    const config = settings.presets?.[preset];
    const marker = active?.preset === preset ? "  ← active" : "";
    if (!config) {
      lines.push(`- ${preset}: not defined (uses base favorites)${marker}`);
      continue;
    }
    const extendsLabel = config.extends ? ` extends ${config.extends},` : "";
    lines.push(`- ${preset}:${extendsLabel} ${ownTierCount(settings, preset)} own tier(s)${marker}`);
  }

  lines.push("");
  if (resolutionError) {
    lines.push(`Could not resolve the active preset: ${resolutionError}`);
  } else if (active?.preset) {
    const source = active.presetSource === "manual" ? "pinned" : "used when a spawn requests no preset";
    lines.push(`Active preset ${active.preset} (${source}):`);
    lines.push(...FAVORITE_MODEL_SLOTS.map((slot) => formatEffectiveSlot(slot, active?.favoriteModels[slot])));
  }
  lines.push("", presetUsage(), "", `Saved in: ${globalSettingsPath(homeDir)}`);
  return lines.join("\n");
}

/** Apply one /agents-preset argument and return the confirmation message. */
export function applyPresetArgument(rawArgument: string, options: { homeDir?: string } = {}): string {
  const argument = rawArgument.trim().toLowerCase();
  const settings = loadSettings({ homeDir: options.homeDir });

  if (argument === "auto") {
    setGlobalPresetMode("auto", { homeDir: options.homeDir });
    const defaultPreset = settings.defaultPreset ?? DEFAULT_PRESET_NAME;
    const message = `Preset mode set to auto. Spawns use their requested preset, or ${defaultPreset} when none is requested.`;
    return hasConfiguredPresets(settings) ? message : `${message}\n\n${noPresetsHelp(options.homeDir)}`;
  }

  if (!isPresetName(argument)) {
    throw new Error(`Unknown preset "${rawArgument.trim()}". Use auto or one of: ${PRESET_NAMES.join(", ")}.\n\n${presetUsage()}`);
  }

  if (!hasConfiguredPresets(settings)) {
    throw new Error(`Cannot pin ${argument}: no presets are configured yet.\n\n${noPresetsHelp(options.homeDir)}`);
  }

  setGlobalPresetMode(argument, { homeDir: options.homeDir });
  const lines = [
    `Pinned preset ${argument} for every spawn (manual mode). Run /agents-preset auto to restore automatic selection.`,
  ];
  if (!settings.presets?.[argument]) {
    lines.push(`${argument} is not defined yet, so spawns use the base favorite models until you assign its tiers.`);
  }
  return lines.join("\n");
}

export function registerPresetCommand(pi: any): void {
  pi.registerCommand("agents-preset", {
    description: "Show agent presets, or set auto selection / pin one preset globally.",
    getArgumentCompletions: (prefix: string) => {
      const items = ["auto", ...PRESET_NAMES]
        .filter((value) => value.startsWith(prefix.trim().toLowerCase()))
        .map((value) => ({ value, label: value }));
      return items.length > 0 ? items : null;
    },
    handler: async (args: string, ctx: any) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      try {
        if (parts.length === 0) {
          ctx.ui.notify(formatPresetState(loadSettings()), "info");
          return;
        }
        if (parts.length > 1) throw new Error(`Expected one preset argument.\n\n${presetUsage()}`);
        ctx.ui.notify(applyPresetArgument(parts[0]), "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      }
    },
  });
}
