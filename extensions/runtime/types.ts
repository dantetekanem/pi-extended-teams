import type { AgentSession } from "@mariozechner/pi-coding-agent";
import type { ReportResult } from "../../src/results/report-result";
import type { ContextUsageSnapshot, RuntimeError } from "../../src/utils/runtime";
import type { ManagedReadAgentLifecycleState } from "../agents/read-agent-session-lifecycle";

export interface RunningReadAgent extends ManagedReadAgentLifecycleState {
  runId: string;
  name: string;
  teamName: string;
  parentAgentName?: string;
  parentRunId?: string;
  groupId?: string;
  startedAt: number;
  tokensUsed: number;
  contextUsage?: ContextUsageSnapshot;
  status: "starting" | "thinking" | "working" | "finishing";
  recentEvents: string[];
  lastActivityAt: number;
  /** Exact tool calls and other work spans that must not be idle-stopped. */
  activeWork?: Set<string>;
  activeToolName?: string;
  /** Monotonic identity for the current nested AgentSession turn. */
  operationGeneration?: number;
  /** Present only while the matching AgentSession turn is active. */
  activeOperationGeneration?: number;
  /** Settles only after the exact active AgentSession turn has unwound. */
  activeOperationSettlementPromise?: Promise<void>;
  /** Marks the exact active turn for an expected command interruption. */
  interruptRequestedGeneration?: number;
  /** Coalesces cancellation of the active turn without exposing teardown state. */
  operationInterruptPromise?: Promise<void>;
  /** Latest settled turn observed by the runner while waiting for post-interrupt work. */
  completedOperationGeneration?: number;
  completedOperationInterrupted?: boolean;
  completedOperationError?: unknown;
  operationAwaitingResume?: boolean;
  /** A question this agent cannot go on without, still unanswered when its reply wait ended. It stays alive until a reply. */
  awaitingReply?: { messageId: string; recipient: string };
  lastError?: RuntimeError;
  idleNudgeLevel?: "soft" | "hard";
  role?: string;
  model?: string;
  thinking?: string;
  modelSlot?: string;
  preset?: string;
  presetSource?: string;
  initialPreset?: string;
  escalationReason?: string;
  latestAssistantSnippet?: string;
  assistantProgressNormalizedTail?: string;
  assistantProgressTailTruncated?: boolean;
  assistantProgressContentIndex?: number;
  assistantProgressNeedsSeparator?: boolean;
  assistantProgressIncrementalUnsafe?: boolean;
  latestProgress?: string;
  progressUpdatedAt?: number;
  /** Remove the private child transcript only after durable successful reporting and session disposal. */
  cleanupPrivateSessionOnFinalize?: boolean;
  /** Fail finalization closed so runtime, member, fence, and transcript remain recoverable. */
  finalizationBlockedReason?: string;
  /** Optional accounting observer, called only after exact successful lifecycle settlement. */
  onCostSettled?(): void;
  session?: AgentSession;
  inbox?: import("../../src/utils/agent-inbox").AgentInbox;
  externalControl?: {
    stop(): Promise<void>;
    message(content: string): Promise<void>;
    interrupt(): Promise<void>;
    focus(): Promise<void>;
  };
  moveToHerdr?(): Promise<void>;
  finished?: Promise<void>;
}

export type AgentReportSource =
  | "external-harness"
  | "report_and_exit"
  | "persisted-report_and_exit"
  | "assistant-text"
  | "persisted-assistant-text"
  | "irrecoverable-empty"
  | "runtime-failure";

export interface CompletedAgentReport {
  name: string;
  role: string;
  status: "completed" | "failed";
  result?: ReportResult;
  report: string;
  summary?: string;
  completedAt: number;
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
  initialPrompt?: string;
  reportSource?: AgentReportSource;
  recoveryAttempted?: boolean;
  recoverySessionId?: string;
  recoverySessionFile?: string;
  source: "read-agent" | "lead-inbox" | "report-event";
}
