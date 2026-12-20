import * as fs from "node:fs";
import * as path from "node:path";
import { Box, Text } from "@mariozechner/pi-tui";
import * as paths from "../../src/utils/paths";
import * as runtime from "../../src/utils/runtime";
import * as messaging from "../../src/utils/messaging";
import * as teams from "../../src/utils/teams";
import { recordAgentActivity, type AgentActivity } from "../runtime/agent-activity";
import { cleanupAgentSessionFolders, cleanupOrphanedTeams } from "../internal/session-files";
import { summarizeSessionUsage } from "../internal/session-usage";
import { formatElapsed, formatTokenCount } from "../ui/renderers";
import { isWorkflowSpawnedMember } from "../../src/utils/workflow-metadata";
import { globalSettingsPath, loadSettings, projectSettingsPath } from "../../src/utils/settings";
import { normalizeRepairPolicy } from "../../src/results/repair-policy";
import { generateLifecycleRunId } from "../../src/utils/lifecycle-tombstone";
import { cleanupStaleSessionContextReferences } from "../internal/session-context-reference";
import { cleanupStalePrivateAgentSessions } from "../internal/agent-session-files";
import { expireCheckpoints } from "../../src/results/checkpoint-retention";
import { registerSpawnedAgentCommunicationGuard, SPAWNED_AGENT_COMMUNICATION_GUIDANCE } from "../tools/spawned-agent-policy";

export const LEAD_ORCHESTRATION_GUIDANCE = `\n\npi-extended-teams lead orchestration rules:\n- Choose tiers by the agent's intended outcome, not by vague task importance. read-review is the normal default for focused review, verification, and bounded synthesis.\n- Use read-collect when the lane gathers bounded facts without owning the conclusion. Use read-analyze when it must explain behavior or root cause across connected evidence. Reserve read-critical for irreducible high-stakes security, architecture, concurrency, migration, or data-correctness reasoning.\n- For edits, use write-patch for a narrow localized change, write-feature for a bounded feature with a known design, write-system for a cross-cutting integration/refactor within explicitly claimed files, and write-critical only for high-risk security, concurrency, recovery, migration, or data-integrity changes.\n- Prefer the canonical read-*/write-* tiers. Legacy reading-*/writing-* names are compatibility aliases for this minor release, not intent guidance.\n- A spawned agent owns its assigned lane until it reports, blocks, fails, or the user cancels it. Do not duplicate, take over, test, edit, or synthesize that same lane in parallel; work only on clearly unrelated lanes.\n- When no unrelated work remains, end the turn. The extension resumes you when a report arrives. One get_agent_status snapshot is allowed when current status is needed; do not repeatedly call it, sleep, busy-wait, loop on inbox/status, send nudges, do dummy work, or treat healthy silence as failure.\n- Wait for the actual report before synthesizing. Intervene only on a reported blocker/error, actual health failure, or explicit user cancellation/change.\n- For durable bug, security, or testing claims from an agent report or backlog, concrete, reproducible findings with file/line evidence or a focused failing regression may proceed directly to TDD repair.
- Use a separate read-only confirmation only when evidence is missing or weak, the claim is disputed, or irreducible high-risk uncertainty remains; never reconfirm an already confirmed finding.`;

export interface RegisterEventsOptions {
  isTeammate: boolean;
  agentName: string;
  getTeamName(): string | null | undefined;
  setSessionCtx(ctx: any): void;
  terminal: any;
  quietTrigger(content: string): void;
  startLeadInboxPolling(): void;
  startLeadWatchdog(): void;
  buildRoster(teamName: string): Promise<any>;
  formatRosterForPrompt(roster: any): string;
  watchInboxDirectory?(
    directory: string,
    listener: (eventType: string, filename: string | Buffer | null) => void
  ): fs.FSWatcher;
  cleanupStaleSessionContextReferences?(): number;
  cleanupStalePrivateAgentSessions?(): number;
}

export function isInboxFileWatchEvent(inboxFile: string, filename: string | Buffer | null | undefined): boolean {
  const inboxBase = path.basename(inboxFile);
  const changedName = filename?.toString();
  return !changedName || changedName === inboxBase || changedName === `${inboxBase}.lock`;
}

function hasPersistedTeamSettings(ctx: any): boolean {
  if (fs.existsSync(globalSettingsPath())) return true;
  return typeof ctx.cwd === "string"
    && ctx.isProjectTrusted?.() === true
    && fs.existsSync(projectSettingsPath(ctx.cwd));
}

export function registerAgentReportRenderer(pi: any): void {
  pi.registerMessageRenderer?.("pi-extended-teams-report", (message: any, renderOptions: any, theme: any) => {
    const d = message.details || {};
    if (typeof d.summary === "string") {
      const failed = d.ok === false;
      const status = [
        failed ? "failed" : "finished",
        d.elapsedMs ? formatElapsed(d.elapsedMs) : "",
        typeof d.tokens === "number" ? `${formatTokenCount(d.tokens)} tok` : "",
      ].filter(Boolean).join(" · ");
      const box = new Box(renderOptions.outputPad ?? 1, 1, (text: string) => theme.bg(failed ? "toolErrorBg" : "toolSuccessBg", text));
      box.addChild(new Text(`${theme.fg("toolTitle", theme.bold(d.name || "agent"))} ${theme.fg("muted", status)}`, 0, 0));
      const output = [d.summary.replace(/\s+/g, " ").trim()];
      if (renderOptions.expanded && typeof message.content === "string") output.push("", ...message.content.split(/\r?\n/));
      box.addChild(new Text(output.map(line => theme.fg("toolOutput", line)).join("\n"), 0, 0));
      return box;
    }
    const meta = [
      d.elapsedMs ? formatElapsed(d.elapsedMs) : "",
      typeof d.tokens === "number" ? `${formatTokenCount(d.tokens)} tok` : "",
    ].filter(Boolean).join(" · ");
    const mark = d.ok === false ? theme.fg("warning", "✗") : theme.fg("success", "✓");
    const headline = `${mark} ${d.name || "agent"} reported${meta ? ` · ${meta}` : ""}`;
    const body = typeof message.content === "string" ? message.content : "";
    return new Text(`${theme.bold(headline)}\n\n${body}`, 0, 0);
  });
}

export function registerExtensionEvents(pi: any, options: RegisterEventsOptions): void {
  if (options.isTeammate) registerSpawnedAgentCommunicationGuard(pi);
  let teammateWakeIfUnread: (() => Promise<void>) | null = null;
  let teammatePendingInboxWake = false;
  let teammateInboxWakeTimer: NodeJS.Timeout | null = null;
  let teammateInboxPollTimer: NodeJS.Timeout | null = null;
  let teammateInboxWatcher: fs.FSWatcher | null = null;
  let teammateInboxDisposed = false;
  let teammateLifecycleRunId: string | undefined = process.env.PI_LIFECYCLE_RUN_ID;
  const teammateOneShotTimers = new Set<NodeJS.Timeout>();
  const activity: AgentActivity = {};
  let activityPublishedAt = 0;

  const scheduleTeammateOneShot = (callback: () => void, delayMs: number) => {
    const timer = setTimeout(() => {
      teammateOneShotTimers.delete(timer);
      if (!teammateInboxDisposed) callback();
    }, delayMs);
    teammateOneShotTimers.add(timer);
  };

  const disposeTeammateInbox = () => {
    teammateInboxDisposed = true;
    if (teammateInboxWakeTimer) clearTimeout(teammateInboxWakeTimer);
    if (teammateInboxPollTimer) clearInterval(teammateInboxPollTimer);
    for (const timer of teammateOneShotTimers) clearTimeout(timer);
    teammateOneShotTimers.clear();
    teammateInboxWatcher?.close();
    teammateInboxWakeTimer = null;
    teammateInboxPollTimer = null;
    teammateInboxWatcher = null;
    teammateWakeIfUnread = null;
    teammatePendingInboxWake = false;
  };

  const scheduleTeammateInboxWake = (delayMs = 0) => {
    if (teammateInboxDisposed || !teammateWakeIfUnread || teammateInboxWakeTimer) return;
    teammateInboxWakeTimer = setTimeout(() => {
      teammateInboxWakeTimer = null;
      if (!teammateInboxDisposed) void teammateWakeIfUnread?.();
    }, delayMs);
  };

  const modelContextWindow = (ctx: any): number => {
    return typeof ctx?.model?.contextWindow === "number" ? ctx.model.contextWindow : 0;
  };

  const teammateRuntimeUpdates = (ctx: any, updates: Partial<runtime.AgentRuntimeStatus>, currentAssistantMessage?: any) => {
    const usage = summarizeSessionUsage(ctx, currentAssistantMessage);
    const contextWindow = modelContextWindow(ctx);
    const hasMeasuredUsage = typeof usage.tokensUsed === "number" && usage.tokensUsed > 0;
    let contextUsage: runtime.ContextUsageSnapshot = hasMeasuredUsage
      ? { tokens: null, contextWindow, percent: null }
      : runtime.initialContextUsage(contextWindow);
    if (hasMeasuredUsage) {
      try {
        contextUsage = ctx?.getContextUsage?.() ?? contextUsage;
      } catch {
        // Context telemetry is best-effort while the teammate session is settling.
      }
    }
    return {
      ...updates,
      lastActivityAt: activity.lastActivityAt,
      activeWorkCount: activity.activeWork?.size ?? 0,
      ...(typeof usage.tokensUsed === "number" ? { tokensUsed: usage.tokensUsed } : {}),
      contextUsage,
    };
  };

  const writeTeammateRuntimeStatus = async (
    teamName: string,
    updates: Omit<Partial<runtime.AgentRuntimeStatus>, "teamName" | "agentName" | "lifecycleRunId">
  ): Promise<runtime.AgentRuntimeStatus | null> => {
    if (!teammateLifecycleRunId) throw new Error(`Missing lifecycle run id for ${options.agentName}.`);
    try {
      return await runtime.writeRuntimeStatus(teamName, options.agentName, teammateLifecycleRunId, updates);
    } catch (error) {
      // report_and_exit closes persistence before Pi emits its trailing
      // tool/message/turn events. Those telemetry writes are benign no-ops.
      if (runtime.isRuntimeStatusWriteRejectedError(error)) return null;
      throw error;
    }
  };

  registerAgentReportRenderer(pi);

  if (options.isTeammate) {
    for (const type of ["agent_start", "agent_end", "turn_start", "turn_end", "message_start", "message_update", "message_end",
      "tool_execution_start", "tool_execution_update", "tool_execution_end", "session_before_compact", "session_compact",
      "session_compact_failed", "ui_prompt_start", "ui_prompt_end"]) {
      pi.on(type, async (event: any) => {
        recordAgentActivity(activity, { ...event, type });
        const teamName = options.getTeamName();
        if (!teamName || !teammateLifecycleRunId || teammateInboxDisposed) return;
        // Stream events can arrive per token; persist at most once a second.
        if ((type === "message_update" || type === "tool_execution_update") && Date.now() - activityPublishedAt < 1000) return;
        activityPublishedAt = Date.now();
        await writeTeammateRuntimeStatus(teamName, {
          lastActivityAt: activity.lastActivityAt, activeWorkCount: activity.activeWork?.size ?? 0,
        });
      });
    }
  }

  pi.on("session_start", async (_event: any, ctx: any) => {
    paths.ensureDirs();
    // Local-only janitor pass: no model calls, no agent wakes. This prevents
    // forced-shutdown leftovers (team dirs, debug.log, runtime files, pid files)
    // from accumulating across Pi sessions.
    try {
      cleanupOrphanedTeams(options.terminal, { maxAgeMs: 24 * 60 * 60 * 1000 });
    } catch {
      // Session-start janitors are best-effort and must not block initialization.
    }
    try {
      cleanupAgentSessionFolders(24 * 60 * 60 * 1000);
    } catch {
      // Session-start janitors are best-effort and must not block initialization.
    }
    options.setSessionCtx(ctx);
    const teamName = options.getTeamName();

    if (!options.isTeammate) {
      try {
        (options.cleanupStalePrivateAgentSessions ?? cleanupStalePrivateAgentSessions)();
      } catch {
        // Session-start janitors are best-effort and must not block initialization.
      }
      try {
        (options.cleanupStaleSessionContextReferences ?? cleanupStaleSessionContextReferences)();
      } catch {
        // Session-start janitors are best-effort and must not block initialization.
      }
      try {
        for (const diagnostic of await expireCheckpoints()) ctx.ui?.notify?.(diagnostic, "warning");
      } catch (error) {
        ctx.ui?.notify?.(`Checkpoint expiry: ${String(error)}`, "warning");
      }
      if (!hasPersistedTeamSettings(ctx)) {
        ctx.ui?.notify?.(
          "pi-extended-teams is not configured yet. Run /pi-extended-teams-onboard for agent-led model and shared-extension setup.",
          "warning"
        );
      }
    }

    if (options.isTeammate) {
      disposeTeammateInbox();
      teammateInboxDisposed = false;
      activity.lastActivityAt = Date.now();
      activity.activeWork = new Set();
      if (teamName) {
        if (teams.teamExists(teamName)) {
          const persistedRunId = await teams.ensureMemberLifecycleRunId(teamName, options.agentName, teammateLifecycleRunId);
          if (teammateLifecycleRunId && persistedRunId !== teammateLifecycleRunId) {
            throw new Error(`Refusing to start stale run ${teammateLifecycleRunId} for ${options.agentName}; current run is ${persistedRunId}.`);
          }
          teammateLifecycleRunId = persistedRunId;
        } else {
          // Compatibility for standalone/testing teammate contexts that have no
          // persisted roster. Real spawned members are admitted before startup.
          teammateLifecycleRunId ||= `compat-${generateLifecycleRunId()}`;
        }
        const pidFile = path.join(paths.teamDir(teamName), `${options.agentName}.pid`);
        fs.mkdirSync(path.dirname(pidFile), { recursive: true });
        fs.writeFileSync(pidFile, process.pid.toString());
        await runtime.writeRuntimeStatus(teamName, options.agentName, teammateLifecycleRunId, {
          pid: process.pid,
          startedAt: Date.now(),
          lastHeartbeatAt: Date.now(),
          lastActivityAt: activity.lastActivityAt,
          activeWorkCount: 0,
          ready: false,
          currentAction: "starting",
          activeToolName: undefined,
          contextUsage: runtime.initialContextUsage(modelContextWindow(ctx)),
          lastError: undefined,
        });
      }
      ctx.ui.notify(`Teammate: ${options.agentName} (Team: ${teamName})`, "info");

      if (options.terminal) {
        const fullTitle = teamName ? `${teamName}: ${options.agentName}` : options.agentName;
        const setIt = () => {
          if ((ctx.ui as any).setTitle) (ctx.ui as any).setTitle(fullTitle);
          options.terminal.setTitle(fullTitle);
        };
        setIt();
        scheduleTeammateOneShot(setIt, 500);
        scheduleTeammateOneShot(setIt, 2000);
        scheduleTeammateOneShot(setIt, 5000);
      }

      scheduleTeammateOneShot(() => {
        options.quietTrigger(process.env.PI_EXTENDED_TEAMS_HERDR_RESUME === "1"
          ? "Continue your existing assignment. Read any new inbox messages, then finish and report_and_exit from this pane."
          : "read_inbox to get your instructions, then begin your work.");
      }, 1000);

      if (teamName) {
        const herdrResume = process.env.PI_EXTENDED_TEAMS_HERDR_RESUME === "1";
        let notifiedInbox: string | undefined;
        let wakeInFlight = false;
        const wakeIfUnread = async () => {
          if (teammateInboxDisposed) return;
          if (wakeInFlight) {
            teammatePendingInboxWake = true;
            scheduleTeammateInboxWake(250);
            return;
          }
          if (!ctx.isIdle() && !herdrResume) {
            teammatePendingInboxWake = true;
            scheduleTeammateInboxWake(250);
            return;
          }
          wakeInFlight = true;
          teammatePendingInboxWake = false;
          try {
            const unread = await messaging.readInbox(teamName, options.agentName, true, false);
            if (teammateInboxDisposed) return;
            await writeTeammateRuntimeStatus(teamName, {
              lastHeartbeatAt: Date.now(),
              lastActivityAt: activity.lastActivityAt,
              activeWorkCount: activity.activeWork?.size ?? 0,
            });
            if (unread.length > 0) {
              const content = `You have ${unread.length} new inbox message(s). Read them with read_inbox and act.`;
              if (herdrResume) {
                const inboxVersion = JSON.stringify(unread);
                if (inboxVersion !== notifiedInbox) {
                  pi.sendMessage({ customType: "pi-extended-teams-wake", content, display: false },
                    { triggerTurn: true, deliverAs: "steer" });
                  notifiedInbox = inboxVersion;
                }
              } else options.quietTrigger(content);
            }
          } catch (e) {
            if (!teammateInboxDisposed) {
              // Wake callers are fire-and-forget.
              await writeTeammateRuntimeStatus(teamName, {
                lastHeartbeatAt: Date.now(),
                lastError: runtime.createRuntimeError(e),
              }).catch(() => {});
            }
          } finally {
            wakeInFlight = false;
            if (teammatePendingInboxWake) {
              scheduleTeammateInboxWake(ctx.isIdle() ? 0 : 250);
            }
          }
        };
        teammateWakeIfUnread = wakeIfUnread;

        teammateInboxPollTimer = setInterval(wakeIfUnread, 30000);
        try {
          const inboxFile = paths.inboxPath(teamName, options.agentName);
          fs.mkdirSync(path.dirname(inboxFile), { recursive: true });
          const watchInboxDirectory = options.watchInboxDirectory ?? fs.watch;
          teammateInboxWatcher = watchInboxDirectory(path.dirname(inboxFile), (_eventType, filename) => {
            if (!teammateInboxDisposed && isInboxFileWatchEvent(inboxFile, filename)) {
              scheduleTeammateInboxWake();
            }
          });
        } catch {
          // fs.watch is best-effort; the 30s poll remains a fallback.
        }
      }
    } else if (teamName) {
      options.startLeadInboxPolling();
      options.startLeadWatchdog();
    }
  });

  pi.on("session_shutdown", async () => {
    disposeTeammateInbox();
    if (!options.isTeammate) {
      (options.cleanupStaleSessionContextReferences ?? cleanupStaleSessionContextReferences)();
    }
  });

  pi.on("turn_start", async (_event: any, ctx: any) => {
    const teamName = options.getTeamName();
    if (options.isTeammate) {
      const fullTitle = teamName ? `${teamName}: ${options.agentName}` : options.agentName;
      if ((ctx.ui as any).setTitle) (ctx.ui as any).setTitle(fullTitle);
      if (options.terminal) options.terminal.setTitle(fullTitle);
      if (teamName) {
        await writeTeammateRuntimeStatus(teamName, teammateRuntimeUpdates(ctx, {
          lastHeartbeatAt: Date.now(),
          currentAction: "thinking",
          activeToolName: undefined,
        }));
      }
    }
  });

  pi.on("tool_execution_start", async (event: any, ctx: any) => {
    const teamName = options.getTeamName();
    if (options.isTeammate && teamName) {
      await writeTeammateRuntimeStatus(teamName, teammateRuntimeUpdates(ctx, {
        lastHeartbeatAt: Date.now(),
        currentAction: "working",
        activeToolName: event?.toolName,
      }));
    }
  });

  pi.on("tool_execution_end", async (_event: any, ctx: any) => {
    const teamName = options.getTeamName();
    if (options.isTeammate && teamName) {
      await writeTeammateRuntimeStatus(teamName, teammateRuntimeUpdates(ctx, {
        lastHeartbeatAt: Date.now(),
        currentAction: "thinking",
        activeToolName: undefined,
      }));
    }
  });

  pi.on("message_end", async (event: any, ctx: any) => {
    const teamName = options.getTeamName();
    if (options.isTeammate && teamName && event.message?.role === "assistant") {
      await writeTeammateRuntimeStatus(teamName, teammateRuntimeUpdates(ctx, {
        lastHeartbeatAt: Date.now(),
      }, event.message));
    }
  });

  pi.on("turn_end", async (_event: any, ctx: any) => {
    const teamName = options.getTeamName();
    if (options.isTeammate && teamName) {
      await writeTeammateRuntimeStatus(teamName, teammateRuntimeUpdates(ctx, {
        lastHeartbeatAt: Date.now(),
        currentAction: "thinking",
        activeToolName: undefined,
      }));
    }
    if (options.isTeammate && teammatePendingInboxWake && teammateWakeIfUnread) {
      // Pi may emit turn_end before ctx.isIdle() flips to true. Defer the wake
      // slightly so helper reports delivered during the writer's turn resume the
      // writer immediately instead of waiting for the 30s fallback interval.
      scheduleTeammateInboxWake(100);
    }
  });

  let firstTurn = true;
  pi.on("before_agent_start", async (event: any) => {
    const teamName = options.getTeamName();
    if (!options.isTeammate) {
      const settings = loadSettings();
      let guidance = "";
      if (settings.presets) {
        guidance = settings.presetMode === "manual"
          ? `\n- Agent preset pinned to ${settings.defaultPreset}; omit preset arguments.`
          : `\n- Choose preset alongside model_slot for each spawn, or defaults.preset with per-agent overrides in a swarm. Available: ${Object.keys(settings.presets).join(", ")}. Use economy for deterministic, reversible work or collection; balanced for everyday features and review; quality for uncertain, complex or cross-module work; critical for serious security, concurrency, recovery or data-integrity risk. Consider scope and reversibility, not prompt length. Reassess before each new spawn. On escalation include initial_preset and escalation_reason. Do not restart active agents to change presets.`;
      }
      return { systemPrompt: event.systemPrompt + LEAD_ORCHESTRATION_GUIDANCE + guidance };
    }
    const systemPrompt = `${event.systemPrompt}\n\n${SPAWNED_AGENT_COMMUNICATION_GUIDANCE}`;
    if (firstTurn) {
      firstTurn = false;

      if (teamName) {
        if (!teammateLifecycleRunId) throw new Error(`Missing lifecycle run id for ${options.agentName}.`);
        await runtime.writeRuntimeStatus(teamName, options.agentName, teammateLifecycleRunId, {
          lastHeartbeatAt: Date.now(),
          ready: true,
          currentAction: "thinking",
          activeToolName: undefined,
        });
      }

      let modelInfo = "";
      let roleSpecificGuidance = "";
      let rosterInfo = "";
      if (teamName) {
        try {
          const teamConfig = await teams.readConfig(teamName);
          const member = teamConfig.members.find(m => m.name === options.agentName);
          if (member && member.model) {
            modelInfo = `\nYou are currently using model: ${member.model}`;
            if (member.thinking) modelInfo += ` with thinking level: ${member.thinking}`;
            modelInfo += `. When reporting your model or thinking level, use these exact values.`;
          }
          const repairGuidance = normalizeRepairPolicy(member?.repairPolicy)
            ? "Call report_and_exit when finished. If it returns an unaccepted repair request, remain active, repair only the assigned scope, and resubmit. Report blocked or failed if repair is unsafe. Claims and shutdown wait for an accepted final report."
            : undefined;
          if ((member?.role ?? "write") === "write") {
            const workflowGuard = member && isWorkflowSpawnedMember(member)
              ? "\n- Workflow mode: do not create helper fanout yourself. Ask team-lead with send_message for an explicit workflow assignment."
              : "\n- If you need read-only help, ask team-lead with send_message. The lead decides whether to spawn another agent.";
            roleSpecificGuidance = `\n\nEdit-agent rules:\n- Before editing or writing any repository file, call claim_file with every path you intend to change and wait for the claim to be granted.\n- If claim_file reports conflicts, do not edit those files; coordinate with your lead instead.${workflowGuard}\n- Release claims with release_file as soon as you are done editing those paths.\n- ${repairGuidance ?? "When your work is finished, call report_and_exit. It sends your final report, releases any remaining file claims, and shuts you down. Do not wait for the lead to kill you."}`;
          } else {
            roleSpecificGuidance = `\n\nRead-agent rules:\n- You are read-only: investigate and report. Do not edit files or make any mutating changes.\n- ${repairGuidance ?? "When finished, produce your final report and stop. Do not wait for the lead to kill you."}`;
          }
          rosterInfo = `\n\n${options.formatRosterForPrompt(await options.buildRoster(teamName))}\nUse this roster as a snapshot. If you need updated roster or liveness details, ask team-lead with send_message. Do not poll.`;
        } catch {
          // Ignore roster/model enrichment errors.
        }
      }

      return {
        systemPrompt: systemPrompt + `\n\nYou are spawned agent '${options.agentName}' in Pi session '${teamName}'.\nYour lead is 'team-lead'.${modelInfo}\n\nCore rules for every spawned agent:\n- NEVER sleep, busy-wait, or poll. Do not use bash sleep, while-true, or any wait/poll loop. The extension wakes you when messages arrive.\n- You cannot spawn, promote, or create other agents. If another agent is needed, use send_message to ask team-lead to decide and spawn.\n- Use send_message for direct communication and read_inbox when the extension wakes you or you expect a reply.\n- Progress reporting is required, not optional UI polish. After reading your initial instructions, call report_progress before your first work tool with a concise phrase describing what you are starting. Call it again whenever you change phase or evidence source, hit a blocker, or begin synthesis; never make more than 3 work-tool calls without a fresh progress update. Use a new phrase describing what you are doing now. It updates the activity widget without messaging or waking the lead; do not use it as a heartbeat.\n- When your work is done, report and exit cleanly. Do not wait for the lead to shut you down.${roleSpecificGuidance}${rosterInfo}\nStart by calling read_inbox to get your initial instructions.`,
      };
    }
    return { systemPrompt };
  });
}
