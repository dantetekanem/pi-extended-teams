export const AGY_ROLE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

/** Slots select a concrete native model and effort. All process and permission arguments belong to the launcher. */
export function agyBinding(args: readonly string[]): { model: string; effort: string } {
  const [modelFlag, model, effortFlag, effort] = args;
  if (args.length !== 4 || modelFlag !== "--model" || effortFlag !== "--effort" || model === "default" ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(model ?? "") || !(AGY_ROLE_EFFORTS as readonly string[]).includes(effort)) {
    throw new Error("Native Antigravity requires an explicit model and effort: --model <slug> --effort low|medium|high|xhigh|max.");
  }
  return { model, effort };
}

/** Hobkin's launch snapshot is separate from the Teams projection. A lost profile cannot restore Pi implicitly. */
export function expectedAgySlot(slot: string, raw = process.env.PI_TEAMS_AGY_SLOTS): ReturnType<typeof agyBinding> | undefined {
  if (raw === undefined) return undefined;
  let intent: unknown;
  try { intent = raw.length <= 4096 ? JSON.parse(raw) : null; } catch { intent = null; }
  if (!intent || typeof intent !== "object" || Array.isArray(intent)) throw new Error("Native Antigravity slot intent is invalid.");
  if (!Object.hasOwn(intent, slot)) return undefined;
  const entry: unknown = (intent as Record<string, unknown>)[slot];
  if (!entry || typeof entry !== "object" || !("model" in entry) || !("effort" in entry) || typeof entry.model !== "string" || typeof entry.effort !== "string") {
    throw new Error("Native Antigravity slot intent is invalid.");
  }
  return agyBinding(["--model", entry.model, "--effort", entry.effort]);
}
