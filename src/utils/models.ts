import { THINKING_LEVEL_NAMES, type ThinkingLevelName } from "./thinking-levels";
import type { ReportResult } from "../results/report-result";
import type { CheckDefinition } from "../results/check-policy";
import type { RepairPolicy } from "../results/repair-policy";
import type { CompletionGroupBinding } from "../results/completion-group";
import type { CheckpointAssignment } from "../results/checkpoint-assignment";
import type { SpecialistCheckpoint } from "../results/specialist-checkpoint";
import type { ExternalHarnessProfile } from "./external-harness-config";

export const THINKING_LEVELS = THINKING_LEVEL_NAMES;
export type ThinkingLevel = ThinkingLevelName;

export interface Member {
  agentId: string;
  name: string;
  agentType: string;
  model?: string;
  joinedAt: number;
  tmuxPaneId: string;
  herdrPaneId?: string;
  windowId?: string;
  cwd: string;
  subscriptions: any[];
  prompt?: string;
  /** Runtime-owned planned-peer context, retained across queued admission. */
  peerPlan?: string;
  color?: string;
  thinking?: ThinkingLevel;
  planModeRequired?: boolean;
  assignedChecks?: CheckDefinition[];
  repairPolicy?: RepairPolicy;
  checkpointAssignment?: CheckpointAssignment;
  completionGroup?: CompletionGroupBinding;
  backendType?: string;
  /** Explicit global profile snapshot; absent means native Pi execution. */
  externalHarness?: ExternalHarnessProfile;
  isActive?: boolean;
  /** Optional programmatic orchestration/idempotency metadata. */
  metadata?: Record<string, any>;
  /** Authoritative identity for one admitted lifecycle run. Never stored in user metadata. */
  lifecycleRunId?: string;
  /** Runtime-owned delegation depth. Public lead spawns are depth 0; restricted children are depth 1. */
  delegationDepth?: number;
  /** Lead-approved opt-in for restricted nested read delegation. */
  allowNestedReadAgents?: boolean;
  /** Lead-approved lazy access to a filtered active-branch session snapshot. */
  sessionContext?: "lazy";
  /** Runtime-owned parent identity for a restricted nested read child. */
  parentAgentName?: string;
  /** Runtime-owned parent lifecycle identity for a restricted nested read child. */
  parentLifecycleRunId?: string;
  /** Tool role; execution may be in-process or in a terminal pane. */
  role?: "read" | "write";
  /** Optional category preset name from settings.json. */
  category?: string;
  /** Optional favorite model slot selected at spawn time. */
  modelSlot?: string;
  /** Admitted model preset (economy|balanced|quality|critical); absent for legacy favorites. */
  preset?: string;
  /** How the preset was chosen: "auto" | "manual" | "default". */
  presetSource?: string;
  /** Preset selected before escalation, when it differs or was recorded at admission. */
  initialPreset?: string;
  /** Short escalation reason code. */
  escalationReason?: string;
  /** Agent that requested this read helper; final reports are delivered there. */
  requestedBy?: string;
  /** Marks extension-managed helper agents with special delivery/cleanup semantics. */
  helperKind?: "read_helper";
}

export interface TeamConfig {
  name: string;
  description: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId: string;
  members: Member[];
  defaultModel?: string;
  separateWindows?: boolean;
  /** Optional programmatic orchestration/idempotency metadata. */
  metadata?: Record<string, any>;
}

export interface TaskFile {
  id: string;
  subject: string;
  description: string;
  activeForm?: string;
  status: "pending" | "planning" | "in_progress" | "completed" | "deleted";
  plan?: string;
  planFeedback?: string;
  blocks: string[];
  blockedBy: string[];
  owner?: string;
  /** Monotonic task version for guarded programmatic updates. */
  version?: number;
  createdAt?: string;
  updatedAt?: string;
  metadata?: Record<string, any>;
}

export interface InboxMessage {
  id?: string;
  from: string;
  text: string;
  timestamp: string;
  read: boolean;
  summary?: string;
  color?: string;
  operationId?: string;
  workflowRunId?: string;
  metadata?: Record<string, any>;
}

export interface TeamReportEvent {
  id: string;
  teamName: string;
  agentName: string;
  role?: string;
  status: "completed" | "failed";
  checkpoint?: { id: string; draft?: SpecialistCheckpoint };
  completionGroup?: CompletionGroupBinding;
  result?: ReportResult;
  report: string;
  summary?: string;
  reportPath?: string;
  createdAt: number;
  startedAt?: number;
  elapsedMs?: number;
  tokensUsed?: number;
  costUsd?: number;
  model?: string;
  thinking?: string;
  modelSlot?: string;
  preset?: string;
  presetSource?: string;
  initialPreset?: string;
  escalationReason?: string;
  color?: string;
  requestedBy?: string;
  source: "read-agent" | "write-agent" | "lead-inbox" | "tool" | "workflow" | "external-harness";
  operationId?: string;
  workflowRunId?: string;
  metadata?: Record<string, any>;
}
