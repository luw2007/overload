# Overload launchd jobs

The `.plist` files in this directory are **reference templates only** — they
contain placeholder paths and are not installed directly. The real plists are
generated with absolute paths by `scripts/install-launchd.sh`, which also
creates the `app.overload.*` labels and writes them to
`~/Library/LaunchAgents`.

The four core jobs installed by default are:

- `app.overload.ingest`: keepalive ingest loop (`src/ingest/ingest.ts`).
- `app.overload.maintenance`: 60-second recon + watchdog + notification interval (`scripts/maintenance.sh`).
- `app.overload.web`: keepalive web dashboard server (`src/web/server.ts`, binds `127.0.0.1` and mints a `0600` operator session token at `~/.overload/web.token`).
- `app.overload.feishu`: keepalive Feishu channel daemon (`src/adapters/daemon.ts`; omit with `--without-feishu`).

Optional jobs enabled via explicit flags:

- `app.overload.orchestrator` (`--with-orchestrator`): keepalive git-worktree orchestrator (`src/orchestrator/orchestrator.ts`), sharing the unified control database (`~/.overload/orchestrator-answers.db` / `OVERLOAD_CONTROL_PATH`).
- `app.overload.pulse` (`--with-pulse`): 900-second unified proactive pulse (`src/proactive/cli.ts pulse`), superseding legacy standalone `watch` and `brief` LaunchAgents (which the installer automatically unloads and removes). Logs for `orchestrator` and `pulse` are written to `~/.overload/logs/{orchestrator,pulse}.{log,err}`.

When the Now zone (pending decisions + hung turns) transitions from empty to
non-empty, the maintenance job emits one aggregated macOS notification via
`osascript`. No per-event notifications are sent while Now remains non-empty.
Inspect Q1 in the loopback dashboard for details.

The watchdog depends on the ingest loop touching
`~/.overload/ingest.heartbeat`; it does not create that heartbeat itself.

## Install

Run from repository root (`--actor NAME` or `OVERLOAD_ACTOR` in the environment is required so `web` and `pulse` carry a trusted operator `decision_owner` identity):

```sh
scripts/install-launchd.sh --install --actor <your-owner-id>
```

Pass `--project-dir /path/to/overload` if running from outside the checkout.
Pass `--with-orchestrator` to include the optional orchestrator job, `--with-pulse` to include the unified proactive pulse job, and `--dry-run` to preview labels and paths without modifying LaunchAgents. The
installer locates `bun` on `PATH` and writes absolute paths into the generated
plists.

## Uninstall

```sh
scripts/install-launchd.sh --uninstall
```

The installer also unloads and removes any leftover jobs from older reverse-DNS
label prefixes (`*.overload.*.plist`) left by previous installs.
The retired `app.overload.pull` job is also unloaded and removed on install or
uninstall, and is never generated again. Historical remote spool files, local
pull admin events, ledger data, and pull state files are left in place.
