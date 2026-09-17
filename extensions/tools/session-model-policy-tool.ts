import { Type } from "@sinclair/typebox";
import {
  FAVORITE_MODEL_SLOTS,
  loadSettings,
  type FavoriteModelConfig,
} from "../../src/utils/settings";
import { getSupportedThinkingLevels, type ThinkingLevelName } from "../../src/utils/thinking-levels";
import { getAvailableModels } from "../internal/model-selection";
import {
  SESSION_MODEL_POLICY_ENTRY_TYPE,
  SessionModelPolicyLockedError,
  clearSessionModelPolicy,
  reduceSessionModelPolicy,
  setSessionModelPolicy,
  type SessionModelMapping,
  type SessionModelPair,
} from "../team/session-model-policy";

const pairSchema = Type.Object({
  model: Type.String(),
  thinking: Type.Union(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map(level => Type.Literal(level))),
}, { additionalProperties: false });

const mappingSchema = Type.Object(Object.fromEntries(
  FAVORITE_MODEL_SLOTS.map(slot => [slot, pairSchema]),
), { additionalProperties: false });

function hasExactProposalShape(value: unknown): value is { mapping: unknown } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const params = value as Record<string, unknown>;
  if (Object.keys(params).length !== 1 || !("mapping" in params) || !params.mapping || typeof params.mapping !== "object" || Array.isArray(params.mapping)) return false;
  const mapping = params.mapping as Record<string, unknown>;
  return FAVORITE_MODEL_SLOTS.every(slot => {
    const pair = mapping[slot];
    return !!pair && typeof pair === "object" && !Array.isArray(pair)
      && Object.keys(pair as Record<string, unknown>).length === 2
      && typeof (pair as Record<string, unknown>).model === "string"
      && typeof (pair as Record<string, unknown>).thinking === "string";
  });
}

function currentLeadPair(ctx: any): SessionModelPair {
  const model = ctx.model?.provider && ctx.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : null;
  const thinking = typeof ctx.thinkingLevel === "string" ? ctx.thinkingLevel : null;
  if (!model || !thinking) throw new Error("Current lead model and thinking level are unavailable for the session-model baseline.");
  return { model, thinking: thinking as ThinkingLevelName };
}

function formatPair(pair: SessionModelPair): string {
  return `${pair.model} · ${pair.thinking}`;
}

function baselineLabels(ctx: any): Record<(typeof FAVORITE_MODEL_SLOTS)[number], string> {
  const settings = loadSettings();
  const lead = currentLeadPair(ctx);
  return Object.fromEntries(FAVORITE_MODEL_SLOTS.map(slot => {
    const favorite: FavoriteModelConfig | undefined = settings.favoriteModels[slot];
    if (favorite?.harness !== undefined) return [slot, `harness ${favorite.harness}`];
    return [slot, formatPair(favorite?.model && favorite.thinking ? { model: favorite.model, thinking: favorite.thinking as ThinkingLevelName } : lead)];
  })) as Record<(typeof FAVORITE_MODEL_SLOTS)[number], string>;
}

function formatMapping(mapping: SessionModelMapping): string {
  return FAVORITE_MODEL_SLOTS.map(slot => `- ${slot}: ${formatPair(mapping[slot])}`).join("\n");
}

function formatDiff(ctx: any, proposed: SessionModelMapping): string {
  const baseline = baselineLabels(ctx);
  return ["Session agent model policy proposal (all tiers):", ...FAVORITE_MODEL_SLOTS.map(slot =>
    `- ${slot}: ${baseline[slot]} → ${formatPair(proposed[slot])}`
  )].join("\n");
}

function requireInteractiveConfirmation(ctx: any): (title: string, message: string) => Promise<boolean> {
  if (ctx?.mode !== "tui" || typeof ctx.ui?.confirm !== "function") {
    throw new Error("Interactive user confirmation is required; session model policy cannot be changed in headless mode.");
  }
  return ctx.ui.confirm.bind(ctx.ui);
}

async function requireScopedPairs(ctx: any, mapping: SessionModelMapping): Promise<void> {
  const available = await getAvailableModels(ctx);
  const distinct = new Map<string, SessionModelPair>();
  for (const slot of FAVORITE_MODEL_SLOTS) {
    const pair = mapping[slot];
    distinct.set(`${pair.model}\u0000${pair.thinking}`, pair);
  }

  for (const pair of distinct.values()) {
    const model = available.find(candidate => `${candidate.provider}/${candidate.model}` === pair.model);
    if (!model) throw new Error(`Model "${pair.model}" is not available in this Pi session.`);
    if (!getSupportedThinkingLevels(model).includes(pair.thinking)) {
      throw new Error(`Thinking level "${pair.thinking}" is not available for ${pair.model}.`);
    }
  }
}

function currentPolicy(ctx: any) {
  return reduceSessionModelPolicy(ctx.sessionManager.getEntries(), loadSettings().allowedModelChoices ?? []);
}

function policyStatus(ctx: any): string {
  const policy = currentPolicy(ctx);
  const baseline = policy.locked ? undefined : baselineLabels(ctx);
  return [
    `Session agent model policy: ${policy.locked ? "locked" : "unlocked"}`,
    policy.locked ? "Active mapping:" : "Effective global-favorite/lead fallback mapping:",
    baseline
      ? FAVORITE_MODEL_SLOTS.map(slot => `- ${slot}: ${baseline[slot]}`).join("\n")
      : formatMapping(policy.mapping as SessionModelMapping),
    policy.locked ? "Use /agents-session-models clear to unlock it." : "Use set_session_agent_models to propose one complete mapping.",
  ].join("\n");
}

export function registerSessionModelPolicyTool(pi: any): void {
  pi.registerTool({
    name: "set_session_agent_models",
    label: "Set Session Agent Models",
    description: "Propose one complete, approved eight-tier session agent model mapping. The user must inspect and confirm the complete diff before it is persisted; it cannot reset a locked mapping.",
    parameters: Type.Object({ mapping: mappingSchema }, { additionalProperties: false }),
    async execute(_toolCallId: string, params: { mapping: unknown }, _signal: AbortSignal, _onUpdate: any, ctx: any) {
      if (!hasExactProposalShape(params)) throw new Error("Session model mapping must contain all eight canonical tiers exactly once, with exact {model, thinking} pairs.");
      const allowed = loadSettings().allowedModelChoices ?? [];
      const policy = currentPolicy(ctx);
      if (policy.locked) throw new SessionModelPolicyLockedError();

      const event = setSessionModelPolicy(policy, params.mapping, allowed);
      await requireScopedPairs(ctx, event.mapping);
      const confirm = requireInteractiveConfirmation(ctx);
      const diff = formatDiff(ctx, event.mapping);
      if (!await confirm("Apply session agent model policy?", `${diff}\n\nApply this mapping and lock it for this session?`)) {
        return { content: [{ type: "text", text: "Session agent model policy was not changed." }], details: { applied: false, mapping: event.mapping } };
      }

      const confirmedEvent = setSessionModelPolicy(
        currentPolicy(ctx),
        event.mapping,
        loadSettings().allowedModelChoices ?? [],
      );
      await requireScopedPairs(ctx, confirmedEvent.mapping);
      pi.appendEntry(SESSION_MODEL_POLICY_ENTRY_TYPE, confirmedEvent);
      return {
        content: [{ type: "text", text: `Applied and locked the session agent model policy.\n\n${formatMapping(confirmedEvent.mapping)}` }],
        details: { applied: true, mapping: confirmedEvent.mapping, event: confirmedEvent },
      };
    },
  });
}

export function registerSessionModelsCommand(pi: any): void {
  pi.registerCommand("agents-session-models", {
    description: "Show the session agent model policy or clear its confirmed session lock.",
    handler: async (args: string, ctx: any) => {
      const action = args.trim();
      try {
        if (!action) {
          ctx.ui.notify(policyStatus(ctx), "info");
          return;
        }
        if (action !== "clear") {
          ctx.ui.notify("Usage: /agents-session-models [clear]", "warning");
          return;
        }

        const policy = currentPolicy(ctx);
        if (!policy.locked) {
          ctx.ui.notify("Session agent model policy is already unlocked.", "info");
          return;
        }
        const confirm = requireInteractiveConfirmation(ctx);
        if (!await confirm("Clear session agent model policy?", "Unlock this session and restore global-favorite/lead fallback selection?")) {
          ctx.ui.notify("Kept the locked session agent model policy.", "info");
          return;
        }
        pi.appendEntry(SESSION_MODEL_POLICY_ENTRY_TYPE, clearSessionModelPolicy());
        ctx.ui.notify("Cleared the session agent model policy. It is now unlocked.", "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      }
    },
  });
}
