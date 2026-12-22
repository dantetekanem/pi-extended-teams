# Live roster observability

Companion extensions such as status bars, multiplexers and dashboards can observe delegated subagent state through an opt-in, read-only EventBus contract on `pi.events`. It works without a TUI, without reading private `~/.pi/teams/` files, and without adding UI or lifecycle controls.

## Subscribe, then query

In your companion's `session_start` handler, subscribe before the first query. If the handler runs before `pi-extended-teams` attaches, the first query returns no result, but the initial `roster-changed` baseline from `activate()` lets you query again.

```ts
import {
  ROSTER_CHANGED_EVENT,
  ROSTER_SNAPSHOT_REQUEST_EVENT,
  ROSTER_SNAPSHOT_VERSION,
  type RosterChangedEvent,
  type RosterSnapshotRequest,
} from "pi-extended-teams/orchestration/types";

// In session_start, where ctx is the current Pi session context.
const sessionId = ctx.sessionManager.getSessionId();
const version = ROSTER_SNAPSHOT_VERSION;

function refresh() {
  const request: RosterSnapshotRequest = { version, sessionId };
  pi.events.emit(ROSTER_SNAPSHOT_REQUEST_EVENT, request);
  if (request.result) renderRoster(request.result);
}

const unsubscribe = pi.events.on(ROSTER_CHANGED_EVENT, (payload) => {
  const event = payload as RosterChangedEvent;
  if (event.version === version && event.sessionId === sessionId) refresh();
});
refresh();
// Call unsubscribe() when the companion detaches.
```

Standalone extensions can use the literal channel names `pi-extended-teams:roster-snapshot-request` and `pi-extended-teams:roster-changed` without importing the package.

Use a fresh mutable request object for each query. Only the attached lead root session responds, and only when `version === 1` and `sessionId` matches. The response is assigned synchronously to `request.result`. Before attach, after detach or deactivation, or when the session ID or version does not match, the extension leaves `request.result` untouched.

`RosterChangedEvent` is an invalidation notice, not a snapshot. It contains `version: 1`, `sessionId: string`, `teamName: string | null` and `revision: number`. The snapshot is committed before the notice is emitted, so listeners can re-query synchronously inside the callback. Queries do not emit change notices. Exceptions from change listeners are caught so observer errors do not disrupt agent lifecycle or cleanup.

On a same-session reload, the observer reattaches to the new bus. The old bus goes silent, notices while detached are not buffered or replayed, and the new bus receives a fresh baseline. When active work keeps the same lead execution owner alive, the revision is preserved and the baseline can repeat it if the roster has not changed. If an idle owner is closed and recreated on reload, the revision starts over at `1` and any in-memory-only stop or cancellation history is cleared.

## Snapshot fields

Timestamps are Unix milliseconds; durations are milliseconds. In the tables below, optional fields may be `undefined`.

### `RosterSnapshot`

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | `1` | Contract version. |
| `sessionId` | `string` | Attached lead root session ID. |
| `teamName` | `string \| null` | Public team name, or `null` when none is visible. |
| `revision` | `number` | Increases monotonically within one lead execution owner's lifetime when the snapshot changes, ignoring `observedAt` and `revision` itself. |
| `observedAt` | `number` | When the snapshot was evaluated, not when disk was last read. |
| `completeness` | `"ready" \| "partial"` | Whether a matching disk observation is available for the visible team; no visible team is `ready`. |
| `counts` | `RosterCounts` | Totals before the entry limit. |
| `entries` | `RosterAgentEntry[]` | Current assignments, ordered by kind (`active`, `stopping`, `queued`, `attention`), then name and ID. |
| `truncated` | `boolean` | Whether `entries` omitted rows due to the 256-entry limit. |
| `recent` | `RosterTerminalEntry[]` | Up to 20 terminal rows, newest completion first, then by ID. Not a history API. |

### `RosterCounts`

All fields are numbers.

| Field | Meaning |
| --- | --- |
| `active` | Assignments projected as active. |
| `queued` | Assignments waiting for admission. |
| `stopping` | Assignments with teardown still in progress. |
| `attention` | Assignments in a `stalled`, `quarantined`, `persistence-failed`, `dead` or `unknown` phase. |
| `pendingAdmissions` | In-flight top-level spawn admissions; can be nonzero before a team exists and may briefly overlap newly committed `entries` until the spawn call settles. Queued checkpoint admissions and legacy queue drains are already counted in `queued`, not here. |
| `outstanding` | `active + queued + stopping + pendingAdmissions`. |

`outstanding` excludes `attention` so a parent UI does not spin indefinitely on assignments that may not make progress. If a persisted `closing` lifecycle fence has no live in-process run and its `ownerPid` belongs to a dead process, the observer classifies it as `attention` (phase `quarantined`) rather than `stopping`. A cleanup marker left behind by a crash therefore does not keep `outstanding` above zero indefinitely. Show `attention` separately; zero outstanding does not mean all assignments succeeded.

### `RosterAgentEntry`

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | Assignment identity. A queued entry uses `queue:<queueId>`; a live entry uses its run ID when known, and an unbound fence uses `fence:<name>` when no run ID is available. |
| `runId`, `queueId` | optional `string` | Lifecycle run ID and queue record ID, when known. |
| `name`, `role` | `string` | Agent name and role. Names can be reused across runs. |
| `source` | `RosterEntrySource` | `in-process`, `external-harness`, `terminal`, `queue` or `fence`. |
| `kind` | `RosterEntryKind` | Count bucket: `active`, `queued`, `stopping` or `attention`. |
| `phase` | `RosterEntryPhase` | `starting`, `thinking`, `working`, `finishing`, `unknown`, `stalled`, `stopping`, `quarantined`, `persistence-failed`, `queued` or `dead`. |
| `health` | health label or `"queued"` | `healthy`, `idle`, `starting`, `unknown`, `stalled`, `dead`, `stopping`, `quarantined`, `persistence-failed` or `queued`. Count buckets use `phase`, not `health`. |
| `model`, `modelSlot`, `thinking` | optional `string` | Model, configured routing slot and thinking metadata. |
| `parentAgentName`, `parentRunId`, `groupId` | optional `string` | Parent agent, parent lifecycle run and completion group. |
| `activeToolName` | optional `string` | Active tool name from in-process activity, not its arguments. |
| `progress` | optional `string` | Explicit progress, normalized to one line and capped at 120 characters. |
| `progressUpdatedAt` | optional `number` | Timestamp of the projected progress. |
| `awaitingReply` | optional `boolean` | `true` when live activity indicates a pending reply; otherwise unset. |
| `blockedBy` | optional `"fence" \| "capacity"` | Queue blocker: a lifecycle fence for the name, or capacity. |
| `errorClass` | optional `RosterErrorClass` | `stalled`, `quarantined`, `persistence-failed`, `runtime-error`, `dead` or `corrupt-fence`. |
| `startedAt`, `queuedAt`, `lastActivityAt` | optional `number` | Start, enqueue and last activity timestamps. |
| `tokensUsed` | optional `number` | Observed token usage, when available. |
| `contextUsage` | optional `RosterContextUsage` | `{ tokens: number \| null, contextWindow: number, percent: number \| null }`; `null` denotes an unknown token count or percentage. |

### `RosterTerminalEntry`

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | `string` | Lifecycle run ID, queue identity or durable report ID. |
| `runId`, `queueId` | optional `string` | Lifecycle run ID and queue record ID, when known. |
| `name`, `role` | `string` | Agent name and role. |
| `status` | `RosterTerminalStatus` | `completed`, `failed` or `cancelled`. |
| `outcome` | optional `RosterTerminalOutcome` | Reported outcome, when present: `succeeded`, `blocked`, `failed` or `cancelled`. Distinct from terminal status. |
| `summary` | optional `string` | Explicit summary only, normalized to one line and capped at 160 characters. |
| `model`, `modelSlot`, `thinking` | optional `string` | Model, configured routing slot and thinking metadata. |
| `parentAgentName`, `parentRunId`, `groupId` | optional `string` | Parent agent, parent lifecycle run and completion group. |
| `startedAt`, `elapsedMs` | optional `number` | Start timestamp and elapsed duration. |
| `completedAt` | `number` | Terminal transition or report timestamp. |
| `tokensUsed` | optional `number` | Recorded token usage, when available. |

## Scope, completeness and data limits

The roster covers public lead teams, including nested read helpers linked by `parentAgentName` and `parentRunId` when available. It excludes `team-lead`, private `prompt-build-*` fanout teams and the separate `durable_agents` runtime.

Queries evaluate in-memory state synchronously and use the latest reconciled disk observation for the current team. Disk reconciliation runs asynchronously without creating files or lockfiles. With a visible team but no matching disk observation yet, `completeness` is `partial`; do not treat `outstanding === 0` as settled in that case. `ready` does not mean every disk-backed value is current: the last observation can lag. Disk reconciliation does not scan inbox files, so v1 does not report a separate startup-stall error class.

Each response is a deep clone: objects and arrays are newly allocated and contain only allowlisted scalar data. Changing a response does not change the observer or later responses. The contract does not expose prompts, assistant snippets, transcripts, full report bodies, check or repair output, file paths, pane IDs, PIDs or raw error strings. It exposes only explicit `progress` (120 characters) and `summary` (160 characters) in the corresponding text fields. `entries` is capped at 256 and sets `truncated: true` when rows are omitted; `counts` still reflects the full projection. `recent` is capped at 20.
