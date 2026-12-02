#!/bin/sh
# Install, remove, or inspect Overload's supported macOS LaunchAgents.
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/install-launchd.sh [--install|--uninstall|--status] --actor NAME [--project-dir PATH] [--state-dir PATH] [--render-dir PATH] [--dry-run] [--with-orchestrator] [--with-pulse] [--with-feishu|--without-feishu]

Installs, removes, or checks status of Overload LaunchAgents for the current user (core jobs include ingest, maintenance, pull, web, and feishu; pass --with-orchestrator to include optional orchestrator job, and --with-pulse to include unified proactive pulse job).
Pending decisions surface in Feishu and loopback web dashboard; maintenance job emits one aggregated macOS notification.

--actor NAME (or OVERLOAD_ACTOR in the environment) is required to install. It is the trusted operator
identity the web server and Feishu daemon assemble decision context under, and it must equal the decision_owner
recorded on the works you decide. Without it the dashboard loads but every decision is unanswerable.
EOF
}

mode=install
project_dir=
state_dir=${OVERLOAD_STATE_DIR:-}
render_dir=
actor=${OVERLOAD_ACTOR:-}
with_orchestrator=0
with_pulse=0
with_feishu=1
dry_run=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --install) mode=install ;;
    --uninstall) mode=uninstall ;;
    --status) mode=status ;;
    --actor)
      shift
      [ "$#" -gt 0 ] || { usage >&2; exit 2; }
      actor=$1
      ;;
    --project-dir)
      shift
      [ "$#" -gt 0 ] || { usage >&2; exit 2; }
      project_dir=$1
      ;;
    --state-dir)
      shift
      [ "$#" -gt 0 ] || { usage >&2; exit 2; }
      state_dir=$1
      ;;
    --render-dir)
      shift
      [ "$#" -gt 0 ] || { usage >&2; exit 2; }
      render_dir=$1
      ;;
    --dry-run) dry_run=1 ;;
    --with-orchestrator) with_orchestrator=1 ;;
    --with-pulse) with_pulse=1 ;;
    --with-feishu) with_feishu=1 ;;
    --without-feishu) with_feishu=0 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
if [ -z "$project_dir" ]; then project_dir=$(CDPATH='' cd -- "$script_dir/.." && pwd -P)
else project_dir=$(CDPATH='' cd -- "$project_dir" && pwd -P) || { printf 'project directory does not exist: %s\n' "$project_dir" >&2; exit 2; }
fi

user_home=${HOME:-$(cd ~ 2>/dev/null && pwd -P || printf '/tmp')}
if [ -z "$state_dir" ]; then
  state_dir=$user_home/.overload
fi

is_full_checkout=0
if [ -f "$project_dir/src/ingest/ingest.ts" ] && [ -f "$project_dir/scripts/maintenance.sh" ]; then
  is_full_checkout=1
elif [ -f "$project_dir/package.json" ] && [ -f "$project_dir/src/adapters/daemon.ts" ] && [ -f "$project_dir/src/web/server.ts" ]; then
  is_full_checkout=1
fi
[ "$is_full_checkout" -eq 1 ] || { printf 'not an Overload checkout: %s\n' "$project_dir" >&2; exit 2; }

# launchd agents inherit nothing from a login shell, so an actor that is not written into the plist
# does not exist for the web server: context routes and condition waits answer 501 and every decision
# on the dashboard becomes unanswerable. Refuse to install a dashboard in that state rather than
# produce one that looks healthy.
actor_missing=1
case $actor in *[!\ ]*) actor_missing=0 ;; esac
actor_hint='an operator identity is required to install: pass --actor NAME or set OVERLOAD_ACTOR
it must match the decision_owner on the works you decide; without it the web dashboard loads but no decision can be answered
'

bun_path=${OVERLOAD_BUN:-}
# A dry run, status check, or render-dir preview needs neither launchctl nor live bootstrap.
if [ "$dry_run" -eq 1 ] || [ "$mode" = status ] || [ -n "$render_dir" ]; then
  if [ "$dry_run" -eq 1 ]; then
    command -v launchctl >/dev/null 2>&1 || printf 'note: launchctl not found; the real run requires macOS\n' >&2
    command -v bun >/dev/null 2>&1 || printf 'note: bun not found; install it before the real run\n' >&2
    if [ "$mode" = install ] && [ "$actor_missing" -eq 1 ]; then printf 'note: no operator identity; %s' "$actor_hint" >&2; fi
  fi
  if [ -n "$render_dir" ] && [ "$actor_missing" -eq 1 ]; then
    printf '%s' "$actor_hint" >&2
    exit 2
  fi
  if [ -z "$bun_path" ]; then
    if command -v bun >/dev/null 2>&1; then
      bun_found=$(command -v bun)
      bun_path=$(CDPATH='' cd -- "$(dirname -- "$bun_found")" && pwd -P)/$(basename -- "$bun_found")
    else
      bun_path=/usr/local/bin/bun
    fi
  fi
else
  if [ "$mode" = install ] && [ "$actor_missing" -eq 1 ]; then printf '%s' "$actor_hint" >&2; exit 2; fi
  command -v launchctl >/dev/null 2>&1 || { printf 'launchctl is required (macOS only)\n' >&2; exit 1; }
  bun_found=$(command -v bun) || { printf 'bun is required; install it before running this script\n' >&2; exit 1; }
  bun_path=$(CDPATH='' cd -- "$(dirname -- "$bun_found")" && pwd -P)/$(basename -- "$bun_found")
fi

agents_dir=$user_home/Library/LaunchAgents
if [ -n "$render_dir" ]; then
  mkdir -p "$render_dir"
  agents_dir=$(CDPATH='' cd -- "$render_dir" && pwd -P)
fi
logs_dir=$state_dir/logs
prefix=app.overload
# Older installs used a reverse-DNS prefix ending in .overload; any leftover
# plist matching this glob is unloaded and removed on install/uninstall.
legacy_glob='works.*.overload.*.plist'
retired_proactive_labels='watch brief tasks'
labels='ingest maintenance pull web'
if [ "$with_feishu" -eq 1 ]; then labels="$labels feishu"; fi
if [ "$with_orchestrator" -eq 1 ]; then labels="$labels orchestrator"; fi
if [ "$with_pulse" -eq 1 ]; then labels="$labels pulse"; fi
all_labels='ingest maintenance pull web feishu orchestrator pulse'
uid=$(id -u)

xml_escape() {
  printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g; s/'"'"'/\&apos;/g'
}

write_plist() {
  name=$1
  target=$agents_dir/$prefix.$name.plist
  # web, pulse, and feishu project/decide operator-owned Attention items and therefore carry OVERLOAD_ACTOR.
  extra_env=
  if [ "$name" = web ] || [ "$name" = pulse ] || [ "$name" = feishu ]; then
    extra_env="<key>OVERLOAD_ACTOR</key><string>$(xml_escape "$actor")</string>"
  fi
  if [ "$name" = feishu ]; then
    extra_env="$extra_env<key>OVERLOAD_STATE_DIR</key><string>$(xml_escape "$state_dir")</string>"
  fi
  case "$name" in
    ingest) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/ingest/ingest.ts")</string>"; schedule='<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' ;;
    maintenance) arguments="<string>$(xml_escape "$project_dir/scripts/maintenance.sh")</string>"; schedule='<key>RunAtLoad</key><true/><key>StartInterval</key><integer>60</integer>' ;;
    pull) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/pull/pull.ts")</string><string>--once</string>"; schedule='<key>RunAtLoad</key><true/><key>StartInterval</key><integer>60</integer>' ;;
    web) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/web/server.ts")</string>"; schedule='<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' ;;
    feishu) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/adapters/daemon.ts")</string><string>--state-dir</string><string>$(xml_escape "$state_dir")</string>"; schedule='<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' ;;
    orchestrator) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/orchestrator/orchestrator.ts")</string>"; schedule='<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' ;;
    pulse) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/proactive/cli.ts")</string><string>pulse</string>"; schedule='<key>RunAtLoad</key><true/><key>StartInterval</key><integer>900</integer>' ;;
  esac
  cat >"$target" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$prefix.$name</string>
  <key>ProgramArguments</key><array>$arguments</array>
  <key>EnvironmentVariables</key><dict><key>OVERLOAD_ROOT</key><string>$(xml_escape "$project_dir")</string><key>OVERLOAD_BUN</key><string>$(xml_escape "$bun_path")</string>$extra_env</dict>
  $schedule
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(if [ "$name" = orchestrator ] || [ "$name" = pulse ] || [ "$name" = feishu ]; then xml_escape "$logs_dir/$name.log"; else printf '/tmp/overload-%s.log' "$name"; fi)</string>
  <key>StandardErrorPath</key><string>$(if [ "$name" = orchestrator ] || [ "$name" = pulse ] || [ "$name" = feishu ]; then xml_escape "$logs_dir/$name.err"; else printf '/tmp/overload-%s.err' "$name"; fi)</string>
</dict></plist>
EOF
  if command -v plutil >/dev/null 2>&1; then plutil -lint "$target" >/dev/null; fi
}

if [ "$mode" = status ]; then
  for name in $all_labels; do
    target=$agents_dir/$prefix.$name.plist
    if [ "$dry_run" -eq 1 ]; then
      printf 'status %s %s\n' "$prefix.$name" "$target"
      continue
    fi
    plist_state=missing
    if [ -f "$target" ]; then plist_state=installed; fi
    runtime_state=unloaded
    if command -v launchctl >/dev/null 2>&1; then
      if launchctl print "gui/$uid/$prefix.$name" >/dev/null 2>&1; then
        runtime_state=loaded
      fi
    else
      runtime_state=unavailable
    fi
    printf '%s %s %s %s\n' "$prefix.$name" "$plist_state" "$runtime_state" "$target"
  done
  exit 0
fi

if [ "$dry_run" -eq 1 ]; then
  dry_labels=$labels
  if [ "$mode" = uninstall ]; then dry_labels=$all_labels; fi
  for name in $dry_labels; do printf '%s %s %s\n' "$mode" "$prefix.$name" "$agents_dir/$prefix.$name.plist"; done
  for target in "$agents_dir"/$legacy_glob; do
    [ -e "$target" ] || continue
    printf 'remove-legacy %s %s\n' "$(basename "$target" .plist)" "$target"
  done
  for retired in $retired_proactive_labels; do
    target=$agents_dir/$prefix.$retired.plist
    [ -e "$target" ] || continue
    printf 'remove-legacy %s %s\n' "$prefix.$retired" "$target"
  done
  exit 0
fi

if [ -n "$render_dir" ]; then
  mkdir -p "$agents_dir"
  for name in $labels; do
    write_plist "$name"
  done
  printf 'Rendered Overload LaunchAgent plists into %s\n' "$agents_dir"
  exit 0
fi

mkdir -p "$agents_dir" "$logs_dir"
# Remove any leftover jobs from older reverse-DNS prefixes or retired watch/brief jobs.
for target in "$agents_dir"/$legacy_glob; do
  [ -e "$target" ] || continue
  launchctl bootout "gui/$uid" "$target" >/dev/null 2>&1 || true
  rm -f "$target"
done
for retired in $retired_proactive_labels; do
  target=$agents_dir/$prefix.$retired.plist
  [ -e "$target" ] || continue
  launchctl bootout "gui/$uid" "$target" >/dev/null 2>&1 || true
  rm -f "$target"
done
if [ "$mode" = install ]; then
  for name in $labels; do
    target=$agents_dir/$prefix.$name.plist
    launchctl bootout "gui/$uid" "$target" >/dev/null 2>&1 || true
    write_plist "$name"
    launchctl bootstrap "gui/$uid" "$target"
  done
  printf 'Installed Overload LaunchAgents from %s\n' "$project_dir"
else
  for name in $all_labels; do
    target=$agents_dir/$prefix.$name.plist
    if [ -f "$target" ]; then launchctl bootout "gui/$uid" "$target" >/dev/null 2>&1 || true; fi
    rm -f "$target"
  done
  printf 'Removed Overload LaunchAgents\n'
fi
