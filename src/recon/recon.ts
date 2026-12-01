#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { chmod, lstat, open, readdir, rename, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";

import { uptime } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { openSqliteDb } from "../shared/sqlite";
import {
  DRAIN_GRACE_MS,
  ENVELOPE_VERSION,
  SEGMENT_MAX_AGE_MS,
  SEGMENT_MAX_BYTES,
  STALL_PROFILE_MS,
  TURN_HANG_MS,
  type EventEnvelope,
  type EventKind,
  parseHostId,
  type HostId,
} from "../shared/types";



const GAP_RATE_LIMIT_MS = 60 * 60_000;
/** After the host loses an address, a working turn that has not progressed for
 *  this long is checked for sockets stranded on the vanished address. */
const NETWORK_HANG_GRACE_MS = 60_000;

const SPOOL_FILE = /^(?:active|seg)-([A-Za-z0-9._-]+)-(\d+)(?:-recovered)?\.ndjson$/;

type FindingKind = Extract<EventKind,
  "emitter_dead" | "emitter_drained" | "emitter_stalled" | "telemetry_gap" |
  "session_vanished" | "source_outage" | "source_recovered" | "attachment_observed" |
  "turn_hung" | "dead_connection" | "network_changed">;

export type ReconConfig = {
  recon_interval_ms: number;
  drain_grace_ms: number;
  stall_profile_ms: number;
  turn_hang_ms: number;
  command_timeout_ms: number;
  host: HostId;
  ledger: string;
  spool: string;
  herdr_cmd: string;
  orca_cmd: string;
  remote_probe_cmd: string;
  cmux_sessions_file: string;
};

export type ReconSummary = { total: number; byKind: Partial<Record<FindingKind, number>> };

type Incarnation = {
  stable_id: string;
  writer_id: string;
  pid: number | null;
  proc_boot_id: string | null;
  started_at: number | null;
  last_seen_at: number | null;
  cwd: string | null;
  runtime: string | null;
  session: string | null;
  last_event_at: number | null;
  host: string;
};

type CurrentView = { state: string | null; last_progress_at: number | null; last_event_at: number | null };

export type Socket = { local: string; peer: string };
/** Host probes, injectable so hang detection is testable without real sockets. */
export type ReconProbes = {
  localAddresses: () => Set<string>;
  establishedSockets: (pid: number, timeoutMs: number) => Promise<Socket[]>;
  remoteProcess?: (host: string, pid: number, command: string, timeoutMs: number) => Promise<"alive" | "dead">;
  remoteProcesses?: (host: string, pids: number[], command: string, timeoutMs: number) => Promise<Set<number>>;
  spoolLstat?: typeof lstat;
};

export type NativeSession = { native_id: string; cwd?: string; visible: boolean; parent?: string };
export type SourceSnapshot = { sessions: NativeSession[] };
type AttachmentRow = { stable_id: string; platform: string; binding: string };
type SessionRow = { stable_id: string; host: string; cwd: string | null };

export type ProcessState = { alive: boolean; verified?: "kill0" | "comm_mismatch" | "remote_probe" | "host_reboot"; comm?: string };

export class ReconDaemon {
  private readonly config: ReconConfig;
  private readonly emitterId: string;
  private seq = 0;
  private generation = 0;
  private segmentOpenedAt = 0;
  private deadAt = new Map<string, number>();
  private deadReported = new Set<string>();
  private drained = new Set<string>();
  private outages = new Set<string>();
  private gaps = new Map<string, number>();
  private attachments = new Map<string, string>();
  private vanished = new Set<string>();
  private networkSnapshot: string | null = null;

  private readonly probes: ReconProbes;

  constructor(config: ReconConfig, probes: ReconProbes = defaultProbes) {
    this.config = config;
    this.probes = probes;
    this.emitterId = `overload-${process.pid}-${randomUUID().replaceAll("-", "").slice(0, 8)}`;
  }

  async runOnce(now = Date.now()): Promise<ReconSummary> {
    const summary: ReconSummary = { total: 0, byKind: {} };
    const db = openSqliteDb(this.config.ledger, { readonly: true, create: false, caller: "recon.runOnce" });
    try {
      const addresses = this.probes.localAddresses();
      const lostAddress = await this.syncNetwork(db, addresses, summary, now);
      const hangGraceMs = lostAddress ? Math.min(NETWORK_HANG_GRACE_MS, this.config.turn_hang_ms) : this.config.turn_hang_ms;
      const pipelineFresh = this.pipelineFresh(db, now);
      const incarnations = this.liveProcessIncarnations(db);
      const liveWriters = new Set<string>();
      const remoteProbeStatus = new Map<string, boolean>();
      const remoteStates = new Map<string, ProcessState>();
      const remoteByHost = Map.groupBy(incarnations.filter((row) => row.host !== this.config.host), (row) => row.host);
      for (const [host, rows] of remoteByHost) {
        try {
          let alive: Set<number>;
          if (this.probes.remoteProcesses) {
            alive = await this.probes.remoteProcesses(host, rows.map((row) => row.pid!),
              this.config.remote_probe_cmd, this.config.command_timeout_ms);
          } else if (this.probes.remoteProcess) {
            const results = await Promise.all(rows.map(async (row) => [row.pid!, await this.probes.remoteProcess!(host, row.pid!,
              this.config.remote_probe_cmd, this.config.command_timeout_ms)] as const));
            alive = new Set(results.filter(([, state]) => state === "alive").map(([pid]) => pid));
          } else {
            alive = await remoteProcesses(host, rows.map((row) => row.pid!), this.config.remote_probe_cmd, this.config.command_timeout_ms);
          }
          remoteProbeStatus.set(host, true);
          for (const row of rows) remoteStates.set(row.writer_id,
            { alive: alive.has(row.pid!), verified: alive.has(row.pid!) ? undefined : "remote_probe" });
        } catch {
          remoteProbeStatus.set(host, false);
        }
      }
      for (const incarnation of incarnations) {
        const state = incarnation.host === this.config.host
          ? await inspectProcess(incarnation.pid, incarnation.runtime, incarnation.started_at, now)
          : remoteStates.get(incarnation.writer_id);
        if (!state) continue;
        if (!state.alive) {
          const firstDeadAt = this.deadAt.get(incarnation.writer_id) ?? now;
          this.deadAt.set(incarnation.writer_id, firstDeadAt);
          if (!this.deadReported.has(incarnation.writer_id) && !this.wasDead(db, incarnation.writer_id)) {
            await this.emit(summary, "emitter_dead", incarnation.session ?? "admin", now, {
              emitter_id: incarnation.writer_id, stable_id: incarnation.stable_id,
              pid: incarnation.pid, verified: state.verified,
            });
            this.deadReported.add(incarnation.writer_id);
          }
          const graceOrigin = incarnation.last_event_at ?? incarnation.last_seen_at ?? incarnation.started_at ?? firstDeadAt;
          if (!this.drained.has(incarnation.writer_id) &&
              now - graceOrigin >= this.config.drain_grace_ms &&
              await this.spoolAtEof(db, incarnation.host, incarnation.writer_id) &&
              !this.wasDrained(db, incarnation.writer_id)) {
            await this.emit(summary, "emitter_drained", incarnation.session ?? "admin", now, {
              emitter_id: incarnation.writer_id, stable_id: incarnation.stable_id,
            });
            this.drained.add(incarnation.writer_id);
          }
          continue;
        }

        liveWriters.add(incarnation.writer_id);
        this.deadAt.delete(incarnation.writer_id);
        this.deadReported.delete(incarnation.writer_id);
        const lastSeen = incarnation.last_event_at ?? incarnation.last_seen_at ?? incarnation.started_at ?? now;
        const silentMs = Math.max(0, now - lastSeen);
        // Read separately from the liveness query: a missing or older `current`
        // must degrade hang detection only, never dead-emitter detection.
        const view = this.currentView(db, incarnation.stable_id);
        // Idle and awaiting_human sessions are silent by design: the extension
        // heartbeats only while working. Only a working turn's silence is a fault.
        if (view?.state === "working" && silentMs > this.config.stall_profile_ms &&
            this.findingIsStale(db, "emitter_stalled", incarnation.writer_id, lastSeen)) {
          await this.emit(summary, "emitter_stalled", incarnation.session ?? "admin", now, {
            emitter_id: incarnation.writer_id, stable_id: incarnation.stable_id, silent_ms: silentMs,
          });
        }
        if (incarnation.host === this.config.host && pipelineFresh && view?.state === "working") {
          await this.inspectTurn(db, incarnation, view, addresses, hangGraceMs, summary, now);
        }
      }

      for (const [host, available] of remoteProbeStatus) {
        const source = `host_probe:${host}`;
        if (!available) {
          if (!this.outages.has(source) && !this.sourceOutageOpen(db, source)) {
            await this.emit(summary, "source_outage", "admin", now, { source });
            this.outages.add(source);
          }
        } else if (this.outages.delete(source) || this.sourceOutageOpen(db, source)) {
          await this.emit(summary, "source_recovered", "admin", now, { source });
        }
      }

      const sources: Array<[string, () => Promise<SourceSnapshot>]> = [
        ["herdr", () => commandSnapshot(this.config.herdr_cmd, this.config.command_timeout_ms, parseHerdr)],
        ["orca", () => commandSnapshot(this.config.orca_cmd, this.config.command_timeout_ms, parseOrca)],
        ["cmux", () => cmuxSnapshot(this.config.cmux_sessions_file)],
      ];
      for (const [source, load] of sources) {
        let snapshot: SourceSnapshot;
        try {
          snapshot = await load();
        } catch {
          if (!this.outages.has(source) && !this.sourceOutageOpen(db, source)) {
            await this.emit(summary, "source_outage", "admin", now, { source });
            this.outages.add(source);
          }
          continue;
        }
        if (this.outages.delete(source) || this.sourceOutageOpen(db, source)) {
          await this.emit(summary, "source_recovered", "admin", now, { source });
        }
        await this.reconcileSource(db, source, snapshot, liveWriters, summary, now);
      }
      return summary;
    } finally {
      db.close();
    }
  }

  private liveProcessIncarnations(db: Database): Incarnation[] {
    return safeAll<Incarnation>(db, `SELECT i.stable_id, i.writer_id, i.pid, i.proc_boot_id,
      i.started_at, i.last_seen_at, s.cwd, s.runtime, s.session, s.host,
      (SELECT MAX(at) FROM (
        SELECT MAX(at) AS at FROM journal WHERE emitter_id=i.writer_id
        UNION ALL SELECT MAX(at) FROM journal_7d WHERE emitter_id=i.writer_id
        UNION ALL SELECT MAX(at) FROM journal_30d WHERE emitter_id=i.writer_id)) AS last_event_at
      FROM session_incarnations i JOIN sessions s ON s.stable_id=i.stable_id
      WHERE i.liveness_domain='process' AND i.pid > 0
        AND NOT EXISTS (SELECT 1 FROM journal_all e WHERE e.stable_id=i.stable_id
          AND e.writer_id=i.writer_id AND e.kind='session_ended')
        -- Recon cannot write the ledger (it opens readonly) and must not forge a
        -- session_ended for another host: the envelope's host is the *emitter's*
        -- host, which ingest checks against the spool path and uses to derive
        -- stable_id. Its own durable drain finding is the terminal marker, read
        -- back here the same way wasDrained() reads it, so a proven-dead
        -- incarnation leaves the probe set for good once it has been drained.
        AND NOT EXISTS (SELECT 1 FROM journal_all d WHERE d.kind='emitter_drained'
          AND json_extract(d.detail, '$.emitter_id')=i.writer_id)`);
  }

  /** A hung turn is invisible without `current`: heartbeat keeps the emitter
   *  "alive" and even "recent", while the turn itself has not moved. */
  private currentView(db: Database, stableId: string): CurrentView | null {
    return safeGet(db, "SELECT state, last_progress_at, last_event_at FROM current WHERE stable_id=?",
      stableId) as CurrentView | null;
  }

  /** One finding per silence episode: a finding newer than the last real event
   *  means this episode is already reported. Survives recon restarts. */
  private findingIsStale(db: Database, kind: FindingKind, emitterId: string, since: number): boolean {
    const row = safeGet(db, `SELECT MAX(at) AS at FROM journal_all WHERE kind=?
      AND json_extract(detail, '$.emitter_id')=?`, kind, emitterId);
    return typeof row?.at === "number" ? row.at < since : true;
  }

  /** Ingest owns the journal clock: if it stopped, every session looks hung. */
  private pipelineFresh(db: Database, now: number): boolean {
    const row = safeGet(db, "SELECT MAX(at) AS at FROM journal_all WHERE host=?", this.config.host);
    return typeof row?.at === "number" ? now - row.at < this.config.turn_hang_ms / 2 : false;
  }

  /** Emits network_changed on any address-set change; returns true only when an
   *  address was LOST, which is what strands in-flight sockets. */
  private async syncNetwork(db: Database, addresses: Set<string>, summary: ReconSummary, now: number): Promise<boolean> {
    const current = [...addresses].sort().join(",");
    if (this.networkSnapshot === current) return false;
    const previous = this.lastNetworkAddresses(db);
    this.networkSnapshot = current;
    if (previous && previous.join(",") === current) return false;
    await this.emit(summary, "network_changed", "admin", now, { previous: previous ?? [], current: [...addresses].sort() });
    return previous !== null && previous.some((address) => !addresses.has(address));
  }

  private lastNetworkAddresses(db: Database): string[] | null {
    const row = safeGet(db, `SELECT json_extract(detail, '$.current') AS current FROM journal_all
      WHERE kind='network_changed' ORDER BY ingest_seq DESC LIMIT 1`);
    if (typeof row?.current !== "string") return null;
    try {
      const parsed = JSON.parse(row.current);
      return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : null;
    } catch { return null; }
  }

  /** Progress silence is the symptom; a socket bound to an address this host no
   *  longer owns is proof, so it outranks the heuristic finding. */
  private async inspectTurn(db: Database, incarnation: Incarnation, view: CurrentView, addresses: Set<string>,
    hangGraceMs: number, summary: ReconSummary, now: number): Promise<void> {
    if (!incarnation.pid) return;
    const progressAt = view.last_progress_at ?? view.last_event_at ?? incarnation.started_at ?? now;
    const hungMs = Math.max(0, now - progressAt);
    if (hungMs <= hangGraceMs) return;
    const sockets = await this.probes.establishedSockets(incarnation.pid, this.config.command_timeout_ms);
    const stranded = sockets.find((socket) => !addresses.has(socketHost(socket.local)));
    if (hungMs <= this.config.turn_hang_ms && !stranded) return;
    const kind: FindingKind = stranded ? "dead_connection" : "turn_hung";
    if (!this.findingIsStale(db, kind, incarnation.writer_id, progressAt)) return;
    await this.emit(summary, kind, incarnation.session ?? "admin", now, {
      emitter_id: incarnation.writer_id, stable_id: incarnation.stable_id, hung_ms: hungMs,
      ...(stranded ? { local: stranded.local, peer: stranded.peer } : {}),
    });
  }

  private sourceOutageOpen(db: Database, source: string): boolean {
    const row = safeGet(db, `SELECT kind FROM journal_all
      WHERE kind IN ('source_outage','source_recovered')
        AND json_extract(detail, '$.source')=?
      ORDER BY ingest_seq DESC LIMIT 1`, source);
    return row?.kind === "source_outage";
  }

  private wasDead(db: Database, emitterId: string): boolean {
    return this.hasJournalFinding(db, "emitter_dead", emitterId);
  }

  private wasDrained(db: Database, emitterId: string): boolean {
    return this.hasJournalFinding(db, "emitter_drained", emitterId);
  }

  private hasJournalFinding(db: Database, kind: FindingKind, emitterId: string): boolean {
    return safeGet(db, "SELECT 1 AS found FROM journal_all WHERE kind=? AND json_extract(detail, '$.emitter_id')=? LIMIT 1", kind, emitterId) !== null;
  }

  private async spoolAtEof(db: Database, host: string, emitterId: string): Promise<boolean> {
    if (!SAFE_COMPONENT.test(host) || !SAFE_COMPONENT.test(emitterId)) return false;
    const emitterDir = join(this.config.spool, host, emitterId);
    let entries;
    try { entries = await readdir(emitterDir, { withFileTypes: true }); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    for (const entry of entries) {
      if (!entry.isFile() || !SPOOL_FILE.test(entry.name)) continue;
      const file = join(emitterDir, entry.name);
      let info;
      try { info = await (this.probes.spoolLstat ?? lstat)(file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!info.isFile() || info.isSymbolicLink()) return false;
      const key = relative(resolve(this.config.spool), file).split(sep).join("/");
      const cursor = safeGet(db, "SELECT bytes FROM cursors WHERE file_name=?", key) as { bytes: number } | null;
      if (!cursor || cursor.bytes !== info.size) return false;
    }
    return true;
  }

  private async reconcileSource(db: Database, platform: string, snapshot: SourceSnapshot,
    liveWriters: Set<string>, summary: ReconSummary, now: number): Promise<void> {
    const sessions = safeAll<SessionRow>(db, "SELECT stable_id, host, cwd FROM sessions");
    const byCwd = new Map<string, SessionRow[]>();
    for (const session of sessions) {
      if (!session.cwd) continue;
      const key = normalizeCwd(session.cwd);
      byCwd.set(key, [...(byCwd.get(key) ?? []), session]);
    }

    const visibleBindings = new Set(snapshot.sessions.map((item) => item.native_id));
    for (const native of snapshot.sessions) {
      if (!native.cwd) continue;
      const matches = byCwd.get(normalizeCwd(native.cwd)) ?? [];
      if (matches.length > 0) {
        const match = matches[0]!;
        const attachmentKey = `${platform}:${match.stable_id}`;
        const knownBinding = this.attachments.get(attachmentKey) ?? this.ledgerBinding(db, match.stable_id, platform);
        if (knownBinding !== native.native_id || this.sessionStillVanished(db, match.stable_id, platform)) {
          // Dedup remains binding-keyed: parent lineage only piggybacks when a
          // binding emission occurs, so a parent-only change is not re-emitted.
          await this.emit(summary, "attachment_observed", sessionPart(match.stable_id), now, {
            stable_id: match.stable_id, platform, binding: native.native_id,
            ...(native.parent ? { parent: native.parent } : {}),
          });
          this.attachments.set(attachmentKey, native.native_id);
        }
      }
      const localMatches = matches.filter((match) => match.host === this.config.host);
      if (native.visible && localMatches.length > 0 &&
          !localMatches.some((match) => this.sessionHasLiveWriter(db, match.stable_id, liveWriters))) {
        const key = `${platform}:${native.native_id}`;
        const journalAt = this.latestTelemetryGapAt(db, native.native_id);
        const latestAt = Math.max(this.gaps.get(key) ?? 0, journalAt ?? 0);
        if (now - latestAt >= GAP_RATE_LIMIT_MS) {
          await this.emit(summary, "telemetry_gap", "admin", now, {
            platform, native_id: native.native_id, cwd: native.cwd,
            stable_id: localMatches[0]!.stable_id,
          });
          this.gaps.set(key, now);
        }
      }
    }

    const attachments = safeAll<AttachmentRow>(db,
      "SELECT stable_id, platform, binding FROM attachments WHERE valid=1 AND platform=?", platform);
    for (const attachment of attachments) {
      const key = `${platform}:${attachment.stable_id}:${attachment.binding}`;
      if (!visibleBindings.has(attachment.binding) &&
          !this.vanished.has(key) && !this.sessionStillVanished(db, attachment.stable_id, platform)) {
        await this.emit(summary, "session_vanished", sessionPart(attachment.stable_id), now, {
          stable_id: attachment.stable_id, platform,
        });
        this.vanished.add(key);
      } else if (visibleBindings.has(attachment.binding)) {
        this.vanished.delete(key);
      }
    }
  }

  private latestTelemetryGapAt(db: Database, nativeId: string): number | undefined {
    const row = safeGet(db, `SELECT at FROM journal_all WHERE kind='telemetry_gap'
      AND json_extract(detail, '$.native_id')=? ORDER BY ingest_seq DESC LIMIT 1`, nativeId);
    return typeof row?.at === "number" ? row.at : undefined;
  }

  private sessionStillVanished(db: Database, stableId: string, platform: string): boolean {
    const row = safeGet(db, `SELECT kind FROM journal_all
      WHERE kind IN ('session_vanished','attachment_observed')
        AND json_extract(detail, '$.stable_id')=?
        AND json_extract(detail, '$.platform')=?
      ORDER BY ingest_seq DESC LIMIT 1`, stableId, platform);
    return row?.kind === "session_vanished";
  }

  private ledgerBinding(db: Database, stableId: string, platform: string): string | undefined {
    const row = safeGet(db, "SELECT binding FROM attachments WHERE stable_id=? AND platform=? AND valid=1", stableId, platform);
    return typeof row?.binding === "string" ? row.binding : undefined;
  }

  private sessionHasLiveWriter(db: Database, stableId: string, liveWriters: Set<string>): boolean {
    const rows = safeAll<{ writer_id: string }>(db,
      "SELECT writer_id FROM session_incarnations WHERE stable_id=?", stableId);
    return rows.some((row) => liveWriters.has(row.writer_id));
  }

  private async emit(summary: ReconSummary, kind: FindingKind, session: string, at: number,
    detail: Record<string, unknown>): Promise<void> {
    const envelope: EventEnvelope = {
      v: ENVELOPE_VERSION, at, host: this.config.host, runtime: "overload", session,
      emitter_id: this.emitterId, writer_id: this.emitterId, seq: ++this.seq, kind,
      dropped_total: 0, write_error_total: 0, detail,
    };
    await this.append(JSON.stringify(envelope) + "\n", at);
    summary.total++;
    summary.byKind[kind] = (summary.byKind[kind] ?? 0) + 1;
  }

  private async append(line: string, now: number): Promise<void> {
    const directory = join(this.config.spool, this.config.host, this.emitterId);
    await secureDirectory(this.config.spool);
    await secureDirectory(join(this.config.spool, this.config.host));
    await secureDirectory(directory);
    let active = join(directory, `active-${this.emitterId}-${this.generation}.ndjson`);
    let size = 0;
    try { size = (await lstat(active)).size; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (size > 0 && (size + Buffer.byteLength(line) > SEGMENT_MAX_BYTES ||
        now - this.segmentOpenedAt >= SEGMENT_MAX_AGE_MS)) {
      await rename(active, join(directory, `seg-${this.emitterId}-${this.generation}.ndjson`));
      this.generation++;
      active = join(directory, `active-${this.emitterId}-${this.generation}.ndjson`);
      size = 0;
    }
    if (size === 0) this.segmentOpenedAt = now;
    const handle = await open(active, fsConstants.O_WRONLY | fsConstants.O_APPEND |
      fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
    try { await handle.write(line); await handle.sync(); } finally { await handle.close(); }
    await chmod(active, 0o600);
  }
}
import {
  __setKillGroupForTesting,
  array,
  cmuxSnapshot,
  collectCmux,
  commandSnapshot,
  commMatchesRuntime,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_RECON_INTERVAL_MS,
  defaultProbes,
  establishedSockets,
  inspectProcess,
  killGroup,
  loadConfig,
  localAddresses,
  normalizeCwd,
  optionalString,
  parseHerdr,
  parseOrca,
  positive,
  record,
  remoteProcesses,
  requiredString,
  resolveCmuxFiles,
  resultEnvelope,
  SAFE_COMPONENT,
  safeAll,
  safeGet,
  secureDirectory,
  sessionPart,
  socketHost,
  stripZone,
} from "./recon-helpers";

export {
  __setKillGroupForTesting,
  collectCmux,
  loadConfig,
  parseHerdr,
  parseOrca,
};

async function main(): Promise<void> {
  process.umask(0o077);
  let loaded;
  try { loaded = await loadConfig(Bun.argv.slice(2)); }
  catch (error) { console.error(`overload recon: ${(error as Error).message}`); process.exit(2); }
  const daemon = new ReconDaemon(loaded.config);
  do {
    const summary = await daemon.runOnce();
    if (loaded.once) console.log(`recon emitted ${summary.total} finding(s): ${JSON.stringify(summary.byKind)}`);
    if (!loaded.once) await Bun.sleep(loaded.config.recon_interval_ms);
  } while (!loaded.once);
}

if (import.meta.main) await main();

