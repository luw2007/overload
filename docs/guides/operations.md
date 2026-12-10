# Operations

The primary operating surface is Now / Inbox / Done Attention. The CLI `now`, `inbox`, `done` commands and the dashboard's Decide page read and write the same Attention data. Q1–Q5 are internal classifications and implementation details, reachable only from the Agents diagnosis pages — they are not a surface the operator works from day to day.

## Conversations

`/conversations` displays channel-bound messages and ordered runtime turns from the control database. Select a conversation to inspect its owner, channel address, runtime reference, queued input, output, and failure state. The final input area queues an ordinary message; it does not approve a decision or steer a running turn. Successful submission clears the composer; rejected submission retains the draft. `unknown` means execution evidence is incomplete, not permission to repeat the task. Resolve approvals in their decision cards, not by submitting ordinary chat text.

The list loads 50 conversation summaries at a time; **Load older conversations** keeps all earlier conversations reachable. Only the selected conversation's latest 50 turns are fetched, with **Older messages**, **Newer messages**, and **Latest messages** for history navigation. Polling reads the summaries and selected history page, never every conversation's transcript. `GET /api/conversations` returns `{items,next_cursor}`; `GET /api/conversations/:id/turns` accepts `limit` and either `before` or `after` sequence bounds.

The Feishu Runtime continuous conversation is an experimental capability. Plain Feishu text must never bypass a structured decision: decisions submit through card buttons and write back to the authoritative Attention state. The Feishu channel is an input/output projection, not a source of truth.

If a runtime event stream fails or startup finds an ownerless in-flight turn, the turn becomes `unknown`. The channel receives one terminal result linked to the original message, and the received reaction is removed. Partial output is not promoted to a successful result. Queued input does not automatically replay an unknown turn; a stale observer cannot finalize a replacement session or another owner's live lease.

If the turn had already consumed a decision, its original Attention item also records the unknown result and directs the owner back to the session to verify effects. Feishu rate-limit responses respect the server's retry delay within the existing finite delivery budget.

## Pulse message filtering

In `/pulse`, message observations offer **屏蔽此群** (block this group) and **屏蔽相似内容** (block similar content). Source-linked Feishu brief/watch cards offer the same choices with a scope confirmation; only the exact authorized channel owner can add a rule. Rules are persisted in the authoritative Control database and applied before observation display, daily-brief synthesis, and external urgent notifications. They do not mute Agent approvals or change the original Feishu conversation.

Group rules match the original chat ID, not the group name or an individual message ID; renames remain blocked and namesake groups remain unaffected. A known direct message or a historical observation without a chat ID cannot create a group rule—collect a new message or use similar-content filtering. Similar-content rules match highly similar templates across groups, normalizing dates, times, and numeric IDs. Short/generic samples are rejected; new urgency/risk markers are not silently muted. This is deterministic template matching, not unrestricted semantic similarity.

Successful proactive-card actions (dispatch, profile ignore, or message filtering) update the **original card in place**, without a separate acknowledgement message. The chosen option is marked **✓ 已选中** and highlighted; all alternatives for that same item are disabled. Other independent items in a multi-item card remain actionable. The Control database retains the original card and its first-choice-wins selection, so stale callbacks, retries, and restarts cannot change a selection or duplicate a dispatch/profile write. PATCH failures retain the recorded result and never fall back to a new message; a later callback can refresh the same projection. Old cards are loaded from Feishu's original message document when available; unavailable originals do not execute an action.

View and remove rules under **频率与路由 → 消息屏蔽规则** (`/pulse?tab=settings`). Group blocking includes high-priority messages from that group. Retained historical observations are hidden, not deleted, and become visible again when no remaining rule matches; messages skipped while a rule was active are not automatically backfilled. Legacy **忽略此类** buttons remain profile preferences, not migrated group-blocking rules.

## Recovery inspection and Done receipts

Context review cards expose the original task, current attempt, recovery evidence, checkpoint, and remaining budget. The inspection endpoint is read-only: opening it neither consumes an answer nor starts a process. Live sessions return to the original blocking surface; checkpoint recovery still requires the existing owner and termination checks. Missing checkpoint or unsupported-runtime outcomes show their actual blocking reason, not a liveness-reconciliation recommendation.

Checkpoint launch waits are bounded. If a deadline interrupts dispatch after its approval was consumed, the claim remains reserved; maintenance returns an unknown result after the 120-second evidence window instead of launching again.

Recovery evaluations are keyed to the attempt, contract, and observed facts. New evidence permits reevaluation; a failed spool publication remains retryable. Newer recovery reviews supersede older unacted reviews, and late duplicate delivery cannot reopen them. Reopening rotates runner identity and expires prior unconsumed approvals so they cannot release or expire the new attempt.

Managed worker startup persists its attempt and runtime reference before creating a process. A rejected or uncertain prompt triggers one owner-fenced cleanup attempt; an unconfirmed stop keeps both the repository and concurrency slot held, even after the task becomes blocked or abandoned. Reopening/rework cannot rotate that attempt, and worktree garbage collection refuses its directory until stop confirmation. A new owner can clean up a late-created reference without resubmitting its prompt. Detaching a completed event observer is not process termination: Pi cleanup is confirmed only by stopped metadata for the same process incarnation and a proven-dead child.

Done opens 50 recorded items at a time. **Load older receipts** retrieves only the new page's details, with at most eight receipt requests in flight. Each receipt separates the selected decision, consumption receipt, observed effect, and recorded decision basis. Missing historical context is explicitly unavailable; the current contract is not used as a substitute. A recorded answer alone is not proof that its effect succeeded.

Done and recent-history reads use an ordered partial index, added by control schema 11 without deleting history. Stop older Overload processes before migrating a shared control database, then restart every reader/writer from the same updated checkout; a process supporting an older schema intentionally refuses the newer database.

## Rule and contract decisions

Rule proposals and automatic decisions are an advanced, optional capability, off by default. The core human decision flow below — answering a gated card, and editing its narrow contract — is available without enabling the bot.

The loopback web UI uses live control data. In Decide, an eligible approval-linked card offers **propose rule** after expansion. Choose an answer; exact scope comes from the durable approval target, not browser input. Proposal creation leaves the decision open. Human-only, expired, or stale targets are rejected.

Rules supports individual disable/enable. Disable records operator, reason, and time, invalidates pending proposals, and is checked again when consuming an answer. It does not undo a consumed effect or switch off other rules. Candidate enable requires human approval, an elapsed observation window, and at least five matching observations. The global bot switch is a separate advanced setting — see [configuration](configuration.md#advanced-restricted-decision-bot-default-frozen).

For **narrow**, the main workspace provides three stages: edit the replacement contract and reason, preview changed fields and affected cards, then explicitly confirm and approve using the fixed action bar. Background refresh preserves the draft. Returning to edit requires a fresh preview. Approval checks the contract revision and the reviewed card revisions/set atomically. Concurrent changes return `409`; use **Reload current decisions** and review again rather than retrying stale input. The final screen displays the real effect receipt. Pending or unknown effects block unsafe contract changes. Stop/continue/narrow preserve their selected receipt and supersede eligible stale sibling cards.

CLI resolution consumes an explicit decision; it is not an archive shortcut. Read `attention <id>` to obtain the card revision and `material_fingerprint`, then pass that observed identity with the selected option and `--actor` (or `OVERLOAD_ACTOR`):

```sh
bun src/cli/overload.ts attention <id> resolve '{"attention_revision":1,"material_fingerprint":"<observed fingerprint>","selected_option":"continue"}' --actor <owner>
```

Missing options, non-owner identities, expired decision bases, and stale revisions/fingerprints cannot resolve the card. Ack/defer change presentation only. Expiry overrides deferral: an expired card returns to Now, without authorizing an expired answer. Artifact acceptance and coordinator delivery also use the server's trusted actor rather than substituting the card's owner.

Approval-linked web cards use the same trusted owner and reviewed revision/fingerprint checks. Human answers are pinned to the approval target version: replacing a question cannot reuse an answer to its previous version. A registration retry cannot reopen a cancelled version or rewrite a consumed target. Historical cards without a pinned version require a refreshed card or handling in the original session.

Feishu buttons carry the material fingerprint of the delivered card. The callback must match both that delivery and current decision material. Material changes update the original card even when its Attention revision stays the same.

A deferral survives routine refreshes, but a material change, owner change, or escalation from Inbox to Now returns the item for review. Revisions of the same external source event update one card while preserving their evidence history. Late condition outcomes preserve verified human decisions and route outstanding responsibility to the current contract owner.

Management auto-archive requires ledger-backed termination evidence for every execution and an elapsed grace period. Missing telemetry, live processes, pending approvals, unverified effects, handoffs, or submissions retain the work. New source input or a resumed writer returns archived work to tracking and preserves the revoked closeout evidence.

`POST /api/mgmt/manifests/:id/acceptance` also requires the observed `attention_revision` and `material_fingerprint`, alongside its verdict and optional evidence. The corresponding acceptance card must exist, remain open, and match the current Work contract; acceptance without a card, stale material, and replay of a settled decision are rejected without creating another acceptance. Read `attention <item_id>` or the decision package first. The standard Decide card supplies these tokens automatically.

Decision-context refreshes use at most eight requests in flight across overlapping refreshes and discard obsolete batches. Evidence is refreshed even when the card revision stays unchanged. Leaving a route or changing its history page invalidates that view's in-flight responses, including reentry to the same conversation. Manager snapshots fetch at most 30 Done items from the last seven days and report the exact omitted count; Manager Done reads use 12-item keyset pages over that same window. Full internal recent-history reads remain complete.

## LaunchAgents

Install supported services from any checkout location:

```sh
scripts/install-launchd.sh --install --actor NAME
```

`--actor NAME` (or `OVERLOAD_ACTOR` in the installing shell) is required. It is written into the
`web` plist and is the only way the dashboard gets a trusted operator identity: launchd agents
inherit nothing from your login shell, and without one `/api/context/decision-package` and
`/api/waits` answer `501`, so `/decide` loads but no decision can be answered. It must equal the
`decision_owner` on the works you decide. The installer writes four user LaunchAgents by default:
ingest, maintenance, web, and feishu (omit Feishu with `--without-feishu`). Orchestrator and pulse are included only with `--with-orchestrator` and `--with-pulse`; `--uninstall` removes all supported jobs and leftover retired pull jobs without deleting data. No Decision Bot daemon is installed as a LaunchAgent — the bot never runs as a standalone service; when explicitly opted in it is driven on demand or by a foreground `decision-bot run`. It derives absolute paths for the current checkout and `bun`, so moving or upgrading the checkout requires a reinstall:

```sh
scripts/install-launchd.sh --uninstall
scripts/install-launchd.sh --project-dir /absolute/path/to/overload --install --actor NAME
```

Preview affected files without changing the system:

```sh
scripts/install-launchd.sh --dry-run
```

## Extension

`src/extension/overload.ts` must be present in each pi-family runtime's
extension directory to emit lifecycle telemetry. Install or remove it for
the local pi/omp runtimes with:

```sh
scripts/install-extension.sh --install
scripts/install-extension.sh --uninstall
```

Restart the runtime after installing; extensions load at process start
only. Prime is intentionally excluded — its extension-directory convention
is unverified. The old devbox producer deployment and remote spool pull pipeline
are retired; historical spool and ledger data are retained.

`scripts/setup.sh [--dry-run]` runs `install-launchd.sh` and
`install-extension.sh` in one pass.

## Diagnosis

The commands below are low-level diagnostic and maintenance tools. The primary user entry remains Now / Inbox / Done Attention; these exist for inspecting internal classifications (Q1–Q5), hung turns, and incidents.

```sh
bun src/cli/overload.ts q1
bun src/cli/overload.ts hung
bun src/cli/overload.ts audit --sample 20 --since 24h
bun src/cli/overload.ts doctor
```

Every list command writes rows to stdout and headings to stderr, so a selection
can be filtered and piped straight back into `ack`, which takes any number of
request uids and exits non-zero if one of them matched nothing:

```sh
bun src/cli/overload.ts q1 2>/dev/null | cut -f1 | xargs bun src/cli/overload.ts ack
```
`audit` never changes the ledger or adapter configuration. It reads journal
evidence in the requested time window and prints the most recently active
sessions first. Each session includes decision counts, approval rules,
consequential action classes, the latest captured `HANDOFF.md` status,
uncertainty count, and maximum time awaiting a human. Use `--sample 0` for all
qualifying sessions; `--since` accepts `7d`, `24h`, or a millisecond value.

Control metrics separate **CONTROL_FLOW** (historical applied transitions inside the window) from **CONTROL_STOCK** (the current snapshot). Flow requires retained journal envelopes matching the applied event's payload hash; repeated publication and same-revision material projections do not add transitions. Missing historical proof increments `coverage_missing`. Feedback counts the current eligible `(item_id, revision)` once; obsolete revisions, orphan feedback, and contradictory votes do not inflate useful/not-useful counts.

The classifier sends a settled handoff to Inbox when its status is `partial` or
`blocked`, or when it reports one or more uncertainties. A complete handoff
with zero uncertainties follows the normal idle/archive path. `unknown` is
shown by audit but does not itself interrupt the session. The Inbox entry
survives session exit: a blocked handoff is a decision the exit does not make,
so it is not cleared into Done the way liveness reasons are.

Repeated blocked handoffs in one workspace and consequential actions without a
matching gate appear as patterns or rule recommendations; these are evidence
for an operator to review, not automatic policy changes.

`jump <stable_id|request_uid>` focuses the recorded terminal from the shell, the
same action the dashboard's 打开 button performs. It accepts either id because a
pending decision is addressed as a request while a hung turn has no request to
jump from. A session with no recorded binding reports that nothing was ever
observed rather than a failed attempt.

The watchdog relies on `~/.overload/ingest.heartbeat`. Service stdout and stderr are in `/tmp/overload-*.{log,err}`. The optional orchestrator job writes its logs under `~/.overload/logs/` instead. An unavailable remote source or integration becomes a visible incident; do not delete ledger rows to clear it.

Recon checks process liveness directly for sessions owned by its own host and
uses `remote_probe_cmd` for other ledger hosts. It batches all candidate PIDs
for one host into one SSH probe. Exit `0` and exit `1` are both answers — stdout
lists the PIDs still alive, and an empty list means every probed PID is gone,
which is what `ps -p` reports with exit `1`. Any other exit (including OpenSSH
`255`) or a timeout is unknown, never dead. A proven-dead incarnation stops
being probed once recon's own `emitter_drained` finding for it has been
ingested; recon never writes a `session_ended` on another host's behalf.
Remote-probe failures are aggregated per host as
`source_outage` (`host_probe:<host>`) and produce one `source_recovered` when
the probe works again. A dead emitter is drained only after recon checks the
recorded spool tree for that incarnation's host, `spool/<host>/<emitter>`.

`doctor` is a read-only checklist (never installs or fixes anything): ledger
reachability, pi/omp extension presence, supported LaunchAgent states,
ingest heartbeat freshness, whether recorded session activity is
actually live (cross-checked against `telemetry_gap` evidence — the
signature of a missing extension), and `~/.overload` permissions. Each line
is `OK`, `WARN`, or `FAIL`; the command exits 1 if anything is `FAIL`.

`health` reports open incidents plus coverage and telemetry gaps as counts of
distinct affected subjects, not of repeated finding events. Inspect pending
decisions in the loopback dashboard. In the default shadow mode, maintenance emits one aggregated macOS notification when a new pending-request or hung-session subject appears, even if another subject is already pending; repeated events for the same subject do not send another notification. The optional explicit send mode uses durable Attention/material identities and urgency thresholds (see `src/notify/nudge.ts`).

`hung` (and the dashboard's 卡死 tab) lists sessions whose turn stopped
advancing while the process kept heartbeating. Liveness and progress are
separate clocks: heartbeat only proves the process is alive, so a turn is
judged by `last_progress_at`, which moves on `working`, `tool_activity`,
`settled`, and `decision_requested`. Two reasons are reported. `turn_hung`
means progress froze past `turn_hang_ms`. `dead_connection` means recon also
found an established socket bound to an address this host no longer owns —
the signature of a VPN or Wi-Fi change that stranded an in-flight model
request; that connection can never complete, so the turn must be cancelled
and retried. A lost host address shortens the grace period to one minute, so
such turns surface within about a minute instead of after `turn_hang_ms`.

`turn_hang_ms` is tunable against evidence rather than taste, because a
`turn_hung` finding can be falsified after the fact: if the flagged session
emitted progress later, the turn was thinking, not hung. Re-measure before
changing it:

```sh
sqlite3 ~/.overload/ledger.db "
SELECT round(json_extract(h.detail,'\$.hung_ms')/60000.0,0) hung_min,
  CASE WHEN EXISTS (SELECT 1 FROM journal_all j
    WHERE j.stable_id=json_extract(h.detail,'\$.stable_id')
      AND j.ingest_seq>h.ingest_seq
      AND j.kind IN ('tool_activity','settled','working'))
  THEN 'resumed (false positive)' ELSE 'never resumed' END verdict,
  count(*) FROM journal_all h WHERE h.kind='turn_hung' GROUP BY 1,2 ORDER BY 1;"
```

`dead_connection` cannot be tuned this way and should not be: it reports
socket evidence, not elapsed time. It stays at a one-minute grace.

Every session id in the dashboard is a link into the 会话 tab's drill-down:
state and queue, the three clocks, incarnation pids, pending asks, and the
recent event timeline with heartbeats removed, so the top row is what the turn
last actually did. The list itself is capped at the 100 most recently active
sessions — it is a launchpad for drill-down, not an inventory. `overload show
<stable_id>` prints the same view.

The ingest loop sweeps the spool once an hour. A file is removed only when it
belongs to this host, is older than `spool_retention_ms`, and its cursor
already covers every byte; an unsealed `active-` file additionally requires
its emitter process to be gone, because a live writer still holds that
descriptor. The journal is the history, so removing consumed transport bytes
loses nothing. Scans stay flat regardless of spool size for the same reason:
a file whose cursor equals its size is never opened.

The journal itself is tiered so the hot table stays small as history grows.
Once an hour the ingest loop moves already-projected events older than seven
days into `journal_7d`, and those older than thirty days into `journal_30d`,
one bounded batch per pass. `ingest_seq` stays globally monotone, so any query
that wants retained history must read the `journal_all` view rather than the
`journal` table. Retention is bounded by `journal_max_rows`: when over capacity,
ingest deletes only already-projected rows, oldest `heartbeat` rows first, then
the oldest remaining projected rows. `control_event` rows are not preferred for
deletion — consumers outside the ledger hold their own cursor over them. An
active reducer backlog can therefore temporarily exceed the configured cap
rather than lose input. Capacity pruning deletes at most one bounded batch per
pass, like archiving; while either comes back full the loop repeats on the next
scan instead of waiting the hour, so a large backlog drains in short
transactions rather than one long one that would lock out other writers.

To remove services without deleting history, run `scripts/install-launchd.sh --uninstall`. To reset history, first stop services, then remove `~/.overload/` deliberately.
