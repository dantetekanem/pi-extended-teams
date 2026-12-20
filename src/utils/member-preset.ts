import { loadSettings, resolvePreset, type PiExtendedTeamsSettings } from "./settings";

/** Optional preset attribution carried from admission through runtime state, reports and cost receipts. */
export interface MemberPresetFields {
  preset?: string;
  /** "auto" | "manual" | "default". */
  presetSource?: string;
  /** Preset selected before any escalation. */
  initialPreset?: string;
  /** Short escalation code, e.g. "security" or "retry". */
  escalationReason?: string;
}

const PRESET_FIELDS = ["preset", "presetSource", "initialPreset", "escalationReason"] as const;

/** Copy only present, non-empty preset attribution so legacy records keep their exact shape. */
export function memberPresetFields(source: MemberPresetFields | undefined | null): MemberPresetFields {
  const fields: MemberPresetFields = {};
  if (!source) return fields;
  for (const key of PRESET_FIELDS) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) fields[key] = value;
  }
  return fields;
}

/**
 * Settings whose favoriteModels match the member's admitted preset. A member without a
 * preset keeps the legacy favorites; a pinned preset is resolved regardless of the current
 * global mode so a queued or relaunched agent validates against what admitted it.
 */
export function settingsForMemberPreset(
  member: { cwd: string; preset?: string },
  settings: PiExtendedTeamsSettings = loadSettings({ projectDir: member.cwd }),
): PiExtendedTeamsSettings {
  if (!member.preset) return settings;
  const resolved = resolvePreset({ ...settings, presetMode: "auto" }, member.preset);
  return { ...settings, favoriteModels: resolved.favoriteModels };
}

/** Compact live label: "quality", "balanced→quality", with "manual" pins marked. */
export function formatPresetLabel(source: MemberPresetFields | undefined | null): string | undefined {
  const { preset, presetSource, initialPreset } = memberPresetFields(source);
  if (!preset) return undefined;
  const path = initialPreset && initialPreset !== preset ? `${initialPreset}→${preset}` : preset;
  return presetSource === "manual" ? `${path} (pinned)` : path;
}
