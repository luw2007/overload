#!/bin/sh
# Install or remove Overload's supported macOS LaunchAgents.
set -eu

usage() {
  cat <<'EOF'
Usage: scripts/install-launchd.sh [--install|--uninstall] --actor NAME [--project-dir PATH] [--dry-run] [--with-orchestrator] [--with-pulse]

Installs or removes four supported Overload LaunchAgents for current user. Pass --with-orchestrator to include optional orchestrator job, and --with-pulse to include unified proactive pulse job.
Pending decisions surface in loopback web dashboard; maintenance job emits one aggregated macOS notification.

--actor NAME (or OVERLOAD_ACTOR in the environment) is required to install. It is the trusted operator
identity the web server assembles decision context under, and it must equal the decision_owner recorded
on the works you decide. Without it the dashboard loads but every decision is unanswerable.
EOF
}

mode=install
project_dir=
actor=${OVERLOAD_ACTOR:-}
with_orchestrator=0
with_pulse=0
dry_run=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --install) mode=install ;;
    --uninstall) mode=uninstall ;;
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
    --dry-run) dry_run=1 ;;
    --with-orchestrator) with_orchestrator=1 ;;
    --with-pulse) with_pulse=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
if [ -z "$project_dir" ]; then project_dir=$(CDPATH='' cd -- "$script_dir/.." && pwd -P)
else project_dir=$(CDPATH='' cd -- "$project_dir" && pwd -P) || { printf 'project directory does not exist: %s\n' "$project_dir" >&2; exit 2; }
fi

[ -f "$project_dir/src/ingest/ingest.ts" ] || { printf 'not an Overload checkout: %s\n' "$project_dir" >&2; exit 2; }
[ -f "$project_dir/scripts/maintenance.sh" ] || { printf 'not an Overload checkout: %s\n' "$project_dir" >&2; exit 2; }
# launchd agents inherit nothing from a login shell, so an actor that is not written into the plist
# does not exist for the web server: context routes and condition waits answer 501 and every decision
# on the dashboard becomes unanswerable. Refuse to install a dashboard in that state rather than
# produce one that looks healthy.
actor_missing=1
case $actor in *[!\ ]*) actor_missing=0 ;; esac
actor_hint='an operator identity is required to install: pass --actor NAME or set OVERLOAD_ACTOR
it must match the decision_owner on the works you decide; without it the web dashboard loads but no decision can be answered
'
# A dry run only prints the labels and paths it would touch, so it needs
# neither launchctl nor bun; keep the preview usable off macOS and report the
# missing tools as notes instead of failing.
if [ "$dry_run" -eq 1 ]; then
  command -v launchctl >/dev/null 2>&1 || printf 'note: launchctl not found; the real run requires macOS\n' >&2
  command -v bun >/dev/null 2>&1 || printf 'note: bun not found; install it before the real run\n' >&2
  if [ "$mode" = install ] && [ "$actor_missing" -eq 1 ]; then printf 'note: no operator identity; %s' "$actor_hint" >&2; fi
else
  if [ "$mode" = install ] && [ "$actor_missing" -eq 1 ]; then printf '%s' "$actor_hint" >&2; exit 2; fi
  command -v launchctl >/dev/null 2>&1 || { printf 'launchctl is required (macOS only)\n' >&2; exit 1; }
  bun_path=$(command -v bun) || { printf 'bun is required; install it before running this script\n' >&2; exit 1; }
  bun_path=$(CDPATH='' cd -- "$(dirname -- "$bun_path")" && pwd -P)/$(basename -- "$bun_path")
fi

agents_dir=$HOME/Library/LaunchAgents
logs_dir=$HOME/.overload/logs
prefix=app.overload
# Older installs used a reverse-DNS prefix ending in .overload; any leftover
# plist matching this glob is unloaded and removed on install/uninstall.
legacy_glob='works.*.overload.*.plist'
retired_proactive_labels='watch brief tasks'
labels='ingest maintenance pull web'
all_labels='ingest maintenance pull web orchestrator pulse'
if [ "$with_orchestrator" -eq 1 ]; then labels="$labels orchestrator"; fi
if [ "$with_pulse" -eq 1 ]; then labels="$labels pulse"; fi
uid=$(id -u)
xml_escape() {
  printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g; s/'"'"'/\&apos;/g'
}

write_plist() {
  name=$1
  target=$agents_dir/$prefix.$name.plist
  # Only web and pulse project/decide operator-owned Attention items and therefore carry OVERLOAD_ACTOR.
  actor_env=
  if [ "$name" = web ] || [ "$name" = pulse ]; then actor_env="<key>OVERLOAD_ACTOR</key><string>$(xml_escape "$actor")</string>"; fi
  case "$name" in
    ingest) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/ingest/ingest.ts")</string>"; schedule='<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' ;;
    maintenance) arguments="<string>$(xml_escape "$project_dir/scripts/maintenance.sh")</string>"; schedule='<key>RunAtLoad</key><true/><key>StartInterval</key><integer>60</integer>' ;;
    pull) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/pull/pull.ts")</string><string>--once</string>"; schedule='<key>RunAtLoad</key><true/><key>StartInterval</key><integer>60</integer>' ;;
    web) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/web/server.ts")</string>"; schedule='<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' ;;
    orchestrator) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/orchestrator/orchestrator.ts")</string>"; schedule='<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' ;;
    pulse) arguments="<string>$(xml_escape "$bun_path")</string><string>$(xml_escape "$project_dir/src/proactive/cli.ts")</string><string>pulse</string>"; schedule='<key>RunAtLoad</key><true/><key>StartInterval</key><integer>900</integer>' ;;
  esac
  cat >"$target" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$prefix.$name</string>
  <key>ProgramArguments</key><array>$arguments</array>
  <key>EnvironmentVariables</key><dict><key>OVERLOAD_ROOT</key><string>$(xml_escape "$project_dir")</string><key>OVERLOAD_BUN</key><string>$(xml_escape "$bun_path")</string>$actor_env</dict>
  $schedule
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(if [ "$name" = orchestrator ] || [ "$name" = pulse ]; then xml_escape "$logs_dir/$name.log"; else printf '/tmp/overload-%s.log' "$name"; fi)</string>
  <key>StandardErrorPath</key><string>$(if [ "$name" = orchestrator ] || [ "$name" = pulse ]; then xml_escape "$logs_dir/$name.err"; else printf '/tmp/overload-%s.err' "$name"; fi)</string>
</dict></plist>
EOF
  if command -v plutil >/dev/null 2>&1; then plutil -lint "$target" >/dev/null; fi
}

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
