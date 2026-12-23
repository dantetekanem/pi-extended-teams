import crypto from "node:crypto";
import { Type } from "@sinclair/typebox";
import { StringEnum } from "../internal/schema";
import { isTeamsDebugEnabled, teamDebugLogPath, writeTeamsDebugEvent } from "../internal/debug";
import { getCurrentQualifiedModel, getModelSelectionState, requireQualifiedKnownModel } from "../internal/model-selection";
import { getPiSessionId } from "../internal/session-files";
import { createSessionContextReference, removeSessionContextReference } from "../internal/session-context-reference";
import * as paths from "../../src/utils/paths";
import { hasNativeChildPolicy } from "../../src/native-child-policy";
import * as teams from "../../src/utils/teams";
import * as runtime from "../../src/utils/runtime";
import * as messaging from "../../src/utils/messaging";
import * as writeQueue from "../../src/utils/write-queue";
import { FAVORITE_MODEL_SLOTS, canonicalPersistedModelSlot, isFavoriteModelSlot, loadSettings, normalizeFavoriteModelSlot, requireFavoriteModelLevel, resolveModel, roleForFavoriteModelSlot, type AgentRole, type CanonicalFavoriteModelSlot } from "../../src/utils/settings";
import type { Member } from "../../src/utils/models";
import { normalizeCheckPolicy } from "../../src/results/check-policy";
import { normalizeRepairPolicy } from "../../src/results/repair-policy";
import { createCheckpointAssignment, captureCheckpointAssignment, continuationPrompt } from "../../src/results/checkpoint-assignment";
import { assertUnusedContinuationRecipient, freshContinuationName } from "../../src/results/continuation-recipient";
import { readCheckpoint } from "../../src/results/specialist-checkpoint";
import { CompletionGroup, completionGroupIdentity, normalizeCompletionGroupPolicy, type CompletionGroupBinding } from "../../src/results/completion-group";
import { listStoredTeamReportEvents } from "../../src/utils/report-events";
import { enqueueCompletionGroupDeliveries } from "../../src/results/completion-group-delivery";
import { shouldSuppressLeadReportInjection } from "../../src/utils/workflow-metadata";

import type { RosterTerminalEntry } from "../../src/orchestration/types";
import type { RosterQueuedInput } from "../team/roster-observer";
import type { RunningReadAgent } from "../runtime/types";
import type { ReadAgentTeardownResult } from "../agents/read-agent-session-lifecycle";
import type { ShutdownTeammateOptions } from "../team/lifecycle";
import {
  onLifecycleTombstoneCleared,
  listLifecycleTombstones,
  readLifecycleTombstone,
  withLifecycleTombstoneLock,
  type LifecycleTombstoneLock,
} from "../../src/utils/lifecycle-tombstone";
import { isEligibleNestedReadParent, NESTED_READ_MODEL_SLOTS, type NestedReadModelSlot } from "../runtime/nested-read-agents";
import {
  createPendingChildController,
  type ParentRunIdentity,
  type PendingChildAcceptance,
  type PendingChildController,
  type PendingChildRun,
} from "../runtime/pending-child-controller";
import {
  AGENT_WAIT_CONTRACT,
  createAgentStatusTool,
  type AgentStatusScope,
  type QueuedAgentStatus,
} from "./agent-status-tool";

import { publicTeamToolMetadata } from "./public-team-tools";
import { resolveExternalHarness } from "../../src/utils/external-harness-config";
import { agyBinding, expectedAgySlot } from "../../src/utils/agy-profile";
import { isTier, slotFor, tierOfSlot, TIERS, type TierModel } from "../../src/choice/tiers";
import type { ChoiceRuntime } from "../choice/choice-runtime";
import { runExternalAgent } from "../agents/external-agent";
import { formatPeerPlan } from "../team/roster";

export const CHILD_AGENT_LIFECYCLE_PROBE = "pi-extended-teams:child-agent-lifecycle-probe";

interface ChildAgentLifecycleProbe {
  sessionId: string;
  respond(snapshot: { sessionId: string; running: number; queued: number }): void;
}

export interface TeamToolsOptions {
  terminal: any;
  runningReadAgents: Map<string, RunningReadAgent>;
  readAgentKey(teamName: string, agentName: string): string;
  isCurrentReadAgentRun(key: string, state: RunningReadAgent): boolean;
  renderReadAgentStatus(): void;
  readAgentOptions(): any;
  runReadAgentInProcess(teamName: string, member: Member, prompt: string, ctx: any, options: any): Promise<void> | void;
  startWriteAgent(teamName: string, member: Member, prompt: string): Promise<string>;
  runExternalAgent?: typeof runExternalAgent;
  shutdownTeammate(teamName: string, member: Member, options?: ShutdownTeammateOptions): Promise<ReadAgentTeardownResult>;
  adoptTeamAsLead(teamName: string, ctx?: any): void;
  onQueueChanged?(teamName: string): void;
  onTerminalTransition?(teamName: string, entry: RosterTerminalEntry): void;
  onAdmissionChanged?(teamName?: string): void;
  onCompletionGroupUse?(groupId: string): void;
  buildRoster(teamName: string): Promise<any>;
  isTeammate: boolean;
  agentName: string;
  getTeamName(): string | null | undefined;
  getSessionCtx?(): any;
  setSessionCtx?(ctx: any): void;
  pendingChildController?: PendingChildController;
  /** Follows what became of each choice. Absent in tests and hosts that do not keep one. */
  choices?: Pick<ChoiceRuntime, "track" | "runNamed" | "replaced" | "news">;
  isHostAttached?(): boolean;
  waitForHost?(): Promise<void>;
}

export interface NestedReadAgentToolBinding {
  teamName: string;
  parent: Member;
  parentRunId: string;
  outerCtx: any;
}

export interface NestedChildSnapshot {
  running: number;
  queued: number;
}

export interface TeamToolsRuntime {
  createNestedReadAgentTools(binding: NestedReadAgentToolBinding): any[];
  nestedChildSnapshot(binding: NestedReadAgentToolBinding): NestedChildSnapshot;
  cancelQueuedAgent(teamName: string, agentName: string): boolean | Promise<boolean>;
  listPublicQueuedSpawns(teamName: string): RosterQueuedInput[];
  pendingAdmissionCount(teamName?: string): number;
  hasPendingWork(): boolean;
  closeAdmission(): void;
  resumeQueues(): void;
}

/** Carries the main agent's own pick through admission. A symbol, so no caller can pass one as an argument. */
const PICKED_MODEL = Symbol("picked tier model");
interface EarlierAgent { name: string; runId: string | undefined }

interface SpawnTeammateOptions {
  peerPlan?: string;
  once?: boolean;
  signal?: AbortSignal;
  completionGroup?: CompletionGroupBinding;
  /** Keep an explicit native binding through asynchronous group admission. */
  agySnapshot?: Member["externalHarness"];
  nestedParent?: {
    teamName: string;
    name: string;
    lifecycleRunId: string;
    cwd: string;
  };
  allowNestedReadAgents?: boolean;
}

interface QueuedReadSpawn {
  id: string;
  teamName: string;
  member: Member;
  prompt: string;
  params: any;
  resolved: ReturnType<typeof resolveModel>;
  ctx: any;
  requestedAt: number;
  nameReservationId?: string;
  signal?: AbortSignal;
  pendingChildAcceptance?: PendingChildAcceptance;
  admissionError?: string;
  quarantineError?: string;
  launchCommitted?: boolean;
  groupSettlement?: Promise<void>;
}

function queuedRosterFields({ member }: QueuedReadSpawn) {
  return {
    name: member.name, role: member.role || member.agentType || "read", model: member.model,
    modelSlot: member.modelSlot, thinking: member.thinking, runId: member.lifecycleRunId,
    parentAgentName: member.parentAgentName, parentRunId: member.parentLifecycleRunId, groupId: member.completionGroup?.groupId,
  };
}

export function registerTeamTools(pi: any, options: TeamToolsOptions): TeamToolsRuntime {
  if (options.isTeammate) {
    return {
      createNestedReadAgentTools: () => [],
      nestedChildSnapshot: () => ({ running: 0, queued: 0 }),
      cancelQueuedAgent: () => false,
      listPublicQueuedSpawns: () => [],
      pendingAdmissionCount: () => 0,
      hasPendingWork: () => false,
      closeAdmission: () => {},
      resumeQueues: () => {},
    };
  }

  function emitOrchestrationResponse(requestId: string | undefined, type: string, payload: Record<string, any>): void {
    if (!requestId) return;
    pi.events?.emit?.("pi-extended-teams:orchestration-response", { requestId, type, ...payload });
  }

  function operationMetadataFromParams(params: any): Record<string, any> | undefined {
    const metadata = { ...(params.metadata || {}) };
    if (params.operation_id) metadata.operationId = params.operation_id;
    if (params.workflow_run_id) metadata.workflowRunId = params.workflow_run_id;
    return Object.keys(metadata).length > 0 ? metadata : undefined;
  }

  function hasOwnParam(params: any, key: string): boolean {
    return !!params && Object.prototype.hasOwnProperty.call(params, key);
  }

  function rejectDirectModelSelection(params: any, context: string): void {
    const forbidden = ["model", "thinking", "role", "harness"].filter((key) => hasOwnParam(params, key));
    if (forbidden.length === 0) return;
    throw new Error(
      `${context} takes a tier, and a model only by the name it has in that tier. Do not pass ${forbidden.join(", ")} on its own.`
    );
  }

  /** Turns `tier`, `can_edit` and `model` into the slot a run is admitted by, with the picked model beside it. */
  function withTier(params: any, context: string): any {
    if (!hasOwnParam(params, "tier")) {
      if (hasOwnParam(params, "can_edit")) throw new Error(`${context} needs a tier with can_edit.`);
      return params;
    }
    if (hasOwnParam(params, "model_slot")) throw new Error(`${context} takes a tier or the older model_slot, not both.`);
    const { tier, can_edit: canEdit, model, ...rest } = params;
    if (!isTier(tier)) throw new Error(`${context} requires a tier: ${TIERS.join(", ")}.`);
    if (canEdit !== undefined && typeof canEdit !== "boolean") throw new Error(`${context} can_edit must be true or false.`);
    const next = { ...rest, model_slot: slotFor(tier, canEdit === true) };
    if (model === undefined) return next;
    const models = loadSettings().tiers[tier];
    const picked = models.find(entry => entry.name === String(model).trim().toLowerCase());
    if (!picked) {
      throw new Error(`${context}: tier ${tier} has no model "${String(model)}". ${models.length ? `It has: ${models.map(entry => entry.name).join(", ")}.` : "It has none, so leave model out to use the lead's own."}`);
    }
    return { ...next, [PICKED_MODEL]: picked };
  }

  const pickedModel = (params: any): TierModel | undefined => params?.[PICKED_MODEL];

  /** Who had this job before, looked up before the new agent starts because it may take the same name. */
  function earlierAgent(replaces: unknown): EarlierAgent | undefined {
    if (typeof replaces !== "string" || !replaces.trim()) return undefined;
    return { name: replaces.trim(), runId: options.choices?.runNamed(replaces) };
  }

  /** Marks jobs that are being done again, and says what changed for the next choice. */
  function choiceNotes(earlier: ReadonlyArray<EarlierAgent | undefined>): string {
    if (!options.choices) return "";
    const unknown: string[] = [];
    for (const agent of earlier) {
      if (agent?.runId) options.choices.replaced(agent.runId);
      else if (agent) unknown.push(agent.name);
    }
    const notes = [unknown.length ? `No earlier agent named ${unknown.join(", ")} in this session, so nothing was marked as replaced.` : "", options.choices.news() ?? ""];
    return notes.filter(Boolean).map(note => `\n\n${note}`).join("");
  }

  function requireSpawnLevel(params: any, context: string): CanonicalFavoriteModelSlot {
    rejectDirectModelSelection(params, context);
    if (params?.session_context !== undefined && params.session_context !== "none" && params.session_context !== "lazy") {
      throw new Error(`${context} session_context must be none or lazy.`);
    }
    const slot = normalizeFavoriteModelSlot(params?.model_slot);
    if (!slot) {
      throw new Error(`${context} requires a tier: ${TIERS.join(", ")}.`);
    }
    return slot;
  }

  function externalHarnessForSpawn(params: any, ctx: any) {
    const slot = requireSpawnLevel(params, "spawn_agent");
    const picked = pickedModel(params);
    // The launch snapshot binds the slot's own model. A model the main agent named is its own binding.
    const expected = picked ? undefined : expectedAgySlot(slot);
    const mismatched = () => new Error(`Native Antigravity routing for ${slot} no longer matches its saved binding; no fallback was attempted.`);
    const harness = picked ? picked.harness : loadSettings().favoriteModels[slot]?.harness;
    if (harness === undefined) {
      if (expected) throw mismatched();
      return undefined;
    }
    if (hasNativeChildPolicy(ctx?.sessionManager)) throw new Error("Native child policy cannot admit an external harness.");
    if (!harness.trim()) throw new Error(`Favorite tier "${slot}" harness must name an external profile.`);
    if (shouldSuppressLeadReportInjection({ metadata: operationMetadataFromParams(params) })) {
      throw new Error("External harnesses do not support workflow-owned report suppression.");
    }
    const unsupported = ["checks", "repair", "checkpoint", "continue_from"].filter(key => params[key] !== undefined);
    if (params.allow_nested_read_agents === true) unsupported.push("allow_nested_read_agents");
    if (unsupported.length) throw new Error(`External harnesses do not support ${unsupported.join(", ")}.`);
    const profile = resolveExternalHarness(harness, { modelSlot: slot });
    if (expected) {
      if (profile.kind !== "agy") throw mismatched();
      const { model, effort } = agyBinding(profile.args);
      if (expected.model !== model || expected.effort !== effort) throw mismatched();
    }
    if (profile.kind === "agy") {
      if (params.session_context === "lazy" || params.plan_mode_required === true) throw new Error("Native Antigravity slots do not admit Pi context lending or a Pi plan-mode requirement.");
    } else {
      if (params.completion_group !== undefined) throw new Error("External harnesses do not support completion_group.");
    }
    return profile;
  }

  function configuredFavoriteModelForSpawn(params: any, ctx: any, context = "spawn_agent"): string | undefined {
    const slot = requireSpawnLevel(params, context);
    if (externalHarnessForSpawn(params, ctx)) return undefined;
    const settings = loadSettings({ projectDir: params.cwd || ctx.cwd });
    const configured = pickedModel(params) ?? settings.favoriteModels[slot];
    if (configured?.model && configured.thinking) return configured.model;

    const currentModel = getCurrentQualifiedModel(ctx);
    if (!currentModel) {
      throw new Error(
        `${context} could not resolve model_slot "${slot}": it is not configured and the current lead session has no model.`
      );
    }
    return currentModel;
  }

  function requireNestedReadSpawnLevel(params: any, context: string): NestedReadModelSlot {
    rejectDirectModelSelection(params, context);
    if (!NESTED_READ_MODEL_SLOTS.includes(params?.model_slot)) {
      throw new Error(`${context} requires a tier: ${TIERS.join(", ")}. Helpers only read.`);
    }
    return params.model_slot;
  }

  /** A helper only reads, so its tier alone names its slot. */
  function nestedTier(params: any): any {
    if (!hasOwnParam(params, "tier")) return params;
    const { tier, ...rest } = params;
    if (!isTier(tier)) throw new Error(`A read helper requires a tier: ${TIERS.join(", ")}.`);
    return { ...rest, model_slot: slotFor(tier, false) };
  }

  function rejectUnexpectedNestedParams(params: any, allowed: readonly string[], context: string): void {
    const unexpected = Object.keys(params || {}).filter((key) => !allowed.includes(key));
    if (unexpected.length > 0) {
      throw new Error(`${context} accepts only ${allowed.map(key => key === "model_slot" ? "tier" : key).join(", ")}; do not pass ${unexpected.join(", ")}.`);
    }
  }

  function mergeSwarmAgentParams(defaults: any = {}, agent: any = {}): any {
    return { ...defaults, ...agent };
  }

  function memberMatchesOperation(member: Member, params: any): boolean {
    if (!params.operation_id) return false;
    const operationId = member.metadata?.operationId || member.metadata?.orchestration?.operationId;
    const workflowRunId = member.metadata?.workflowRunId || member.metadata?.orchestration?.workflowRunId;
    return operationId === params.operation_id && (params.workflow_run_id === undefined || workflowRunId === params.workflow_run_id);
  }

  function memberResolutionDetails(member: Member, params: any, extras: Record<string, any> = {}): Record<string, any> {
    const role = member.role ?? "write";
    const requestedRole = isFavoriteModelSlot(params.model_slot) ? roleForFavoriteModelSlot(params.model_slot) : role;
    const category = member.category ?? null;
    return {
      agentId: member.agentId,
      role,
      requestedRole,
      resolvedRole: role,
      requestedCategory: params.category ?? null,
      category,
      resolvedCategory: category,
      requestedModelSlot: canonicalPersistedModelSlot(params.model_slot) ?? null,
      modelSlot: canonicalPersistedModelSlot(member.modelSlot) ?? null,
      tier: tierOfSlot(member.modelSlot) ?? null,
      ...(member.externalHarness ? { harness: member.externalHarness.name, harnessKind: member.externalHarness.kind } : {}),
      sessionContext: member.sessionContext ?? "none",
      sessionContextAvailable: null,
      model: member.model ?? null,
      thinking: member.thinking ?? null,
      ...extras,
    };
  }

  function queuedResolutionDetails(safeTeamName: string, queued: writeQueue.QueuedWriteSpawn, params: any, extras: Record<string, any> = {}): Record<string, any> {
    const category = queued.category ?? null;
    const level = requireFavoriteModelLevel(loadSettings({ projectDir: queued.cwd }), queued.modelSlot);
    return {
      agentId: `${queued.name}@${safeTeamName}`,
      role: "write",
      requestedRole: isFavoriteModelSlot(params.model_slot) ? roleForFavoriteModelSlot(params.model_slot) : level.role,
      resolvedRole: "write",
      requestedCategory: params.category ?? null,
      category,
      resolvedCategory: category,
      requestedModelSlot: canonicalPersistedModelSlot(params.model_slot) ?? null,
      modelSlot: level.slot,
      model: level.model,
      thinking: level.thinking,
      modelSource: "queued",
      ...extras,
    };
  }

  function spawnResolutionDetails(member: Member, params: any, resolved: ReturnType<typeof resolveModel>, extras: Record<string, any> = {}): Record<string, any> {
    return {
      ...memberResolutionDetails(member, params, extras),
      modelSource: resolved.modelSource,
    };
  }

  const pendingChildController = options.pendingChildController ?? createPendingChildController();
  const queuedReadSpawnsByTeam = new Map<string, QueuedReadSpawn[]>();
  const failedAdmissionsByTeam = new Map<string, QueuedReadSpawn[]>();
  const readQueueDrainingTeams = new Set<string>();
  const pendingQueueDrains = new Set<string>();
  const readAdmissionReservationsByTeam = new Map<string, Map<string, { count: number; role: string }>>();
  const nestedReadNameReservationsByTeam = new Map<string, Map<string, string>>();

  function activeAgentCount(teamName: string, role?: string, includeReservations = false): number {
    const activeKeys = new Set<string>();
    if (includeReservations) {
      for (const [key, reservation] of readAdmissionReservationsByTeam.get(teamName) ?? []) {
        if (!role || reservation.role === role) activeKeys.add(key);
      }
    }
    for (const [key, agent] of options.runningReadAgents) {
      if (agent.teamName === teamName && (!role || (agent.role || "read") === role)) activeKeys.add(key);
    }
    return activeKeys.size;
  }

  function reserveReadAdmission(teamName: string, key: string, role: string): void {
    const reservations = readAdmissionReservationsByTeam.get(teamName) ?? new Map<string, { count: number; role: string }>();
    const pending = reservations.get(key);
    if (pending && pending.role !== role) throw new Error(`Agent ${key} already has a ${pending.role} admission in progress.`);
    reservations.set(key, { count: (pending?.count ?? 0) + 1, role });
    readAdmissionReservationsByTeam.set(teamName, reservations);
  }

  function releaseReadAdmission(teamName: string, key: string): void {
    const reservations = readAdmissionReservationsByTeam.get(teamName);
    if (!reservations) return;
    const reservation = reservations.get(key);
    if (reservation && reservation.count > 1) reservation.count -= 1;
    else reservations.delete(key);
    if (reservations.size === 0) readAdmissionReservationsByTeam.delete(teamName);
  }

  function reserveNestedReadName(teamName: string, name: string): string {
    const reservations = nestedReadNameReservationsByTeam.get(teamName) ?? new Map<string, string>();
    if (reservations.has(name)) {
      throw new Error(`Nested read agent ${name} is already active or queued; nested delegation cannot replace an existing run.`);
    }
    const reservationId = crypto.randomUUID();
    reservations.set(name, reservationId);
    nestedReadNameReservationsByTeam.set(teamName, reservations);
    return reservationId;
  }

  function releaseNestedReadName(teamName: string, name: string, reservationId?: string): void {
    if (!reservationId) return;
    const reservations = nestedReadNameReservationsByTeam.get(teamName);
    if (reservations?.get(name) !== reservationId) return;
    reservations.delete(name);
    if (reservations.size === 0) nestedReadNameReservationsByTeam.delete(teamName);
  }

  function readQueue(teamName: string): QueuedReadSpawn[] {
    return queuedReadSpawnsByTeam.get(teamName) ?? [];
  }

  function nestedChildSnapshot(binding: NestedReadAgentToolBinding): NestedChildSnapshot {
    const parent = {
      teamName: binding.teamName,
      parentName: binding.parent.name,
      parentRunId: binding.parentRunId,
    };
    const queued = readQueue(binding.teamName).filter((child) => {
      const childParent = pendingParentForMember(binding.teamName, child.member);
      return childParent?.parentName === parent.parentName && childParent.parentRunId === parent.parentRunId;
    }).length;
    const pending = pendingChildController.pendingCount(parent);
    return { running: Math.max(0, pending - queued), queued };
  }

  async function listQueuedAgentStatuses(teamName: string): Promise<QueuedAgentStatus[]> {
    const readers = [...readQueue(teamName), ...(failedAdmissionsByTeam.get(teamName) ?? [])].map((queued, index) => ({
      name: queued.member.name,
      role: queued.member.role || "read",
      queuedAt: queued.requestedAt,
      queuePosition: index + 1,
      parentAgentName: queued.member.parentAgentName,
      parentLifecycleRunId: queued.member.parentLifecycleRunId,
      error: queued.admissionError || queued.quarantineError,
      failed: !!queued.admissionError,
    }));
    const writers = (await writeQueue.listWriteQueue(teamName)).map((queued, index) => ({
      name: queued.name,
      role: "write",
      queuedAt: queued.requestedAt,
      queuePosition: index + 1,
    }));
    return [...readers, ...writers];
  }

  function statusTool(scope?: AgentStatusScope, fixedTeamName?: string): any {
    return createAgentStatusTool({
      getTeamName: () => fixedTeamName ?? options.getTeamName(),
      runningReadAgents: options.runningReadAgents,
      readAgentKey: options.readAgentKey,
      terminal: options.terminal,
      listQueuedAgents: listQueuedAgentStatuses,
      scope,
    });
  }

  const lifecycleFenceUnsubscribe = onLifecycleTombstoneCleared((clearedTeamName) => {
    if (readQueue(clearedTeamName).length > 0) void drainQueuedReadSpawns(clearedTeamName);
  });
  const lifecycleProbeUnsubscribe = pi.events?.on?.(CHILD_AGENT_LIFECYCLE_PROBE, (payload: ChildAgentLifecycleProbe) => {
    const sessionId = getPiSessionId(options.getSessionCtx?.());
    if (!sessionId || payload?.sessionId !== sessionId || typeof payload.respond !== "function") return;
    const activeTeamName = options.getTeamName();
    if (!activeTeamName) return;
    payload.respond({
      sessionId,
      running: activeAgentCount(activeTeamName),
      queued: readQueue(activeTeamName).length,
    });
  });
  const checkpointAdmissions = new Map<string, { controller: AbortController; settled: Promise<void> }>();
  function cancelCheckpointAdmission(teamName: string, name: string): Promise<void> | undefined {
    const pending = checkpointAdmissions.get(options.readAgentKey(teamName, name));
    pending?.controller.abort(new Error("Checkpoint preparation cancelled."));
    return pending?.settled;
  }
  let lifecycleProbeCleanedUp = false;
  let shutdownStarted = false;
  const closeAdmission = () => { lifecycleProbeCleanedUp = true; };
  const admissions = new Map<Promise<void>, string>();
  function pendingAdmissionCount(teamName?: string): number {
    const matches = (name: string) => !name.startsWith("prompt-build-") && (!teamName || name === teamName);
    let count = 0;
    for (const name of admissions.values()) if (matches(name)) count++;
    // Checkpoint preparations triggered by the queue are still counted as queued.
    return count;
  }
  async function trackAdmission<T>(teamName: string, action: () => Promise<T>): Promise<T> {
    if (lifecycleProbeCleanedUp) throw new Error("Agent session is closing; admission cancelled.");
    let settle!: () => void;
    const settled = new Promise<void>(resolve => {
      settle = resolve;
    });
    admissions.set(settled, teamName);
    options.onAdmissionChanged?.(teamName);

    try {
      return await action();
    } finally {
      admissions.delete(settled);
      options.onAdmissionChanged?.(teamName);
      settle();
    }
  }
  let pendingChildCancelUnsubscribe = (): void => {};
  pi.on?.("session_shutdown", async () => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    closeAdmission();
    const settlements: Promise<void>[] = [];
    for (const pending of checkpointAdmissions.values()) {
      pending.controller.abort(new Error("Checkpoint preparation cancelled: session is closing."));
      settlements.push(pending.settled);
    }
    for (const [teamName, queue] of queuedReadSpawnsByTeam) {
      for (const queued of queue) {
        const removed = removeQueuedReadSpawnById(teamName, queued.id);
        if (removed?.groupSettlement) settlements.push(removed.groupSettlement);
      }
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const admissionSettlement = Promise.race([
      Promise.all(admissions.keys()),
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(() => reject(new Error("Agent admissions are still settling during shutdown.")), 2_500);
        deadline.unref?.();
      }),
    ]);
    try { await Promise.all([...settlements, admissionSettlement]); }
    finally {
      clearTimeout(deadline);
      if (typeof lifecycleProbeUnsubscribe === "function") lifecycleProbeUnsubscribe();
      pendingChildCancelUnsubscribe();
      lifecycleFenceUnsubscribe();
    }
  });

  function setReadQueue(teamName: string, queue: QueuedReadSpawn[]): void {
    if (queue.length > 0) queuedReadSpawnsByTeam.set(teamName, queue);
    else queuedReadSpawnsByTeam.delete(teamName);
    options.onQueueChanged?.(teamName);
  }

  function findQueuedReadSpawn(teamName: string, params: any): QueuedReadSpawn | undefined {
    return readQueue(teamName).find((queued) => queued.member.name === params.name || memberMatchesOperation(queued.member, params));
  }

  function pendingParentForMember(teamName: string, member: Member): ParentRunIdentity | undefined {
    if (member.delegationDepth !== 1 || !member.parentAgentName || !member.parentLifecycleRunId) return undefined;
    return {
      teamName,
      parentName: member.parentAgentName,
      parentRunId: member.parentLifecycleRunId,
    };
  }

  function settleQueuedGroup(queued: QueuedReadSpawn): Promise<void> | undefined {
    const binding = queued.member.completionGroup;
    if (!binding) return;
    return Promise.resolve().then(async () => {
      const group = new CompletionGroup(queued.teamName, binding.groupId);
      await group.apply({ type: queued.admissionError ? "rejected" : "cancelled", ...binding,
        queueId: queued.id, reason: queued.admissionError || "Queued assignment cancelled." });
      await enqueueCompletionGroupDeliveries(group);
    });
  }

  function recordQueuedTerminal(queued: QueuedReadSpawn): void {
    if (queued.launchCommitted) return;
    const status = queued.admissionError !== undefined ? "failed" : "cancelled";
    options.onTerminalTransition?.(queued.teamName, {
      ...queuedRosterFields(queued), id: `queue:${queued.id}`, queueId: queued.id,
      status, outcome: status, completedAt: Date.now(),
    });
  }

  function removeQueuedReadSpawnById(
    teamName: string,
    id: string,
    settlePendingAcceptance = true
  ): QueuedReadSpawn | undefined {
    const queue = readQueue(teamName);
    const removed = queue.find((queued) => queued.id === id);
    if (!removed) return undefined;
    if (settlePendingAcceptance) recordQueuedTerminal(removed);
    setReadQueue(teamName, queue.filter((queued) => queued.id !== id));
    releaseNestedReadName(teamName, removed.member.name, removed.nameReservationId);
    if (settlePendingAcceptance && removed.pendingChildAcceptance) {
      pendingChildController.settleAcceptance(removed.pendingChildAcceptance);
    }
    if (settlePendingAcceptance) {
      cancelCheckpointAdmission(teamName, removed.member.name);
      removed.groupSettlement = settleQueuedGroup(removed);
    }
    return removed;
  }

  function removeQueuedReadSpawnsByName(teamName: string, name: string): QueuedReadSpawn[] {
    const queue = readQueue(teamName);
    const removed = queue.filter((queued) => queued.member.name === name);
    if (removed.length === 0) return [];
    for (const queued of removed) recordQueuedTerminal(queued);
    setReadQueue(teamName, queue.filter((queued) => queued.member.name !== name));
    for (const queued of removed) {
      releaseNestedReadName(teamName, queued.member.name, queued.nameReservationId);
      if (queued.pendingChildAcceptance) pendingChildController.settleAcceptance(queued.pendingChildAcceptance);
      const pending = cancelCheckpointAdmission(teamName, queued.member.name);
      const group = settleQueuedGroup(queued);
      queued.groupSettlement = pending ? Promise.all([pending, group]).then(() => {}) : group;
    }
    return removed;
  }

  pendingChildCancelUnsubscribe = pendingChildController.onParentCancelled((parent) => {
    const queue = readQueue(parent.teamName);
    for (const queued of queue) {
      const queuedParent = pendingParentForMember(parent.teamName, queued.member);
      if (!queuedParent
        || queuedParent.parentName !== parent.parentName
        || queuedParent.parentRunId !== parent.parentRunId) continue;
      removeQueuedReadSpawnById(parent.teamName, queued.id);
    }
  });

  function queuedReadResolutionDetails(queued: QueuedReadSpawn, params: any, extras: Record<string, any> = {}): Record<string, any> {
    return spawnResolutionDetails(queued.member, params, queued.resolved, {
      mode: queued.member.externalHarness ? "external-harness" : "in-process",
      terminalId: null,
      queued: true,
      queueId: queued.id,
      ...extras,
    });
  }

  function assertNestedParentRuntimeActive(
    teamName: string,
    parentName: string,
    parentLifecycleRunId: string
  ): RunningReadAgent {
    const parentStateKey = options.readAgentKey(teamName, parentName);
    const parentState = options.runningReadAgents.get(parentStateKey);
    const closingTeardownStates = new Set(["stopping", "quarantined", "persistence_failed", "finalized"]);
    if (!parentState
      || !options.isCurrentReadAgentRun(parentStateKey, parentState)
      || parentState.runId !== parentLifecycleRunId
      || parentState.messageDeliveryClosed === true
      || parentState.persistedRecipientClosed === true
      || parentState.status === "finishing"
      || parentState.stopRequested
      || (parentState.teardownState !== undefined && closingTeardownStates.has(parentState.teardownState))) {
      throw new Error(`Nested read spawning is no longer authorized for ${parentName}: the bound parent lifecycle is not active.`);
    }
    return parentState;
  }

  async function assertNestedParentAuthorized(
    teamName: string,
    parentName: string,
    parentLifecycleRunId: string,
    parentCwd: string,
    lifecycleLock?: LifecycleTombstoneLock
  ): Promise<Member> {
    const initialFence = lifecycleLock?.read() ?? await readLifecycleTombstone(teamName, parentName);
    if (initialFence.status !== "absent") {
      throw new Error(`Nested read spawning is no longer authorized for ${parentName}: the bound parent lifecycle is not active.`);
    }
    const initialParentState = assertNestedParentRuntimeActive(teamName, parentName, parentLifecycleRunId);

    const config = await teams.readConfig(teamName);
    const persistedParent = config.members.find((candidate) => candidate.name === parentName);
    const finalFence = lifecycleLock?.read() ?? await readLifecycleTombstone(teamName, parentName);
    const finalParentState = assertNestedParentRuntimeActive(teamName, parentName, parentLifecycleRunId);
    if (finalFence.status !== "absent" || finalParentState !== initialParentState) {
      throw new Error(`Nested read spawning is no longer authorized for ${parentName}: the bound parent lifecycle is not active.`);
    }
    if (!persistedParent
      || persistedParent.lifecycleRunId !== parentLifecycleRunId
      || persistedParent.cwd !== parentCwd
      || persistedParent.isActive === false
      || !isEligibleNestedReadParent(persistedParent)) {
      throw new Error(`Nested read spawning is not authorized for ${parentName}: the persisted parent policy or provenance does not match.`);
    }
    return persistedParent;
  }

  async function assertNestedChildAdmission(
    teamName: string,
    child: Member,
    lifecycleLock?: LifecycleTombstoneLock
  ): Promise<void> {
    if (child.role !== "read"
      || child.delegationDepth !== 1
      || child.helperKind !== "read_helper"
      || child.allowNestedReadAgents !== false
      || !child.parentAgentName
      || !child.parentLifecycleRunId
      || child.requestedBy !== child.parentAgentName
      || !NESTED_READ_MODEL_SLOTS.includes(child.modelSlot as NestedReadModelSlot)) {
      throw new Error(`Nested read agent ${child.name} is missing runtime-owned read-only policy or parent provenance.`);
    }
    await assertNestedParentAuthorized(
      teamName,
      child.parentAgentName,
      child.parentLifecycleRunId,
      child.cwd,
      lifecycleLock
    );
  }

  function settlePendingChild(identity: PendingChildAcceptance | PendingChildRun | undefined): void {
    if (!identity) return;
    if ("childRunId" in identity) pendingChildController.settleChildRun(identity);
    else pendingChildController.settleAcceptance(identity);
  }

  async function rollbackAgentAdmission(
    teamName: string,
    member: Member,
    cause: unknown,
    pendingChild: PendingChildAcceptance | PendingChildRun | undefined
  ): Promise<never> {
    const runId = member.lifecycleRunId;
    if (!runId) {
      settlePendingChild(pendingChild);
      throw cause;
    }
    try {
      const removed = await teams.removeMemberMatchingRun(teamName, member.name, runId);
      if (!removed) throw new Error(`matching agent run ${runId} was not present`);
    } catch (rollbackError) {
      const causeMessage = cause instanceof Error ? cause.message : String(cause);
      const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      throw new Error(`${causeMessage} Exact-run rollback for agent ${member.name} failed: ${rollbackMessage}`);
    } finally {
      settlePendingChild(pendingChild);
    }
    throw cause;
  }

  interface AdmittedReadAgentLaunch {
    launch: Promise<void> | void;
    pendingChildRun?: PendingChildRun;
    sessionContextAvailable: boolean;
  }

  async function admitAndLaunchReadAgentMember(
    teamName: string,
    member: Member,
    prompt: string,
    ctx: any,
    queuedAcceptance?: PendingChildAcceptance,
    assertPending?: () => void,
    commitLaunch?: () => void,
  ): Promise<AdmittedReadAgentLaunch> {
    const addValidateAndLaunch = async (parentLifecycleLock?: LifecycleTombstoneLock): Promise<AdmittedReadAgentLaunch> => {
      let pendingAcceptance = queuedAcceptance;
      if (member.delegationDepth === 1) {
        await assertNestedChildAdmission(teamName, member, parentLifecycleLock);
        const parent = pendingParentForMember(teamName, member);
        if (!parent) throw new Error(`Nested read agent ${member.name} is missing exact parent identity.`);
        pendingAcceptance ??= pendingChildController.acceptChild(parent, member.name);
      }

      try {
        if (lifecycleProbeCleanedUp) throw new Error("Agent session is closing; admission cancelled.");
        assertPending?.();
        await teams.addMember(teamName, member);
      } catch (error) {
        settlePendingChild(pendingAcceptance);
        throw error;
      }

      try {
        if (member.completionGroup) {
          if (!member.lifecycleRunId) throw new Error("Grouped admission requires an actual lifecycle run.");
          await new CompletionGroup(teamName, member.completionGroup.groupId).apply({
            type: "running", ...member.completionGroup, runId: member.lifecycleRunId,
          });
        }
        if (lifecycleProbeCleanedUp) throw new Error("Agent session is closing; admission cancelled.");
        assertPending?.();
      } catch (error) {
        return rollbackAgentAdmission(teamName, member, error, pendingAcceptance);
      }
      let pendingChildRun: PendingChildRun | undefined;
      if (member.delegationDepth === 1) {
        const runId = member.lifecycleRunId;
        if (!pendingAcceptance || !runId) {
          return rollbackAgentAdmission(
            teamName,
            member,
            new Error(`Nested read agent ${member.name} did not receive an exact lifecycle run identity.`),
            pendingAcceptance
          );
        }
        pendingChildRun = pendingChildController.bindAcceptedChild(pendingAcceptance, member.name, runId);
        if (!pendingChildRun) {
          return rollbackAgentAdmission(
            teamName,
            member,
            new Error(`Nested read agent ${member.name} lost its parent acceptance before launch.`),
            pendingAcceptance
          );
        }

        try {
          await assertNestedChildAdmission(teamName, member, parentLifecycleLock);
        } catch (error) {
          return rollbackAgentAdmission(teamName, member, error, pendingChildRun);
        }
      }

      let sessionContextReference: ReturnType<typeof createSessionContextReference> = null;
      if (member.sessionContext === "lazy" && member.lifecycleRunId) {
        try {
          sessionContextReference = createSessionContextReference({
            teamName,
            agentName: member.name,
            lifecycleRunId: member.lifecycleRunId,
            sessionManager: ctx?.sessionManager,
          });
        } catch {
          // Context fallback is optional and must never block an otherwise valid spawn.
          sessionContextReference = null;
        }
      }
      const continuedPrompt = continuationPrompt(member.checkpointAssignment, prompt);
      const launchPrompt = [
        member.peerPlan,
        continuedPrompt,
        sessionContextReference?.promptSuffix,
      ].filter(Boolean).join("\n\n");
      const removeReference = () => {
        try {
          removeSessionContextReference(sessionContextReference);
        } catch {
          // Exact-run teardown remains authoritative; stale reference cleanup is best effort.
        }
      };

      try {
        if (lifecycleProbeCleanedUp) throw new Error("Agent session is closing; admission cancelled.");
        assertPending?.();
        if (member.checkpointAssignment?.parent) readCheckpoint(member.checkpointAssignment.parent.id);
        commitLaunch?.();
        const runner = member.externalHarness ? options.runExternalAgent ?? runExternalAgent : options.runReadAgentInProcess;
        const launch = runner(teamName, member, launchPrompt, ctx, options.readAgentOptions());
        return {
          launch: sessionContextReference
            ? Promise.resolve(launch).finally(removeReference)
            : launch,
          pendingChildRun,
          sessionContextAvailable: !!sessionContextReference,
        };
      } catch (error) {
        removeReference();
        return rollbackAgentAdmission(teamName, member, error, pendingChildRun);
      }
    };

    if (member.delegationDepth !== 1 || !member.parentAgentName) {
      return addValidateAndLaunch();
    }
    return withLifecycleTombstoneLock(teamName, member.parentAgentName, async parentLifecycleLock => {
      return addValidateAndLaunch(parentLifecycleLock);
    });
  }

  async function startReadAgentMember(
    teamName: string,
    member: Member,
    prompt: string,
    ctx: any,
    nameReservationId?: string,
    releaseNameOnFailure = true,
    queuedAcceptance?: PendingChildAcceptance,
    assertPending?: () => void,
    signal?: AbortSignal,
    commitLaunch?: () => void,
  ): Promise<boolean> {
    const key = options.readAgentKey(teamName, member.name);
    if (checkpointAdmissions.has(key)) throw new Error(`Checkpoint admission for ${member.name} is already in progress.`);
    reserveReadAdmission(teamName, key, member.role || "read");
    const controller = member.checkpointAssignment ? new AbortController() : undefined;
    let settleCheckpoint = () => {};
    if (controller) {
      checkpointAdmissions.set(key, { controller, settled: new Promise<void>(resolve => { settleCheckpoint = resolve; }) });
      options.onAdmissionChanged?.(teamName);
    }
    const checkpointSignal = controller ? AbortSignal.any([controller.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]) : undefined;
    const finishCheckpoint = () => {
      if (controller && checkpointAdmissions.get(key)?.controller === controller) {
        checkpointAdmissions.delete(key);
        options.onAdmissionChanged?.(teamName);
      }
      settleCheckpoint();
    };
    const assertAdmissionPending = () => { checkpointSignal?.throwIfAborted(); assertPending?.(); };

    const releaseNameReservation = () => {
      releaseNestedReadName(teamName, member.name, nameReservationId);
    };
    const releaseReservationAndDrain = () => {
      if (releaseNameOnFailure) releaseNameReservation();
      releaseReadAdmission(teamName, key);
      void drainQueuedReadSpawns(teamName);
    };
    const finishRun = (pendingChildRun: PendingChildRun | undefined) => {
      settlePendingChild(pendingChildRun);
      releaseReadAdmission(teamName, key);
      void drainQueuedReadSpawns(teamName);
    };
    const drainAfterRun = (pendingChildRun: PendingChildRun | undefined) => {
      const currentState = options.runningReadAgents.get(key);
      if (currentState?.teardownFinalizationPromise) {
        // A completing runner can resolve before lifecycle finalization releases
        // capacity or exact child ownership. Attach one observer; finalization
        // remains authoritative while the run is quarantined.
        void Promise.resolve(currentState.teardownFinalizationPromise).then(
          () => finishRun(pendingChildRun),
          () => finishRun(pendingChildRun),
        );
        return;
      }
      finishRun(pendingChildRun);
    };

    try {
      if (member.checkpointAssignment && checkpointSignal) {
        if (lifecycleProbeCleanedUp) throw new Error("Agent session is closing; admission cancelled.");
        assertAdmissionPending();
        member.checkpointAssignment = await captureCheckpointAssignment(member.checkpointAssignment, member.cwd, checkpointSignal);
      }
      const admitted = await admitAndLaunchReadAgentMember(teamName, member, prompt, ctx, queuedAcceptance, assertAdmissionPending, () => {
        finishCheckpoint();
        commitLaunch?.();
      });
      releaseNameReservation();
      void Promise.resolve(admitted.launch).then(
        () => drainAfterRun(admitted.pendingChildRun),
        () => drainAfterRun(admitted.pendingChildRun)
      );
      return admitted.sessionContextAvailable;
    } catch (error) {
      settlePendingChild(queuedAcceptance);
      releaseReservationAndDrain();
      throw error;
    } finally { finishCheckpoint(); }
  }

  async function enqueueReadSpawn(
    teamName: string,
    member: Member,
    prompt: string,
    params: any,
    resolved: ReturnType<typeof resolveModel>,
    ctx: any,
    nameReservationId?: string,
    signal?: AbortSignal,
  ): Promise<QueuedReadSpawn> {
    const append = async (pendingChildAcceptance?: PendingChildAcceptance): Promise<QueuedReadSpawn> => {
      const queued: QueuedReadSpawn = {
        id: crypto.randomUUID(),
        teamName,
        member,
        prompt,
        params,
        resolved,
        ctx,
        requestedAt: Date.now(),
        nameReservationId,
        signal,
        pendingChildAcceptance,
      };
      if (member.completionGroup) {
        const group = new CompletionGroup(teamName, member.completionGroup.groupId);
        await group.apply({ type: "queued", ...member.completionGroup, queueId: queued.id });
        if (lifecycleProbeCleanedUp) {
          await group.apply({ type: "cancelled", ...member.completionGroup, reason: "Agent session is closing." });
          throw new Error("Agent session is closing; admission cancelled.");
        }
      }
      if (readQueue(teamName).some(item => item.member.name === member.name)) {
        throw new Error(`Nested read agent ${member.name} is already active or queued; nested delegation cannot replace an existing run.`);
      }
      setReadQueue(teamName, [...readQueue(teamName), queued]);
      void drainQueuedReadSpawns(teamName);
      return queued;
    };

    if (member.delegationDepth !== 1 || !member.parentAgentName) return append();
    return withLifecycleTombstoneLock(teamName, member.parentAgentName, async parentLifecycleLock => {
      await assertNestedChildAdmission(teamName, member, parentLifecycleLock);
      const currentConfig = await teams.readConfig(teamName);
      if (currentConfig.members.some((candidate) => candidate.name === member.name)) {
        throw new Error(`Nested read agent ${member.name} is already active or queued; nested delegation cannot replace an existing run.`);
      }
      const parent = pendingParentForMember(teamName, member);
      if (!parent) throw new Error(`Nested read agent ${member.name} is missing exact parent identity.`);
      const pendingChildAcceptance = pendingChildController.acceptChild(parent, member.name);
      try {
        return await append(pendingChildAcceptance);
      } catch (error) {
        pendingChildController.settleAcceptance(pendingChildAcceptance);
        throw error;
      }
    });
  }

  async function drainQueuedReadSpawns(teamName: string): Promise<void> {
    if (lifecycleProbeCleanedUp || options.isHostAttached?.() === false) return;
    if (readQueueDrainingTeams.has(teamName)) {
      pendingQueueDrains.add(teamName);
      return;
    }
    readQueueDrainingTeams.add(teamName);
    try {
      let progressed = true;
      while (progressed && !lifecycleProbeCleanedUp && options.isHostAttached?.() !== false) {
        progressed = false;
        for (const queued of readQueue(teamName)) {
          if (queued.admissionError) continue;
          const role = queued.member.role || "read";
          const settings = loadSettings({ projectDir: queued.member.cwd });
          const capacity = role === "write" ? settings.writeAgents : settings.readAgents;
          if (activeAgentCount(teamName, role, true) >= capacity.maxConcurrent) continue;
          const assertPending = () => {
            if (!readQueue(teamName).some(item => item.id === queued.id)) throw new Error(`Queued agent ${queued.member.name} was cancelled.`);
          };
          try {
            const fence = await readLifecycleTombstone(teamName, queued.member.name);
            if (fence.status !== "absent") {
              queued.quarantineError = fence.status === "corrupt" ? fence.error : `Lifecycle run ${fence.tombstone.runId} is quarantined.`;
              continue;
            }
            queued.quarantineError = undefined;
            const config = await teams.readConfig(teamName);
            assertPending();
            if (config.members.some(member => member.name === queued.member.name)) throw new Error(`A teammate named ${queued.member.name} already exists.`);
            if (activeAgentCount(teamName, role, true) >= capacity.maxConcurrent) continue;
            queued.member.joinedAt = Date.now();
            await startReadAgentMember(teamName, queued.member, queued.prompt, queued.ctx,
              queued.nameReservationId, false, queued.pendingChildAcceptance, assertPending, queued.signal,
              () => { queued.launchCommitted = true; options.onQueueChanged?.(teamName); });
            removeQueuedReadSpawnById(teamName, queued.id, false);
            progressed = true;
          } catch (error) {
            if (!readQueue(teamName).some(item => item.id === queued.id)) continue;
            queued.launchCommitted = false;
            const latestFence = await readLifecycleTombstone(teamName, queued.member.name).catch(() => null);
            if (latestFence && latestFence.status !== "absent") {
              queued.quarantineError = "Lifecycle quarantine appeared before admission.";
              continue;
            }
            if (!readQueue(teamName).some(item => item.id === queued.id)) continue;
            queued.admissionError = error instanceof Error ? error.message : String(error);
            failedAdmissionsByTeam.set(teamName, [...(failedAdmissionsByTeam.get(teamName) ?? []), queued].slice(-20));
            const removed = removeQueuedReadSpawnById(teamName, queued.id);
            let groupSettlementFailed = false;
            await removed?.groupSettlement?.catch(error => {
              groupSettlementFailed = true;
              queued.admissionError += ` Group settlement failed: ${error instanceof Error ? error.message : String(error)}`;
            });
            if (!queued.member.completionGroup || groupSettlementFailed) {
              await messaging.sendPlainMessage(teamName, "system", queued.member.parentAgentName || "team-lead",
                `Queued agent ${queued.member.name} failed admission: ${queued.admissionError}`,
                `Queued agent ${queued.member.name} failed`, "red").catch(() => {});
            }
          }
        }
      }
    } finally {
      readQueueDrainingTeams.delete(teamName);
      if (pendingQueueDrains.delete(teamName)) void drainQueuedReadSpawns(teamName);
    }
  }

  function currentSessionAgentGroupName(ctx: any): string {
    const sessionId = getPiSessionId(ctx) || "local-session";
    return paths.sanitizeName(`session-${sessionId}`);
  }

  let admittingPublicTeam: string | undefined;
  let publicAdmissions = 0;
  async function withPublicScope<T>(teamName: string, action: () => Promise<T>): Promise<T> {
    if (teamName.startsWith("prompt-build-")) return action();
    if (publicAdmissions > 0 && admittingPublicTeam !== teamName) {
      throw new Error(`Cannot switch to ${teamName}: ${admittingPublicTeam} has unfinished agents being admitted.`);
    }
    admittingPublicTeam = teamName;
    publicAdmissions += 1;
    try {
      return await action();
    } finally {
      if (--publicAdmissions === 0) admittingPublicTeam = undefined;
    }
  }

  async function requireSettledPublicScope(nextTeamName: string): Promise<void> {
    if (lifecycleProbeCleanedUp) throw new Error("Agent session is closing; admission cancelled.");
    const current = options.getTeamName();
    if (!current || current === nextTeamName || nextTeamName.startsWith("prompt-build-")) return;
    const [config, fences, queued] = await Promise.all([
      teams.readConfig(current), listLifecycleTombstones(current), listQueuedAgentStatuses(current),
    ]);
    const unfinished = config.members.some(member => member.name !== "team-lead")
      || fences.length > 0 || queued.some(item => !item.failed)
      || Array.from(options.runningReadAgents.values()).some(agent => agent.teamName === current && agent.teardownState !== "finalized");
    if (unfinished) throw new Error(`Cannot switch from ${current} to ${nextTeamName}: unfinished agents must remain visible. Finish or stop them first.`);
  }

  async function ensureCurrentSessionAgentGroup(ctx: any, explicitDefaultModel?: string): Promise<string> {
    const sessionName = currentSessionAgentGroupName(ctx);
    await requireSettledPublicScope(sessionName);
    if (teams.teamExists(sessionName)) {
      options.adoptTeamAsLead(sessionName, ctx);
      return sessionName;
    }

    let defaultModel: string | undefined;
    if (explicitDefaultModel !== undefined) {
      const { availableModels } = await getModelSelectionState(ctx, ctx.cwd, [explicitDefaultModel]);
      defaultModel = requireQualifiedKnownModel(explicitDefaultModel, availableModels, "model_slot") ?? undefined;
      if (!defaultModel) throw new Error("Agent sessions require a configured model_slot level before spawning.");
    }
    try {
      teams.createTeamIfAbsent(sessionName, getPiSessionId(ctx) || "local-session", "lead-agent", "Pi session agents", defaultModel);
    } catch (error) {
      if (!(error instanceof teams.TeamAlreadyExistsError)) throw error;
    }
    options.adoptTeamAsLead(sessionName, ctx);
    return sessionName;
  }

  async function spawnTeammate(params: any, ctx: any, spawnOptions: SpawnTeammateOptions = {}): Promise<{ content: any[]; details: any }> {
    const externalHarness = spawnOptions.agySnapshot ?? externalHarnessForSpawn(params, ctx);
    if (externalHarness && externalHarness.kind !== "agy" && spawnOptions.completionGroup) throw new Error("External harnesses do not support completion groups.");
    const checkpointAssignment = createCheckpointAssignment(params.checkpoint, params.prompt, params.continue_from);
    const assignedChecks = normalizeCheckPolicy(params.checks);
    const repairPolicy = normalizeRepairPolicy(params.repair);
    if (repairPolicy && !assignedChecks?.length) throw new Error("Repair policy requires explicitly assigned checks.");
    const safeName = paths.sanitizeName(params.name);
    const safeTeamName = paths.sanitizeName(params.team_name);
    const cwd = params.cwd || ctx.cwd;
    const teamConfig = await teams.readConfig(safeTeamName);
    if (checkpointAssignment?.parent) {
      requireSpawnLevel(params, `Continuation ${safeName}`);
      if (safeName.toLowerCase() === checkpointAssignment.parent.author.agentName.toLowerCase()
        || teamConfig.members.some(member => member.name.toLowerCase() === safeName.toLowerCase())
        || options.runningReadAgents.has(options.readAgentKey(safeTeamName, safeName)) || findQueuedReadSpawn(safeTeamName, { name: safeName })) {
        throw new Error(`Continuation recipient ${safeName} is not unused; choose a new prefix and retry.`);
      }
      assertUnusedContinuationRecipient(safeTeamName, safeName);
    }
    failedAdmissionsByTeam.set(safeTeamName, (failedAdmissionsByTeam.get(safeTeamName) ?? []).filter(item => item.member.name !== safeName));
    let nestedNameReservationId: string | undefined;
    let nestedNameReservationTransferred = false;

    if (spawnOptions.nestedParent) {
      rejectUnexpectedNestedParams(params, ["name", "prompt", "model_slot", "team_name", "cwd"], `Nested read agent ${safeName}`);
      requireNestedReadSpawnLevel(params, `Nested read agent ${safeName}`);
      if (safeTeamName !== spawnOptions.nestedParent.teamName || params.team_name !== spawnOptions.nestedParent.teamName) {
        throw new Error("Nested read agents must remain in the bound parent team.");
      }
      if (cwd !== spawnOptions.nestedParent.cwd || params.cwd !== spawnOptions.nestedParent.cwd) {
        throw new Error("Nested read agents must use the bound parent cwd.");
      }
      await assertNestedParentAuthorized(
        safeTeamName,
        spawnOptions.nestedParent.name,
        spawnOptions.nestedParent.lifecycleRunId,
        spawnOptions.nestedParent.cwd
      );

      const activeDuplicate = teamConfig.members.find((candidate) => candidate.name === safeName);
      const queuedReadDuplicate = findQueuedReadSpawn(safeTeamName, { name: safeName });
      const queuedWriteDuplicate = await writeQueue.findQueuedWriteSpawn(safeTeamName, { name: safeName });
      if (activeDuplicate || queuedReadDuplicate || queuedWriteDuplicate) {
        throw new Error(`Nested read agent ${safeName} is already active or queued; nested delegation cannot replace an existing run.`);
      }
      nestedNameReservationId = reserveNestedReadName(safeTeamName, safeName);
    }

    try {
    if (spawnOptions.once && !checkpointAssignment?.parent) {
      const existingOnceMember = teamConfig.members.find(m => m.agentType === "teammate" && (m.name === safeName || memberMatchesOperation(m, params)));
      if (existingOnceMember) {
        return {
          content: [{ type: "text", text: `Teammate ${safeName} already exists; reusing existing member.` }],
          details: memberResolutionDetails(existingOnceMember, params, {
            existing: true,
            idempotent: true,
            queued: false,
            terminalId: existingOnceMember.tmuxPaneId || null,
            modelSource: "existing",
          }),
        };
      }

      const queuedRead = findQueuedReadSpawn(safeTeamName, { ...params, name: safeName });
      if (queuedRead) {
        const queuePosition = readQueue(safeTeamName).findIndex((item) => item.id === queuedRead.id) + 1;
        return {
          content: [{ type: "text", text: `Read teammate ${safeName} is already queued at position ${queuePosition}.` }],
          details: queuedReadResolutionDetails(queuedRead, params, { queuePosition, existing: true, idempotent: true }),
        };
      }

      const queued = await writeQueue.findQueuedWriteSpawn(safeTeamName, {
        name: safeName,
        operationId: params.operation_id,
        workflowRunId: params.workflow_run_id,
      });
      if (queued) {
        const queuedItems = await writeQueue.listWriteQueue(safeTeamName);
        const queuePosition = queuedItems.findIndex(item => item.id === queued.id) + 1;
        return {
          content: [{ type: "text", text: `Write teammate ${safeName} is already queued at position ${queuePosition}.` }],
          details: queuedResolutionDetails(safeTeamName, queued, params, { queued: true, queueId: queued.id, queuePosition, existing: true, idempotent: true }),
        };
      }
    }

    if (checkpointAdmissions.has(options.readAgentKey(safeTeamName, safeName)) && !findQueuedReadSpawn(safeTeamName, { name: safeName })) {
      throw new Error(`Checkpoint admission for ${safeName} is already in progress.`);
    }
    const existingMember = teamConfig.members.find(m => m.name === safeName && m.agentType === "teammate");
    if (existingMember) {
      const key = options.readAgentKey(safeTeamName, existingMember.name);
      const expectedState = options.runningReadAgents.get(key);
      const teardown = await options.shutdownTeammate(safeTeamName, existingMember);
      const currentState = options.runningReadAgents.get(key);
      const lifecycleBlocked = teardown.status !== "settled"
        || !teardown.finalized
        || !teardown.removedMember
        || (currentState === expectedState && !!currentState && (
          currentState.status === "finishing"
          || currentState.teardownState === "stopping"
          || currentState.teardownState === "quarantined"
          || currentState.teardownState === "persistence_failed"
        ));
      if (lifecycleBlocked) {
        const reason = teardown.status === "persistence_failed"
          ? "cleanup is blocked because persisted message admission could not be closed"
          : teardown.status === "cleanup_failed"
            ? `cleanup failed${teardown.error ? `: ${teardown.error}` : ""}`
            : "the previous run is still finishing or quarantined";
        throw new Error(`Agent ${safeName} cannot be restarted yet: ${reason}. Retry after lifecycle cleanup settles.`);
      }
    }

    const loaded = loadSettings({ projectDir: cwd });
    const modelSlot = spawnOptions.nestedParent
      ? requireNestedReadSpawnLevel(params, `Nested read agent ${safeName}`)
      : requireSpawnLevel(params, `Agent ${safeName}`);
    const role: AgentRole = roleForFavoriteModelSlot(modelSlot);
    const picked = pickedModel(params);
    const settings = picked ? { ...loaded, favoriteModels: { ...loaded.favoriteModels, [modelSlot]: { model: picked.model, thinking: picked.thinking } } } : loaded;
    const configuredFavorite = settings.favoriteModels[modelSlot];
    const requestedFavoriteModel = configuredFavorite?.model && configuredFavorite.thinking ? configuredFavorite.model : undefined;
    const currentModel = getCurrentQualifiedModel(ctx);
    const { availableModels } = externalHarness ? { availableModels: [] } : await getModelSelectionState(ctx, ctx.cwd, [teamConfig.defaultModel, requestedFavoriteModel, currentModel].filter(Boolean) as string[]);
    const resolved = externalHarness ? { model: null, thinking: null, modelSource: "none" as const } : resolveModel(settings, {
      role,
      modelSlot,
      explicitModel: null,
      explicitThinking: null,
      teamDefaultModel: teamConfig.defaultModel,
      currentModel,
      currentThinking: ctx.thinkingLevel,
    });

    const chosenModel = externalHarness ? undefined : requireQualifiedKnownModel(resolved.model ?? undefined, availableModels, "resolved model");
    if (!externalHarness && !chosenModel) {
      throw new Error(
        `Agent ${safeName} could not resolve model_slot "${modelSlot}": it is not configured and neither the team nor current lead session has a model.`
      );
    }

    const chosenThinking = (externalHarness ? undefined : resolved.thinking ?? ctx.thinkingLevel ?? null) as Member["thinking"];
    const debugLogPath = role === "write" && isTeamsDebugEnabled(settings) ? teamDebugLogPath(safeTeamName) : undefined;

    const member: Member = {
      agentId: `${safeName}@${safeTeamName}`,
      name: safeName,
      agentType: "teammate",
      role,
      category: params.category,
      modelSlot,
      model: chosenModel,
      ...(externalHarness ? { externalHarness, backendType: "external-harness" } : {}),
      joinedAt: Date.now(),
      tmuxPaneId: "",
      cwd,
      subscriptions: [],
      prompt: params.prompt,
      peerPlan: spawnOptions.peerPlan ?? formatPeerPlan(spawnOptions.nestedParent?.name ?? "team-lead", [
        ...teamConfig.members.filter(peer => peer.name !== "team-lead" && peer.isActive !== false),
        ...readQueue(safeTeamName).map(queued => queued.member),
        { name: safeName, modelSlot },
      ]),
      color: role === "read" ? "cyan" : "blue",
      thinking: chosenThinking,
      planModeRequired: params.plan_mode_required,
      assignedChecks,
      repairPolicy,
      checkpointAssignment,
      completionGroup: spawnOptions.completionGroup,
      metadata: operationMetadataFromParams(params),
      delegationDepth: spawnOptions.nestedParent ? 1 : 0,
      allowNestedReadAgents: !spawnOptions.nestedParent && spawnOptions.allowNestedReadAgents === true,
      sessionContext: !spawnOptions.nestedParent && params.session_context === "lazy" ? "lazy" : undefined,
      parentAgentName: spawnOptions.nestedParent?.name,
      parentLifecycleRunId: spawnOptions.nestedParent?.lifecycleRunId,
      requestedBy: spawnOptions.nestedParent?.name,
      helperKind: spawnOptions.nestedParent ? "read_helper" : undefined,
    };

    if (role === "write") await writeQueue.removeQueuedWriteSpawnsByName(safeTeamName, safeName);
    if (!spawnOptions.nestedParent) {
      const removed = removeQueuedReadSpawnsByName(safeTeamName, safeName);
      if (removed.some(item => item.groupSettlement)) await Promise.all(removed.map(item => item.groupSettlement));
    }
    if (lifecycleProbeCleanedUp) throw new Error("Agent session is closing; admission cancelled.");
    if (!spawnOptions.nestedParent) options.choices?.track(member);
    const capacity = role === "write" ? settings.writeAgents : settings.readAgents;
    const activeCount = activeAgentCount(safeTeamName, role, true);
    if (activeCount >= capacity.maxConcurrent) {
      if (!capacity.queueOverflow) {
        throw new Error(`${role === "write" ? "Edit" : "Read"}-agent capacity reached (${activeCount}/${capacity.maxConcurrent}) and queueOverflow is disabled.`);
      }
      const queued = await enqueueReadSpawn(safeTeamName, member, params.prompt, params, resolved, ctx, nestedNameReservationId, spawnOptions.signal);
      nestedNameReservationTransferred = !!nestedNameReservationId;
      const queuePosition = readQueue(safeTeamName).findIndex(item => item.id === queued.id) + 1;
      return {
        content: [{ type: "text", text: `Agent ${params.name} queued at position ${queuePosition}; capacity is ${activeCount}/${capacity.maxConcurrent}.` }],
        details: queuedReadResolutionDetails(queued, params, { queuePosition }),
      };
    }

    const sessionContextAvailable = await startReadAgentMember(safeTeamName, member, params.prompt, ctx, nestedNameReservationId, true, undefined, undefined, spawnOptions.signal);
    if (role === "write" && !externalHarness) {
      await writeTeamsDebugEvent(safeTeamName, "write-agent.spawn.success", {
        agentName: safeName, cwd, requestedRole: role, model: chosenModel,
        modelSource: resolved.modelSource, thinking: chosenThinking ?? null,
        activeWriteCount: activeCount, maxConcurrent: capacity.maxConcurrent,
        queueOverflow: capacity.queueOverflow, terminalId: null, mode: "in-process",
        debugLogPath: debugLogPath ?? null,
      }, settings);
    }
    options.renderReadAgentStatus();
    const debugSuffix = debugLogPath ? ` Debug log: ${debugLogPath}.` : "";
    return {
      content: [{ type: "text", text: `${role === "write" ? "Edit agent" : "Read teammate"} ${params.name} ${externalHarness ? externalHarness.kind === "agy" ? "is starting native Antigravity" : `is starting ${externalHarness.kind} in Herdr` : "started in-process and is followable from Pi"}.${debugSuffix}` }],
      details: spawnResolutionDetails(member, params, resolved, {
        mode: externalHarness ? "external-harness" : "in-process", terminalId: null, queued: false, debugLogPath, sessionContextAvailable,
      }),
    };
    } finally {
      if (!nestedNameReservationTransferred) {
        releaseNestedReadName(safeTeamName, safeName, nestedNameReservationId);
      }
    }
  }

  async function handleOrchestrationRequest(payload: any): Promise<void> {
    const requestId = payload?.requestId;
    const type = String(payload?.type || "");
    const params = payload?.params || {};
    const requestCtx = payload?.ctx;
    const ctx = requestCtx || options.getSessionCtx?.();

    try {
      if (type === "spawn_agent" || type === "spawn_teammate_once") rejectDirectModelSelection(params, type);
      if (requestCtx) options.setSessionCtx?.(requestCtx);
      if (options.isTeammate) throw new Error("Teammates cannot satisfy orchestration requests directly.");
      if (!ctx) throw new Error("No active lead session context is available for orchestration request. If pi-extended-teams was registered after session_start, include the current Pi command context as payload.ctx.");

      if (type === "ensure_team" || type === "spawn_teammate_once") {
        await requireSettledPublicScope(paths.sanitizeName(params.team_name));
      }
      if (type === "ensure_team") {
        const safeTeamName = paths.sanitizeName(params.team_name);
        if (teams.teamExists(safeTeamName)) {
          const config = await teams.readConfig(safeTeamName);
          options.adoptTeamAsLead(safeTeamName, ctx);
          emitOrchestrationResponse(requestId, type, { ok: true, details: { config, created: false, idempotent: true } });
          return;
        }

        if (params.default_model || params.model || params.thinking || params.role) {
          throw new Error("ensure_team must use default_model_slot only; direct model, thinking, or role is not allowed.");
        }
        const level = requireFavoriteModelLevel(loadSettings({ projectDir: ctx.cwd }), params.default_model_slot || "read-review");
        const { availableModels } = await getModelSelectionState(ctx, ctx.cwd, [level.model]);
        const defaultModel = requireQualifiedKnownModel(level.model, availableModels, "default_model_slot");
        if (!defaultModel) throw new Error(`Favorite level ${level.slot} resolved to unavailable model ${level.model}.`);
        const result = await teams.ensureTeam({
          name: safeTeamName,
          sessionId: "local-session",
          leadAgentId: "lead-agent",
          description: params.description,
          defaultModel,
          metadata: operationMetadataFromParams(params),
        });
        options.adoptTeamAsLead(safeTeamName, ctx);
        emitOrchestrationResponse(requestId, type, { ok: true, details: { config: result.config, created: result.created, idempotent: true } });
        return;
      }

      if (type === "spawn_teammate_once") {
        const safeTeamName = paths.sanitizeName(params.team_name);
        if (!teams.teamExists(safeTeamName)) throw new Error(`Team ${params.team_name} does not exist`);
        options.adoptTeamAsLead(safeTeamName, ctx);
        const prepared = params.continue_from === undefined ? params : { ...params, name: freshContinuationName(params.name || "agent") };
        const result = await spawnTeammate(prepared, ctx, {
          once: true,
          allowNestedReadAgents: params.allow_nested_read_agents === true,
        });
        emitOrchestrationResponse(requestId, type, { ok: true, details: result.details, content: result.content });
        return;
      }

      if (type === "spawn_agent") {
        const result = await spawnPublicAgent(params, ctx);
        emitOrchestrationResponse(requestId, type, { ok: true, details: result.details, content: result.content });
        return;
      }

      throw new Error(`Unsupported orchestration request type: ${type}`);
    } catch (error) {
      emitOrchestrationResponse(requestId, type, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  pi.events?.on?.("pi-extended-teams:orchestration-request", (payload: any) => {
    if (payload?.type !== "ensure_team" && payload?.type !== "spawn_teammate_once") return handleOrchestrationRequest(payload);
    const targetTeam = String(payload?.params?.team_name || "");
    return trackAdmission(targetTeam, () => withPublicScope(targetTeam, () => handleOrchestrationRequest(payload)))
      .catch(error => emitOrchestrationResponse(payload?.requestId, payload?.type, { ok: false, error: error instanceof Error ? error.message : String(error) }));
  });

  function requireUniquePeerNames(names: string[]): void {
    if (new Set(names.map(name => name.toLowerCase())).size !== names.length) {
      throw new Error("Duplicate agent names in the same batch.");
    }
  }

  function generatedAgentName(index?: number): string {
    const position = index === undefined ? "" : `-${index + 1}`;
    return `agent-${Date.now().toString(36)}${position}-${crypto.randomUUID().slice(0, 8)}`;
  }

  function spawnPublicAgent(params: any, ctx: any, signal?: AbortSignal): Promise<{ content: any[]; details: any }> {
    const targetTeam = currentSessionAgentGroupName(ctx);
    return trackAdmission(targetTeam, () => withPublicScope(targetTeam, () => spawnPublicAgentInScope(params, ctx, signal)));
  }

  async function spawnPublicAgentInScope(params: any, ctx: any, signal?: AbortSignal): Promise<{ content: any[]; details: any }> {
    if (options.isTeammate) throw new Error("Only the lead session can spawn agents.");
    if (!ctx) throw new Error("No active Pi session context is available for spawn_agent.");

    const { replaces, ...assignment } = withTier(params, "spawn_agent");
    params = assignment;
    const earlier = earlierAgent(replaces);
    const initialHarness = externalHarnessForSpawn(params, ctx);
    const agySnapshot = initialHarness?.kind === "agy" ? initialHarness : undefined;
    params = { ...params, checkpoint: createCheckpointAssignment(params.checkpoint, params.prompt, params.continue_from)?.policy };
    const name = paths.sanitizeName(params.continue_from === undefined ? params.name || generatedAgentName() : freshContinuationName(params.name || "agent"));
    const sessionDefaultModel = agySnapshot ? undefined : configuredFavoriteModelForSpawn(params, ctx);
    const sessionName = await ensureCurrentSessionAgentGroup(ctx, sessionDefaultModel);
    const result = await spawnTeammate({
      ...params,
      name,
      team_name: sessionName,
    }, ctx, { allowNestedReadAgents: params.allow_nested_read_agents === true, signal, agySnapshot });

    const outcome = result.details.queued
      ? `Agent ${name} queued at position ${result.details.queuePosition}.`
      : `Agent ${name} started (${result.details.role}, ${result.details.mode || "in-process"}).`;
    return {
      content: [{ type: "text", text: `${outcome}\n${AGENT_WAIT_CONTRACT}${choiceNotes([earlier])}` }],
      details: { ...result.details, name, session: sessionName },
    };
  }

  const nestedReadAgentParams = {
    name: Type.Optional(Type.String({ description: "Stable child name. Defaults to a generated name." })),
    prompt: Type.String({ description: "Read-only assignment and required report shape." }),
    tier: StringEnum(TIERS, { description: "How hard the question is." }),
  };
  const nestedSwarmAgentParams = {
    name: Type.Optional(Type.String({ description: "Stable child name. Defaults to a generated name." })),
    prompt: Type.String({ description: "Read-only assignment and required report shape." }),
    tier: Type.Optional(StringEnum(TIERS, { description: "How hard the question is, or inherit defaults.tier." })),
  };

  function spawnNestedReadAgent(params: any, binding: NestedReadAgentToolBinding, context = "spawn_agent", peerPlan?: string) {
    return trackAdmission(binding.teamName, () => spawnNestedReadAgentInScope(params, binding, context, peerPlan));
  }

  async function spawnNestedReadAgentInScope(
    params: any,
    binding: NestedReadAgentToolBinding,
    context = "spawn_agent",
    peerPlan?: string,
  ): Promise<{ content: any[]; details: any }> {
    params = nestedTier(params);
    rejectUnexpectedNestedParams(params, ["name", "prompt", "model_slot"], context);
    requireNestedReadSpawnLevel(params, context);
    if (options.isHostAttached?.() === false) await options.waitForHost?.();
    await assertNestedParentAuthorized(binding.teamName, binding.parent.name, binding.parentRunId, binding.parent.cwd);
    const name = paths.sanitizeName(params.name || generatedAgentName());
    const result = await spawnTeammate({
      name,
      prompt: params.prompt,
      model_slot: params.model_slot,
      team_name: binding.teamName,
      cwd: binding.parent.cwd,
    }, options.isHostAttached ? options.getSessionCtx?.() ?? binding.outerCtx : binding.outerCtx, {
      peerPlan,
      nestedParent: {
        teamName: binding.teamName,
        name: binding.parent.name,
        lifecycleRunId: binding.parentRunId,
        cwd: binding.parent.cwd,
      },
    });
    return {
      content: [...result.content, { type: "text", text: AGENT_WAIT_CONTRACT }],
      details: { ...result.details, name, session: binding.teamName },
    };
  }

  function createNestedReadAgentTools(binding: NestedReadAgentToolBinding): any[] {
    if (!isEligibleNestedReadParent(binding.parent)
      || binding.parent.lifecycleRunId !== binding.parentRunId
      || binding.parent.delegationDepth !== 0) {
      return [];
    }

    const statusScope: AgentStatusScope = {
      parentName: binding.parent.name,
      parentRunId: binding.parentRunId,
      parentStartedAt: binding.parent.joinedAt,
    };

    return [
      statusTool(statusScope, binding.teamName),
      {
        name: "spawn_agent",
        label: "Spawn Read Agent",
        description: "Spawn one depth-1 read-only child in this writer's team and cwd. The child reports back to this writer and cannot delegate.",
        parameters: Type.Object(nestedReadAgentParams, { additionalProperties: false }),
        async execute(_toolCallId: string, params: any) {
          return spawnNestedReadAgent(params, binding);
        },
      },
      {
        name: "spawn_swarm_agents",
        label: "Spawn Read Swarm Agents",
        description: "Spawn any number of depth-1 read-only children in this writer's team and cwd, subject to the team's global read capacity and queue. Children report back to this writer and cannot delegate.",
        parameters: Type.Object({
          defaults: Type.Optional(Type.Object({
            tier: Type.Optional(StringEnum(TIERS, { description: "Shared tier." })),
          }, { additionalProperties: false })),
          agents: Type.Array(Type.Object(nestedSwarmAgentParams, { additionalProperties: false }), { description: "Read-only child assignments." }),
        }, { additionalProperties: false }),
        async execute(_toolCallId: string, params: any) {
          rejectUnexpectedNestedParams(params, ["defaults", "agents"], "spawn_swarm_agents");
          const defaults = nestedTier(params.defaults || {});
          rejectUnexpectedNestedParams(defaults, ["model_slot"], "spawn_swarm_agents defaults");
          if (!Array.isArray(params.agents) || params.agents.length === 0) {
            throw new Error("spawn_swarm_agents requires at least one read-only child.");
          }
          const mergedAgents = params.agents.map((input: any, index: number) => {
            const agent = nestedTier(input);
            rejectUnexpectedNestedParams(agent, ["name", "prompt", "model_slot"], `spawn_swarm_agents agent ${index + 1}`);
            const merged = mergeSwarmAgentParams(defaults, agent);
            requireNestedReadSpawnLevel(merged, `spawn_swarm_agents agent ${merged.name || index + 1}`);
            return merged;
          });
          await assertNestedParentAuthorized(binding.teamName, binding.parent.name, binding.parentRunId, binding.parent.cwd);

          const names = mergedAgents.map((agent: any, index: number) => paths.sanitizeName(agent.name || generatedAgentName(index)));
          requireUniquePeerNames(names);
          const peerPlan = formatPeerPlan(binding.parent.name, mergedAgents.map((agent: any, index: number) => ({
            name: names[index], modelSlot: agent.model_slot,
          })));
          const spawned: any[] = [];
          const failed: Array<{ name: string; error: string }> = [];
          for (let index = 0; index < mergedAgents.length; index += 1) {
            const merged = mergedAgents[index];
            const name = names[index];
            try {
              const result = await spawnNestedReadAgent({ ...merged, name }, binding, `spawn_swarm_agents agent ${name}`, peerPlan);
              spawned.push({ ...result.details, name });
            } catch (error) {
              failed.push({ name, error: error instanceof Error ? error.message : String(error) });
            }
          }

          const lines = [`Spawned ${spawned.length}/${params.agents.length} nested read agents.`];
          for (const item of spawned) lines.push(`- ${item.name}: ${item.queued ? "queued" : "started"}`);
          for (const item of failed) lines.push(`- ${item.name}: failed — ${item.error}`);
          lines.push(AGENT_WAIT_CONTRACT);
          return { content: [{ type: "text", text: lines.join("\n") }], details: { session: binding.teamName, spawned, failed } };
        },
      },
    ];
  }

  pi.registerTool(statusTool());

  pi.registerTool({
    ...publicTeamToolMetadata.spawn_agent,
    async execute(_toolCallId: string, params: any, _signal: AbortSignal, _onUpdate: any, ctx: any) {
      return spawnPublicAgent(params, ctx, _signal);
    },
  });

  pi.registerTool({
    ...publicTeamToolMetadata.spawn_swarm_agents,
    async execute(_toolCallId: string, params: any, _signal: AbortSignal, _onUpdate: any, ctx: any) {
      return trackAdmission(currentSessionAgentGroupName(ctx), async () => {
        if (options.isTeammate) throw new Error("Only the lead session can spawn agents.");
        if (!ctx) throw new Error("No active Pi session context is available for spawn_swarm_agents.");
        rejectDirectModelSelection(params, "spawn_swarm_agents");
        const defaultsHaveTier = hasOwnParam(params.defaults, "tier");
        if (!defaultsHaveTier) rejectDirectModelSelection(params.defaults, "spawn_swarm_agents defaults");
        if (!Array.isArray(params.agents) || params.agents.length === 0) throw new Error("spawn_swarm_agents requires at least one agent.");

        const groupPolicy = normalizeCompletionGroupPolicy(params.completion_group);
        const sessionId = getPiSessionId(ctx);
        if (groupPolicy && (!sessionId || !_toolCallId?.trim())) throw new Error("Completion groups require a bound session and runtime submission identity.");
        const agySnapshots: Array<Member["externalHarness"]> = [];
        const earlierAgents: Array<EarlierAgent | undefined> = [];
        const mergedAgents = params.agents.map((agent: any, index: number) => {
          const label = `spawn_swarm_agents agent ${index + 1}`;
          if (!defaultsHaveTier && !hasOwnParam(agent, "tier")) rejectDirectModelSelection(agent, label);
          const { replaces, ...merged } = withTier(mergeSwarmAgentParams(params.defaults || {}, agent), label);
          earlierAgents.push(earlierAgent(replaces));
          const profile = externalHarnessForSpawn({ ...merged, ...(groupPolicy ? { completion_group: groupPolicy } : {}) }, ctx);
          agySnapshots[index] = profile?.kind === "agy" ? profile : undefined;
          merged.checkpoint = createCheckpointAssignment(merged.checkpoint, merged.prompt, merged.continue_from)?.policy;
          if (merged.continue_from !== undefined) merged.name = freshContinuationName(merged.name || "agent", JSON.stringify([sessionId, _toolCallId, index, merged.continue_from]));
          return merged;
        });
        const defaultModel = agySnapshots[0] ? undefined : configuredFavoriteModelForSpawn(mergedAgents[0], ctx, "spawn_swarm_agents");
        for (let index = 0; index < mergedAgents.length; index += 1) {
          if (!agySnapshots[index]) configuredFavoriteModelForSpawn(mergedAgents[index], ctx, `spawn_swarm_agents agent ${mergedAgents[index].name || index + 1}`);
        }
        const sessionName = await ensureCurrentSessionAgentGroup(ctx, defaultModel);
        const names = mergedAgents.map((agent: any, index: number) => paths.sanitizeName(agent.name || (groupPolicy
          ? `agent-${crypto.createHash("sha256").update(`${_toolCallId}:${index}`).digest("hex").slice(0, 12)}`
          : generatedAgentName(index))));
        requireUniquePeerNames(names);
        let group: CompletionGroup | undefined;
        if (groupPolicy && sessionId) {
          const identity = { teamName: sessionName, sessionId, submissionId: `tool:${_toolCallId}` };
          const groupId = completionGroupIdentity(identity);
          options.onCompletionGroupUse?.(groupId);
          const config = await teams.readConfig(sessionName);
          const reports = await listStoredTeamReportEvents(sessionName);
          const inbox = await messaging.readInbox(sessionName, "team-lead", false, false);
          const entries = ctx.sessionManager?.getBranch?.() ?? [];
          const references = [...config.members.map(member => member.completionGroup),
            ...readQueue(sessionName).map(queued => queued.member.completionGroup),
            ...reports.map(report => report.completionGroup), ...inbox.map(message => message.metadata?.completionGroup),
            ...entries.map((entry: any) => entry.message?.details?.completionGroup)];
          if (references.some(binding => binding?.groupId === groupId)) new CompletionGroup(sessionName, groupId).read();
          group = await CompletionGroup.create({ ...identity, policy: groupPolicy, members: mergedAgents.map((agent: any, index: number) => ({
            name: names[index],
            assignmentKey: crypto.createHash("sha256").update(JSON.stringify([agent, ctx.cwd])).digest("hex"),
            suppressed: sessionName.startsWith("prompt-build-") || shouldSuppressLeadReportInjection(agent),
          })) });
          if (group && !group.created) return {
            content: [{ type: "text", text: `Completion group ${group.groupId} already exists; no assignments replayed. State: ${group.journalPath}\n${AGENT_WAIT_CONTRACT}` }],
            details: { session: sessionName, completionGroup: { groupId: group.groupId, journalPath: group.journalPath },
              idempotent: true, spawned: [], failed: [], members: group.read().members },
          };
        }
        const peerPlan = formatPeerPlan("team-lead", mergedAgents.map((agent: any, index: number) => ({
          name: names[index], modelSlot: agent.model_slot,
        })));
        const spawned: any[] = [];
        const failed: Array<{ name: string; error: string }> = [];

        for (let index = 0; index < mergedAgents.length; index += 1) {
          const merged = mergedAgents[index];
          const name = names[index];
          try {
            const result = await spawnTeammate({
              ...merged,
              name,
              team_name: sessionName,
            }, ctx, { peerPlan, allowNestedReadAgents: merged.allow_nested_read_agents === true, completionGroup: group?.binding(index), signal: _signal, agySnapshot: agySnapshots[index] });
            spawned.push({ ...result.details, name });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            failed.push({ name, error: message });
            if (group) await group.apply({ type: "rejected", ...group.binding(index), runId: group.read().members[index].runId, reason: message });
          }
        }
        if (group) {
          await group.seal();
          await enqueueCompletionGroupDeliveries(group);
        }

        const lines = [`Spawned ${spawned.length}/${params.agents.length} agents in the current Pi session.`];
        for (const item of spawned) lines.push(`- ${item.name}: ${item.queued ? `queued at position ${item.queuePosition}` : `${item.role}, ${item.mode || "in-process"}`}`);
        for (const item of failed) lines.push(`- ${item.name}: failed — ${item.error}`);
        lines.push(AGENT_WAIT_CONTRACT);
        const notes = choiceNotes(earlierAgents.filter((_name, index) => !failed.some(item => item.name === names[index])));
        return { content: [{ type: "text", text: `${lines.join("\n")}${notes}` }], details: { session: sessionName, spawned, failed,
          ...(group ? { completionGroup: { groupId: group.groupId, journalPath: group.journalPath } } : {}) } };
      });
    },
  });

  return {
    createNestedReadAgentTools,
    nestedChildSnapshot,
    pendingAdmissionCount,
    listPublicQueuedSpawns: teamName => readQueue(teamName).map(queued => ({
      ...queuedRosterFields(queued), id: queued.id, queuedAt: queued.requestedAt, launchCommitted: queued.launchCommitted,
    })),
    closeAdmission,
    hasPendingWork: () => (
      admissions.size > 0
      || queuedReadSpawnsByTeam.size > 0
      || checkpointAdmissions.size > 0
      || readQueueDrainingTeams.size > 0
    ),
    resumeQueues: () => { for (const teamName of queuedReadSpawnsByTeam.keys()) void drainQueuedReadSpawns(teamName); },
    cancelQueuedAgent: (teamName, agentName) => {
      // Retain the entry for admission bookkeeping, but let active teardown own cancellation after launch commits.
      if (readQueue(teamName).some(queued => queued.member.name === agentName && queued.launchCommitted)) return false;
      const pending = cancelCheckpointAdmission(teamName, agentName);
      const removed = removeQueuedReadSpawnsByName(teamName, agentName);
      return pending || removed.some(item => item.groupSettlement)
        ? Promise.all([pending, ...removed.map(item => item.groupSettlement)]).then(() => !!pending || removed.length > 0)
        : removed.length > 0;
    },
  };
}
