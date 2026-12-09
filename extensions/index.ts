import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { findLeadTeamForSession, getPiSessionId, registerLeadSession, resolveSkillFile } from "./internal/session-files.js";
import { buildReadAgentIdleNudgeMessage, describeReadAgentStatus, shouldNudgeReadAgentIdle, type ReadAgentStatusDescription } from "./ui/read-agent-status.js";
import { teamActivityStatusWidget, type TeamActivityStatusEntry, type TeamActivityStatusSnapshot } from "./ui/status-widget.js";
import { runReadAgentInProcess, sendMessageToRunningReadAgent } from "./agents/read-agent.js";
import { createWriteAgentRuntime } from "./agents/write-agent.js";
import { registerExtensionEvents } from "./events/register-events.js";
import { createLifecycleRuntime } from "./team/lifecycle.js";
import { createCombinedSessionCost } from "./team/session-cost.js";
import { buildRoster as buildTeamRoster, formatRosterForPrompt, releaseAllClaimsForAgent, requireTeamContext as resolveTeamContext, requireWriteAgentTeam as resolveWriteAgentTeam } from "./team/roster.js";
import { createWriterScreenState, registerWriterScreenShortcut, removeWriterScreenTab, upsertWriterScreenTab, type ActiveWriterTab } from "./team/writer-screens.js";
import { registerFavoriteModelsCommand } from "./ui/favorite-models-command.js";
import { registerExtensionsCommand } from "./ui/extensions-command.js";
import { registerOnboardingCommand } from "./ui/onboarding-command.js";
import { registerCheckpointsCommand } from "./ui/checkpoints-command.js";
import { hasActiveReadAgentLifecycle, installAgentNavigation, orderAgentNavigationEntries } from "./ui/agent-navigation.js";
import { buildReadHelperPrompt, registerCoordinationTools } from "./tools/coordination-tools.js";
import { createReportProgressTool } from "./tools/agent-communication-tools.js";
import { registerTaskRuntimeTools } from "./tools/task-runtime-tools.js";
import { registerTeamTools, type TeamToolsRuntime } from "./tools/team-tools.js";
import { canonicalPersistedModelSlot, loadSettings, normalizeFavoriteModelSlot, roleForFavoriteModelSlot } from "../src/utils/settings";
import { getAvailableModels } from "./internal/model-selection";
import { parseQualifiedModel } from "../src/utils/model-resolution";
import { getSupportedThinkingLevels } from "../src/utils/thinking-levels";
import { reduceSessionModelPolicy, resolveSessionModelSlot } from "./team/session-model-policy";
import { formatAnimatedProgress, formatContextUsage, formatElapsed, formatInboxMessagesForModel, formatModelLabel } from "./ui/renderers.js";
import type { CompletedAgentReport, RunningReadAgent } from "./runtime/types.js";
import { createPendingChildController } from "./runtime/pending-child-controller.js";
import { createTeamHost } from "./runtime/team-host";
import { registerLeadAttachment, type TeamExecutionOwner } from "./runtime/lead-attachment";
import { createActiveAgentSleepController, runWithActiveAgentSleepAssertion } from "./runtime/active-agent-sleep.js";
import { createTeammateInterrupter } from "./runtime/teammate-interrupt.js";
import { registerDurableAgents } from "./durable/durable-agents";
export { panelBgFill, framePanel, frameWidget, frameWidgetFullWidth, logWindowStart } from "./ui/frame.js";
import * as messaging from "../src/utils/messaging";
import { requestCompletionGroupWake, observeCompletionGroupWakes } from "../src/results/completion-group-wake";
import { recoverCompletionGroups } from "../src/results/completion-group-recovery";
import * as teams from "../src/utils/teams";
import * as runtime from "../src/utils/runtime";
import * as teamPaths from "../src/utils/paths";
import { listReadHelperQueue, removeQueuedReadHelperRequest } from "../src/utils/read-helper-queue";
import type { Member } from "../src/utils/models";
import { projectAgentStatus, projectLifecycleFence } from "../src/orchestration/status-projection";
import { getTerminalAdapter } from "../src/adapters/terminal-registry";
import { createSpawnResourcePlan, parentProjectTrustForSpawn } from "./resources/spawn-resource-plan.js";
import { generateExtensionInstanceId, generateLifecycleRunId, listLifecycleTombstones, onLifecycleTombstoneCleared, readLifecycleTombstone } from "../src/utils/lifecycle-tombstone";

export default function (pi: ExtensionAPI): void {
  if (process.env.PI_AGENT_NAME) { createExecutionRuntime(pi); return; }
  registerLeadAttachment(pi, () => {
    const host = createTeamHost();
    return createExecutionRuntime(host.api as unknown as ExtensionAPI, host);
  });
  registerDurableAgents(pi);
}

function createExecutionRuntime(pi: ExtensionAPI, host?: ReturnType<typeof createTeamHost>): TeamExecutionOwner {
  const isTeammate = !!process.env.PI_AGENT_NAME;
  const agentName = process.env.PI_AGENT_NAME || "team-lead";
  const extensionInstanceId = generateExtensionInstanceId();
  const envTeamName = process.env.PI_TEAM_NAME;
  const combinedSessionCost = isTeammate ? undefined : createCombinedSessionCost(pi);

  // Teammates are explicitly bound by PI_TEAM_NAME. Lead sessions are adopted
  // later at session_start only when the persisted Pi session id matches.
  let teamName = envTeamName;

  const terminal = getTerminalAdapter();
  const activeWritersTabs: ActiveWriterTab[] = [];
  const writerScreenState = createWriterScreenState(activeWritersTabs);

  // Track whether lead inbox/helper polling has been started (to avoid duplicates)
  let leadPollingStarted = false;
  let leadInboxPollTimer: NodeJS.Timeout | null = null;
  let leadInboxWatcher: fs.FSWatcher | undefined;
  let leadInboxWatchedTeam: string | undefined;
  let readHelperQueueWatchedTeam: string | null = null;
  let readHelperQueueWatcher: fs.FSWatcher | null = null;
  let readHelperQueueFallbackStarted = false;
  let readHelperQueueFallbackTimer: NodeJS.Timeout | null = null;
  let readHelperQueueDraining = false;
  let readHelperQueueDrainPending = false;
  let sessionCtx: any = null;
  let extensionShuttingDown = false;
  let executionClosing = false;
  const pendingRootAdmissions = new Set<Promise<void>>();
  function resolveLeadReadModelLevel(launchContext: any, cwd: string, requestedSlot: unknown) {
    const settings = loadSettings({ projectDir: cwd });
    const policy = reduceSessionModelPolicy(launchContext.sessionManager.getEntries(), settings.allowedModelChoices ?? []);
    const sessionPair = resolveSessionModelSlot(policy, requestedSlot, settings.allowedModelChoices ?? []);
    const slot = normalizeFavoriteModelSlot(requestedSlot);
    if (!slot) throw new Error(`Unknown intent tier "${String(requestedSlot)}". Spawn agents by intent tier only.`);

    const favorite = settings.favoriteModels[slot];
    if (sessionPair) return { slot, role: roleForFavoriteModelSlot(slot), model: sessionPair.model, thinking: sessionPair.thinking };
    if (favorite?.model && favorite.thinking) return { slot, role: roleForFavoriteModelSlot(slot), model: favorite.model, thinking: favorite.thinking };

    const provider = launchContext?.model?.provider;
    const modelId = launchContext?.model?.id;
    if (typeof provider !== "string" || !provider || typeof modelId !== "string" || !modelId) {
      throw new Error(`Intent tier ${slot} is not configured and the current lead model is unavailable.`);
    }
    if (typeof launchContext?.thinkingLevel !== "string" || !launchContext.thinkingLevel) {
      throw new Error(`Intent tier ${slot} is not configured and the current lead thinking level is unavailable.`);
    }
    return { slot, role: roleForFavoriteModelSlot(slot), model: `${provider}/${modelId}`, thinking: launchContext.thinkingLevel };
  }

  async function requireLeadReadModelAvailability(launchContext: any, level: ReturnType<typeof resolveLeadReadModelLevel>, source: string): Promise<void> {
    const parsedModel = parseQualifiedModel(level.model);
    const provider = parsedModel?.provider;
    const modelId = parsedModel?.model;
    const model = provider && modelId
      ? (await getAvailableModels(launchContext)).find(candidate => candidate.provider === provider && candidate.model === modelId)
      : undefined;
    if (!model) throw new Error(`${source} model \"${level.model}\" from intent tier ${level.slot} is not available in the lead session.`);
    if (!getSupportedThinkingLevels(model).includes(level.thinking)) {
      throw new Error(`${source} thinking level \"${level.thinking}\" is not available for ${level.model}.`);
    }
  }
  function trackRootAdmission(): () => void {
    let settle!: () => void;
    const pending = new Promise<void>(resolve => { settle = resolve; });
    pendingRootAdmissions.add(pending);
    return () => { pendingRootAdmissions.delete(pending); settle(); };
  }
  const lifecycleFenceClearUnsubscribe = onLifecycleTombstoneCleared((clearedTeamName) => {
    if (clearedTeamName === teamName) void drainReadHelperQueueOnce();
  });
  const runningReadAgents = new Map<string, RunningReadAgent>();
  // Runtime-only members have no nested AgentSession in this process, but
  // status rendering already maintains a lifecycle-fenced view of their
  // active roster/runtime state that live navigation must share.
  const navigationRuntimeAgents = new Map<string, RunningReadAgent>();
  const completedAgentReports = new Map<string, CompletedAgentReport[]>();
  const TEAM_ACTIVITY_RENDER_DEBOUNCE_MS = 75;
  let readAgentStatusTimer: NodeJS.Timeout | null = null;
  let teamActivityStatusSnapshot: TeamActivityStatusSnapshot | null = null;
  let teamActivityStatusSnapshotSignature: string | null = null;
  let teamActivityWidgetMounted = false;
  let teamActivityWidgetTui: { requestRender?: () => void } | null = null;
  let presentationGeneration = 0;
  let teamActivityRenderInFlight = false;
  let teamActivityRenderDirty = false;
  let teamActivityRenderTimer: NodeJS.Timeout | null = null;
  const teamActivityRenderWaiters: Array<{ resolve(): void; reject(error: unknown): void }> = [];
  let activePromptBuildTeamName: string | null = null;
  let leadInboxWidgetCleared = false;
  let leadInboxUnreadCount = 0;
  // Message identities already injected into the lead prompt. Tracking identity
  // instead of unread count prevents a read message being replaced by a new one
  // at the same count from silently suppressing the new wake.
  const leadWakeNotifiedMessageKeys = new Set<string>();
  const createCurrentSpawnResourcePlan = async (input: { cwd: string; projectTrusted: boolean }) => {
    while (host && !host.ready) await host.whenAttached();
    const projectTrusted = host ? parentProjectTrustForSpawn(sessionCtx, input.cwd) : input.projectTrusted;
    return createSpawnResourcePlan({ ...input, projectTrusted, pi });
  };
  let teamToolsRuntime: TeamToolsRuntime | undefined;
  const pendingChildController = createPendingChildController();
  const activeAgentSleepController = createActiveAgentSleepController();
  const { startWriteAgent, drainWriteQueue, releaseWriteAgentSleepAssertion } = createWriteAgentRuntime({
    terminal,
    getProjectTrusted: (cwd) => parentProjectTrustForSpawn(sessionCtx, cwd),
    createResourcePlan: createCurrentSpawnResourcePlan,
    getSessionContext: () => sessionCtx,
    sleepController: activeAgentSleepController,
    onWriterActive: (tab) => { upsertWriterScreenTab(writerScreenState, tab); markTeamActivityStatusDirty(0); },
    onWriterInactive: (targetTeamName, member) => { removeWriterScreenTab(writerScreenState, { teamName: targetTeamName, name: member.name, paneId: member.tmuxPaneId }); markTeamActivityStatusDirty(0); },
  });
  const { shutdownTeammate, startLeadWatchdog, stopLeadWatchdog } = createLifecycleRuntime({
    isTeammate,
    terminal,
    runningReadAgents,
    readAgentKey,
    isCurrentReadAgentRun,
    renderReadAgentStatus,
    drainWriteQueue,
    getSessionCwd: () => sessionCtx?.cwd,
    getTeamName: () => teamName,
    extensionInstanceId,
    notifyIdleAgent: (content) => pi.sendMessage({
      customType: "pi-extended-teams-idle", content, display: true,
    }, { triggerTurn: true, deliverAs: "followUp" }),
    hasPendingChildren: (targetTeamName, member) => !!member.lifecycleRunId && pendingChildController.hasPendingChildren({
      teamName: targetTeamName,
      parentName: member.name,
      parentRunId: member.lifecycleRunId,
    }),
    onWriterInactive: (targetTeamName, member) => {
      releaseWriteAgentSleepAssertion(targetTeamName, member);
      removeWriterScreenTab(writerScreenState, { teamName: targetTeamName, name: member.name, paneId: member.tmuxPaneId });
      markTeamActivityStatusDirty(0);
    },
    onTeammateClosing: (targetTeamName, member) => {
      if (!member.lifecycleRunId) return;
      pendingChildController.cancelParent({
        teamName: targetTeamName,
        parentName: member.name,
        parentRunId: member.lifecycleRunId,
      });
    },
    onTeammateSettled: (targetTeamName, member) => {
      if (!member.lifecycleRunId) return;
      if (member.parentAgentName && member.parentLifecycleRunId) {
        pendingChildController.settleChildRun({
          teamName: targetTeamName,
          parentName: member.parentAgentName,
          parentRunId: member.parentLifecycleRunId,
          childName: member.name,
          childRunId: member.lifecycleRunId,
        });
      }
      pendingChildController.forgetParent({
        teamName: targetTeamName,
        parentName: member.name,
        parentRunId: member.lifecycleRunId,
      });
    },
  });

  function readAgentKey(targetTeamName: string, targetAgentName: string): string {
    return `${targetTeamName}:${targetAgentName}`;
  }

  const interruptTeammate = createTeammateInterrupter({
    terminal,
    runningReadAgents,
    readAgentKey,
    getTeamName: () => teamName,
  });

  function runInProcessAgentWithSleepAssertion(
    ...args: Parameters<typeof runReadAgentInProcess>
  ): ReturnType<typeof runReadAgentInProcess> {
    return runWithActiveAgentSleepAssertion(activeAgentSleepController, () => {
      return runReadAgentInProcess(...args);
    });
  }

  function observeReadAgentLaunch(launch: Promise<void> | void): void {
    // The runner reports its own terminal failures and owns teardown. This
    // observer exists only to terminate the fire-and-forget rejection chain.
    void Promise.resolve(launch).catch(() => {});
  }

  async function deliverMessageToActiveAgent(
    targetTeamName: string,
    targetAgentName: string,
    content: string,
    expectedRecipientRunId?: string,
    requireReceipt = false
  ): Promise<boolean> {
    const target = runningReadAgents.get(readAgentKey(targetTeamName, targetAgentName));
    if (expectedRecipientRunId !== undefined && target?.runId !== expectedRecipientRunId) return false;
    const delivered = await sendMessageToRunningReadAgent(target, content, requireReceipt);
    if (delivered) renderReadAgentStatus();
    return delivered;
  }

  async function notifyMessageSent(targetTeamName: string, recipient: string, message: messaging.SendPlainMessageOnceResult["message"]): Promise<void> {
    if (recipient === "team-lead") return notifyLeadOfInboxReports(targetTeamName);
    const target = runningReadAgents.get(readAgentKey(targetTeamName, recipient));
    const expectedRecipientRunId = message.metadata?.recipientRunId;
    if (expectedRecipientRunId !== undefined && target?.runId !== expectedRecipientRunId) return;
    // Same-process notification avoids filesystem watcher latency; watchers also cover terminal senders.
    if (target?.inbox) return target.inbox.refresh();
    if (target?.externalControl) {
      void deliverMessageToActiveAgent(targetTeamName, recipient, formatInboxMessagesForModel([message]), expectedRecipientRunId).then(async delivered => {
        if (delivered && message.id) await messaging.markInboxMessagesRead(targetTeamName, recipient, [message.id]);
      }).catch(error => { target.lastError = runtime.createRuntimeError(error); renderReadAgentStatus(); });
    }
  }

  function memberActivityRole(member: Member): "read" | "write" {
    if (member.role === "read" || member.role === "write") return member.role;
    return member.modelSlot?.startsWith("reading-") ? "read" : "write";
  }

  function isNestedReadHelperMember(member: Member | undefined): boolean {
    return !!member
      && memberActivityRole(member) === "read"
      && member.delegationDepth === 1
      && member.helperKind === "read_helper";
  }

  function readAgentHasLastError(agent: RunningReadAgent): boolean {
    return !!agent.lastError;
  }

  function countActiveNestedReadHelpersByWriter(
    members: Member[],
    activeReadMemberNames: Set<string>,
    excludedReadMemberNames: Set<string> = new Set()
  ): Map<string, number> {
    const membersByName = new Map(members.map(member => [member.name, member]));
    const counts = new Map<string, number>();

    for (const child of members) {
      const writerName = child.requestedBy;
      if (!activeReadMemberNames.has(child.name)
        || excludedReadMemberNames.has(child.name)
        || !isNestedReadHelperMember(child)
        || !writerName
        || child.parentAgentName !== writerName
        || !child.parentLifecycleRunId) continue;

      const parent = membersByName.get(writerName);
      if (!parent
        || memberActivityRole(parent) !== "write"
        || parent.lifecycleRunId !== child.parentLifecycleRunId) continue;

      counts.set(writerName, (counts.get(writerName) ?? 0) + 1);
    }

    return counts;
  }

  function runtimeHeartbeatIsRecent(status: runtime.AgentRuntimeStatus, now: number): boolean {
    return !!status.lastHeartbeatAt && (now - status.lastHeartbeatAt) <= runtime.HEARTBEAT_STALE_MS;
  }

  function isVisibleRuntimeOnlyMember(
    member: Member,
    runtimeStatus: runtime.AgentRuntimeStatus | null,
    now: number
  ): runtimeStatus is runtime.AgentRuntimeStatus {
    return member.isActive !== false
      && runtimeStatus?.ready === true
      && runtimeHeartbeatIsRecent(runtimeStatus, now);
  }

  function navigationRuntimeAgent(teamName: string, member: Member, status: runtime.AgentRuntimeStatus): RunningReadAgent {
    return {
      runId: member.lifecycleRunId!, name: member.name, teamName,
      startedAt: status.startedAt || member.joinedAt, tokensUsed: 0, contextUsage: status.contextUsage,
      status: status.currentAction === "thinking" ? "thinking" : status.currentAction === "starting" ? "starting" : "working",
      recentEvents: [], lastActivityAt: status.lastHeartbeatAt || member.joinedAt, role: memberActivityRole(member),
      model: member.model, thinking: member.thinking, modelSlot: canonicalPersistedModelSlot(member.modelSlot),
      latestProgress: status.latestProgress,
    };
  }

  function runtimeOnlyStatusLabel(status: runtime.AgentRuntimeStatus, now: number): string {
    if (!runtimeHeartbeatIsRecent(status, now)) return "stale";
    if (status.currentAction && status.currentAction !== "done") return status.currentAction;
    return status.ready ? "ready" : "running";
  }

  function runtimeOnlyActionLabel(status: runtime.AgentRuntimeStatus): string {
    if (status.activeToolName) return `${status.currentAction || "working"}: ${status.activeToolName}`;
    return status.currentAction || (status.ready ? "ready" : "running");
  }

  function runtimeOnlyHeartbeatDetail(status: runtime.AgentRuntimeStatus, now: number): string {
    return runtimeHeartbeatIsRecent(status, now) ? "" : "heartbeat stale";
  }

  function formatRunningContextUsage(usage: runtime.ContextUsageSnapshot | undefined): string {
    return formatContextUsage(usage ?? runtime.initialContextUsage());
  }

  function formatAgentProgressStatus(
    name: string,
    model: string | undefined,
    thinking: string | undefined,
    modelSlot: string | undefined,
    elapsed: string,
    contextUsage: string,
    latestProgress: string | undefined,
    now: number,
    activeReadHelperCount = 0,
    isExternal = false
  ): string {
    if (isExternal) {
      return [`(${name})`, modelSlot, "external agent running", elapsed].filter(Boolean).join(" · ");
    }
    const shortModel = model ? model.split("/").pop() || model : "";
    const modelAndThinking = [shortModel, thinking].filter(Boolean).join("/");
    const identity = modelAndThinking ? `(${name}) ${modelAndThinking}` : `(${name})`;
    const helperSuffix = activeReadHelperCount > 0 ? `+${activeReadHelperCount}` : undefined;
    const progress = latestProgress ? formatAnimatedProgress(latestProgress, now) : undefined;
    return [identity, helperSuffix, modelSlot, elapsed, contextUsage, progress].filter(Boolean).join(" · ");
  }

  function refreshInProcessAgentUsage(agent: RunningReadAgent, now: number): void {
    try {
      const session = agent.session;
      const stats = session?.getSessionStats();
      if (!stats) return;
      if (stats.tokens.total !== agent.tokensUsed) {
        agent.tokensUsed = stats.tokens.total;
        agent.lastActivityAt = now;
        agent.idleNudgeLevel = undefined;
      }
      const contextUsage = stats.contextUsage ?? session?.getContextUsage?.();
      agent.contextUsage = stats.tokens.total > 0
        ? contextUsage
        : runtime.initialContextUsage(contextUsage?.contextWindow);
    } catch {
      // Ignore stats races while the nested session is shutting down.
    }
  }

  function currentSessionAgentGroupName(ctx?: any): string | undefined {
    const sessionId = getPiSessionId(ctx ?? sessionCtx) || "local-session";
    return teamPaths.sanitizeName(`session-${sessionId}`);
  }

  function isCurrentReadAgentRun(key: string, state: RunningReadAgent): boolean {
    return runningReadAgents.get(key) === state;
  }

  function rememberCompletedAgentReport(teamName: string, report: CompletedAgentReport): void {
    const current = completedAgentReports.get(teamName) ?? [];
    const dedupeKey = `${report.source}:${report.name}:${report.completedAt}:${report.summary || ""}`;
    const next = [
      ...current.filter((item) => `${item.source}:${item.name}:${item.completedAt}:${item.summary || ""}` !== dedupeKey),
      report,
    ].sort((a, b) => b.completedAt - a.completedAt).slice(0, 50);
    completedAgentReports.set(teamName, next);
  }

  // Quietly nudge this agent's loop without cluttering the transcript. A custom
  // message with display:false still reaches the model as a user turn (see
  // convertToLlm) but is never rendered, so team coordination stays silent.
  // Falls back to a visible user message on older pi builds without sendMessage.
  function quietTrigger(content: string, details?: Record<string, unknown>): void {
    const api = pi as any;
    if (typeof api.sendMessage === "function") {
      api.sendMessage(
        { customType: "pi-extended-teams-wake", content, display: false, ...(details ? { details } : {}) },
        { triggerTurn: true, deliverAs: "followUp" }
      );
    } else {
      pi.sendUserMessage(content);
    }
  }

  // One message carries the full report to the lead model and renders a compact
  // completion notice. Keep the existing follow-up turn and suppression rules.
  function emitAgentReport(reportTeamName: string, name: string, startedAt: number, tokens: number, report: string, ok: boolean, suppressLeadInjection = false, summary?: string): void {
    const api = pi as any;
    const details = {
      name,
      elapsedMs: Date.now() - startedAt,
      tokens,
      ok,
      summary: summary?.trim() || report.split(/\r?\n/).find(line => line.trim())?.trim() || "Report available.",
    };
    pi.events?.emit?.("pi-extended-teams:agent-report", { teamName: reportTeamName, name, startedAt, tokens, report, ok, details });

    // pi-prompt prompt-build teams are extension-controlled fanout jobs. Their
    // reports are consumed by pi-prompt via the event above and must not be
    // injected as visible user turns, otherwise the main agent starts answering
    // each branch report and can ask unrelated follow-up questions.
    if (suppressLeadInjection || reportTeamName.startsWith("prompt-build-")) return;

    if (typeof api.sendMessage === "function") {
      api.sendMessage(
        { customType: "pi-extended-teams-report", content: report, display: true, details },
        { triggerTurn: true, deliverAs: "followUp" }
      );
    } else {
      pi.sendUserMessage(`Report from ${name}:\n${report}`);
    }
  }

  function emitAgentProgress(progressTeamName: string, name: string, status: string, updatedAt: number): void {
    pi.events?.emit?.("pi-extended-teams:agent-progress", { teamName: progressTeamName, name, status, updatedAt });
  }

  const currentCompletionGroups = new Set<string>();
  const observedWakeEntries = new Set<string>();
  const groupWarnings = new Set<string>();
  const sessionEntries = (ctx: any) => ctx?.sessionManager?.getEntries?.() ?? ctx?.sessionManager?.getBranch?.() ?? [];
  function warnGroup(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (!groupWarnings.has(message)) {
      groupWarnings.add(message);
      sessionCtx?.ui?.notify?.(message, "warning");
    }
  }
  async function observeGroupHistory(ctx: any): Promise<void> {
    if (!teamName || extensionShuttingDown) return;
    const target = teamName;
    const entries = sessionEntries(ctx).filter((entry: any) => !observedWakeEntries.has(`${target}:${entry.id}`));
    const result = await observeCompletionGroupWakes(target, getPiSessionId(ctx) ?? "", entries);
    for (const id of result.observed) observedWakeEntries.add(`${target}:${id}`);
    for (const error of result.errors) warnGroup(error);
  }
  async function requestGroupInboxWakes(unread: any[]): Promise<void> {
    if (!teamName || !sessionCtx || extensionShuttingDown) return;
    const target = teamName;
    const ctx = sessionCtx;
    for (const message of unread.filter(item => item.metadata?.completionGroup)) {
      try {
        if (typeof (pi as any).sendMessage !== "function") throw new Error("Grouped wakes require Pi custom messages; use read_inbox for the saved index.");
        await requestCompletionGroupWake(target, getPiSessionId(ctx) ?? "", message, (content, details) => {
          if (extensionShuttingDown || ctx !== sessionCtx) throw new Error("Group wake unconfirmed: the lead session is closing.");
          quietTrigger(content, details);
        });
      } catch (error) { warnGroup(error); }
    }
  }
  async function wakeLeadForInboxReports(unread: any[]): Promise<void> {
    if (!teamName || extensionShuttingDown) return;
    const target = teamName;
    const ctx = sessionCtx;
    await requestGroupInboxWakes(unread);
    if (extensionShuttingDown || target !== teamName || ctx !== sessionCtx) return;
    const keyedUnread = unread.filter(message => !message.metadata?.completionGroup).map((message) => ({
      message,
      key: String(message?.id || `${message?.from || "unknown"}:${message?.timestamp || ""}:${message?.text || ""}`),
    }));
    const currentKeys = new Set(keyedUnread.map(({ key }) => key));
    for (const key of leadWakeNotifiedMessageKeys) {
      if (!currentKeys.has(key)) leadWakeNotifiedMessageKeys.delete(key);
    }
    const fresh = keyedUnread.filter(({ key }) => {
      if (leadWakeNotifiedMessageKeys.has(key)) return false;
      leadWakeNotifiedMessageKeys.add(key);
      return true;
    });
    if (fresh.length === 0) return;

    // Always enqueue a real lead prompt, including while the current turn is busy.
    // `quietTrigger` uses a follow-up user turn so Pi delivers it after the current
    // turn instead of relying on another poll or the user typing manually.
    const label = fresh.length === 1 ? "1 new agent message" : `${fresh.length} new agent messages`;
    const hasFinalReport = fresh.some(({ message }) => message?.metadata?.finalReport === true);
    const opening = hasFinalReport
      ? `A teammate finished and sent its final report: ${label} is ready in the ${teamName} inbox.`
      : `Check your agent messages now: ${label} is ready in the ${teamName} inbox.`;
    quietTrigger(
      `${opening} Call read_inbox once, integrate the new information, and continue the active task.${hasFinalReport ? " The reporting agent is self-exiting; do not call stop_teammate after a final report." : ""} This is an automatic user-style follow-up; do not sleep or poll.`
    );
  }

  async function notifyLeadOfInboxReports(targetTeamName: string): Promise<void> {
    if (isTeammate || extensionShuttingDown) return;
    const generation = presentationGeneration;
    const unread = await messaging.peekInbox(targetTeamName, agentName, true);
    if (generation !== presentationGeneration) return;
    await renderLeadInboxStatus();
    if (generation !== presentationGeneration) return;
    await wakeLeadForInboxReports(unread);
  }

  function getIdleReadAgentNudgeMessage(agent: RunningReadAgent, status: ReadAgentStatusDescription): string | null {
    if (status.idleLevel === "none") return null;
    if (!shouldNudgeReadAgentIdle(agent.idleNudgeLevel, status.idleLevel)) return null;
    if (sessionCtx?.isIdle && !sessionCtx.isIdle()) return null;

    agent.idleNudgeLevel = status.idleLevel;
    return buildReadAgentIdleNudgeMessage(agent, status);
  }

  function wakeLeadForIdleReadAgents(messages: string[]): void {
    if (messages.length === 0) return;
    if (messages.length === 1) {
      quietTrigger(messages[0]);
      return;
    }

    quietTrigger([
      `${messages.length} read agents need attention:`,
      ...messages.map((message) => `- ${message}`),
    ].join("\n"));
  }

  function clearLeadInboxWidgetOnce(): void {
    if (leadInboxWidgetCleared) return;
    leadInboxWidgetCleared = true;
    sessionCtx?.ui?.setWidget?.("02-pi-extended-teams-inbox", undefined);
  }

  function renderReadAgentStatus() {
    markTeamActivityStatusDirty();
  }

  function waitForTeamActivityRender(): Promise<void> {
    return new Promise((resolve, reject) => teamActivityRenderWaiters.push({ resolve, reject }));
  }

  function settleTeamActivityRenderWaiters(error?: unknown): void {
    const waiters = teamActivityRenderWaiters.splice(0);
    for (const waiter of waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  function queueTeamActivityStatusRender(delayMs = TEAM_ACTIVITY_RENDER_DEBOUNCE_MS): void {
    if (extensionShuttingDown || teamActivityRenderTimer || teamActivityRenderInFlight) return;
    teamActivityRenderTimer = setTimeout(() => {
      teamActivityRenderTimer = null;
      void flushTeamActivityStatusRender();
    }, Math.max(0, delayMs));
  }

  function markTeamActivityStatusDirty(delayMs = TEAM_ACTIVITY_RENDER_DEBOUNCE_MS): void {
    if (extensionShuttingDown) return;
    teamActivityRenderDirty = true;
    queueTeamActivityStatusRender(delayMs);
  }

  async function renderTeamActivityStatus(): Promise<void> {
    if (extensionShuttingDown) return;
    teamActivityRenderDirty = true;
    if (teamActivityRenderTimer) {
      clearTimeout(teamActivityRenderTimer);
      teamActivityRenderTimer = null;
    }
    const promise = waitForTeamActivityRender();
    void flushTeamActivityStatusRender();
    return promise;
  }

  async function flushTeamActivityStatusRender(): Promise<void> {
    if (teamActivityRenderInFlight) return;
    if (!teamActivityRenderDirty) {
      settleTeamActivityRenderWaiters();
      return;
    }

    const generation = presentationGeneration;
    teamActivityRenderInFlight = true;
    let renderError: unknown;
    try {
      teamActivityRenderDirty = false;
      await renderTeamActivityStatusNow();
    } catch (error) {
      renderError = error;
    } finally {
      if (generation !== presentationGeneration) return;
      teamActivityRenderInFlight = false;
      if (renderError) {
        teamActivityRenderDirty = false;
        settleTeamActivityRenderWaiters(renderError);
      } else if (teamActivityRenderDirty) {
        queueTeamActivityStatusRender();
      } else {
        settleTeamActivityRenderWaiters();
      }
    }
  }

  function isTeamActivityExpanded(): boolean {
    return !!sessionCtx?.ui?.getToolsExpanded?.();
  }

  function mountTeamActivityWidget(): void {
    if (teamActivityWidgetMounted || !sessionCtx?.ui?.setWidget) return;
    teamActivityWidgetMounted = true;
    sessionCtx.ui.setWidget(
      "01-pi-extended-teams-readers",
      (tui: any, theme: any) => {
        teamActivityWidgetTui = tui;
        return teamActivityStatusWidget(
          () => teamActivityStatusSnapshot,
          isTeamActivityExpanded,
          () => tui.requestRender?.(),
          theme
        );
      },
      { placement: "belowEditor" }
    );
  }

  function getTeamActivitySnapshotSignature(snapshot: TeamActivityStatusSnapshot): string {
    return JSON.stringify({
      activeCount: snapshot.activeCount,
      readCount: snapshot.readCount,
      writeCount: snapshot.writeCount,
      unreadCount: snapshot.unreadCount,
      statusCounts: snapshot.statusCounts ?? {},
      entries: snapshot.entries,
    });
  }

  function updateTeamActivityWidget(snapshot: TeamActivityStatusSnapshot): void {
    const nextSignature = getTeamActivitySnapshotSignature(snapshot);
    const changed = nextSignature !== teamActivityStatusSnapshotSignature;
    teamActivityStatusSnapshot = snapshot;
    teamActivityStatusSnapshotSignature = nextSignature;
    mountTeamActivityWidget();
    if (changed) teamActivityWidgetTui?.requestRender?.();
  }

  function clearTeamActivityWidget(): void {
    teamActivityStatusSnapshot = null;
    teamActivityStatusSnapshotSignature = null;
    teamActivityWidgetMounted = false;
    teamActivityWidgetTui = null;
    sessionCtx?.ui?.setWidget?.("01-pi-extended-teams-readers", undefined);
  }

  async function renderTeamActivityStatusNow() {
    if (!sessionCtx?.ui) return;
    const generation = presentationGeneration;
    const isCurrent = () => generation === presentationGeneration && !extensionShuttingDown;

    const now = Date.now();
    const activityTeamName = teamName || null;
    const sessionAgents = activityTeamName
      ? Array.from(runningReadAgents.values())
        .filter(agent => agent.teamName === activityTeamName)
        .sort((a, b) => a.name.localeCompare(b.name))
      : [];
    const activityConfig = activityTeamName ? await teams.readConfig(activityTeamName).catch(() => null) : null;
    const activityMembers = activityConfig?.members ?? [];
    const activityTombstones = activityTeamName
      ? await listLifecycleTombstones(activityTeamName).catch(() => [])
      : [];
    const runningAgents = sessionAgents.filter(hasActiveReadAgentLifecycle);
    const readAgents = runningAgents.filter(agent => (agent.role || "read") === "read");
    const writeAgents = runningAgents.filter(agent => (agent.role || "read") === "write");
    const unsettledAgents = sessionAgents.filter(agent => !hasActiveReadAgentLifecycle(agent)
      && agent.teardownState !== "finalized"
      && !activityTombstones.some(fence => fence.agentName === agent.name));
    const runtimeOnlyCandidates = activityTeamName
      ? await Promise.all(activityMembers
        .filter(member => member.name !== "team-lead")
        .filter(member => !runningReadAgents.has(readAgentKey(activityTeamName, member.name)))
        .map(async (member) => ({
          member,
          runtimeStatus: await runtime.readRuntimeStatus(activityTeamName, member.name).catch(() => null),
        })))
      : [];
    if (!isCurrent()) return;
    const runtimeOnlyMembers = runtimeOnlyCandidates
      .filter((entry): entry is { member: Member; runtimeStatus: runtime.AgentRuntimeStatus } => isVisibleRuntimeOnlyMember(entry.member, entry.runtimeStatus, now))
      .filter(({ member, runtimeStatus }) => member.lifecycleRunId === runtimeStatus.lifecycleRunId);
    const runtimeOnlyMemberNames = new Set(runtimeOnlyMembers.map(({ member }) => member.name));
    const runtimeOnlyReadMembers = runtimeOnlyMembers.filter(({ member }) => memberActivityRole(member) === "read");
    const runtimeOnlyWriteMembers = runtimeOnlyMembers.filter(({ member }) => memberActivityRole(member) === "write");
    const activeReadMemberNames = new Set([
      ...readAgents.map(agent => agent.name),
      ...runtimeOnlyReadMembers
        .filter(({ runtimeStatus }) => runtimeStatus.currentAction !== "done")
        .map(({ member }) => member.name),
    ]);
    const activityMembersByName = new Map(activityMembers.map(member => [member.name, member]));
    const failedNestedReadHelperNames = new Set([
      ...readAgents
        .filter(agent => readAgentHasLastError(agent) && isNestedReadHelperMember(activityMembersByName.get(agent.name)))
        .map(agent => agent.name),
      ...runtimeOnlyMembers
        .filter(({ member, runtimeStatus }) => runtimeStatus.lastError && isNestedReadHelperMember(member))
        .map(({ member }) => member.name),
    ]);
    const activeReadHelperCounts = countActiveNestedReadHelpersByWriter(
      activityMembers,
      activeReadMemberNames,
      failedNestedReadHelperNames
    );
    const activeWriteMembers = activityTeamName
      ? activityMembers
        .filter(member => member.name !== "team-lead" && member.isActive !== false && memberActivityRole(member) === "write")
        .filter(member => !!(member.tmuxPaneId && terminal?.isAlive?.(member.tmuxPaneId)) && !runningReadAgents.has(readAgentKey(activityTeamName, member.name)) && !runtimeOnlyMemberNames.has(member.name)) ?? []
      : [];
    const unobservedMembers = runtimeOnlyCandidates.filter(({ member }) => member.isActive !== false
      && !runtimeOnlyMemberNames.has(member.name)
      && !activeWriteMembers.some(writer => writer.name === member.name)
      && !activityTombstones.some(fence => fence.agentName === member.name));
    const activeCount = runningAgents.length + runtimeOnlyMembers.length + activeWriteMembers.length + unobservedMembers.length;
    navigationRuntimeAgents.clear();
    for (const { member, runtimeStatus } of runtimeOnlyReadMembers) {
      if (member.lifecycleRunId === runtimeStatus.lifecycleRunId) {
        navigationRuntimeAgents.set(member.name, navigationRuntimeAgent(activityTeamName!, member, runtimeStatus));
      }
    }
    for (const { member, runtimeStatus } of runtimeOnlyWriteMembers) {
      if (member.tmuxPaneId && member.lifecycleRunId === runtimeStatus.lifecycleRunId) {
        navigationRuntimeAgents.set(member.name, navigationRuntimeAgent(activityTeamName!, member, runtimeStatus));
      }
    }
    const unreadLeadMessages = activityTeamName ? await messaging.readInbox(activityTeamName, agentName, true, false).catch(() => []) : [];
    if (!isCurrent()) return;
    leadInboxUnreadCount = unreadLeadMessages.length;
    clearLeadInboxWidgetOnce();

    const hasVisibleAgents = activeCount > 0 || unsettledAgents.length > 0 || activityTombstones.length > 0;
    if (hasVisibleAgents && !readAgentStatusTimer) {
      readAgentStatusTimer = setInterval(renderReadAgentStatus, 1000);
    }

    if (!hasVisibleAgents) {
      sessionCtx.ui.setStatus?.("01-pi-extended-teams-read", undefined);
      clearTeamActivityWidget();
      sessionCtx.ui.setWidget?.("01-pi-extended-teams-status", undefined);
      if (readAgentStatusTimer) {
        clearInterval(readAgentStatusTimer);
        readAgentStatusTimer = null;
      }
      return;
    }

    const entries: TeamActivityStatusEntry[] = [];
    const footerStatuses: string[] = [];
    const statusCounts: Record<string, number> = {};
    const idleNudgeMessages: string[] = [];
    const countStatus = (status: string | undefined) => {
      if (!status) return;
      statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    };

    for (const agent of writeAgents) {
      refreshInProcessAgentUsage(agent, now);
      const elapsed = formatElapsed(now - agent.startedAt);
      const status = describeReadAgentStatus(agent, now);
      const idleNudgeMessage = getIdleReadAgentNudgeMessage(agent, status);
      if (idleNudgeMessage) idleNudgeMessages.push(idleNudgeMessage);
      const modelLabel = formatModelLabel(agent.model, agent.thinking);
      const slotLabel = agent.modelSlot ? `slot:${agent.modelSlot}` : "";
      const contextUsage = formatRunningContextUsage(agent.contextUsage);
      const detail = [modelLabel, slotLabel, elapsed, contextUsage, status.detail].filter(Boolean).join(" · ");
      countStatus(status.label);
      entries.push({ name: agent.name, role: "write", status: status.label, detail, animateProgress: !agent.externalControl });
      footerStatuses.push(formatAgentProgressStatus(agent.name, agent.model, agent.thinking, agent.modelSlot, elapsed, contextUsage, agent.latestProgress, now, activeReadHelperCounts.get(agent.name), !!agent.externalControl));
    }

    for (const { member, runtimeStatus } of runtimeOnlyWriteMembers.sort((a, b) => a.member.name.localeCompare(b.member.name))) {
      const elapsed = formatElapsed(now - (runtimeStatus.startedAt || member.joinedAt));
      const modelLabel = formatModelLabel(member.model, member.thinking);
      const modelSlot = canonicalPersistedModelSlot(member.modelSlot);
      const slotLabel = modelSlot ? `slot:${modelSlot}` : "";
      const contextUsage = formatRunningContextUsage(runtimeStatus.contextUsage);
      const screen = member.tmuxPaneId ? (member.windowId ? `${member.windowId}/${member.tmuxPaneId}` : member.tmuxPaneId) : "";
      const action = runtimeOnlyActionLabel(runtimeStatus);
      const heartbeat = runtimeOnlyHeartbeatDetail(runtimeStatus, now);
      const detail = [screen, modelLabel, slotLabel, elapsed, contextUsage, heartbeat, action].filter(Boolean).join(" · ");
      const status = runtimeOnlyStatusLabel(runtimeStatus, now);
      countStatus(status);
      entries.push({ name: member.name, role: "write", status, detail });
      footerStatuses.push(formatAgentProgressStatus(member.name, member.model, member.thinking, modelSlot, elapsed, contextUsage, runtimeStatus.latestProgress, now, activeReadHelperCounts.get(member.name)));
    }

    for (const member of activeWriteMembers.sort((a, b) => a.name.localeCompare(b.name))) {
      upsertWriterScreenTab(writerScreenState, {
        teamName: activityTeamName!,
        name: member.name,
        paneId: member.tmuxPaneId,
        windowId: member.windowId,
        joinedAt: member.joinedAt,
      });
      const runtimeStatus = await runtime.readRuntimeStatus(activityTeamName!, member.name).catch(() => null);
      if (!isCurrent()) return;
      const elapsed = formatElapsed(now - (runtimeStatus?.startedAt || member.joinedAt));
      const modelLabel = formatModelLabel(member.model, member.thinking);
      const contextUsage = formatRunningContextUsage(runtimeStatus?.contextUsage);
      const action = runtimeStatus?.activeToolName
        ? `${runtimeStatus.currentAction || "working"}: ${runtimeStatus.activeToolName}`
        : runtimeStatus?.currentAction || "running";
      const screen = member.windowId ? `${member.windowId}/${member.tmuxPaneId}` : member.tmuxPaneId;
      const detail = [screen, modelLabel, elapsed, contextUsage, action].filter(Boolean).join(" · ");
      const modelSlot = canonicalPersistedModelSlot(member.modelSlot);
      countStatus("bg");
      entries.push({ name: member.name, role: "write", status: "bg", detail });
      footerStatuses.push(formatAgentProgressStatus(member.name, member.model, member.thinking, modelSlot, elapsed, contextUsage, runtimeStatus?.latestProgress, now, activeReadHelperCounts.get(member.name)));
    }

    for (const { member, runtimeStatus } of runtimeOnlyReadMembers.sort((a, b) => a.member.name.localeCompare(b.member.name))) {
      const elapsed = formatElapsed(now - (runtimeStatus.startedAt || member.joinedAt));
      const modelLabel = formatModelLabel(member.model, member.thinking);
      const modelSlot = canonicalPersistedModelSlot(member.modelSlot);
      const slotLabel = modelSlot ? `slot:${modelSlot}` : "";
      const contextUsage = formatRunningContextUsage(runtimeStatus.contextUsage);
      const action = runtimeOnlyActionLabel(runtimeStatus);
      const heartbeat = runtimeOnlyHeartbeatDetail(runtimeStatus, now);
      const detail = [modelLabel, slotLabel, elapsed, contextUsage, heartbeat, action].filter(Boolean).join(" · ");
      const status = runtimeOnlyStatusLabel(runtimeStatus, now);
      countStatus(status);
      entries.push({ name: member.name, role: "read", status, detail });
      footerStatuses.push(formatAgentProgressStatus(member.name, member.model, member.thinking, modelSlot, elapsed, contextUsage, runtimeStatus.latestProgress, now));
    }

    for (const agent of readAgents) {
      refreshInProcessAgentUsage(agent, now);
      const elapsed = formatElapsed(now - agent.startedAt);
      const status = describeReadAgentStatus(agent, now);
      const idleNudgeMessage = getIdleReadAgentNudgeMessage(agent, status);
      if (idleNudgeMessage) idleNudgeMessages.push(idleNudgeMessage);
      const modelLabel = formatModelLabel(agent.model, agent.thinking);
      const slotLabel = agent.modelSlot ? `slot:${agent.modelSlot}` : "";
      const contextUsage = formatRunningContextUsage(agent.contextUsage);
      const detail = [modelLabel, slotLabel, elapsed, contextUsage, status.detail].filter(Boolean).join(" · ");
      countStatus(status.label);
      entries.push({ name: agent.name, role: "read", status: status.label, detail, animateProgress: !agent.externalControl });
      footerStatuses.push(formatAgentProgressStatus(agent.name, agent.model, agent.thinking, agent.modelSlot, elapsed, contextUsage, agent.latestProgress, now, 0, !!agent.externalControl));
    }

    for (const { member, runtimeStatus } of unobservedMembers) {
      const projected = projectAgentStatus({ member, runtime: runtimeStatus, fence: { status: "absent" }, terminalAlive: null, now });
      const telemetry = !projected.runtime ? "runtime telemetry unavailable"
        : runtimeHeartbeatIsRecent(projected.runtime, now) ? "awaiting runtime readiness" : "heartbeat stale";
      countStatus(projected.phase);
      entries.push({ name: member.name, role: memberActivityRole(member), status: projected.phase, detail: telemetry });
      footerStatuses.push(`(${member.name}) ${projected.phase} · ${telemetry}`);
    }

    for (const agent of unsettledAgents) {
      const status = agent.teardownState === "persistence_failed" ? "persistence-failed"
        : agent.teardownState === "quarantined" ? "quarantined" : "stopping";
      const reason = agent.teardownError instanceof Error ? agent.teardownError.message
        : agent.teardownResult?.error || "cleanup has not settled";
      const detail = status === "stopping" ? "Finishing cleanup" : `Cleanup blocked: ${reason} · use check_teammate`;
      countStatus(status);
      entries.push({ name: agent.name, role: agent.role === "write" ? "write" : "read", status, detail });
    }

    for (const { agentName: quarantinedName, result } of activityTombstones) {
      const persistedMember = activityMembers.find(member => member.name === quarantinedName);
      const role = result.status === "occupied"
        ? result.tombstone.role
        : persistedMember ? memberActivityRole(persistedMember) : "read";
      const projected = projectLifecycleFence(persistedMember ?? {}, result);
      const reason = projected.error || (result.status === "occupied" && result.tombstone.phase === "timed_out" ? "cleanup timed out" : "cleanup failed");
      const detail = projected.phase === "stopping"
        ? "Finishing cleanup"
        : `Cleanup blocked: ${reason} · use check_teammate`;
      countStatus(projected.phase);
      entries.push({ name: quarantinedName, role, status: projected.phase, detail });
    }

    wakeLeadForIdleReadAgents(idleNudgeMessages);

    for (const [index, entry] of entries.entries()) entry.displayText = footerStatuses[index];

    sessionCtx.ui.setStatus?.("01-pi-extended-teams-read", undefined);
    sessionCtx.ui.setWidget?.("01-pi-extended-teams-status", undefined);
    updateTeamActivityWidget({
      activeCount,
      readCount: readAgents.length + runtimeOnlyReadMembers.length + unobservedMembers.filter(({ member }) => memberActivityRole(member) === "read").length,
      writeCount: writeAgents.length + runtimeOnlyWriteMembers.length + activeWriteMembers.length + unobservedMembers.filter(({ member }) => memberActivityRole(member) === "write").length,
      unreadCount: leadInboxUnreadCount,
      entries,
      statusCounts,
      updatedAt: now,
    });
  }

  function ensureReadAgentStatusTicker() {
    if (readAgentStatusTimer) return;
    readAgentStatusTimer = setInterval(renderReadAgentStatus, 1000);
    renderReadAgentStatus();
  }

  async function renderLeadInboxStatus() {
    clearLeadInboxWidgetOnce();
    await renderTeamActivityStatus();
  }

  function requireTeamContext(explicitTeamName?: string): string {
    return resolveTeamContext(teamName, explicitTeamName);
  }

  async function requireWriteAgentTeam(): Promise<string> {
    return resolveWriteAgentTeam(teamName, isTeammate, agentName);
  }

  async function buildRoster(teamName: string) {
    return buildTeamRoster(teamName, { terminal, runningReadAgents, readAgentKey });
  }

  async function drainReadHelperQueueOnce() {
    if (isTeammate || !sessionCtx || !teamName || (host && !host.ready)) return;
    if (readHelperQueueDraining) {
      readHelperQueueDrainPending = true;
      return;
    }
    readHelperQueueDraining = true;
    const settled = trackRootAdmission();
    try {
      for (let drained = 0; drained < 10 && teamName; drained++) {
        const [nextQueued] = await listReadHelperQueue(teamName);
        if (!nextQueued) break;
        const fence = await readLifecycleTombstone(teamName, nextQueued.name);
        if (fence.status !== "absent") break;
        const queued = nextQueued;

        try {
          const config = await teams.readConfig(queued.teamName);
          const launchContext = sessionCtx;
          if (!launchContext || (host && !host.ready)) return;
          if (config.members.some(member => member.name === queued.name)) {
            throw new Error(`Teammate ${queued.name} already exists in team ${queued.teamName}.`);
          }
          const level = resolveLeadReadModelLevel(launchContext, queued.cwd, queued.modelSlot);
          if (level.role !== "read") throw new Error(`Read helper ${queued.name} requires a read-* intent tier configured via /agents-favorite-models, got ${level.slot}.`);
          await requireLeadReadModelAvailability(launchContext, level, "Read helper");

          const helperPrompt = buildReadHelperPrompt(queued.teamName, queued.requester, queued.prompt);
          const member: Member = {
            agentId: `${queued.name}@${queued.teamName}`,
            name: queued.name,
            agentType: "teammate",
            role: "read",
            model: level.model,
            joinedAt: Date.now(),
            tmuxPaneId: "",
            cwd: queued.cwd,
            subscriptions: [],
            prompt: helperPrompt,
            color: "cyan",
            thinking: level.thinking,
            modelSlot: level.slot,
            requestedBy: queued.requester,
            helperKind: "read_helper",
          };

          member.lifecycleRunId = generateLifecycleRunId();
          await teams.addMember(queued.teamName, member);
          if (executionClosing) {
            await shutdownTeammate(queued.teamName, member);
            await removeQueuedReadHelperRequest(queued.teamName, queued.id);
            break;
          }
          observeReadAgentLaunch(
            runInProcessAgentWithSleepAssertion(queued.teamName, member, helperPrompt, launchContext, readAgentOptions())
          );
          await removeQueuedReadHelperRequest(teamName, queued.id);
        } catch (e) {
          const latestFence = await readLifecycleTombstone(queued.teamName, queued.name);
          if (latestFence.status !== "absent") {
            await messaging.sendPlainMessage(
              queued.teamName,
              "system",
              "team-lead",
              `Retained read helper ${queued.name}: lifecycle quarantine appeared before admission.`,
              `Read helper ${queued.name} retained by quarantine`,
              "yellow"
            ).catch(() => {});
            break;
          }
          await removeQueuedReadHelperRequest(teamName, queued.id);
          const message = `Read helper ${queued.name} could not start for ${queued.requester}: ${e instanceof Error ? e.message : String(e)}`;
          let requesterReceivedFailure = queued.requester === "team-lead";
          if (!requesterReceivedFailure) {
            try {
              const deliveredDirectly = await deliverMessageToActiveAgent(queued.teamName, queued.requester, message);
              if (!deliveredDirectly) {
                await messaging.sendPlainMessageIfRunning(
                  queued.teamName,
                  queued.name,
                  queued.requester,
                  message,
                  `Read helper ${queued.name} failed`,
                  "red"
                );
              }
              requesterReceivedFailure = true;
            } catch {
              requesterReceivedFailure = false;
            }
          }
          const delivery = requesterReceivedFailure
            ? `Failure sent to ${queued.requester}.`
            : `${queued.requester} is no longer running; the failure is retained here.`;
          await messaging.sendPlainMessage(
            queued.teamName,
            queued.name,
            "team-lead",
            `${message} ${delivery}`,
            `Read helper ${queued.name} failed`,
            "red",
            { metadata: { finalReport: true, helperCompletion: true, outcome: "failed", requestedBy: queued.requester } }
          ).catch(() => {});
          await notifyLeadOfInboxReports(queued.teamName).catch(() => {});
        }
      }
    } finally {
      settled();
      readHelperQueueDraining = false;
      if (readHelperQueueDrainPending) {
        readHelperQueueDrainPending = false;
        void drainReadHelperQueueOnce();
      }
    }
  }

  function startReadHelperQueueDraining() {
    if (isTeammate || !sessionCtx || !teamName) return;
    if (readHelperQueueWatchedTeam === teamName) {
      void drainReadHelperQueueOnce();
      return;
    }

    readHelperQueueWatcher?.close();
    readHelperQueueWatchedTeam = teamName;
    void drainReadHelperQueueOnce();

    try {
      const queueFile = teamPaths.readHelperQueuePath(teamName);
      fs.mkdirSync(path.dirname(queueFile), { recursive: true });
      readHelperQueueWatcher = fs.watch(path.dirname(queueFile), (_eventType, filename) => {
        if (!filename || filename.toString() === path.basename(queueFile)) {
          void drainReadHelperQueueOnce();
        }
      });
    } catch {
      readHelperQueueWatcher = null;
    }

    // Low-cost fallback for platforms where fs.watch misses an event. This does
    // no model work and only reads one small JSON queue file.
    if (!readHelperQueueFallbackStarted) {
      readHelperQueueFallbackStarted = true;
      readHelperQueueFallbackTimer = setInterval(() => { void drainReadHelperQueueOnce(); }, 5000);
    }
  }

  /**
   * Start inbox polling for the team lead.
   * Called when a team is created or when the lead reconnects to an existing team.
   * Requires sessionCtx to be set (from session_start).
   */
  function startLeadInboxPolling() {
    if (isTeammate || !sessionCtx) return;
    startReadHelperQueueDraining();
    if (teamName && leadInboxWatchedTeam !== teamName) {
      leadInboxWatcher?.close();
      const watchedTeam = teamName;
      const file = teamPaths.inboxPath(watchedTeam, agentName);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const notify = () => {
        if (!extensionShuttingDown && teamName === watchedTeam) void notifyLeadOfInboxReports(watchedTeam).catch(() => {});
      };
      try {
        leadInboxWatcher = fs.watch(path.dirname(file), (_event, filename) => {
          if (!filename || filename.toString() === path.basename(file)) notify();
        });
        leadInboxWatcher.on("error", () => {
          leadInboxWatcher?.close();
          leadInboxWatchedTeam = undefined;
        });
        leadInboxWatchedTeam = watchedTeam;
      } catch {
        leadInboxWatcher = undefined;
        leadInboxWatchedTeam = undefined;
      }
    }
    if (leadPollingStarted) return;
    leadPollingStarted = true;

    leadInboxPollTimer = setInterval(async () => {
      if (!teamName) return;
      const generation = presentationGeneration;
      try {
        const unread = await messaging.readInbox(teamName, agentName, true, false);
        if (generation !== presentationGeneration) return;
        await renderLeadInboxStatus();
        if (generation !== presentationGeneration) return;
        await wakeLeadForInboxReports(unread);
      } catch {
        // Ignore errors for lead polling
      }
    }, 30000);
  }

  // Make this session the active lead for `name`: set the current team, register
  // the lead session, and start quiet background maintenance. Idempotent. Without
  // this, operating on an existing/reconnected team leaves `teamName` unset, which
  // silently breaks the active session context, inbox poll, and report wakeups.
  function adoptTeamAsLead(name: string, ctx?: any): void {
    if (isTeammate || !name) return;
    const sessionId = getPiSessionId(ctx ?? sessionCtx);
    registerLeadSession(name, sessionId);
    // Private jobs retain cleanup ownership, not the public roster/inbox/UI scope.
    if (name.startsWith("prompt-build-")) return;
    if (teamName !== name) {
      teamName = name;
    }
    ensureReadAgentStatusTicker();
    startLeadInboxPolling();
    startReadHelperQueueDraining();
    startLeadWatchdog();
  }

  pi.events?.on?.("pi-prompt:prompt-build:start", async (payload: any) => {
    if (isTeammate || !sessionCtx) return;
    const requestedTeamName = teamPaths.sanitizeName(payload?.teamName || `prompt-build-${Date.now()}`);
    const launchContext = sessionCtx;
    const settled = trackRootAdmission();
    try {
      const prompts = Array.isArray(payload?.prompts) ? payload.prompts : [];
      activePromptBuildTeamName = requestedTeamName;
      const cwd = payload?.cwd || launchContext.cwd;
      const agentNamePrefix = teamPaths.sanitizeName(payload?.agentNamePrefix || "prompt-branch");
      if (["model", "thinking", "role"].some(field => payload && Object.prototype.hasOwnProperty.call(payload, field))) {
        throw new Error("Prompt-build agents must use model_slot only; direct model, thinking, or role is not allowed.");
      }
      const slot = payload?.model_slot || "read-review";
      const initialLevel = resolveLeadReadModelLevel(launchContext, cwd, slot);
      if (initialLevel.role !== "read") throw new Error(`Prompt-build requires a read-* intent tier configured via /agents-favorite-models, got ${initialLevel.slot}.`);
      await requireLeadReadModelAvailability(launchContext, initialLevel, "Prompt-build");

      if (!teams.teamExists(requestedTeamName)) {
        teams.createTeam(requestedTeamName, getPiSessionId(launchContext) || "local-session", "lead-agent", payload?.description || "pi-prompt prompt-build", initialLevel.model);
      }
      // Prompt-build teams are private fanout jobs owned by pi-prompt. Do not
      // adopt them as the lead's current team, or normal session context and
      // bottom-status widgets get hijacked by the prompt-building run.
      pi.events?.emit?.("pi-prompt:prompt-build:progress", { teamName: requestedTeamName, status: "started", total: prompts.length, text: `building prompt — ${prompts.length} branches started` });

      for (let i = 0; i < prompts.length; i += 1) {
        const name = teamPaths.sanitizeName(`${agentNamePrefix}-${i + 1}`);
        const prompt = String(prompts[i] ?? "");
        const level = resolveLeadReadModelLevel(launchContext, cwd, slot);
        if (level.role !== "read") throw new Error(`Prompt-build requires a read-* intent tier configured via /agents-favorite-models, got ${level.slot}.`);
        await requireLeadReadModelAvailability(launchContext, level, "Prompt-build");
        const member: Member = {
          agentId: `${name}@${requestedTeamName}`,
          name,
          agentType: "teammate",
          role: "read",
          model: level.model,
          joinedAt: Date.now(),
          tmuxPaneId: "",
          cwd,
          subscriptions: [],
          prompt,
          color: "cyan",
          thinking: level.thinking,
          modelSlot: level.slot,
        };
        if (executionClosing) break;
        member.lifecycleRunId = generateLifecycleRunId();
        await teams.addMember(requestedTeamName, member);
        if (executionClosing) { await shutdownTeammate(requestedTeamName, member); break; }
        observeReadAgentLaunch(
          runInProcessAgentWithSleepAssertion(requestedTeamName, member, prompt, launchContext, readAgentOptions())
        );
        pi.events?.emit?.("pi-prompt:prompt-build:progress", { teamName: requestedTeamName, status: "spawned", started: i + 1, total: prompts.length, text: `building prompt — ${i + 1}/${prompts.length} branches started` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      pi.events?.emit?.("pi-prompt:prompt-build:error", { teamName: requestedTeamName, error: message });
    } finally { settled(); }
  });

  function setSessionCtx(ctx: any): void {
    if (host && !host.attached) return;
    extensionShuttingDown = false;
    sessionCtx = host?.context ?? ctx;
    if (!isTeammate && !teamName) {
      const foundTeam = findLeadTeamForSession(getPiSessionId(ctx));
      if (foundTeam) adoptTeamAsLead(foundTeam, ctx);
    }
  }

  async function stopRunningAgentsForShutdown(reason: unknown): Promise<void> {
    const states = Array.from(runningReadAgents.values());
    const results = await Promise.all(states.map(async (state) => {
      const config = await teams.readConfig(state.teamName).catch(() => null);
      const member = config?.members.find(item => item.name === state.name) ?? {
        agentId: `${state.name}@${state.teamName}`,
        name: state.name,
        agentType: "teammate" as const,
        role: state.role === "write" ? "write" as const : "read" as const,
        model: state.model,
        thinking: state.thinking as Member["thinking"],
        modelSlot: state.modelSlot as Member["modelSlot"],
        joinedAt: state.startedAt,
        tmuxPaneId: "",
        cwd: "",
        subscriptions: [],
        lifecycleRunId: state.runId,
      };
      return shutdownTeammate(state.teamName, member, { drainQueue: false, reason });
    }));

    const failures = results.filter(result => result.status === "persistence_failed" || result.status === "cleanup_failed");
    if (failures.length > 0) {
      throw new Error(`Could not close ${failures.length} agent recipient(s) during extension shutdown: ${failures.map(result => result.error || result.status).join("; ")}`);
    }
  }

  function detachPresentation(): void {
    presentationGeneration++;
    teamActivityRenderInFlight = false;
    navigationRuntimeAgents.clear();
    extensionShuttingDown = true;
    sessionCtx = null;
    stopLeadWatchdog();
    if (readAgentStatusTimer) clearInterval(readAgentStatusTimer);
    if (teamActivityRenderTimer) clearTimeout(teamActivityRenderTimer);
    if (leadInboxPollTimer) clearInterval(leadInboxPollTimer);
    leadInboxWatcher?.close();
    leadInboxWatcher = undefined;
    leadInboxWatchedTeam = undefined;
    if (readHelperQueueFallbackTimer) clearInterval(readHelperQueueFallbackTimer);
    readHelperQueueWatcher?.close();

    readAgentStatusTimer = null;
    teamActivityRenderTimer = null;
    leadInboxPollTimer = null;
    readHelperQueueFallbackTimer = null;
    readHelperQueueWatcher = null;
    leadPollingStarted = false;
    readHelperQueueFallbackStarted = false;
    readHelperQueueWatchedTeam = null;
    teamActivityRenderDirty = false;
    settleTeamActivityRenderWaiters();
    teamActivityStatusSnapshot = null;
    teamActivityStatusSnapshotSignature = null;
    teamActivityWidgetMounted = false;
    teamActivityWidgetTui = null;
  }

  async function cleanupExtensionRuntime(ctx: any, reason: unknown): Promise<void> {
    detachPresentation();
    leadWakeNotifiedMessageKeys.clear();
    lifecycleFenceClearUnsubscribe();
    try {
      await stopRunningAgentsForShutdown(reason);
    } finally {
      combinedSessionCost?.deactivate();
      activeAgentSleepController.dispose();
    }

    teamActivityStatusSnapshot = null;
    teamActivityStatusSnapshotSignature = null;
    teamActivityWidgetMounted = false;
    teamActivityWidgetTui = null;
    ctx?.ui?.setWidget?.("01-pi-extended-teams-readers", undefined);
    ctx?.ui?.setWidget?.("01-pi-extended-teams-status", undefined);
    ctx?.ui?.setStatus?.("01-pi-extended-teams-read", undefined);
  }

  registerExtensionEvents(pi, {
    isTeammate,
    agentName,
    getTeamName: () => teamName,
    setSessionCtx,
    terminal,
    quietTrigger,
    startLeadInboxPolling,
    startLeadWatchdog,
    buildRoster,
    formatRosterForPrompt,
  });

  pi.on("session_shutdown", async (event: any, ctx: any) => {
    await cleanupExtensionRuntime(ctx, event?.reason);
  });

  if (!isTeammate) {
    pi.on("context", async (_event: any, ctx: any) => { await observeGroupHistory(ctx); });
    pi.on("session_start", async (_event: any, ctx: any) => {
      await observeGroupHistory(ctx);
      if (teamName) {
        try {
          const config = await teams.readConfig(teamName);
          for (const error of await recoverCompletionGroups(teamName, getPiSessionId(ctx) ?? "", config.members, sessionEntries(ctx), currentCompletionGroups)) warnGroup(error);
          await requestGroupInboxWakes(await messaging.peekInbox(teamName, agentName, true));
        } catch (error) { warnGroup(error); }
      }
      installAgentNavigation(ctx, {
        getAgents: () => {
          const readers = Array.from(runningReadAgents.values())
            .filter(agent => !teamName || agent.teamName === teamName);
          const runtimeAgents = Array.from(navigationRuntimeAgents.values())
            .filter(agent => !teamName || agent.teamName === teamName);
          return orderAgentNavigationEntries(readers, runtimeAgents);
        },
        interruptAgent: async (name: string) => {
          const result = await interruptTeammate(name);
          const warning = result.status === "pending"
            || result.status === "unsupported"
            || result.status === "failed";
          ctx.ui?.notify?.(result.message, warning ? "warning" : "info");
        },
        stopAgent: async (name: string) => {
          const targetTeamName = teamName;
          if (!targetTeamName) return;
          const config = await teams.readConfig(targetTeamName);
          const member = config.members.find(item => item.name === name && item.name !== "team-lead");
          if (!member) return;
          const teardown = await shutdownTeammate(targetTeamName, member);
          const killed = teardown.status === "settled" && teardown.finalized && teardown.removedMember;
          let leadNotificationError: unknown;
          try {
            await messaging.sendPlainMessage(
              targetTeamName,
              "system",
              "team-lead",
              killed
                ? `The user killed subagent ${name}.`
                : `The user tried to kill subagent ${name}, but teardown ended with status ${teardown.status}.`,
              killed ? `Subagent ${name} killed by user` : `Subagent ${name} kill incomplete`,
              killed ? "yellow" : "red"
            );
          } catch (error) {
            leadNotificationError = error;
          }
          if (killed) {
            ctx.ui?.notify?.(`Stopped agent ${name}.`, "info");
          } else if (teardown.status === "timed_out") {
            ctx.ui?.notify?.(`Agent ${name} is inactive but quarantined after teardown timed out.`, "warning");
          } else {
            ctx.ui?.notify?.(`Agent ${name} cleanup is blocked${teardown.error ? `: ${teardown.error}` : "."}`, "warning");
          }
          if (leadNotificationError) {
            ctx.ui?.notify?.(
              `Could not notify the main agent that ${name} was killed: ${leadNotificationError instanceof Error ? leadNotificationError.message : String(leadNotificationError)}`,
              "warning"
            );
          }
        },
        sendMessage: async (name: string, content: string) => {
          const targetTeamName = teamName;
          if (!targetTeamName) throw new Error("No active agent session context is available.");
          const deliveredDirectly = await deliverMessageToActiveAgent(targetTeamName, name, content);
          if (!deliveredDirectly) {
            await messaging.sendPlainMessageIfRunning(targetTeamName, "team-lead", name, content, "Message from team-lead");
          }
        },
      });
    });
  }

  registerFavoriteModelsCommand(pi);
  registerExtensionsCommand(pi);
  if (!isTeammate) registerOnboardingCommand(pi);
  if (!isTeammate) registerCheckpointsCommand(pi);

  registerWriterScreenShortcut(pi, {
    getTeamName: () => teamName,
    terminal,
    state: writerScreenState,
  });

  function readAgentOptions() {
    return {
      isTeammate,
      getTeamName: () => teamName,
      runningReadAgents,
      readAgentKey,
      isCurrentReadAgentRun,
      ensureReadAgentStatusTicker,
      renderReadAgentStatus,
      rememberCompletedAgentReport,
      emitAgentReport,
      emitAgentProgress,
      notifyFallback: (content: string) => pi.sendMessage(
        { customType: "pi-extended-teams-fallback", content, display: true },
        { triggerTurn: false },
      ),
      releaseAllClaimsForAgent,
      shutdownTeammate,
      agentName,
      renderLeadInboxStatus,
      notifyLeadOfInboxReports,
      deliverMessageToActiveAgent,
      notifyMessageSent,
      createResourcePlan: createCurrentSpawnResourcePlan,
      extensionInstanceId,
      createNestedReadAgentTools: (binding: Parameters<TeamToolsRuntime["createNestedReadAgentTools"]>[0]) => {
        return teamToolsRuntime?.createNestedReadAgentTools(binding) ?? [];
      },
      nestedChildSnapshot: (binding: Parameters<TeamToolsRuntime["nestedChildSnapshot"]>[0]) => {
        return teamToolsRuntime?.nestedChildSnapshot(binding) ?? { running: 0, queued: 0 };
      },
      pendingChildController,
      beginCostRun: combinedSessionCost?.begin,
    };
  }

  teamToolsRuntime = registerTeamTools(pi, {
    terminal,
    runningReadAgents,
    readAgentKey,
    isCurrentReadAgentRun,
    renderReadAgentStatus,
    readAgentOptions,
    runReadAgentInProcess: runInProcessAgentWithSleepAssertion,
    startWriteAgent,
    shutdownTeammate,
    adoptTeamAsLead,
    onCompletionGroupUse: groupId => { currentCompletionGroups.add(groupId); },
    buildRoster,
    isTeammate,
    agentName,
    getTeamName: () => teamName,
    getSessionCtx: () => sessionCtx,
    setSessionCtx,
    pendingChildController,
    isHostAttached: () => !host || host.ready,
    waitForHost: () => host?.whenAttached() ?? Promise.resolve(),
  });

  if (isTeammate) {
    pi.registerTool(createReportProgressTool({
      isTeammate,
      agentName,
      getTeamName: () => teamName,
      getLifecycleRunId: () => process.env.PI_LIFECYCLE_RUN_ID,
    }));
  }

  const coordination: Parameters<typeof registerCoordinationTools>[1] = {
    agentName,
    isTeammate,
    terminal,
    getTeamName: () => teamName,
    requireWriteAgentTeam,
    requireTeamContext,
    releaseAllClaimsForAgent,
    drainWriteQueue,
    resolveSkillFile,
    adoptTeamAsLead,
    renderLeadInboxStatus,
    resetLeadWakeNotifiedCount: () => { leadWakeNotifiedMessageKeys.clear(); },
    notifyMessageSent,
    extensionInstanceId,
  };
  if (isTeammate) registerCoordinationTools(pi, coordination);

  const taskTools: Parameters<typeof registerTaskRuntimeTools>[1] = {
    isTeammate,
    terminal,
    runningReadAgents,
    readAgentKey,
    interruptTeammate,
    cancelQueuedAgent: (targetTeamName, targetAgentName) => teamToolsRuntime?.cancelQueuedAgent(targetTeamName, targetAgentName) ?? false,
    shutdownTeammate,
    getTeamName: () => teamName,
  };
  if (isTeammate) registerTaskRuntimeTools(pi, taskTools);

  return {
    host: host!, coordination, taskTools,
    hasWork: () => runningReadAgents.size > 0 || activeWritersTabs.length > 0 || pendingRootAdmissions.size > 0 || teamToolsRuntime?.hasPendingWork() === true,
    async attach(binding) {
      host!.attach(binding);
      const ctx = host!.snapshot(binding.ctx);
      const costAttached = combinedSessionCost?.attach(binding.pi, ctx);
      await host!.emit("session_start", binding.event, ctx);
      if (!host!.attached) return;
      if (!costAttached) combinedSessionCost?.attach(binding.pi, ctx);
    },
    activate() {
      host!.flush();
      teamToolsRuntime?.resumeQueues();
      void drainReadHelperQueueOnce();
      if (teamName) void notifyLeadOfInboxReports(teamName).catch(warnGroup);
    },
    detach() {
      sessionCtx?.ui?.setWidget?.("01-pi-extended-teams-readers", undefined);
      sessionCtx?.ui?.setWidget?.("01-pi-extended-teams-status", undefined);
      detachPresentation();
      combinedSessionCost?.detach();
      host?.detach();
    },
    async close(reason) {
      teamToolsRuntime.closeAdmission();
      executionClosing = true;
      sessionCtx?.ui?.setWidget?.("01-pi-extended-teams-readers", undefined);
      sessionCtx?.ui?.setWidget?.("01-pi-extended-teams-status", undefined);
      detachPresentation();
      host?.close();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const admissions = Promise.race([
        Promise.all([...pendingRootAdmissions]),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Team admission cleanup is still pending.")), 2_500); }),
      ]).finally(() => clearTimeout(timer));
      await Promise.all([host!.emit("session_shutdown", { reason }, undefined), admissions]);
      if (runningReadAgents.size) throw new Error("Team cleanup is still fenced by unsettled agents.");
    },
  };
}
