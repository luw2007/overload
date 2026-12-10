# Overload

Overload is a local-first macOS attention control plane for agent work. It compresses agent lifecycle noise into a small set of timely, actionable human decisions. The unit of user work is an Attention item, split into **Now** (act now), **Inbox** (batch later), and **Done** (decided or archived). The Feishu channel projects the same Attention items as cards, and card decisions write back to the local authoritative state — Feishu is an I/O channel, not the source of truth. Append-only SQLite telemetry, classification, stale-session detection, and the loopback dashboard serve that goal.

It is designed for a single operator managing local agent sessions. It is not a hosted service or a multi-user control plane. The ingest path is one-way: telemetry only, never a channel back into an agent. Three paths write back. One is always on: the pi-family extension registers its own `ask` tool (overriding omp's built-in `ask`; on pi it sits beside the bundled `ask_user`), and a single-choice ask can be answered from the dashboard's Decide page as well as the terminal — the first answer wins and unblocks the agent. Multi-select and multi-question asks stay terminal-only. The runtime must be restarted after installing the extension for its asks to become answerable. Two further paths are opt-in and disabled until you turn them on. The extension's `approval_gate` pauses a matching bash/write/edit call in any session that installed the extension and waits for a human answer from the loopback answers mailbox. The optional `src/orchestrator/` module launches its own `pi` children and gates them the same way. All three surface as ordinary decisions on the Decide page. These gates are a **workflow** boundary, not a security boundary: on a single-UID machine any same-UID process can bypass them. Product and engineering decisions follow [AGENTS.md](AGENTS.md).

In channel-owned sessions the approval card also offers `Always` (this rule + canonical resource, rest of the session) and `Full access…` (two-phase owner confirmation; skips configured gates but not OS/sandbox limits, sealed rules or owner checks). Grants are session-bound, revocable from their card or with `/revoke`, and end with the session/runtime/daemon; every covered call leaves a use receipt. See `docs/plans/fast-channel.md`.

On runtimes exposing an abort signal to extensions, cancelling an approval wait interrupts polling and requests version-checked closure of the mailbox target before returning. Closed targets reject late answers and consumption. If closure cannot be confirmed (including an already-consumed approval), the tool remains blocked and cancellation is reported as unconfirmed; an approval receipt is not evidence that execution succeeded. HTTP waits are bounded. Runtime cancellation does not roll back earlier effects or guarantee termination of detached processes.

## Status

The supported v0 surface is the Bun/SQLite ingest pipeline, CLI, recon, and loopback dashboard. The operator works Now / Inbox / Done Attention items. Pending decisions are read from the dashboard; the default maintenance sender emits one aggregated macOS notification (`osascript`) when a new pending-request or hung-session subject appears, not once per event. The automatic Decision Bot and the Orchestrator are optional advanced features, off by default. The old devbox → Mac remote spool collection pipeline is retired; existing remote spool files and ledger history remain in place.
## Requirements

- macOS 13+ for the supported launchd workflow
- Optional integrations as needed: pi, omp, or prime-agent; Claude Code; `cmux`; `herdr`; `orca`

The dashboard listens exclusively on `127.0.0.1:4870`. Do not proxy or bind it to a shared network without adding authentication and reviewing the security boundary.

## Quick start

```sh
cd /path/to/overload
bun test
scripts/setup.sh --actor $USER   # the operator identity the dashboard decides under
bun src/cli/overload.ts doctor
open http://127.0.0.1:4870
```

`--actor NAME` is required to install: it is written into the `web` LaunchAgent and is the only
way the dashboard gets a trusted operator identity (launchd inherits nothing from your shell).
It must equal the `decision_owner` on the works you decide, or every decision on `/decide` is
unanswerable. `scripts/setup.sh` composes the standalone installers below; each also runs
on its own and accepts `--dry-run` to preview without changing the system:

```sh
scripts/install-launchd.sh --install --actor $USER   # ingest, maintenance, web, feishu LaunchAgents
scripts/install-extension.sh --install   # pi/omp lifecycle telemetry; restart the runtime after
```

The optional orchestrator LaunchAgent (`src/orchestrator/`) is installed only
with `scripts/install-launchd.sh --install --actor NAME --with-orchestrator`.

No installer sets up a prime-agent extension (its extension-directory
convention is unverified; see docs/guides/integrations.md).

Confirm the install at any time, including after a `bun` upgrade or moved
checkout:

```sh
bun src/cli/overload.ts doctor
```

See [docs/guides/integrations.md](docs/guides/integrations.md) for adapter-specific behavior and [docs/guides/operations.md](docs/guides/operations.md) for lifecycle management.

## Commands

The user-facing commands operate on Attention items (Now / Inbox / Done):

```sh
bun src/cli/overload.ts now                 # items needing a decision now
bun src/cli/overload.ts inbox               # items that can wait; batch later
bun src/cli/overload.ts done                # decided or archived
bun src/cli/overload.ts attention <id>                 # inspect one card
bun src/cli/overload.ts attention <id> ack|defer <json>
bun src/cli/overload.ts attention <id> resolve <decision-json> --actor <owner> # explicit option, revision, observed material_fingerprint
bun src/cli/overload.ts attention <id> feedback <json>  # rate a card's usefulness
bun src/cli/overload.ts works
bun src/cli/overload.ts candidates
bun src/cli/overload.ts candidate <id> approve|enable <json>
bun src/cli/overload.ts work create|revise|redirect|stop
bun src/cli/overload.ts mgmt scan|works|show|track
bun src/cli/overload.ts mgmt works --track <tracking|paused|archived>
bun src/cli/overload.ts context purge --actor <id>
bun src/cli/overload.ts sessions                       # default: last 30 days
bun src/cli/overload.ts show <stable_id>                # read-only single-session view
bun src/cli/overload.ts jump <stable_id|request_uid>
bun src/cli/overload.ts ack <request_uid>...
bun src/cli/overload.ts doctor
bun src/cli/overload.ts audit

# 诊断命令（内部分类）：q1 | q4 | hung | zombie | health
```

Lower-level queue diagnostics (`q1`, `q4`, `hung`, `zombie`, `health`) are internal classifications for maintenance, not the primary interface. The shell equivalent of the dashboard's multi-select Ack is `q1 2>/dev/null | cut -f1 | xargs ... ack`.

Session views — `sessions`, the Inbox (`q2`), the Done/archive surface, and `zombie` — default to sessions active in the last 30 days; older sessions remain in the journal and are still reachable through `show <stable_id>` and jump targets. `OVERLOAD_SESSION_WINDOW_DAYS` overrides the window (see [configuration](docs/guides/configuration.md)). Q1 pending requests, hung turns, and open incidents are not windowed: a decision or failure waiting on you is not history.

Q1 **Ack** changes only Overload's local request state to `acked`; it never answers or unblocks the originating agent. Decisions that carry an answer submit through the card's option buttons on the Decide page: approve/deny on a registered gate, or an option of a single-choice `ask` raised through the extension's own `ask` tool (first answer between terminal and dashboard wins); a human takeover (below) also answers. Asks without an answer consumer — pi's bundled `ask_user`, multi-select or multi-question asks, and asks from a runtime started before the extension was installed — show inert option chips and remain jump/deep-link-only.

`audit` is a read-only, deterministic report over recent journal evidence. It
shows gated decisions, consequential tool classes, captured `HANDOFF.md`
status, human-wait dwell, pass rate, repeated failure patterns, and suggested
approval rules. `--sample N` limits the most recently active sessions (`0`
means all); `--since` accepts a duration with suffix `ms|s|m|h|d` (e.g. `7d`, `24h`, `30m`, `5000ms`; a bare number is milliseconds).
Settled handoffs with `partial` or `blocked` status, or non-zero
`uncertainties`, remain in the Inbox for human follow-up; complete,
zero-uncertainty handoffs are archived normally.

To record a human answer to a gated target without enabling any bot:

```sh
bun src/cli/overload.ts decision-bot takeover extension <approval_id> <answer>
```

The automatic decision bot itself is a frozen advanced feature. See
[Advanced / optional features](#advanced--optional-features) and
[decision bot configuration](docs/guides/configuration.md#advanced-restricted-decision-bot-default-frozen).

## Data and privacy

Overload stores runtime state under `~/.overload/`, including a SQLite ledger and NDJSON spool. Depending on enabled adapters, this can contain local working directories, branch names, session summaries, request metadata, tool activity, commit SHAs, and terminal bindings.

The project redacts common token patterns before writing events. That is damage reduction, not a complete DLP guarantee. Keep `~/.overload/`, logs, and raw event payloads private; do not attach them to public issues.

## Architecture

```text
agent extensions / cmux workstream / recon
                         │
                         ▼
             ~/.overload/spool/*.ndjson
                         │
                         ▼
          ingest + reducer → ~/.overload/ledger.db
                         │
               ┌─────────┴───────────┐
               ▼                     ▼
              CLI      loopback dashboard (Now / Inbox / Done Attention)
```

The ledger is append-only at the source-event layer; current queues are derived projections. The loopback dashboard and CLI read the same Attention data. The Feishu channel projects the same Attention items as cards and posts card answers back; it is an input/output channel, never authoritative state — the local control DB is. The Orchestrator (`src/orchestrator/`) is an optional producer of Now decisions, installed only with `--with-orchestrator`.

## Uninstall

```sh
scripts/install-launchd.sh --uninstall
scripts/install-extension.sh --uninstall
```

Uninstalling services preserves `~/.overload/`. Remove that directory manually only when you intend to discard local history.

## Advanced / optional features

These are not part of the default product surface. They exist, are kept compatible with existing data, but are off until explicitly configured.

### Automatic Decision Bot (frozen by default)

The automatic Decision Bot is frozen out of the default product entry and main UI. It only runs after an explicit `decision_bot` object in `~/.overload/config.json` contains a model and exact rules; each rule must bind `consumer_owner`, gate, effect, allowed answers, and exact repo/cwd plus command or path scope. It runs `pi` ephemerally with no tools, extensions, skills, prompt templates, context files, or saved session, treats output as an untrusted proposal, and revalidates policy and source state at consume time. Human answers committed before consume win; after a receipt is consumed the API returns a conflict rather than claiming retroactive cancellation. This is a same-UID workflow boundary, not an OS sandbox.

The human mailbox, human answers, and `decision-bot takeover` work without enabling the bot. The bot's own lifecycle commands (`run`, `once`, `status`, `enable`, `disable`) are diagnostic/maintenance only. See [configuration](docs/guides/configuration.md#advanced-restricted-decision-bot-default-frozen).

### Orchestrator

`src/orchestrator/` launches its own `pi` children and gates them as ordinary Now decisions. It ships in source but is not installed, run, or depended on by default; the optional LaunchAgent is written only with `scripts/install-launchd.sh --install --actor NAME --with-orchestrator`.

## License

[MIT](LICENSE), copyright © 2026 luw2007.

## Security and contributions

Read [SECURITY.md](SECURITY.md) before reporting vulnerabilities and [CONTRIBUTING.md](CONTRIBUTING.md) before submitting changes.
