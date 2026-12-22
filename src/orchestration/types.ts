import type { AgentRuntimeStatus } from "../utils/runtime";
import type { ActiveAgentPhase, projectAgentStatus } from "./status-projection";
import type { QueuedWriteSpawn } from "../utils/write-queue";
import type { FileClaim } from "../utils/claims";
import type { InboxMessage, Member, TaskFile, TeamConfig, TeamReportEvent, ThinkingLevel } from "../utils/models";
import type { FavoriteModelSlot } from "../utils/settings";
import type { CheckDefinition } from "../results/check-policy";
import type { RepairPolicy } from "../results/repair-policy";
import type { CheckpointPolicyInput } from "../results/checkpoint-policy";
import type { ObservedTeamReportEvent } from "../utils/report-events";

export type { InboxMessage, Member, TaskFile, TeamConfig, TeamReportEvent, ThinkingLevel, FavoriteModelSlot };

export interface OrchestrationOperationMetadata {
  operationId?: string;
  workflowRunId?: string;
  metadata?: Record<string, any>;
}

export const ROSTER_SNAPSHOT_VERSION = 1 as const;
export const ROSTER_SNAPSHOT_REQUEST_EVENT = "pi-extended-teams:roster-snapshot-request" as const;
export const ROSTER_CHANGED_EVENT = "pi-extended-teams:roster-changed" as const;

export type RosterCompleteness = "ready" | "partial";
export type RosterEntryKind = "active" | "queued" | "stopping" | "attention";
export type RosterEntrySource = "in-process" | "external-harness" | "terminal" | "queue" | "fence";
export type RosterEntryPhase = ActiveAgentPhase | "queued" | "dead";
export type RosterErrorClass = "stalled" | "quarantined"
  | "persistence-failed" | "runtime-error" | "dead" | "corrupt-fence";

export interface RosterContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface RosterAgentEntry {
  /** Assignment identity: a lifecycle run, queue ID, or otherwise unbound fence. */
  id: string;
  runId?: string;
  queueId?: string;
  name: string;
  role: string;
  source: RosterEntrySource;
  kind: RosterEntryKind;
  phase: RosterEntryPhase;
  health: ReturnType<typeof projectAgentStatus>["health"] | "queued";
  model?: string;
  modelSlot?: string;
  thinking?: string;
  parentAgentName?: string;
  parentRunId?: string;
  groupId?: string;
  activeToolName?: string;
  /** Explicit progress only; single line, bounded to 120 characters. */
  progress?: string;
  progressUpdatedAt?: number;
  awaitingReply?: boolean;
  blockedBy?: "fence" | "capacity";
  /** Stable classification, never a raw error. */
  errorClass?: RosterErrorClass;
  startedAt?: number;
  queuedAt?: number;
  lastActivityAt?: number;
  tokensUsed?: number;
  contextUsage?: RosterContextUsage;
}

export type RosterTerminalStatus = "completed" | "failed" | "cancelled";
export type RosterTerminalOutcome = "succeeded" | "blocked" | "failed" | "cancelled";

export interface RosterTerminalEntry {
  /** Lifecycle run ID, queue identity, or durable report ID. */
  id: string;
  runId?: string;
  queueId?: string;
  name: string;
  role: string;
  status: RosterTerminalStatus;
  outcome?: RosterTerminalOutcome;
  /** Explicit summary only; single line, bounded to 160 characters. */
  summary?: string;
  model?: string;
  modelSlot?: string;
  thinking?: string;
  parentAgentName?: string;
  parentRunId?: string;
  groupId?: string;
  startedAt?: number;
  completedAt: number;
  elapsedMs?: number;
  tokensUsed?: number;
}

export interface RosterCounts {
  active: number;
  queued: number;
  stopping: number;
  attention: number;
  /** In-flight top-level spawn admissions (may briefly overlap newly committed entries until the spawn call settles). */
  pendingAdmissions: number;
  /** Active + queued + stopping + pending admissions; excludes attention. */
  outstanding: number;
}

export interface RosterSnapshot {
  version: typeof ROSTER_SNAPSHOT_VERSION;
  sessionId: string;
  teamName: string | null;
  revision: number;
  observedAt: number;
  completeness: RosterCompleteness;
  counts: RosterCounts;
  entries: RosterAgentEntry[];
  truncated: boolean;
  recent: RosterTerminalEntry[];
}

/** Sent on the root event bus; a matching observer fills result synchronously. */
export interface RosterSnapshotRequest {
  version: typeof ROSTER_SNAPSHOT_VERSION;
  sessionId: string;
  result?: RosterSnapshot;
}

/** Invalidation notice; consumers can query the committed snapshot synchronously. */
export interface RosterChangedEvent {
  version: typeof ROSTER_SNAPSHOT_VERSION;
  sessionId: string;
  teamName: string | null;
  revision: number;
}

export type TeammateHealth = "lead" | ReturnType<typeof projectAgentStatus>["health"];

export interface TeammateObservation {
  teamName: string;
  agentName: string;
  member: Member;
  role: string;
  alive: boolean | null;
  health: TeammateHealth;
  phase?: ActiveAgentPhase | "lead";
  error?: string;
  unreadCount: number;
  agentLoopReady: boolean;
  hasRecentHeartbeat: boolean;
  startupStalled: boolean;
  runtime: AgentRuntimeStatus | null;
}

export interface TeamObservation {
  teamName: string;
  config: TeamConfig;
  members: TeammateObservation[];
  tasks: TaskFile[];
  claims: FileClaim[];
  writeQueue: QueuedWriteSpawn[];
  reports: ObservedTeamReportEvent[];
}

export interface ObserveRuntimeOptions {
  terminal?: { isAlive?(terminalId: string): boolean } | null;
  runningReadAgents?: Map<string, unknown>;
  readAgentKey?: (teamName: string, agentName: string) => string;
  now?: number;
  reportLimit?: number;
}

export interface EnsureTeamRequest extends OrchestrationOperationMetadata {
  teamName: string;
  description?: string;
  /** Intent tier used for the team's internal default model. Defaults to read-review. */
  defaultModelSlot?: FavoriteModelSlot;
  sessionId?: string;
  leadAgentId?: string;
  separateWindows?: boolean;
}

export interface EnsureTeamResponse {
  config: TeamConfig;
  created: boolean;
}

export interface SpawnTeammateOnceRequest extends OrchestrationOperationMetadata {
  teamName: string;
  name: string;
  prompt: string;
  cwd: string;
  /** Required intent tier; selects read/write behavior, configured model, and thinking. */
  modelSlot: FavoriteModelSlot;
  checks?: CheckDefinition[];
  repair?: RepairPolicy;
  checkpoint?: CheckpointPolicyInput;
  continueFrom?: string;
  planModeRequired?: boolean;
  color?: string;
}

export type SpawnTeammateOnceStatus = "existing" | "queued" | "started" | "not_started";
export type TeammateModelSource = "favorite-slot" | "existing" | "queued";

export interface TeammateResolutionDetails {
  requestedRole?: "read" | "write";
  role?: "read" | "write" | string;
  resolvedRole?: "read" | "write" | string;
  requestedModelSlot?: FavoriteModelSlot | string | null;
  modelSlot?: FavoriteModelSlot | string | null;
  model?: string | null;
  thinking?: ThinkingLevel | string | null;
  modelSource?: TeammateModelSource | string;
}

export interface SpawnTeammateOnceStartResult {
  member?: Member;
  queued?: QueuedWriteSpawn;
  details?: TeammateResolutionDetails & Record<string, any>;
}

export interface SpawnTeammateOnceOptions {
  start?: (request: SpawnTeammateOnceRequest) => Promise<SpawnTeammateOnceStartResult>;
}

export interface SpawnTeammateOnceResponse {
  status: SpawnTeammateOnceStatus;
  member?: Member;
  queued?: QueuedWriteSpawn;
  details?: Record<string, any>;
}

export type SpawnTeammatesOnceResponse = SpawnTeammateOnceResponse[];

export interface SendMessageOnceRequest extends OrchestrationOperationMetadata {
  teamName: string;
  fromName: string;
  toName: string;
  text: string;
  summary: string;
  color?: string;
  operationId: string;
}

export interface BroadcastMessageOnceRequest extends OrchestrationOperationMetadata {
  teamName: string;
  fromName: string;
  text: string;
  summary: string;
  color?: string;
  operationId: string;
}
