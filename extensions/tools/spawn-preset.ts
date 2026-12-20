import {
  isPresetName, PRESET_NAMES, resolvePreset, type CanonicalFavoriteModelSlot,
  type PiExtendedTeamsSettings,
} from "../../src/utils/settings";

export const ESCALATION_REASONS = ["scope_growth", "uncertainty", "architecture", "security", "data_integrity", "recovery", "concurrency"] as const;

interface PresetRequest {
  preset?: unknown;
  initial_preset?: unknown;
  escalation_reason?: unknown;
}

/** The lead classifies each assignment. Never infer risk from arbitrary text in a prompt. */
export function selectSpawnPreset(settings: PiExtendedTeamsSettings, slot: CanonicalFavoriteModelSlot, request: PresetRequest) {
  const initial = request.initial_preset;
  const reason = request.escalation_reason;
  if (request.preset !== undefined && !isPresetName(request.preset)) throw new Error("Invalid preset.");
  if (initial !== undefined || reason !== undefined) {
    if (!isPresetName(initial) || !isPresetName(request.preset) || PRESET_NAMES.indexOf(initial) >= PRESET_NAMES.indexOf(request.preset)
      || !ESCALATION_REASONS.some(code => code === reason)) {
      throw new Error("Escalation requires initial_preset, a higher preset and a valid escalation_reason.");
    }
  }
  const selected = resolvePreset(settings, request.preset);
  const { preset, presetSource } = selected;
  if (!preset || presetSource === "manual") return { favoriteModels: selected.favoriteModels, decision: preset ? { preset, presetSource } : {} };

  // Critical slots must not accidentally run on an economy override in auto mode.
  if (slot.endsWith("-critical") && preset === "economy" && settings.presets?.balanced) {
    const promoted = resolvePreset(settings, "balanced");
    return { favoriteModels: promoted.favoriteModels, decision: {
      preset: promoted.preset, presetSource: promoted.presetSource, initialPreset: preset, escalationReason: "critical_tier",
    } };
  }
  return { favoriteModels: selected.favoriteModels, decision: {
    preset, presetSource, ...(isPresetName(initial) && typeof reason === "string" ? { initialPreset: initial, escalationReason: reason } : {}),
  } };
}

export function presetLabel(decision: { preset?: string; presetSource?: string; initialPreset?: string; escalationReason?: string }) {
  if (!decision.preset) return "";
  const from = decision.initialPreset ? `${decision.initialPreset} → ` : "";
  const reason = decision.escalationReason ? `: ${decision.escalationReason}` : "";
  return ` [${from}${decision.preset} · ${decision.presetSource}${reason}]`;
}
