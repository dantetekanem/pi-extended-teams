import { Type } from "@sinclair/typebox";
import { StringEnum } from "../internal/schema";
import { TIERS } from "../../src/choice/tiers";
import { CheckPolicySchema } from "../../src/results/check-policy";
import { RepairPolicySchema } from "../../src/results/repair-policy";
import { CheckpointPolicySchema } from "../../src/results/checkpoint-policy";
import { CompletionGroupPolicySchema } from "../../src/results/completion-group";

const tierDescription = "How hard the job is. fast: bounded facts, or a small clear edit. mid: focused review, verification, or a bounded feature with a known design. high: a root cause across connected evidence, or an integration or refactor across parts. max: only irreducible high-stakes security, concurrency, recovery, migration, or data-correctness work.";
const modelDescription = "Which of the tier's models to use, by the name in the latest \"Agent choices\" note. Leave it out to take the tier's first, or this session's model when the tier has none.";
const editDescription = "Lets the agent change files. It only reads unless this is true.";
const base = {
  name: Type.Optional(Type.String({ description: "Stable display name. Defaults to a generated agent name." })),
  prompt: Type.String({ description: "The agent's assignment, relevant prior context, evidence already gathered, constraints, and report shape." }),
  model: Type.Optional(Type.String({ description: modelDescription })),
  can_edit: Type.Optional(Type.Boolean({ description: editDescription })),
  replaces: Type.Optional(Type.String({ description: "Name of an earlier agent whose job this one does again, because it went wrong or never started. Not for next steps, reviews, or new work." })),
  cwd: Type.Optional(Type.String({ description: "Working directory. Defaults to the lead session cwd." })),
  checks: Type.Optional(CheckPolicySchema),
  repair: Type.Optional(RepairPolicySchema),
  checkpoint: Type.Optional(CheckpointPolicySchema),
  continue_from: Type.Optional(Type.String({ description: "Continue this checkpoint as a fresh recipient/run with the current assignment and tier. name is a prefix, not a recipient to reuse." })),
  session_context: Type.Optional(StringEnum(["none", "lazy"] as const, { description: "Optional filtered snapshot of the lead's active session branch. Use lazy only when omitted session history may materially affect the lane; the child reads it on demand rather than receiving transcript content in its prompt.", default: "none" })),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Any())),
  allow_nested_read_agents: Type.Optional(Type.Boolean({ description: "Lets a mid or max agent that can edit start its own read-only helpers.", default: false })),
};

// Metadata is available before session_start without creating a second queue,
// lifecycle controller, or execution owner during host reload.
export const publicTeamToolMetadata = {
  get_agent_status: {
    name: "get_agent_status", label: "Get Agent Status",
    description: "Get one read-only snapshot of one or all agents owned by this parent. Omit agent_name to inspect all. This call is allowed when current status is needed; it never waits, polls, stops, or changes agents. Do not call it repeatedly. Final reports arrive automatically and resume this agent.",
    parameters: Type.Object({ agent_name: Type.Optional(Type.String({ description: "One owned agent to inspect. Omit to inspect all owned agents." })) }),
  },
  spawn_agent: {
    name: "spawn_agent", label: "Spawn Agent",
    description: "Spawn one agent. Choose a tier by how hard the job is, and a model from that tier. Give it the relevant goal, decisions, prior attempts, inspected evidence, constraints, and expected delta rather than a context-free task. Use session_context=lazy only as an on-demand fallback when omitted session history may materially matter; it never replaces a good mission prompt. After spawning, do not duplicate or take over its lane; work only on unrelated work, then end the turn so the automatic report can resume you. One get_agent_status snapshot is allowed when current status is needed; never sleep, busy-wait, repeatedly read inbox/status, or treat healthy silence as failure. Wait for the actual report before synthesizing; intervene only on a reported blocker/error, actual health failure, or explicit user cancellation. model_slot selects behavior, model, thinking, and any configured harness; never pass role, model, thinking, or harness directly.",
    parameters: Type.Object({ ...base, tier: StringEnum(TIERS, { description: tierDescription, default: "mid" }) }, { additionalProperties: false }),
  },
  spawn_swarm_agents: {
    name: "spawn_swarm_agents", label: "Spawn Swarm Agents",
    description: "Spawn a batch. Choose each agent's tier by how hard its job is, and its model from that tier. Agents in one batch can use different models and subscriptions. Give each lane the relevant goal, decisions, prior attempts, inspected evidence, constraints, and expected delta. Use session_context=lazy selectively as an on-demand fallback, never instead of a good mission prompt. Each spawned lane is delegation-locked: do not duplicate or take it over. After unrelated work is done, end the turn so automatic reports can resume you. One get_agent_status snapshot is allowed when current status is needed; never sleep, busy-wait, repeatedly read inbox/status, or intervene early. Synthesize only after actual reports; intervene only on blocker/error, actual failure, or explicit cancellation. Each agent gets model_slot directly or from defaults; never pass role, model, thinking, or harness directly.",
    parameters: Type.Object({
      defaults: Type.Optional(Type.Object({
        cwd: Type.Optional(Type.String()), checks: Type.Optional(CheckPolicySchema), repair: Type.Optional(RepairPolicySchema),
        checkpoint: Type.Optional(CheckpointPolicySchema), tier: Type.Optional(StringEnum(TIERS, { description: "Shared tier." })),
        model: Type.Optional(Type.String({ description: "Shared model name." })), can_edit: Type.Optional(Type.Boolean({ description: editDescription })),
        metadata: Type.Optional(Type.Record(Type.String(), Type.Any())),
        session_context: Type.Optional(StringEnum(["none", "lazy"] as const, { description: "Shared lazy session-reference policy.", default: "none" })),
        allow_nested_read_agents: Type.Optional(Type.Boolean({ description: "Shared opt-in for mid or max agents that can edit.", default: false })),
      }, { additionalProperties: false })),
      completion_group: Type.Optional(CompletionGroupPolicySchema),
      agents: Type.Array(Type.Object({ ...base, tier: Type.Optional(StringEnum(TIERS, { description: tierDescription })) }, { additionalProperties: false }), { description: "Agents to spawn as one batch. Each one must have a tier directly or inherit it from defaults." }),
    }, { additionalProperties: false }),
  },
};
