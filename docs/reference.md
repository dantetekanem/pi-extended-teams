# Agent reference

Setup, controls, and orchestration contracts for [pi-extended-teams](../README.md).

## Tiers

A tier says how hard the job is. Every public spawn takes one, and an agent only reads unless the spawn also passes `can_edit: true`.

| Tier | How hard the job is | With `can_edit: true` |
| --- | --- | --- |
| `fast` | Bounded facts, logs, inventories, or test output | A small, clear edit |
| `mid` (default) | Focused review, verification, and test gaps | A bounded feature with a known design |
| `high` | A root cause across connected evidence | An integration or refactor across parts |
| `max` | Irreducible high-stakes security, architecture, or concurrency reasoning | High-risk security, concurrency, recovery, migration, or data-integrity work |

A tier can hold several models, on different subscriptions or API keys. The main agent chooses one for each agent by its short name (`model: "haiku"`), or leaves `model` out to use the tier's first. A tier with no model uses the lead's model and thinking level. `role`, `thinking`, and raw model ids are not spawn fields.

The older `model_slot` names (`read-review`, `write-feature`, and so on) still work for extensions and saved calls. They always use the tier's first model.

### What the main agent is told

Before it chooses, the main agent reads a short "Agent choices" note:

```text
Agent choices, for the next agents you spawn. You decide the tier and the model.

Subscriptions:
- Claude: 89% of the week left, resets in 44.2 h; at this pace 85% would go unused; 5-hour window 47% left.
- OpenAI: 64% of the week left, resets in 4.2 days; at this pace 9% would go unused.

Models by tier, first one used when you name none:
- fast: luna (OpenAI), haiku (Claude)
- high: astra (OpenAI), neon (Gemini)

Limits:
- haiku (outside Pi): no checks, repair, checkpoint, read helpers, or completion_group.

From earlier choices:
- Neon failed to start 4 times in a row (last 5 days ago). Before you use it again, test it with one agent.
```

The note is added to the end of the conversation, only when something in it changed, so the cached part of the prompt stays cached. Pi builds it from local files. No model is called, and no agent rereads a conversation. With one model per tier, no quota, and nothing learned, there is no note at all.

"From earlier choices" holds at most three lines: models that fail to start, and models whose jobs are clearly done again more often than another's in the same tier. A job counts as done again when the main agent names the earlier agent in `replaces`.

### Quota

Quota is optional. `quota.command` is a command that prints what is left, and Pi runs it in the background at most every five minutes:

```json
{ "quota": { "command": ["hobkin", "usage", "--json"] } }
```

Without it, the note lists models and lessons only, which is what API keys need. A failing command never delays or blocks a spawn. It must print JSON in this shape, with `resetAt` in milliseconds or as an ISO date. Plan ids are `claude`, `openai`, `gemini`, and `antigravity-other`, and windows are `5h` and `7d`:

```json
{
  "plans": [
    {
      "id": "claude",
      "name": "Claude",
      "at": "2026-12-22T16:44:12Z",
      "windows": [
        { "id": "5h", "leftPercent": 47, "resetAt": 1797964800000 },
        { "id": "7d", "leftPercent": 89, "resetAt": 1798117200000 }
      ]
    }
  ]
}
```

### Saved choices

Each finished agent adds one line to `~/.pi/agent/pi-extended-teams/choices/<month>.jsonl`: a random run id, tier, model, subscription, whether it could edit, start and end time, output tokens, how it ended, and the weekly quota before and after. Names, prompts, paths, and reports are never saved. The files are readable only by you, stay on this computer, and are never sent anywhere. Delete the folder to start over.

## Spawning and coordination

Public read and edit agents run in separate in-process Pi sessions. `can_edit` allows edits; it does not open a terminal pane. The terminal runtime remains available for existing integrations.

```text
spawn_swarm_agents({
  defaults: { tier: "mid" },
  agents: [
    { name: "correctness", prompt: "Review the diff for concrete correctness risks. Do not edit." },
    { name: "tests", prompt: "Find missing regression coverage with file and line evidence. Do not edit." }
  ]
})
```

Read agents are the default for independent questions. Keep cohesive implementation with the lead. Delegate edits only when files and outcomes can stay separate. Use file claims, and never assign overlapping writers.

### Nested read helpers

```text
spawn_agent({
  name: "recovery-fix",
  tier: "max",
  can_edit: true,
  allow_nested_read_agents: true,
  prompt: "In src/recovery.ts and test/recovery.test.ts, prevent cancelled jobs from resuming. Claim both files. Use read helpers to check cancellation paths, then report the fix and focused test results."
})
```

Only a depth-0 `mid` or `max` agent that can edit, with explicit opt-in, receives nested spawn tools. Helpers use any tier, only read, report to that parent, share its team and cwd, and cannot delegate further. `fast` and `high` agents, and agents that only read, cannot spawn helpers. Global capacity still applies.

### Messages and context

Agents can address another running agent with `send_message({ recipient, content })`. Omitting the recipient addresses `team-lead` for spawned agents; missing or stopped recipients fail. Native Pi messages notify the recipient immediately, with filesystem notifications for messages from terminal Pi sessions. Delivery does not guarantee an immediate model response. Messaging does not grant orchestration authority: the lead owns scope, integration, and acceptance.

Each spawn receives a roster of peer names and tiers for routing messages, not copies of their assignments. A swarm includes queued members; a nested batch names the requesting writer as coordinator. Planned membership does not prove that an agent is running.

For clarification that blocks progress:

```text
send_message({ recipient: "api-reader", content: "Which API contract applies?", wait_for_reply: true, timeout_seconds: 60 })
```

The recipient answers with `send_message({ recipient: "requester", reply_to: "<message ID>", content: "..." })`. The waiting tool returns the matching reply or `timed_out`. Waits default to 60 seconds and cannot exceed 60 seconds; cancellation ends the wait. They do not poll or make model calls while suspended. A late reply arrives as an ordinary message. Timeout grants no permission: continue independent work, or report blocked if the missing answer is essential. Native Pi agents show the wait in their progress text. External harnesses retain their existing message controls; their CLI does not gain these Pi tools.

Each native agent starts with a fresh conversation. Its first model request carries its assignment, coordination details, working directory, role and safety rules, and configured tool schemas. Include any task-specific facts and safety constraints in the brief. The default runner does not send the lead’s conversation, discovered SYSTEM.md or AGENTS.md text, skill catalog, or ambient extension startup messages. Trusted hosts using `registerNativeChildPolicy` supply and enforce their own child instructions and tool policy. External harnesses control their own model requests.

Include the goal, file boundaries, decisions, evidence already collected, and the result you need. `session_context: "lazy"` exposes a bounded, filtered snapshot of the lead's active branch for on-demand reading. It does not eagerly copy the conversation or replace a useful assignment. See [the teams skill](../skills/teams.md) for handoff examples.

## Live controls

| Key | Action |
| --- | --- |
| Down, with the editor empty | Open agent navigation. |
| Up / Down | Previous / next agent; Up from the first returns to the lead. |
| Left / Right | Cycle through agents. |
| Page Up / Page Down or mouse wheel | Scroll the transcript, including under Herdr. |
| Home / End | Jump to the beginning / return to following new output. |
| `l` | Expand or collapse large tool logs. |
| `m` | Write a message to the selected agent. |
| `i` | Interrupt its running tool command without stopping the agent. |
| `x` | Stop the whole selected agent. |
| `h`, inside Herdr | Move an eligible agent into a focused sibling Pi pane. |
| Escape | Return to the lead; when composing a message, cancel the composer. |

Scrolling back to the bottom resumes following output. Navigation follows activity-row order, and agents still finishing cleanup remain accessible. The message composer clears while sending and restores your draft on failure if it remains open.

Panels and borders use Pi's theme. The shared `activityColors` palette controls agent names, tier shades, model/thinking colors, progress, and warnings. Context warnings appear at 75% and 90%.

### Herdr handoff

Press `h` in an ordinary direct agent's preview to resume its saved conversation in a focused sibling Pi pane in the same workspace. Team communication continues there. This is a handoff, not a second copy.

Nested helpers, delegation-enabled agents, and workflow agents are excluded. An active assigned check blocks transfer until it settles. Public spawning itself requires neither Herdr nor a terminal pane.

### Interrupt, stop, and wait

`interrupt_teammate({ agent_name: "agent" })` matches `i`: it preserves the session, task context, and claims. In-process cancellation is cooperative and may remain pending. For tmux-backed agents, success confirms Escape delivery, not command settlement. `stop_teammate` cancels the whole agent, including queued work.

Reports return automatically. The lead should end its turn to wait rather than poll. `get_agent_status` provides one read-only snapshot of owned active, queued, stalled, or recently completed agents; eligible nested parents can inspect their helpers too. It preserves lifecycle quarantine and does not clean up. Use `check_teammate` for a suspected lifecycle failure or recovery of a persisted report.

### Reload and costs

Running and starting agents survive same-process `/reload`, reconnecting controls, reports, and cost accounting. They keep their original implementation until an idle reload. Failed reconnection has a 60-second recovery window before cancellation starts. Quitting or changing sessions still cleans up agents; process-restart recovery is not supported, except for [experimental durable agents](#experimental-durable-agents).

Compatible footer extensions can display combined recorded cost for the main session and finalized in-process agents without changing Pi's native usage totals. Unfinished or missing usage keeps the total incomplete. Terminal handoffs are excluded.

Final `pi-extended-teams-cost-v1` custom receipts optionally include `telemetry` (schema version 1): agent name/role, start and final pre-disposal timestamps, parent lifecycle run ID and model slot when available, and own native usage entries with stable IDs. Entries retain only usage, observed provider/model and available timing fields, never message content or tool arguments. Pi 1.4 standalone usage entries are included; retained tails and descendant custom receipts are not. Each nested helper has its own root receipt, so do not add descendant-inclusive subtotals again. Legacy receipts without telemetry remain valid.

These are Pi-recorded costs, not verified provider invoices. Missing usage, model attribution or duration stays unknown; summary entries can combine requests, and reasoning tokens are a subset of output. Configured model slots are not observed model identities. Overlapping agent durations are not review wall-clock time. Failed cleanup leaves the receipt pending, not a final zero.

## Configuration

Global settings live at `~/.pi/agent/pi-extended-teams/settings.json`. Project overrides live at `.pi/pi-extended-teams.json`. Tiers and the quota command are global: a project cannot change them. Set `PI_EXTENDED_TEAMS_DIR` to keep the global settings and saved choices in another folder, such as while trying a new version.

- `/pi-extended-teams-onboard` gives the current agent a read-only inventory of available models, favorite tiers, shared extensions, and package source. It recommends a setup, shows exact proposed changes, and explains updates. Nothing changes until approved. New installations show a startup notice; rerun onboarding when models or extensions change.
- `/agents-tiers` chooses the models of each tier, their order, and their effort. Changes save immediately. `/agents-tiers status` shows what the main agent is told, plus the job sizes per tier that only you see.
- `/agents-favorite-models` is the older screen with one model for each of eight slots. It applies until a tier is saved; after that it opens the tiers screen.
- `/agents-extensions` chooses which observable loaded extensions spawned agents receive.

Public spawns respect each role's concurrency limit. Enabled overflow queues accepted work; disabled overflow returns a capacity error. Quarantined requests stay fenced without blocking unrelated eligible work. Failed admissions attempt recipient notification and remain visible in status, up to 20 recent failures. The public queue and failure index are session-local, not restart-durable.

Spawned sessions are private by default under `~/.pi/teams/<team>/agent-sessions/`, outside Pi's normal `/resume` picker.

### Idle watchdog

The runtime checks agents every 30 seconds. After five idle minutes it sends the lead a visible Pi message with the agent name, team, run ID, last activity time, and assignment excerpt. After ten idle minutes it requests normal shutdown and reports whether cleanup finished or remains pending. A late cleanup result sends a confirmation or the failure details.

```json
{
  "watchdog": {
    "idleWarningMinutes": 5,
    "idleStopMinutes": 10,
    "idleAutoStop": true
  }
}
```

Both thresholds accept positive finite numbers in minutes. Settings are read on each check; project values override global values. Set `idleAutoStop` to `false` to keep warnings without automatic idle cancellation. Heartbeat-failure cleanup is separate and unchanged except that tracked active work is protected.

Messages, streamed text or reasoning, tool activity, and progress updates reset the idle timer. Heartbeats alone do not. Active tools (including silent long-running commands), checks, compaction, and parents with accepted queued or running children are protected. Queued, starting, and finishing agents are excluded. Warnings occur once per idle period. Terminal agents need current activity telemetry; missing telemetry does not authorize an idle stop.

## Experimental durable agents

Durable agents run on [Pi Durable](https://earendil.com/posts/pi-durable/) instead of in-process Pi sessions. They keep working through a crash or quit: when the same Pi session opens again, each unfinished agent continues from its last committed step. They are off by default.

```json
{
  "experimental": { "durableAgents": true }
}
```

After the next `/reload` or restart, the setting registers one lead tool, `durable_agents`:

- `spawn` takes `name`, `prompt`, and `tier`, plus an optional `can_edit` and `cwd`. It uses the tier's first model. Agents get `read` and `bash`; `can_edit` adds `edit` and `write`.
- `send` queues a message after the agent's current answer. With `steer: true`, the message joins the agent's current work instead.
- `interrupt` aborts the agent's running tool calls, and the agent continues its turn. `stop` aborts its work and refuses new messages. If Pi exits before the abort finishes, the next open finishes it before any work runs.
- `status` shows each agent's state (`working`, `queued`, `idle`, `stopping`, or `stopped`), running tools, open messages, and recorded cost.

Each answer arrives as a visible message once the lead is idle, and starts a lead turn. Reports go out one per lead turn. A report counts as delivered only when it appears in the session history. A report that never gets there is sent again, at the latest when the session opens again. A steer shares the single report of the work it joined, also when that work fails. When a run fails, the agent reports the failure and moves on to its next queued message. An agent stays available after it answers, so the lead can keep sending it messages.

If the runtime records a message but cannot hand it to the agent, `send` returns an error that says so. Do not send the message again: the next `spawn` or `send`, or the next open, retries it before that agent's newer messages.

Each Pi session keeps its agents in `~/.pi/agent/pi-extended-teams/durable-agents/<session id>/agents.sqlite`, outside the team folders that startup cleanup removes. One Pi process owns the file at a time; a second process that opens the same session gets an error. A same-process `/reload` keeps the agents running for 60 seconds while the reloaded extension reattaches. Other session changes close the runtime, and unfinished work waits until the session opens again. A new or forked session starts without the durable agents of the session it came from.

After a crash, a model request that was cut off is sent again. A tool call that was running is not repeated: the agent gets an interrupted result and decides what to do next.

Durable agents see AGENTS.md files and skills. They do not load Pi extensions, team tools, file claims, checks, repair, completion groups, or checkpoints. They do not appear in the live agent view and cannot move to a Herdr pane. Use `spawn_agent` when you need any of those. Durable agent files are not deleted automatically yet.

## Task outcomes and full reports

A completed agent, a successful task, passed verification, and lead acceptance are separate facts.

```text
report_and_exit({
  content: "The implementation needs a product decision. Full findings follow…",
  summary: "API decision needed",
  outcome: "blocked",
  questions: ["Should the endpoint require authentication?"]
})
```

Optional outcomes are `succeeded`, `blocked`, `failed`, and `cancelled`. Reports also accept `changedPaths`, `artifacts` (`path`, optional `label`), and `findings` (`id`, `text`, `evidence`). Finding IDs must be unique. These are agent claims and references, not independent verification.

New reports store a versioned `result` with runtime-assigned task/run/report IDs in `reports.json`, alongside the unchanged full Markdown report. Repeating a run's report preserves the first stored report. Plain reports remain supported; omitted outcomes stay unspecified.

Without checks, verification is `not-requested`; lead acceptance starts `pending`. Report tools cannot assign identities, verification, or acceptance. Lead/trusted integrations can record acceptance through `recordReportAcceptance(teamName, reportId, "accepted" | "rejected", reason?)` in `src/utils/report-events.ts`. `get_agent_status` separates task outcome from lifecycle; `check_teammate` can recover the persisted result after roster removal.

## Assigned checks

```text
spawn_agent({
  name: "result-review",
  tier: "mid",
  prompt: "Review task outcomes without editing files.",
  checks: [{
    name: "result-contract",
    command: "pnpm --config.verify-deps-before-run=false exec vitest run src/results/report-result.test.ts",
    timeoutSeconds: 60
  }]
})
```

Checks require unique names, commands, and finite positive per-command timeouts in seconds. They run through Pi's native local BashOperations in the agent cwd before final-report closure. Swarm defaults are inherited; `checks: []` disables inheritance. Nested helpers, report fields, and metadata cannot authorize checks. Trusted integrations bind request `checks` as `assignedChecks`.

Records capture exit, full output, and source before/after execution. Fingerprints cover Git HEAD/index metadata, tracked bytes, and nonignored untracked files. Optional `inputs` are literal repository-contained paths relative to cwd; omission covers the repository. Unsupported inputs or runtimes fail visibly without another runner fallback.

Private logs live under `~/.pi/teams/<team>/checks/`; reports reference check IDs. Status, orchestration reads, and `listTeamReportEvents` expose stale verification without rewriting history. `check_teammate` retrieves records and log paths after roster removal; ordinary notifications omit full logs.

Duplicate submissions do not rerun commands. Unresolved execution claims prevent clean finalization and are not replayed. Interruption/shutdown cancels checks and waits for raw settlement; nonsettling work remains quarantined with claims retained. Failed checks neither change lifecycle/task outcome nor grant acceptance. Fingerprints are observations, not snapshots or workspace isolation: ignored/external inputs, services, and edits restored between observations are outside coverage.

## Optional bounded repair

Add `repair: { maxAttempts: 1 }` with checks for one additional repair attempt. The limit is zero to five; zero disables repair, including inherited swarm policy. Only the lead or a trusted integration authorizes it; integrations bind `repair` as `repairPolicy`. Metadata, report parameters, and nested helpers cannot enable it.

A failed check returns its exit and full-log reference. An unaccepted `report_and_exit` receipt carries `repairRequest`: the agent stays active, repairs within scope, and resubmits. Read agents must report a blocker if edits are needed; writers keep or reacquire claims. Plaintext reporting uses a separate repair turn after work settles. Receipt acceptance is not lead acceptance.

The harness reruns failed checks and checks with changed inputs, reusing passes only for matching scoped source. Submission IDs prevent duplicate attempt consumption. Persisted reservations/decisions precede execution or feedback; cancellation prevents further attempts. Pending native/controller claims fence cleanup even after in-process state loss, so stop may report blocked cleanup.

History lives under `~/.pi/teams/<team>/repairs/`. Report `repair` includes controller ID, ledger path, state, available counts/request IDs. Missing/corrupt records remain pending with an error; unknown counts are omitted. Status/report recovery observes authoritative evidence; `readStoredTeamReportEvent` reads history without observing source.

Exhausted, declined, cancelled, or blocked repair preserves the reported outcome but adds an effective blocker, exposed through `effectiveTaskOutcome(result)`. Passing checks never invent success or acceptance. Spawns without repair retain ordinary behavior.

## Optional grouped reports

```text
spawn_swarm_agents({
  completion_group: { delivery: "all-settled" },
  defaults: { tier: "mid" },
  agents: [
    { name: "correctness", prompt: "Review correctness without editing." },
    { name: "tests", prompt: "Review test coverage without editing." }
  ]
})
```

Omission keeps immediate full reports. `"immediate"` sends compact member indexes; `"all-settled"` waits for the batch, including queued members. Rejections, cancellations, and interruptions retain explicit states. Blockers, runtime failures, or failed/stale checks can wake early; an urgent last result needs no redundant final wake.

Indexes include task/run/slot identity, reported/effective outcomes, verification, acceptance, findings/questions, and full-report references. Unadmitted assignments retain state/reason without invented identities. Full Markdown survives private transcript deletion. Recheck source-bound evidence before acceptance; settlement grants neither success nor acceptance. Nested reports target their exact parent; workflow/pi-prompt suppression excludes lead-facing evidence and wakes.

Journals live under `~/.pi/teams/<team>/completion-groups/`. A sibling `<inbox>.json.durable` marker keeps opted-in inbox writes synchronized; never-grouped inboxes use ordinary atomic writes. Membership binds before admission, run IDs before launch; metadata cannot authorize grouping. Reload retains terminal states, marks lost unadmitted work interrupted, and leaves uncertain ownership unresolved without restarting work, reviving recipients, or releasing claims.

Inbox persistence and wake requests have separate receipts. Pi's custom-message call has no admission acknowledgment: a reserved request stays `pending` until exact history is `observed`, not provider success or a power-loss guarantee. Ambiguous wakes are not retried automatically. Use `read_inbox` when warned of an unconfirmed wake. Grouped correlation needs Pi's custom-message/history APIs; ordinary delivery retains its fallback.

### Measured delivery replay

One September 8, 2026 controlled replay on Pi 0.85.1, `openai-codex/gpt-5.6-terra`, high thinking, compared two fresh SDK sessions synthesizing ten supplied reports. SSE transport/settings matched; retries and compaction were disabled.

| Observation | Immediate/full | All-settled/compact |
| --- | ---: | ---: |
| Wake requests | 10 | 1 |
| Model requests / assistant responses | 11 | 3 |
| Provider input tokens, excluding cache | 17,796 | 5,149 |
| Cache-read / cache-write tokens | 17,408 / 0 | 5,120 / 0 |
| Output tokens | 293 | 237 |
| Full-report retrievals | 0 | 1 |
| Elapsed time | 26.239s | 10.748s |

Both preserved all ten finding/control pairs, pending acceptance, and the exact F9 detail. Each emitted one `agent_settled`; wake count is not completed-run count. These are provider observations from one fixed full-then-compact replay, not randomized statistics, new investigations, or a general speed guarantee. The [measurement record](grouped-report-measurement.json) contains the corpus, assignments, source identity, method, and limits without histories or credentials.

## Optional specialist continuation

```text
spawn_agent({
  name: "auth-review",
  tier: "mid",
  prompt: "Review auth and config. Report stable finding IDs, evidence and inspected source references.",
  checkpoint: { inputs: ["auth", "config"], retentionDays: 30 }
})
```

Checkpoints preserve assignment, scoped source observations, author/run/tier, findings, questions, `inspectedEvidence`, lead-supplied `decisions`, and independent report references. They retain the original report plus bounded recent history, limited to 64 KiB under `~/.pi/agent/checkpoints/`, outside private transcripts and `/resume`. Ordinary spawning is unchanged when omitted. Swarm defaults/agents accept `checkpoint`; `continue_from` belongs on individual agents. Metadata and nested helpers cannot enable either.

```text
spawn_agent({
  name: "auth-followup",
  tier: "mid",
  continue_from: "checkpoint:<saved hash>",
  prompt: "Recheck F1 and F2 after the tenant fix. Revalidate token-policy dependencies, including unchanged callers."
})
```

Use the exact saved ID. The name becomes a prefix for a fresh recipient/run/SDK session. Current cwd, prompt, tier, instructions, permissions, checks, and repair govern. Continuation does not reopen a mailbox/transcript, resume a process, transfer claims, or inherit permissions/budgets. Old evidence is historical; writers acquire claims normally.

Scope/retention inherit unless overridden by a current `checkpoint`; old decisions are not reauthorized. Inputs are literal repository-contained paths relative to cwd. Actual launch, including queued launch, reloads the checkpoint and compares retained dependency scopes. Changed/uncertain evidence requires revalidation beyond the diff. Unchanged fingerprints prove neither findings nor dependency graphs; ignored/external inputs and restored edits remain outside coverage.

Full reports synchronize independently before publication/cleanup. Missing provenance or uncertain publication blocks destructive cleanup. In-process admission supports continuation; legacy terminal startup/queues reject it, though existing producers can preserve checkpoint-bound reports. Trusted requests use `continueFrom`; custom starters own admission/execution.

Retention defaults to 30 days (1 to 365). Lead-only `/agents-checkpoints list` and `/agents-checkpoints delete <checkpoint ID>` manage records. Startup retires expired records and reports corruption without discarding healthy siblings. Missing/incompatible/corrupt/deleted/expired selections fail visibly. Deletion permanently prevents continuation/replay, not independent history or already-delivered context.

### Measured follow-up

One September 8, 2026 pair on Pi 0.85.1 and `openai-codex/gpt-5.6-terra`, high thinking, compared fresh then checkpoint follow-ups with identical source/task/tools. The original scripted investigation's SDK session and private transcript were removed first. Both correctly classified fixed tenant isolation, broken expiration, and unsigned-token acceptance reopened through a changed dependency.

| Observation | Fresh | Checkpoint |
| --- | ---: | ---: |
| Model / HTTP requests | 3 / 3 | 3 / 3 |
| Provider input tokens, excluding cache | 1,841 | 3,789 |
| Cache-read / cache-write tokens | 0 / 0 | 1,536 / 0 |
| Output tokens | 267 | 233 |
| File reads / unchanged-file rereads | 3 / 1 | 3 / 1 |
| First useful persisted result | 8.682s | 8.344s |
| Elapsed through final response | 10.296s | 10.156s |

No read or input-token savings appeared: input including cache was 1,841 versus 5,325. One fixed-order pair cannot establish speed improvement. Each emitted one `agent_settled`; acceptance stayed pending. Real SDK/checkpoint APIs were exercised, not production admission-to-teardown or process restart. The pair predates replay, missing-report cleanup, and native cancellation fixes. The [public record](continuation-measurement.json) contains corpus, assignments, historical source, results, and limits; scripted usage remains null.

## Programmatic event launch

Another loaded extension can request an agent from the lead session. Register a response listener correlated by `requestId` before emitting:

```ts
pi.events.emit("pi-extended-teams:orchestration-request", {
  requestId,
  type: "spawn_agent",
  ctx, // pass the current Pi command context when needed
  params: {
    name: "implementation",
    prompt: "Implement the claimed change and report the evidence.",
    cwd,
    tier: "max",
    can_edit: true,
    allow_nested_read_agents: true,
    metadata: { operationId },
  },
});
```

The correlated response is `{ requestId, type, ok: true, details, content }` or `{ requestId, type, ok: false, error }`. `prompt` is a direct string; it may reference a packaged prompt file, but there is no `prompt_file` API. Normal tier/capacity/lifecycle rules and the extension allowlist apply. This is a lead-session event-bus integration, not external RPC; teammate sessions cannot satisfy requests.

### Live roster observability

Subscribe to `pi-extended-teams:roster-changed` before querying `pi-extended-teams:roster-snapshot-request` on the lead session's `pi.events`. The query fills a matching request synchronously; subscribing first also catches the startup baseline if Teams has not attached yet.

```ts
import type { RosterChangedEvent, RosterSnapshotRequest } from "pi-extended-teams/orchestration/types";

let stopWatchingRoster: (() => void) | undefined;
pi.on("session_start", (_event, ctx) => {
  stopWatchingRoster?.();
  const sessionId = ctx.sessionManager.getSessionId();
  const refresh = () => {
    const request: RosterSnapshotRequest = { version: 1, sessionId };
    pi.events.emit("pi-extended-teams:roster-snapshot-request", request);
    if (request.result) renderRoster(request.result);
  };
  const unsubscribe = pi.events.on("pi-extended-teams:roster-changed", (payload) => {
    const event = payload as RosterChangedEvent;
    if (event.version === 1 && event.sessionId === sessionId) refresh();
  });
  stopWatchingRoster = unsubscribe;
  refresh();
});

pi.on("session_shutdown", () => {
  stopWatchingRoster?.();
  stopWatchingRoster = undefined;
});
```

See [docs/roster-observability.md](roster-observability.md) for the fields, reload behavior and limits.

### Host-only native child startup policy

Trusted in-process hosts may import `registerNativeChildPolicy` from `pi-extended-teams/src/native-child-policy.ts` and register against the actual parent `ctx.sessionManager` before requesting children. This is not a spawn parameter or model tool. Unregistered parents keep normal behavior.

The policy supplies `prepare(input)`, `enroll(session)`, and `assertReady(session)`. Preparation runs before ambient child resource/settings construction. Input includes parent/session identity, cwd, role, the running Pi API, event bus, mandatory extension factories, and role prompt. Return an already-loaded `resourceLoader`, explicit `settingsManager`, and `tools` allowlist, with optional `excludeTools` and `customTools`. Execute the mandatory factories and preserve every role-prompt entry in `getAppendSystemPrompt()`.

Teams retains required communication/reporting tools, configured tier/model/thinking, and the parent's model runtime. Enrollment receives the actual SDK session before extension binding; `assertReady` must verify final resources and tools after binding. Missing services, hook errors, or tool-set violations deny startup through normal teardown. Policy-backed children cannot transfer to an unguarded terminal session.

Registration is scoped to the parent manager and session ID, shared across package copies in the same process, and retained for queued launches. Call the returned retirement function when the host finishes: it leaves a denial marker for that identity instead of restoring ambient defaults. Re-registering the same identity is rejected. Registered or retired policies reject configured external-harness dispatch instead of bypassing the native guard or overriding the tier. This hook is not an OS sandbox and does not persist across process restart.

## Security and data access

Read-only roles are behavioral instructions, not sandboxes. Current in-process sessions include base edit/write tools; selected extensions can add capabilities too. Agents run with your system permissions. File claims coordinate cooperative writers, not filesystem access control. Review project instructions and configuration through Pi's normal trust flow.

Read [SECURITY.md](../SECURITY.md) for private vulnerability reporting and [access.md](access.md) for access disclosures covering subprocesses, files, extensions, hooks, and networking.
