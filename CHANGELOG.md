# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [2.10.0] - 2026-12-22

### Added

- Put several models in one tier, across subscriptions and API keys. The main agent picks one per spawn with `model`, and a batch can mix them. `/agents-tiers` configures them.
- Tell the main agent what is left of each subscription, how fast it is being used, what outside programs cannot do, and which models failed before, in a short note added only when it changes. Quota comes from an optional `quota.command`. No model is called for any of it.
- Save one line per finished agent under `~/.pi/agent/pi-extended-teams/choices/`, without names, prompts, paths, or reports. It stays on the computer.
- `replaces` on spawns names an earlier agent whose job is done again.
- `PI_EXTENDED_TEAMS_DIR` keeps global settings and saved choices in another folder.
- Run agents on Google Antigravity's own `agy` CLI on macOS with a profile of kind `agy`. It uses your Antigravity sign-in, checks the model and effort before sending the assignment, and refuses to fall back to another one. See `docs/external-harnesses.md`.

### Changed

- Four tiers (`fast`, `mid`, `high`, `max`) and `can_edit` replace the eight `read-*` and `write-*` names in the spawn tools, `durable_agents`, and every screen. Existing `favoriteModels` settings keep working, and extensions can still pass `model_slot`.
- `/agents-favorite-models` opens the tiers screen once a tier is saved.
- Native agents start with only their assignment, working directory, role and safety rules, and tools. They no longer get the text of `AGENTS.md` or `SYSTEM.md`, the skill catalog, or startup messages from other extensions, so put the project rules an agent needs in its prompt. Trusted hosts that call `registerNativeChildPolicy` still supply their own instructions.
- Agents in a group see each other's names and tiers, and no longer the start of each other's assignments.

## [2.9.0] - 2026-12-08

### Added

- Run external harness agents without Herdr (#78). External harness tiers (such as favorites bound to Claude, Codex, OpenCode, or Amp profiles) still run in a Herdr pane when Herdr answers, and now fall back to a headless background process anywhere else. Headless runs keep the same report files, bounded reads, ownership checks, and fenced cleanup, use a small guard process to tear down the process group if Pi exits or crashes, pass `--print` and `--add-dir` for headless Claude runs, and record the last 4 KiB of CLI stderr and stdout on failure.
- Expose read-only roster observability events on `pi.events` (#79). Companion Pi extensions can query the active lead session synchronously with `pi-extended-teams:roster-snapshot-request` (version 1) and subscribe to `pi-extended-teams:roster-changed` invalidations without scraping `~/.pi/teams/`. Snapshots separate `counts.outstanding` from `counts.attention`, follow a strict allowlist (IDs, nested lineage, role, model/slot/thinking, active tool, bounded `report_progress` and terminal `summary`, timestamps, and token/context counts — never prompts, transcripts, full report bodies, paths, PIDs, pane IDs, or raw errors), stay reload-safe across detach/reload, and reconcile from disk read-only without creating files or locks. Documented in `docs/roster-observability.md` and `docs/reference.md`.

### Fixed

- Skip recording a failed admission or error notice when a queued spawn is cancelled while its admission failure is already being handled (#79).

### Dependencies

- Update `@earendil-works/chord`, `@earendil-works/pi-durable`, and `@earendil-works/pi-ai` from `1.0.0` to `1.6.1`, adapting the experimental durable agent runtime and tests to the 1.6.1 API (`checkpointWhen` on `defineDoc`, boundary-placing write entries for failed-run queue placement, `ToolExecutionResult.output`, and `@sinclair/typebox` for test schemas) (#80).
- Update `vitest` 5.1.0 to 5.1.2 (#75), `@types/node` 26.6.6 to 26.6.10 (#71), `actions/setup-node` 7.1.0 to 7.2.0 (#77), and `pnpm/action-setup` 4.3.0 to 6.1.1 (#64).

## [2.8.1] - 2026-11-26

### Fixed

- Keep an in-process spawned agent alive while its question to the lead is unanswered. An agent that asked with `send_message` and `wait_for_reply` ended once the 60-second wait ran out and its turn ended: its question became its final report, and it never heard the answer. It now stays alive and keeps taking messages, and the lead's reply starts its next turn with its work as it left it. The timeout result tells it to end its turn and wait. It ends only with `report_and_exit`, a stop or a failure, and the idle watchdog does not stop it while it waits. An agent that ends its turn with its work done still reports and exits as before.

## [2.8.0] - 2026-11-25

### Added

- Load the extensions named in `PI_EXTENDED_TEAMS_AGENT_EXTENSIONS` in every spawned agent. A program that starts Pi can list absolute extension paths, separated by the platform's path delimiter, and each agent the session spawns loads them on top of the user's selection, even when `extensions.allow` leaves them out. Agents inherit the variable, so nested agents load them too; the lead does not. Relative paths are ignored, and a path the agent already loads is not added twice.

### Fixed

- Bind each persisted helper report to the parent run that requested it. A replacement agent with the same name could receive its predecessor's unread report; it now skips reports bound to another run, which stay unread in the inbox. This covers native and external helpers. Inbox messages without a bound run are delivered as before.
- Include `CHANGELOG.md` and `docs/dependabot-alerts-setup.md` in the npm package. The README links to both.

## [2.7.1] - 2026-11-07

### Experimental

Durable agents ship for testing only. They are opt-in, pin `@earendil-works/pi-durable` and `@earendil-works/chord` at exactly `1.0.0` because those APIs are experimental, and may change. Nothing here is supported behaviour yet.

- Spawn agents on the Pi Durable runtime with one `durable_agents` tool that starts, messages, interrupts, stops and inspects them. Enable it with `experimental.durableAgents`; while the setting is off the tool is absent and behaviour is unchanged. Each session keeps its agents in `~/.pi/agent/pi-extended-teams/durable-agents/<session id>/agents.sqlite`, outside the team folders that startup cleanup removes.
- Reopen a session and its unfinished agents resume, delivering reports for each. A report goes out only while the lead is idle, one per lead turn, and counts as delivered only once it appears in the session history. A report that never got there is sent again. A same-process `/reload` keeps the runtime open for 60 seconds so the reloaded extension can reattach.
- Durable agents receive `AGENTS.md` and skills but no Pi extensions, team tools, claims, checks, completion groups, live view or Herdr. `spawn_agent` is unchanged.

### Added

- Save a private `startup-failure.json` before an external agent's failed startup is cleaned up, holding an allowlisted Herdr error code and ownership-verified status fields, and reference only existing report or diagnostic files. Raw CLI errors are discarded, so the exact blocking reason stays unknown rather than guessed (#53).

### Fixed

- Stop an agent's owning session once `report_and_exit` is accepted. Ending the low-level turn alone let the session restart for queued messages or before-settle continuation, so an agent could keep working after reporting. Later model requests and tool execution stay guarded on older hosts without turn-stop hooks, rejected reports remain runnable for repair, and closed reporters leave the active count while cleanup finishes (#45).
- Report `unknown` instead of `stalled` for an old run whose runtime telemetry is unavailable.
- Ship real `allowBuilds` booleans in `pnpm-workspace.yaml`. The file carried the literal placeholder text `set this to true or false`, which pnpm 11 rejects, and pnpm then refused to run any script, so a fresh checkout could not install, typecheck or test.
- Keep the durable race child's runtime alive so it holds the owner lock. The lock lived in a runtime the child no longer referenced, so collection released it while the child was still alive and the concurrency test failed intermittently.

### Dependencies

- `vitest` 4.1.8 to 5.1.0, `uuid` 11.1.1 to 14.0.3, `@types/node` 25.9.2 to 26.6.6.
- `actions/checkout` 4 to 7, `actions/setup-node` 4 to 7, `pnpm/action-setup` refreshed.
- Weekly Dependabot version updates for the pnpm lockfile and the Actions used by CI and publishing.

## [2.6.3] - 2026-11-04

### Changed
- Show finished agent reports in Pi's tool-call box, with the agent name, status, elapsed time, token count, and summary. Expand the box to read the full report; failed agents use the tool error background. Reports without a saved summary keep their existing layout (#52).

## [2.6.2] - 2026-11-04

### Changed
- Show compact grey agent-completion notices in the lead conversation.
- Update delegation guidance to use bounded execution lanes for substantial independent work and explicit team-leader requests.

## [2.6.1] - 2026-10-31

### Added
- Let native Pi agents message peers directly and wait for a matching clarification reply for up to 60 seconds without polling.
- Give spawned agents a shared assignment snapshot, including every planned batch member before launch and through queueing.

### Fixed
- End reply waits on cancellation or timeout even when message storage or notification is still pending, and keep notifications bound to the intended agent run.
- Keep team adoption and inbox polling working when the lead's filesystem watcher cannot start.

## [2.6.0] - 2026-10-27

### Added
- Optional global profiles for Claude Code, OpenCode, Amp, and Codex subagents in Herdr sibling panes. Bind a profile through `favoriteModels.<tier>.harness`; spawn calls select only the tier and reject harness overrides.
- Display external harnesses and CLI arguments in the existing favorite-model picker. Preserve bindings when other tiers change; selecting a Pi model or clearing a tier removes its binding.
- Validate private, run-bound report artifacts before saving and delivering results to the spawning owner. Route a departed owner's report to the lead rather than a replacement agent; Herdr idle/done is not a completion receipt.
- Keep external agents in role capacity and the activity view, with pane focus, messaging, interrupts, and same-process reload support. Retain ownership when pane cleanup cannot be verified.
- Include an external-harness setup guide with native CLI configuration, permissions, and supported controls.

### Changed
- Honor explicit requests for a scoped agent before optional planning. Keep other delegation focused on independent work.

### Limits
- External harnesses require Herdr and an installed CLI; missing prerequisites do not trigger fallback. Claude quota/capacity fallback to the immediately lower native tier is opt-in. They use their own permissions and do not expose Pi transcripts or usage telemetry. Assigned checks, automatic repair, checkpoints, batch-report grouping, and delegation from an external agent are not supported. Process-restart recovery remains unsupported.

### Added
- Add an experimental `durable_agents` tool built on Pi Durable, enabled with `experimental.durableAgents`. Its agents survive Pi crashes and quits: reopening the session continues unfinished work. Each message is admitted once and in order, and each report is delivered at least once, deduplicated against session history.

## [2.5.1] - 2026-09-19

### Fixed
- Keep cleanup status separate from animated progress so an agent's final footer message does not repeatedly erase and retype while exiting.

## [2.5.0] - 2026-09-19

### Added
- Warn the lead after five idle minutes and automatically stop agents after ten, with configurable thresholds and an auto-stop switch. Track messages, streamed tokens, and tool activity separately from heartbeats; protect active work and parents with queued or running helpers. Report pending cleanup and its eventual success or failure.

## [2.4.3] - 2026-09-19

### Fixed
- Collapse all tool calls by default in the agent view, including search and custom tools. Keep the `l` log expansion toggle.

## [2.4.2] - 2026-09-16

### Fixed
- Return from `send_message` when an agent receives authorization instead of waiting for its long-running job to finish. Keep later messages available and preserve job failures during queued follow-ups.
- Block spawned agents from using user-question and Orb tools, and restrict their direct messages to `team-lead`. Keep nested helper final reports routed to their requesting writer.
- Remove an undeclared type import from the policy test so clean CI checkouts can typecheck.

## [2.4.1] - 2026-09-16

Not published: CI typechecking failed before npm staging. The fixes are included in 2.4.2.

## [2.4.0] - 2026-09-16

### Added
- Show each inbox sender's current status and reply availability in tool results and compact and expanded inbox views ([#43](https://github.com/dantetekanem/pi-extended-teams/pull/43)). Status is an advisory snapshot; unread and peek behavior and saved message history are unchanged.

## [2.3.3] - 2026-09-15

### Changed
- Compact read, bash, and ls rows in the agent view; keep full output available with `l`.
- Show returned text size and line count for reads, and separate thinking blocks from preceding tool rows with a blank line.
- Limit the focused test suite to two workers to reduce contention in timing-sensitive queue tests.

## [2.3.2] - 2026-09-15

### Changed
- Rewrite the README around agent features and developer workflows, with an animated demo.
- Move detailed setup and orchestration contracts to `docs/reference.md`; include the reference and demo in the package.

## [2.3.1] - 2026-09-14

### Fixed
- Preserve running and starting agents across same-process `/reload`, reconnecting controls, reports, and cost accounting to the fresh host.
- Count in-flight admissions before native launch and close admission before the shutdown sweep. Quit and session changes still clean up agents.
- Preserve inherited thinking levels and costs for runs admitted during reload.

### Changed
- Configure the shared activity and agent-view palette through `activityColors` in settings, with mint-green agent names by default.
- Allow 60 seconds for failed reload recovery before cancellation starts. Running agents keep their original implementation until an idle reload; process restart recovery is not supported.

## [2.3.0] - 2026-09-14

### Added
- Add one-shot `get_agent_status` snapshots for leads and eligible nested write parents, including active, queued, and recently completed read and edit agents.
- Add explicitly assigned checks with source-bound results, optional bounded repair attempts, compact batch-report delivery, and saved specialist checkpoints for fresh continuations.
- Add read-only onboarding guidance for models, favorite tiers, shared extensions, and package updates.
- Expose combined recorded session cost to compatible footer consumers without changing native usage totals.

### Changed
- Tell parent agents to end their turn for automatic report delivery and distinguish one status snapshot from repeated polling.
- Match agent navigation to activity-row order, retaining access to agents finishing cleanup.
- Share activity colors across compact rows and the agent view, with tier-dependent pink shades, separate model/thinking colors, muted progress, and context warnings at 75% and 90%.

### Fixed
- Distinguish confirmed helper-report receipt from cancellation during parent cleanup, avoiding false wake-failure warnings.
- Preserve the full attributed report with the lead when requester delivery cannot be confirmed, without replaying it into a replacement run.
- Keep admitted follow-up reports through verification, reject Herdr transfer during active checks, and reject oversized checkpoints before report acceptance.
- Repair the cost-accounting test fixtures for the event-based footer integration.

## [2.2.12] - 2026-09-12

### Fixed
- Keep unfinished agents visible when runtime telemetry is missing or stale, including cleanup failures after roster removal.
- Prevent private jobs and public team switches from hiding active agents, and restore the selected public team consistently.
- Show normal cleanup as stopping while preserving error details for blocked cleanup.

## [2.2.11] - 2026-09-12

### Fixed
- Let orchestration requests spawn current-session agents and preserve nested-read opt-in for named-team one-shot spawns.
- Expose parent-scoped running and queued helper counts to lifecycle probes on each child session's private event bus.

## [2.2.10] - 2026-09-12

### Fixed
- Clear the agent-view message input while sending and restore the draft on failure if the composer remains open ([#37](https://github.com/dantetekanem/pi-extended-teams/pull/37)).
- Show package directory names instead of generic `src` or `extensions` entrypoint labels.

## [2.2.9] - 2026-09-12

### Fixed
- Let typed text filter full provider/model names from any favorite-picker column; reserve navigation for arrow keys.
- Save favorite model, thinking and clear changes immediately, with retryable error feedback.
- Fill the favorite picker background across the pane while keeping its controls centered.

## [2.2.8] - 2026-09-12

### Fixed
- Use current-run state for in-process agent status ([#26](https://github.com/dantetekanem/pi-extended-teams/pull/26)).
- Reserve reader and writer capacity during admission so concurrent spawns queue correctly.
- Cancel agents during queue handoff and startup without falsely reporting that they stopped.

## [2.2.7] - 2026-09-11

### Fixed
- Keep long Herdr handoff commands intact by launching them from a private script.
- Focus the new pane without waiting for Herdr to detect the resumed Pi agent.
- Deliver inbox notices while a Herdr-resumed agent is working, without repeating notices for an unchanged inbox.

## [2.2.6] - 2026-09-10

### Fixed
- Show runtime-only read agents in Down-key live navigation whenever the activity card counts them as active, excluding status from replaced lifecycles ([#35](https://github.com/dantetekanem/pi-extended-teams/pull/35)).

## [2.2.5] - 2026-09-10

### Fixed
- Fix mouse-wheel scrolling in the live agent view, including under Herdr ([#25](https://github.com/dantetekanem/pi-extended-teams/pull/25)).

## [2.2.4] - 2026-09-09

### Fixed
- Preserve slashes in model IDs when starting read agents and queued read helpers, fixing failed lookups for models such as Fireworks router IDs. Thanks to @luisrudge ([#33](https://github.com/dantetekanem/pi-extended-teams/pull/33)).

## [2.2.1] - 2026-09-01

### Changed
- Use the darker base-panel theme color for the live agent view instead of the brighter custom-message background.

## [2.2.0] - 2026-08-28

### Added
- Add the lead-only `interrupt_teammate` tool and live-view `i` shortcut for interrupting a stuck tool command without stopping the agent or releasing its claims.
- Include runtime-proven tmux writers in live navigation and deliver Pi's Escape interrupt without killing their panes.

## [2.1.19] - 2026-08-25

### Fixed
- Keep Page Up and Page Down inside the active subagent follow view when Pi runs in Herdr's regular pane mode.

## [2.1.18] - 2026-08-23

### Changed
- Make the agent activity and live follow views use the active Pi theme for their color roles, borders, and backgrounds.

## [2.1.17] - 2026-08-22

### Fixed
- Make the npm package command the primary README installation path while retaining GitHub as an alternative.

## [2.1.16] - 2026-08-22

### Changed
- Refresh the README as a concise control-first overview with current in-process agent and live-navigation screenshots.
- Include the screenshots and gallery metadata in the published package.
- Point intent-tier guidance to the README after removing the standalone tips document.

### Removed
- Remove the obsolete `TIPS.md` guide, its static documentation assertions, and the legacy tmux screenshot.

## [2.1.15] - 2026-08-18

### Fixed
- Notify the lead when the user stops a subagent, including the teardown status when cleanup is incomplete.
- Replace stale legacy management-command guidance with the live agent view.

### Removed
- Delete the unreachable legacy management panel and its tests; live agent navigation remains unchanged.

## [2.1.14] - 2026-08-17

### Fixed
- Keep macOS idle-sleep protection active for tmux-based write agents as well as in-process read agents.

## [2.1.13] - 2026-08-01

### Fixed
- Keep completed agent reports in the lead model context without rendering their full bodies later in the transcript.

## [2.1.12] - 2026-07-30

### Fixed
- Show each running agent's current context-window usage as tokens and percentage instead of cumulative billed and cache traffic.
- Start newly spawned agents at `0 tok (0%)` until provider-reported usage is available, while preserving unknown usage after compaction.

### Changed
- Refresh the README with the current six-agent live activity view.

## [2.1.11] - 2026-07-28

### Fixed
- Keep lead-team adoption resilient to stray filesystem entries and preserve inbox delivery when lifecycle telemetry has no run identity.
- Quote Pi launch paths safely before `sh -c` evaluation and contain rejected timer-driven background work instead of terminating Pi.
- Stop refused read-agent teardown from leaking heartbeat timers or message delivery, and treat tombstones unlinked during a concurrent read as absent rather than corrupt.
- Write claims, shared memory, inboxes, and the read-helper queue through atomic replacement so interrupted writers cannot truncate live shared state.
- Canonicalize hand-edited favorite-model values at the settings load boundary.
- Report idempotent broadcast outcomes for every recipient without aborting successful sibling deliveries when one recipient is unavailable.

### Credits
- All fixes in this release were contributed by Dan Gayle ([@dangayle](https://github.com/dangayle)) through PRs [#6](https://github.com/dantetekanem/pi-extended-teams/pull/6), [#7](https://github.com/dantetekanem/pi-extended-teams/pull/7), [#8](https://github.com/dantetekanem/pi-extended-teams/pull/8), [#9](https://github.com/dantetekanem/pi-extended-teams/pull/9), [#11](https://github.com/dantetekanem/pi-extended-teams/pull/11), [#12](https://github.com/dantetekanem/pi-extended-teams/pull/12), [#14](https://github.com/dantetekanem/pi-extended-teams/pull/14), and [#15](https://github.com/dantetekanem/pi-extended-teams/pull/15).

## [2.1.10] - 2026-07-28

### Fixed
- Reuse the parent model runtime for nested read-agent sessions so Pi 0.82 custom providers and runtime-scoped credentials remain available.

## [2.1.9] - 2026-07-26

### Changed
- Align verbose tool headers at the left while preserving their piped output and result summaries.
- Preserve multiline thinking output without Markdown bold delimiters and place progress spacing directly before following block tools.

## [2.1.8] - 2026-07-26

### Added
- Keep macOS systems awake while agents are active with one idle-sleep assertion, without preventing display sleep, and release it after the last agent settles or the lead exits.

## [2.1.7] - 2026-07-26

### Fixed
- Persist spawned-agent sessions, recover accepted final content before teardown, fail with actionable session pointers instead of empty successful reports, and let the lead's `check_teammate` retrieve reports after roster cleanup.

## [2.1.5] - 2026-07-19

### Added
- Add opt-in lazy references to filtered, bounded snapshots of the lead's active Pi session branch.

### Changed
- Require context-rich agent missions and report effective lazy snapshot availability across read, write, swarm, and queued spawns.

### Security
- Bind snapshot creation and cleanup to validated identities, non-symlink paths, exact run directories, and allowlisted stale artifacts.

### Removed
- Remove the obsolete direct npm publishing script.

## [2.1.4] - 2026-07-16

### Changed
- Double the live agent progress animation frame rate for smoother message transitions.

## [2.1.3] - 2026-07-14

### Changed
- Remove the visible `progress:` label prefix while preserving live progress updates and neutral rendering.

## [2.1.2] - 2026-07-14

### Changed
- Restore subagent progress reporting while keeping each update as one ordinary neutral `progress:` field without the colored progress band.

### Fixed
- Treat lifecycle-closed progress persistence as a skipped best-effort update instead of failing the agent turn.

## [2.1.1] - 2026-07-14

### Changed
- Show retained progress as an ordinary labeled activity field instead of bespoke follow-view chrome.

### Fixed
- Stop spawned agents from receiving or being instructed to call the removed explicit progress-update tool.

## [2.1.0] - 2026-07-14

### Added
- Add four canonical read intent tiers and four write intent tiers, with backward-compatible normalization for legacy slot names.
- Let spawned agents use selected extensions observable in the lead Pi session while retaining normal trusted skill discovery.
- Persist run-scoped lifecycle tombstones so timed-out agents remain fenced across member removal and extension reloads.

### Changed
- Improve the live agent view with compact semantic tool rows, width-bounded output, and darker progress-band styling.
- Route active-agent messages directly into in-process sessions while preserving atomic inbox fallback for other agents.

### Fixed
- Make teardown, messaging, runtime cleanup, writer rollback, watchdog handling, and same-name replacement run-aware and fail-closed.
- Keep repeated stop and shutdown requests bounded while late cleanup remains safely observed.
- Canonicalize legacy model-slot names across public results, reports, queues, and status interfaces.

## [2.0.6] - 2026-07-14

### Added
- Support Pi models that advertise the `max` thinking level in favorite agent slots.

### Changed
- Derive favorite-model thinking choices from each scoped model's capabilities and clamp the selection when switching models.

## [2.0.5] - 2026-07-12

### Added
- The live agent view now includes a direct-message composer for the selected active agent.

### Changed
- Group tool calls with their results and collapse large outputs with head/tail context plus an expansion toggle.

## [2.0.4] - 2026-07-12

### Fixed
- `send_message` now fails instead of claiming delivery when its target subagent is no longer running.

## [2.0.3] - 2026-07-12

### Changed
- Require spawned agents to report progress before their first work tool and refresh it at concrete phase boundaries or within every three work-tool calls.

## [2.0.2] - 2026-07-12

### Changed
- Require outcome-based lane decomposition before delegation, keep sole execution lanes with the lead, and prevent one teammate from owning the whole request.
- Align team guidance on `model_slot`-only spawning and isolated writer scope.

## [2.0.1] - 2026-07-11

### Changed
- Matched the full-text spawned-agent view background to the requested dark navy color without changing other Pi panels.

### Fixed
- `read_inbox` now honors its documented unread-only default when callers omit `unread_only`, preventing previously read messages from replaying.

## [2.0.0] - 2026-07-11

### Added
- Stable below-editor activity card with live agent-authored progress, elapsed time, token usage, and compact progress transitions.
- Empty-editor Down navigation into a full-window live agent view; Up/Down navigates agents and `x` stops the selected agent.
- Extension-owned lead guidance for cheapest-sufficient read levels, delegated-lane ownership, literal waiting without polling, and report-first synthesis.
- Identity-deduplicated agent-message follow-ups that reach the lead even while another turn is active.

### Changed
- Advanced the extension to the requested `2.0.0` major release while keeping public spawning model-slot-only.
- Nested writer coordination is bound to the spawned member identity instead of shared process environment.
- `reading-fast` is the normal collection/research level, `reading-default` handles normal synthesis, and `reading-hard` is reserved for rare irreducibly deep or risky reasoning.
- Removed the redundant legacy management commands; the activity card, live agent view, pushed reports, and `x` stop action now provide the workflow.

### Fixed
- Restored `claim_file`, `release_file`, `list_file_claims`, and `report_and_exit` for in-process `writing-basic` and `writing-hard` agents.
- Writer final reports and cleanup are now idempotent and owned by the outer runner, so a nested writer exits without shutting down the lead session; read agents remain limited to messaging coordination tools.
- Session shutdown now stops active nested agents and clears their heartbeat, watchdog, inbox, wake, title, render, and file-watcher resources before reload.
- Progress and follow-view labels are sanitized before terminal rendering.

## [1.3.17] - 2026-06-28

### Changed
- Closed remaining runtime/exported bypasses so prompt-build agents, read-helper queues, write queues, predefined-team spawning, and orchestration requests resolve through configured favorite levels instead of direct model/thinking values.
- Low-level read/write agent launchers now validate that members match their configured `model_slot` before running.

## [1.3.16] - 2026-06-28

### Added
- Lead sessions now warn at boot when no favorite agent levels are configured.

### Changed
- Public agent spawning is level-only: `model_slot` is required, selects read/write behavior, model, and thinking, and direct `role`, `model`, or `thinking` spawn fields are rejected.

## [1.3.15] - 2026-06-28

### Fixed
- Bottom agent activity now omits assistant progress snippets; live thinking/progress remains available inside the legacy management overlay only.
- The legacy management overlay now labels each agent's level (`model_slot`), model, and thinking setting explicitly.

## [1.3.14] - 2026-06-28

### Added
- `/agents-favorite-models` single-screen picker for the five global favorite model slots, populated from the scoped models available to the current Pi session.
- `model_slot` support for `spawn_agent` and `spawn_swarm_agents`, including persisted model/thinking/slot metadata in completed reports.
- Live agent activity details now include model, thinking, selected slot, and visible assistant progress snippets when available.

### Changed
- Favorite model slots are global-only (`~/.pi/agent/pi-extended-teams/settings.json`) so the picker and spawn resolution cannot disagree because of project overrides.
- `spawn_swarm_agents` now treats per-agent model, thinking, or model slot fields as overrides for conflicting defaults instead of combining them.
- The bottom agent activity widget remains visible for runtime-backed active agents with fresh heartbeats, including after reload or in-memory state loss.

### Fixed
- The legacy management overlay no longer jumps between active and completed rows that share the same agent name during refresh.
- Lead-inbox progress messages with model/thinking metadata are no longer mistaken for completed reports unless they are explicit final reports.
- The favorite-model picker no longer displays or saves thinking-only empty slots.
- Read-agent progress updates no longer mask tool-working state when a non-assistant message update arrives.

## [1.1.0] - 2026-06-15

Seamless, rebalanced multi-agent flow: the lead stays the implementer, read
agents are the parallel multiplier, and write agents are an opt-in for isolated
work.

### Added
- **One-call team creation**: `team_create` accepts inline `agents` and spawns
  them immediately — no separate `task_create`/`spawn_teammate` ceremony.
- **Auto-delivered reports**: a finished read agent's report lands in the lead's
  main window as a collapsed one-line entry (name · elapsed · tokens, `ctrl+o`
  to expand), is fed into the lead's context, and is synthesized automatically —
  no inbox reading or polling.
- `promote_teammate`: move a running in-process read agent into its own tmux pane.
- The legacy management overlay shows each agent's model and thinking level.

### Changed
- Read agents have the **full toolset** (read, bash, edit, write, grep, find, ls)
  and run any read-only command; the system prompt — not a tool sandbox — directs
  them to investigate and report rather than edit.
- `spawn_teammate` defaults to `role: "read"`; write agents are the rare,
  isolated-work option. The lead writes by default.
- The legacy management view renders as a centered floating overlay — no inline flicker while the
  main agent streams — and bounds its height to the viewport.
- Any team operation now binds the current team, so the management view and report wakeups
  work on existing and reconnected teams.
- Quieter coordination: teammate/lead nudges use hidden trigger messages instead
  of visible chatter.
- Rewrote `skills/teams.md` around the rebalanced, minimal flow.

### Fixed
- The legacy management view no longer corrupts the input bar / scrollback on close.
- Status bar clears finished read agents and read reports promptly.

## [1.0.0] - 2026-06-14

First stable pi-extended-teams release: a tmux-only, role-aware agent team.
(Renamed from `pi-teams`; earlier multi-terminal history is not carried over.)

### Added
- In-process read agents with compact status and a management overview.
- Write-agent concurrency cap with a persistent FIFO queue plus inspection/cancel
  tools.
- Watchdog/reaper loop for stale teammates and queued-writer draining.
- `list_teammates`, shared-memory tools, and `use_skill`.
- Settings-driven per-role model/thinking categories.

### Changed
- **tmux-only**: write agents run in tmux panes; pi-extended-teams fails fast when
  not launched inside tmux.

### Fixed
- tmux `isAlive` checks pane existence via `display-message`, so teammate liveness
  is reported accurately.
