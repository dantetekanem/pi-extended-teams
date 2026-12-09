import { Type } from "@sinclair/typebox";
import * as teams from "../../src/utils/teams";
import * as runtime from "../../src/utils/runtime";
import * as messaging from "../../src/utils/messaging";
import * as reportEvents from "../../src/utils/report-events";
import * as paths from "../../src/utils/paths";
import { formatTeammateStatusForModel, renderTeammateStatus } from "../ui/renderers";
import type { RunningReadAgent } from "../runtime/types";
import type { Member } from "../../src/utils/models";
import type { ReadAgentTeardownResult } from "../agents/read-agent-session-lifecycle";
import type { ShutdownTeammateOptions } from "../team/lifecycle";
import { readLifecycleTombstone } from "../../src/utils/lifecycle-tombstone";
import type { TeammateInterruptResult } from "../runtime/teammate-interrupt";
import { effectiveTaskOutcome } from "../../src/results/report-result";

export interface TaskRuntimeToolsOptions {
  isTeammate: boolean;
  terminal: any;
  runningReadAgents: Map<string, RunningReadAgent>;
  readAgentKey(teamName: string, agentName: string): string;
  interruptTeammate?(agentName: string): Promise<TeammateInterruptResult>;
  onAgentStopped?(teamName: string, info: {
    runId?: string; name: string; role: string; model?: string; modelSlot?: string; thinking?: string;
    parentAgentName?: string; parentRunId?: string; groupId?: string; startedAt?: number;
  }): void;
  cancelQueuedAgent?(teamName: string, agentName: string): boolean | Promise<boolean>;
  shutdownTeammate(teamName: string, member: Member, options?: ShutdownTeammateOptions): Promise<ReadAgentTeardownResult>;
  getTeamName(): string | null | undefined;
}

export function registerTaskRuntimeTools(pi: any, options: TaskRuntimeToolsOptions): void {
  if (!options.isTeammate) {
    if (options.interruptTeammate) {
      pi.registerTool({
        name: "interrupt_teammate",
        label: "Interrupt Agent Command",
        description: "Interrupt one active agent's currently running tool command without stopping the agent, removing it from the roster, or releasing its claims. Cancellation is cooperative for in-process tools, so the result may remain pending. Use this only for a command that is actually stuck; normal agent silence is not a reason to interrupt.",
        parameters: Type.Object({ agent_name: Type.String() }),
        async execute(_toolCallId: string, params: any) {
          const teamName = options.getTeamName();
          if (!teamName) throw new Error("No active agent session. Spawn an agent first.");

          const result = await options.interruptTeammate!(params.agent_name);
          return {
            content: [{ type: "text", text: result.message }],
            details: { session: teamName, ...result },
          };
        },
      });
    }

    pi.registerTool({
      name: "stop_teammate",
      label: "Stop Agent",
      description: "Stop one active agent in the current Pi session, release its file claims, and remove it from the active roster. Use only when the user explicitly asks to cancel/stop an agent or the agent is no longer needed.",
      parameters: Type.Object({
        agent_name: Type.String(),
        reason: Type.Optional(Type.String()),
      }),
      async execute(_toolCallId: string, params: any) {
        const teamName = options.getTeamName();
        if (!teamName) throw new Error("No active agent session. Spawn an agent first.");

        if (await options.cancelQueuedAgent?.(teamName, params.agent_name)) {
          return {
            content: [{ type: "text", text: `Cancelled queued agent ${params.agent_name}.` }],
            details: { session: teamName, agentName: params.agent_name, stopped: true, queued: true, reason: params.reason },
          };
        }
        const config = await teams.readConfig(teamName);
        let member = config.members.find(m => m.name === params.agent_name);
        const runningState = options.runningReadAgents.get(options.readAgentKey(teamName, params.agent_name));
        if (!member && runningState) {
          member = {
            agentId: `${params.agent_name}@${teamName}`,
            name: params.agent_name,
            agentType: "teammate",
            lifecycleRunId: runningState.runId,
            role: runningState.role === "write" ? "write" : "read",
            model: runningState.model,
            thinking: runningState.thinking as Member["thinking"],
            modelSlot: runningState.modelSlot as Member["modelSlot"],
            joinedAt: runningState.startedAt,
            tmuxPaneId: "",
            cwd: "",
            subscriptions: [],
          };
        }
        if (!member || member.name === "team-lead") {
          const fence = await readLifecycleTombstone(teamName, params.agent_name);
          if (fence.status !== "absent") {
            return {
              content: [{ type: "text", text: `Agent ${params.agent_name} is inactive but quarantined; lifecycle cleanup is still fenced.` }],
              details: {
                session: teamName,
                agentName: params.agent_name,
                stopped: false,
                quarantined: true,
                blocked: true,
                reason: params.reason,
                tombstone: fence.status === "occupied" ? fence.tombstone : undefined,
                error: fence.status === "corrupt" ? fence.error : undefined,
              },
            };
          }
          return {
            content: [{ type: "text", text: `Agent ${params.agent_name} is not active in this session.` }],
            details: { session: teamName, agentName: params.agent_name, stopped: false, reason: "not-active" },
          };
        }

        const teardown = await options.shutdownTeammate(teamName, member);
        const stopped = teardown.status === "settled" && teardown.finalized && teardown.removedMember;
        if (!stopped) {
          const blocked = teardown.status === "persistence_failed" ? "persistence-failed"
            : teardown.status === "timed_out" ? "quarantined"
              : "cleanup-blocked";
          return {
            content: [{ type: "text", text: `Agent ${params.agent_name} is inactive but ${blocked}; lifecycle cleanup did not complete${teardown.error ? `: ${teardown.error}` : "."}` }],
            details: {
              session: teamName,
              agentName: params.agent_name,
              stopped: false,
              quarantined: teardown.status === "timed_out",
              blocked: true,
              reason: params.reason,
              teardown,
            },
          };
        }
        const live = runningState?.runId === member.lifecycleRunId ? runningState : undefined;
        try {
          options.onAgentStopped?.(teamName, {
            runId: member.lifecycleRunId, name: member.name, role: member.role ?? live?.role ?? "write",
            model: member.model ?? live?.model, modelSlot: member.modelSlot ?? live?.modelSlot, thinking: member.thinking ?? live?.thinking,
            parentAgentName: member.parentAgentName ?? live?.parentAgentName, parentRunId: member.parentLifecycleRunId ?? live?.parentRunId,
            groupId: member.completionGroup?.groupId ?? live?.groupId, startedAt: member.joinedAt ?? live?.startedAt,
          });
        } catch { /* Observer failures must not fail a completed stop. */ }
        return {
          content: [{ type: "text", text: `Stopped agent ${params.agent_name}${params.reason ? `: ${params.reason}` : "."}` }],
          details: { session: teamName, agentName: params.agent_name, stopped: true, reason: params.reason, teardown },
        };
      },
    });
  }

  pi.registerTool({
    name: "check_teammate",
    label: "Check Agent",
    description: options.isTeammate
      ? "Diagnose one agent's lifecycle only after it has been quiet for several minutes or appears unhealthy. This may clean up an agent classified as dead, so do not use it for status polling."
      : "Diagnose one agent's lifecycle only after get_agent_status shows a suspected stall or failure. This may clean up an agent classified as dead. It can also recover the latest persisted report after an agent leaves the roster.",
    parameters: Type.Object({ agent_name: Type.String() }),
    async execute(_toolCallId: string, params: any) {
      const teamName = options.getTeamName();
      if (!teamName) throw new Error("No active agent session. Spawn an agent first.");

      const config = await teams.readConfig(teamName);
      const member = config.members.find(m => m.name === params.agent_name);
      if (!member) {
        const fence = await readLifecycleTombstone(teamName, params.agent_name);
        if (fence.status !== "absent") {
          const completedReport = !options.isTeammate && fence.status === "occupied"
            ? (await reportEvents.listTeamReportEvents(teamName, { agentName: params.agent_name }))
              .filter(report => report.result?.runId === fence.tombstone.runId && report.result.repair).at(-1)
            : undefined;
          const details = {
            agentName: params.agent_name,
            alive: false,
            unreadCount: 0,
            health: "quarantined",
            agentLoopReady: false,
            hasRecentHeartbeat: false,
            startupStalled: false,
            runtime: await runtime.readRuntimeStatus(teamName, params.agent_name).catch(() => null),
            teardownState: "quarantined",
            ...(completedReport ? { completedReport } : {}),
            removedMember: false,
            releasedClaims: [],
            tombstone: fence.status === "occupied" ? fence.tombstone : undefined,
            error: fence.status === "corrupt" ? fence.error : undefined,
          };
          const text = [formatTeammateStatusForModel(params.agent_name, details),
            completedReport ? `Full report: ${completedReport.reportPath}; repair ledger: ${completedReport.result!.repair!.journalPath}` : undefined,
            ...(completedReport?.checks?.map(check => `Check ${check.checkId}: ${check.state}; full log: ${check.logPath}`) ?? []),
          ].filter(Boolean).join("\n\n");
          return { content: [{ type: "text", text }], details };
        }
        if (options.isTeammate) throw new Error(`Agent ${params.agent_name} not found`);
        const latestReport = (await reportEvents.listTeamReportEvents(teamName, {
          agentName: params.agent_name,
          limit: 1,
        })).at(-1);
        if (latestReport) {
          const reportPath = paths.reportEventsPath(teamName);
          const report = String(latestReport.report || "").trim();
          const recoverySessionFile = typeof latestReport.metadata?.recoverySessionFile === "string"
            ? latestReport.metadata.recoverySessionFile
            : undefined;
          const text = [
            `Agent ${params.agent_name} is no longer active. Recovered its latest persisted ${latestReport.status} report from ${reportPath}.`,
            latestReport.result
              ? `Task: ${latestReport.result.outcome ?? "unspecified"}; verification: ${latestReport.result.verification.state}; acceptance: ${latestReport.result.acceptance.state}. Report ID: ${latestReport.result.reportId}.`
              : undefined,
            latestReport.result?.repair
              ? `Repair: ${latestReport.result.repair.state}; effective task: ${effectiveTaskOutcome(latestReport.result) ?? "unspecified"}; ledger: ${latestReport.result.repair.journalPath}.`
              : undefined,
            latestReport.checks?.map(check => `Check ${check.checkId}: ${check.state}; exit ${check.exitCode ?? "unknown"}; full log: ${check.logPath}`).join("\n"),
            latestReport.result?.verification.error,
            recoverySessionFile
              ? `Its durable child transcript is available at ${recoverySessionFile}. Use the read tool on that path if the report is incomplete.`
              : undefined,
            report || "The persisted report body is empty; inspect the report event file above for metadata and any recovery pointer.",
          ].filter(Boolean).join("\n\n");
          const details = {
            agentName: params.agent_name,
            alive: false,
            unreadCount: 0,
            health: latestReport.status,
            agentLoopReady: false,
            hasRecentHeartbeat: false,
            startupStalled: false,
            removedMember: true,
            releasedClaims: [],
            reportPath,
            completedReport: latestReport,
          };
          return { content: [{ type: "text", text }], details };
        }
        throw new Error(`Agent ${params.agent_name} not found and no persisted report is available.`);
      }

      const unreadCount = (await messaging.readInbox(teamName, params.agent_name, true, false)).length;
      const runtimeStatus = await runtime.readRuntimeStatus(teamName, params.agent_name).catch(() => null);
      const now = Date.now();
      const hasRecentHeartbeat = runtime.isHeartbeatFresh(runtimeStatus, now);
      const runningState = options.runningReadAgents.get(options.readAgentKey(teamName, member.name));
      const lifecycleHealth = runningState?.teardownState === "persistence_failed" ? "persistence-failed"
        : runningState?.teardownState === "quarantined" ? "quarantined"
          : runningState?.teardownState === "stopping" ? "stopping"
            : undefined;
      const memberActive = member.isActive !== false;
      const legacyPaneAlive = memberActive && !!(member.tmuxPaneId && options.terminal?.isAlive?.(member.tmuxPaneId));
      const inProcessAlive = !!runningState && !lifecycleHealth && runningState.teardownState !== "finalized";
      const alive = inProcessAlive || (memberActive && (hasRecentHeartbeat || legacyPaneAlive));
      const startupStalled = alive && unreadCount > 0 && (now - member.joinedAt) > runtime.STARTUP_STALL_MS && !(runtimeStatus?.ready);
      let health = lifecycleHealth
        ?? (!alive ? "dead" : startupStalled ? "stalled" : runtimeStatus?.ready && hasRecentHeartbeat ? "healthy" : runtimeStatus?.ready || legacyPaneAlive ? "idle" : "starting");
      let teardown: ReadAgentTeardownResult | undefined = runningState?.teardownResult;
      let lifecycleError: string | undefined;

      if (!alive && !lifecycleHealth) {
        try {
          teardown = await options.shutdownTeammate(teamName, member);
          if (teardown.status === "timed_out") health = "quarantined";
          else if (teardown.status === "persistence_failed") health = "persistence-failed";
          else if (teardown.status === "cleanup_failed" || !teardown.finalized) health = "cleanup-blocked";
        } catch (error) {
          lifecycleError = error instanceof Error ? error.message : String(error);
          health = "cleanup-blocked";
        }
      }

      const details = {
        agentName: params.agent_name,
        alive: lifecycleHealth ? false : alive,
        unreadCount,
        health,
        agentLoopReady: !lifecycleHealth && alive && !!runtimeStatus?.ready,
        hasRecentHeartbeat,
        startupStalled,
        runtime: runtimeStatus,
        teardownState: runningState?.teardownState,
        teardown,
        releasedClaims: teardown?.releasedClaims ?? [],
        removedMember: teardown?.removedMember ?? false,
        error: teardown?.error ?? lifecycleError,
      };
      const text = [formatTeammateStatusForModel(params.agent_name, details), details.error].filter(Boolean).join("\n\n");
      return { content: [{ type: "text", text }], details };
    },
    renderResult(result: any, { expanded }: any, theme: any) {
      return renderTeammateStatus(result, expanded, theme);
    },
  });
}
