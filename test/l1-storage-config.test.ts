import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  authorizeDaemonConversation,
  parseDaemonCliArgs,
  resolveDaemonFeishuAuth,
  resolveDaemonStoragePaths,
} from "../src/adapters/daemon";
import {
  DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
  isFeishuOwnerAuthorized,
  isOAuthTokenExpiringSoon,
  loadFeishuConfig,
  requireFeishuConfig,
  resolveFeishuConfigPath,
  saveFeishuConfig,
  toFeishuAuthorizationEntries,
  updateFeishuOAuthTokens,
  type FeishuConfig,
} from "../src/adapters/feishu-config";
import {
  defaultOverloadStateDir,
  defaultProactiveControlPath,
  defaultProactiveStateDir,
  loadProactiveConfig,
  migrateLegacyProactiveControlDbIfNeeded,
  resolveControlDbPath,
} from "../src/proactive/types";

const REPO_ROOT = resolve(import.meta.dir ?? join(process.cwd(), "test"), "..");

const ENV_KEYS = [
  "OVERLOAD_STATE_DIR",
  "OVERLOAD_PROACTIVE_DIR",
  "OVERLOAD_CONTROL_PATH",
  "OVERLOAD_ANSWERS_PATH",
  "OVERLOAD_FEISHU_CONFIG_FILE",
  "OVERLOAD_CHANNEL_AUTH_FILE",
  "FEISHU_APP_FILE",
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_INSTANCE_ID",
  "OVERLOAD_ACTOR",
  "OVERLOAD_RUNTIME_CWD",
  "OVERLOAD_ROOT",
] as const;

function execSql(dbPath: string, statements: string[]): void {
  try {
    const req = createRequire(import.meta.url);
    const { Database } = req("bun:sqlite") as {
      Database: new (p: string) => { exec(s: string): void; close(): void };
    };
    const db = new Database(dbPath);
    try {
      for (const sql of statements) db.exec(sql);
    } finally {
      db.close();
    }
    return;
  } catch {
    const py = `
import json, sqlite3, sys
db_path = sys.argv[1]
stmts = json.loads(sys.argv[2])
conn = sqlite3.connect(db_path)
for s in stmts:
    conn.executescript(s)
conn.commit()
conn.close()
`;
    const res = spawnSync("python3", ["-c", py, dbPath, JSON.stringify(statements)], {
      encoding: "utf8",
    });
    if (res.status !== 0) throw new Error(res.stderr || res.stdout);
  }
}

function querySql<T = Record<string, unknown>>(dbPath: string, sql: string): T[] {
  try {
    const req = createRequire(import.meta.url);
    const { Database } = req("bun:sqlite") as {
      Database: new (p: string) => {
        query(s: string): { all(): T[] };
        close(): void;
      };
    };
    const db = new Database(dbPath);
    try {
      return db.query(sql).all();
    } finally {
      db.close();
    }
  } catch {
    const py = `
import json, sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.row_factory = sqlite3.Row
rows = [dict(r) for r in conn.execute(sys.argv[2]).fetchall()]
conn.close()
print(json.dumps(rows))
`;
    const res = spawnSync("python3", ["-c", py, dbPath, sql], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(res.stderr || res.stdout);
    return JSON.parse(res.stdout.trim()) as T[];
  }
}

function parsePlistXml(plistPath: string): Record<string, unknown> {
  if (spawnSync("sh", ["-c", "command -v plutil >/dev/null 2>&1"]).status === 0) {
    const lint = spawnSync("plutil", ["-lint", plistPath], { encoding: "utf8" });
    if (lint.status !== 0) {
      throw new Error(`plutil -lint failed for ${plistPath}: ${lint.stderr || lint.stdout}`);
    }
  }
  const py = `
import json, plistlib, sys
with open(sys.argv[1], "rb") as f:
    data = plistlib.load(f)
print(json.dumps(data))
`;
  const res = spawnSync("python3", ["-c", py, plistPath], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`plistlib failed for ${plistPath}: ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
}

describe("Layer 1: Storage Unification (INV-03), Feishu Dual-Plane Config, and Launchd Wiring", () => {
  let savedEnv: Record<string, string | undefined>;
  let tempDirs: string[];

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    tempDirs = [];
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "overload-l1-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe("1. Single Authoritative Control DB Path (INV-03)", () => {
    test("converges default home, nested proactive dir, loadProactiveConfig, and daemon storage to ~/.overload/orchestrator-answers.db", () => {
      const expectedDefault = join(homedir(), ".overload", "orchestrator-answers.db");
      const overloadHome = defaultOverloadStateDir();
      const nestedProactive = defaultProactiveStateDir();

      expect(overloadHome).toBe(join(homedir(), ".overload"));
      expect(nestedProactive).toBe(join(homedir(), ".overload", "proactive"));

      expect(resolveControlDbPath()).toBe(expectedDefault);
      expect(resolveControlDbPath(overloadHome)).toBe(expectedDefault);
      expect(resolveControlDbPath(nestedProactive)).toBe(expectedDefault);

      expect(defaultProactiveControlPath()).toBe(expectedDefault);
      expect(defaultProactiveControlPath(overloadHome)).toBe(expectedDefault);
      expect(defaultProactiveControlPath(nestedProactive)).toBe(expectedDefault);

      expect(loadProactiveConfig().controlPath).toBe(expectedDefault);
      expect(resolveDaemonStoragePaths().controlPath).toBe(expectedDefault);
    });

    test("resolves custom stateDir consistently to join(stateDir, 'orchestrator-answers.db') without splitting into control.db", () => {
      const customDir = makeTempDir("custom-state-");
      const expectedCustom = join(customDir, "orchestrator-answers.db");

      expect(resolveControlDbPath(customDir)).toBe(expectedCustom);
      expect(defaultProactiveControlPath(customDir)).toBe(expectedCustom);
      expect(loadProactiveConfig(customDir).controlPath).toBe(expectedCustom);

      const daemonPaths = resolveDaemonStoragePaths({ stateDir: customDir });
      expect(daemonPaths.stateDir).toBe(customDir);
      expect(daemonPaths.proactiveStateDir).toBe(customDir);
      expect(daemonPaths.controlPath).toBe(expectedCustom);
      expect(daemonPaths.controlPath.endsWith("control.db")).toBe(false);
    });

    test("honors OVERLOAD_CONTROL_PATH and OVERLOAD_ANSWERS_PATH overrides for default stateDir", () => {
      const overrideDir = makeTempDir("env-override-");
      const explicitDb = join(overrideDir, "custom-control.db");
      process.env.OVERLOAD_ANSWERS_PATH = explicitDb;

      expect(resolveControlDbPath()).toBe(explicitDb);
      expect(defaultProactiveControlPath()).toBe(explicitDb);
      expect(resolveDaemonStoragePaths().controlPath).toBe(explicitDb);

      const higherPriorityDb = join(overrideDir, "control-primary.db");
      process.env.OVERLOAD_CONTROL_PATH = higherPriorityDb;
      expect(resolveControlDbPath()).toBe(higherPriorityDb);
      expect(defaultProactiveControlPath()).toBe(higherPriorityDb);
    });
  });

  describe("2. Safe & Idempotent Legacy control.db Migration", () => {
    test("returns no_legacy_db cleanly when legacy control.db is absent", () => {
      const stateDir = makeTempDir("no-legacy-");
      const result = migrateLegacyProactiveControlDbIfNeeded(stateDir);
      expect(result.migrated).toBe(false);
      expect(result.reason).toBe("no_legacy_db");
      expect(existsSync(result.targetPath)).toBe(false);
    });

    test("clones legacy control.db to orchestrator-answers.db with 0600 backup when target DB does not exist", () => {
      const stateDir = makeTempDir("legacy-clone-");
      const legacyDb = join(stateDir, "control.db");
      execSql(legacyDb, [
        "CREATE TABLE proactive_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL)",
        "INSERT INTO proactive_tasks VALUES ('t-1', 'Review PR #42', 'ready')",
        "INSERT INTO proactive_tasks VALUES ('t-2', 'Send morning brief', 'done')",
        "CREATE TABLE proactive_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        "INSERT INTO proactive_settings VALUES ('cursor:mail', '2026-12-02T08:00:00Z')",
      ]);

      const first = migrateLegacyProactiveControlDbIfNeeded(stateDir);
      expect(first.migrated).toBe(true);
      expect(first.reason).toBe("cloned_legacy_db");
      expect(first.targetPath).toBe(join(stateDir, "orchestrator-answers.db"));
      expect(first.rowsCopied).toBe(3);
      expect(existsSync(legacyDb)).toBe(true);
      expect(first.backupPath && existsSync(first.backupPath)).toBe(true);
      expect(statSync(first.backupPath!).mode & 0o777).toBe(0o600);
      expect(statSync(first.targetPath).mode & 0o777).toBe(0o600);

      const tasks = querySql<{ id: string; title: string; status: string }>(
        first.targetPath,
        "SELECT id, title, status FROM proactive_tasks ORDER BY id",
      );
      expect(tasks).toEqual([
        { id: "t-1", title: "Review PR #42", status: "ready" },
        { id: "t-2", title: "Send morning brief", status: "done" },
      ]);

      // Re-entrant idempotency check
      const second = migrateLegacyProactiveControlDbIfNeeded(stateDir);
      expect(second.migrated).toBe(false);
      expect(second.reason).toBe("already_migrated");
      expect(second.rowsCopied).toBe(0);
    });

    test("merges missing proactive tables and rows into pre-existing orchestrator-answers.db without overwriting newer target rows", () => {
      const stateDir = makeTempDir("legacy-merge-");
      const legacyDb = join(stateDir, "control.db");
      const targetDb = join(stateDir, "orchestrator-answers.db");

      // Legacy DB has historical proactive tasks & observations
      execSql(legacyDb, [
        "CREATE TABLE proactive_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL)",
        "INSERT INTO proactive_tasks VALUES ('task-shared', 'Old Title From Legacy', 'inbox')",
        "INSERT INTO proactive_tasks VALUES ('task-legacy-only', 'Recovered Legacy Task', 'ready')",
        "CREATE TABLE proactive_observations (id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL)",
        "INSERT INTO proactive_observations VALUES ('obs-1', 'feishu', 'Important DM')",
      ]);

      // Target orchestrator-answers.db already has Web/Adapter answers + newer version of task-shared, and lacks proactive_observations
      execSql(targetDb, [
        "CREATE TABLE answers (approval_id TEXT PRIMARY KEY, answer TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL)",
        "INSERT INTO answers VALUES ('ap-1', 'approve', 'operator', 1764650000000)",
        "CREATE TABLE proactive_tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL)",
        "INSERT INTO proactive_tasks VALUES ('task-shared', 'Newer Title In Target', 'done')",
      ]);

      const first = migrateLegacyProactiveControlDbIfNeeded(stateDir);
      expect(first.migrated).toBe(true);
      expect(first.reason).toBe("merged_legacy_tables");
      expect(first.tablesCopied).toEqual(["proactive_observations", "proactive_tasks"]);
      expect(first.rowsCopied).toBe(2);

      // Existing answers preserved
      const answers = querySql<{ approval_id: string; answer: string }>(
        targetDb,
        "SELECT approval_id, answer FROM answers",
      );
      expect(answers).toEqual([{ approval_id: "ap-1", answer: "approve" }]);

      // Newer target row NOT overwritten; missing legacy row recovered
      const tasks = querySql<{ id: string; title: string; status: string }>(
        targetDb,
        "SELECT id, title, status FROM proactive_tasks ORDER BY id",
      );
      expect(tasks).toEqual([
        { id: "task-legacy-only", title: "Recovered Legacy Task", status: "ready" },
        { id: "task-shared", title: "Newer Title In Target", status: "done" },
      ]);

      // Missing proactive_observations table and data created & copied
      const obs = querySql<{ id: string; source: string; title: string }>(
        targetDb,
        "SELECT id, source, title FROM proactive_observations",
      );
      expect(obs).toEqual([{ id: "obs-1", source: "feishu", title: "Important DM" }]);

      // Idempotent second run
      const second = migrateLegacyProactiveControlDbIfNeeded(stateDir);
      expect(second.migrated).toBe(false);
      expect(second.reason).toBe("already_migrated");
      expect(second.rowsCopied).toBe(0);
    });
  });

  describe("3. Unified Dual-Plane Feishu Config (src/adapters/feishu-config.ts)", () => {
    test("returns null when no unified or legacy config exists, and throws on requireFeishuConfig", () => {
      const emptyDir = makeTempDir("feishu-empty-");
      expect(loadFeishuConfig({ stateDir: emptyDir })).toBeNull();
      expect(() => requireFeishuConfig({ stateDir: emptyDir })).toThrow(/Missing Feishu credentials/);
    });

    test("atomically writes feishu.json with strict 0o600 permissions and defaults ambientWake to false", () => {
      const stateDir = makeTempDir("feishu-atomic-");
      const targetPath = resolveFeishuConfigPath({ stateDir });
      expect(targetPath).toBe(join(stateDir, "feishu.json"));

      // Pre-create with overly permissive 0o644 to verify atomic overwrite resets mode to 0o600
      writeFileSync(targetPath, "{}\n", { mode: 0o644 });
      chmodSync(targetPath, 0o644);

      const savedPath = saveFeishuConfig(
        {
          appId: "cli_test_app",
          appSecret: "sec_test_secret",
          ownerOpenId: "ou_owner_001",
          tenantKey: "tenant_abc",
          followOpenIds: ["ou_vip_1", "ou_vip_2", "ou_vip_1"],
        },
        { stateDir },
      );

      expect(savedPath).toBe(targetPath);
      expect(statSync(targetPath).mode & 0o777).toBe(0o600);

      // Verify no temporary files leaked in stateDir
      expect(readdirSync(stateDir)).toEqual(["feishu.json"]);

      const loaded = loadFeishuConfig({ stateDir });
      expect(loaded).not.toBeNull();
      expect(loaded!.appId).toBe("cli_test_app");
      expect(loaded!.appSecret).toBe("sec_test_secret");
      expect(loaded!.ownerOpenId).toBe("ou_owner_001");
      expect(loaded!.tenantKey).toBe("tenant_abc");
      expect(loaded!.followOpenIds).toEqual(["ou_vip_1", "ou_vip_2"]);
      expect(loaded!.ambientWake).toBe(false);
    });

    test("supports OVERLOAD_FEISHU_CONFIG_FILE override", () => {
      const customDir = makeTempDir("feishu-env-override-");
      const customFile = join(customDir, "nested", "custom-feishu.json");
      process.env.OVERLOAD_FEISHU_CONFIG_FILE = customFile;

      expect(resolveFeishuConfigPath()).toBe(customFile);
      saveFeishuConfig({
        appId: "cli_env",
        appSecret: "sec_env",
        ownerOpenId: "ou_env_owner",
        ambientWake: true,
      });

      expect(existsSync(customFile)).toBe(true);
      expect(statSync(customFile).mode & 0o777).toBe(0o600);
      const loaded = loadFeishuConfig();
      expect(loaded?.appId).toBe("cli_env");
      expect(loaded?.ambientWake).toBe(true);
    });

    test("seamlessly falls back to merging legacy feishu-app.json, feishu-auth.json, and OVERLOAD_CHANNEL_AUTH_FILE", () => {
      const stateDir = makeTempDir("feishu-legacy-");
      const channelAuthFile = join(stateDir, "channel-auth-routes.json");
      process.env.OVERLOAD_CHANNEL_AUTH_FILE = channelAuthFile;

      // Legacy brief.ts format: feishu-app.json + feishu-auth.json
      writeFileSync(
        join(stateDir, "feishu-app.json"),
        JSON.stringify({ app_id: "cli_legacy_99", app_secret: "sec_legacy_99" }),
      );
      writeFileSync(
        join(stateDir, "feishu-auth.json"),
        JSON.stringify([
          { chatId: "oc_brief_dm", appId: "cli_legacy_99", role: "owner" },
        ]),
      );

      // Legacy daemon.ts / feishu.ts format: OVERLOAD_CHANNEL_AUTH_FILE
      writeFileSync(
        channelAuthFile,
        JSON.stringify([
          {
            appId: "cli_legacy_99",
            instanceId: "feishu-prod",
            tenantId: "tenant_legacy",
            userId: "ou_legacy_owner",
            ownerId: "operator",
            chatId: "oc_brief_dm",
            role: "owner",
          },
          {
            appId: "cli_legacy_99",
            instanceId: "feishu-prod",
            tenantId: "tenant_legacy",
            userId: "ou_legacy_requester",
            ownerId: "operator",
            chatId: "oc_team_group",
            role: "requester",
          },
        ]),
      );

      const merged = loadFeishuConfig({ stateDir });
      expect(merged).not.toBeNull();
      expect(merged!.appId).toBe("cli_legacy_99");
      expect(merged!.appSecret).toBe("sec_legacy_99");
      expect(merged!.ownerOpenId).toBe("ou_legacy_owner");
      expect(merged!.ownerId).toBe("operator");
      expect(merged!.ownerChatId).toBe("oc_brief_dm");
      expect(merged!.tenantKey).toBe("tenant_legacy");
      expect(merged!.instanceId).toBe("feishu-prod");
      expect(merged!.ambientWake).toBe(false);
      expect(merged!.allowedOpenIds).toEqual(["ou_legacy_owner", "ou_legacy_requester"]);
      expect(merged!.routes?.length).toBe(2);

      expect(
        isFeishuOwnerAuthorized(merged!, {
          appId: "cli_legacy_99",
          instanceId: "feishu-prod",
          tenantId: "tenant_legacy",
          userId: "ou_legacy_owner",
          chatId: "oc_brief_dm",
        }),
      ).toBe(true);
      expect(
        isFeishuOwnerAuthorized(merged!, {
          appId: "cli_legacy_99",
          instanceId: "feishu-prod",
          tenantId: "tenant_legacy",
          userId: "ou_legacy_requester",
          chatId: "oc_team_group",
        }),
      ).toBe(false);

      const entries = toFeishuAuthorizationEntries(merged!);
      expect(entries.length).toBe(2);
    });

    test("evaluates OAuth expiry windows accurately and atomically updates OAuth tokens", () => {
      const now = 1_764_650_000_000;
      expect(DEFAULT_OAUTH_EXPIRY_BUFFER_MS).toBe(10 * 60_000);

      expect(isOAuthTokenExpiringSoon(undefined, DEFAULT_OAUTH_EXPIRY_BUFFER_MS, now)).toBe(true);
      expect(isOAuthTokenExpiringSoon(null, DEFAULT_OAUTH_EXPIRY_BUFFER_MS, now)).toBe(true);
      expect(
        isOAuthTokenExpiringSoon({ userAccessToken: "" }, DEFAULT_OAUTH_EXPIRY_BUFFER_MS, now),
      ).toBe(true);

      // Static manual token without expiresAt
      expect(
        isOAuthTokenExpiringSoon({ userAccessToken: "u-static" }, DEFAULT_OAUTH_EXPIRY_BUFFER_MS, now),
      ).toBe(false);

      // Expired, inside 10m buffer, exact boundary, and outside 10m buffer (ms)
      expect(
        isOAuthTokenExpiringSoon(
          { userAccessToken: "u-tok", expiresAt: now - 5_000 },
          DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
          now,
        ),
      ).toBe(true);
      expect(
        isOAuthTokenExpiringSoon(
          { userAccessToken: "u-tok", expiresAt: now + 5 * 60_000 },
          DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
          now,
        ),
      ).toBe(true);
      expect(
        isOAuthTokenExpiringSoon(
          { userAccessToken: "u-tok", expiresAt: now + 10 * 60_000 },
          DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
          now,
        ),
      ).toBe(true);
      expect(
        isOAuthTokenExpiringSoon(
          { userAccessToken: "u-tok", expiresAt: now + 15 * 60_000 },
          DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
          now,
        ),
      ).toBe(false);

      // Epoch seconds normalization
      const nowSec = Math.floor(now / 1000);
      expect(
        isOAuthTokenExpiringSoon(
          { userAccessToken: "u-sec", expiresAt: nowSec + 300 },
          DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
          now,
        ),
      ).toBe(true);
      expect(
        isOAuthTokenExpiringSoon(
          { userAccessToken: "u-sec", expiresAt: nowSec + 3600 },
          DEFAULT_OAUTH_EXPIRY_BUFFER_MS,
          now,
        ),
      ).toBe(false);

      // Atomic updateFeishuOAuthTokens preserves Bot Plane and existing refreshToken on partial refresh
      const stateDir = makeTempDir("feishu-oauth-");
      const baseConfig: FeishuConfig = {
        appId: "cli_bot",
        appSecret: "sec_bot",
        ownerOpenId: "ou_owner",
        followOpenIds: ["ou_peer"],
        ambientWake: false,
      };
      saveFeishuConfig(baseConfig, { stateDir });

      const afterInitialOAuth = updateFeishuOAuthTokens(
        {
          userAccessToken: "u-access-1",
          refreshToken: "ur-refresh-1",
          expiresAt: now + 7200_000,
          scopes: ["im:message:readonly", "im:chat:readonly"],
        },
        { stateDir },
      );
      expect(afterInitialOAuth.appId).toBe("cli_bot");
      expect(afterInitialOAuth.followOpenIds).toEqual(["ou_peer"]);
      expect(afterInitialOAuth.oauth).toEqual({
        userAccessToken: "u-access-1",
        refreshToken: "ur-refresh-1",
        expiresAt: now + 7200_000,
        scopes: ["im:message:readonly", "im:chat:readonly"],
      });

      // Partial update rotates access token while preserving refreshToken & scopes
      const afterRefresh = updateFeishuOAuthTokens(
        {
          userAccessToken: "u-access-2",
          expiresAt: now + 14400_000,
        },
        { stateDir },
      );
      expect(afterRefresh.oauth).toEqual({
        userAccessToken: "u-access-2",
        refreshToken: "ur-refresh-1",
        expiresAt: now + 14400_000,
        scopes: ["im:message:readonly", "im:chat:readonly"],
      });
      expect(statSync(join(stateDir, "feishu.json")).mode & 0o777).toBe(0o600);

      // Clearing OAuth with null keeps Bot Plane intact
      const afterClear = updateFeishuOAuthTokens(null, { stateDir });
      expect(afterClear.oauth).toBeUndefined();
      expect(loadFeishuConfig({ stateDir })?.appId).toBe("cli_bot");
    });
  });

  describe("4. Adapter Daemon CLI & Unified Config Wiring (src/adapters/daemon.ts)", () => {
    test("parses CLI flags (--state-dir, --control-path, --feishu-config, --cwd)", () => {
      expect(
        parseDaemonCliArgs([
          "--state-dir",
          "/tmp/ov-state",
          "--control-path=/tmp/ov-state/orchestrator-answers.db",
          "--feishu-config",
          "/tmp/ov-state/feishu.json",
          "--cwd=/tmp/repo",
        ]),
      ).toEqual({
        stateDir: "/tmp/ov-state",
        controlPath: "/tmp/ov-state/orchestrator-answers.db",
        feishuConfigPath: "/tmp/ov-state/feishu.json",
        cwd: "/tmp/repo",
      });
    });

    test("resolves daemon auth and dynamic chat authorization from unified feishu.json without legacy env vars", () => {
      const stateDir = makeTempDir("daemon-unified-");
      saveFeishuConfig(
        {
          appId: "cli_v2_app",
          appSecret: "sec_v2_secret",
          ownerOpenId: "ou_owner_v2",
          ownerId: "operator",
          tenantKey: "tenant_v2",
          allowedOpenIds: ["ou_owner_v2", "ou_teammate"],
        },
        { stateDir },
      );

      const authSetup = resolveDaemonFeishuAuth({ stateDir });
      expect(authSetup.app).toEqual({ app_id: "cli_v2_app", app_secret: "sec_v2_secret" });
      expect(authSetup.instanceId).toBe("default");
      expect(authSetup.strictAuthFileMode).toBe(false);

      // Owner authorized in any dynamic topic/DM chat within matching tenant
      const ownerDecision = authorizeDaemonConversation(
        {
          appId: authSetup.app.app_id,
          entries: authSetup.entries,
          feishuConfig: authSetup.feishuConfig,
          strictAuthFileMode: authSetup.strictAuthFileMode,
        },
        { instanceId: "default", tenantId: "tenant_v2", userId: "ou_owner_v2" },
        { instanceId: "default", tenantId: "tenant_v2", chatId: "oc_dynamic_topic_123" },
      );
      expect(ownerDecision).toEqual({ ownerId: "operator", role: "owner", workId: null });

      // Allowed requester authorized with role: requester
      const requesterDecision = authorizeDaemonConversation(
        {
          appId: authSetup.app.app_id,
          entries: authSetup.entries,
          feishuConfig: authSetup.feishuConfig,
          strictAuthFileMode: authSetup.strictAuthFileMode,
        },
        { instanceId: "default", tenantId: "tenant_v2", userId: "ou_teammate" },
        { instanceId: "default", tenantId: "tenant_v2", chatId: "oc_dynamic_topic_123" },
      );
      expect(requesterDecision).toEqual({ ownerId: "operator", role: "requester", workId: null });

      // Wrong tenant or unknown user rejected
      expect(
        authorizeDaemonConversation(
          {
            appId: authSetup.app.app_id,
            entries: authSetup.entries,
            feishuConfig: authSetup.feishuConfig,
            strictAuthFileMode: authSetup.strictAuthFileMode,
          },
          { instanceId: "default", tenantId: "wrong_tenant", userId: "ou_owner_v2" },
          { instanceId: "default", tenantId: "wrong_tenant", chatId: "oc_dynamic_topic_123" },
        ),
      ).toBeNull();
    });

    test("preserves strict validation errors when explicit OVERLOAD_CHANNEL_AUTH_FILE or FEISHU_APP_FILE is malformed", () => {
      const stateDir = makeTempDir("daemon-strict-");
      const badAppFile = join(stateDir, "bad-app.json");
      writeFileSync(badAppFile, JSON.stringify({ app_id: "only_id" }));
      process.env.FEISHU_APP_FILE = badAppFile;

      expect(() => resolveDaemonFeishuAuth({ stateDir })).toThrow(
        "FEISHU_APP_FILE must contain app_id and app_secret",
      );

      delete process.env.FEISHU_APP_FILE;
      process.env.FEISHU_APP_ID = "cli_strict";
      process.env.FEISHU_APP_SECRET = "sec_strict";
      const dupAuthFile = join(stateDir, "dup-auth.json");
      const route = {
        appId: "cli_strict",
        instanceId: "inst-1",
        tenantId: "t-1",
        userId: "ou_1",
        ownerId: "operator",
        chatId: "oc_1",
      };
      writeFileSync(dupAuthFile, JSON.stringify([route, route]));
      process.env.OVERLOAD_CHANNEL_AUTH_FILE = dupAuthFile;

      expect(() => resolveDaemonFeishuAuth({ stateDir })).toThrow(
        "Authorization contains duplicate conversation routes",
      );
    });
  });

  describe("5. LaunchAgent Plist Template & scripts/install-launchd.sh Validation", () => {
    test("passes bash -n / sh -n syntax checks and template plist XML validation", () => {
      const scriptPath = join(REPO_ROOT, "scripts", "install-launchd.sh");
      const templatePath = join(REPO_ROOT, "launchd", "app.overload.feishu.plist");

      const bashCheck = spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" });
      expect(bashCheck.status).toBe(0);

      const shCheck = spawnSync("sh", ["-n", scriptPath], { encoding: "utf8" });
      expect(shCheck.status).toBe(0);

      const tpl = parsePlistXml(templatePath);
      expect(tpl.Label).toBe("app.overload.feishu");
      expect(tpl.RunAtLoad).toBe(true);
      expect(tpl.KeepAlive).toBe(true);
      expect(tpl.ProcessType).toBe("Background");
      expect(tpl.StandardOutPath).toBe("$HOME/.overload/logs/feishu.log");
      expect(tpl.StandardErrorPath).toBe("$HOME/.overload/logs/feishu.err");
      const args = tpl.ProgramArguments as string[];
      expect(args.join(" ")).toContain("src/adapters/daemon.ts");
      expect(args.join(" ")).toContain("--state-dir");
    });

    test("includes app.overload.feishu in install, uninstall, status check, and renders valid XML plists", () => {
      const scriptPath = join(REPO_ROOT, "scripts", "install-launchd.sh");
      const renderDir = makeTempDir("launchd-render-");
      const customStateDir = join(renderDir, "state&dir");

      // 1. Dry-run install includes app.overload.feishu
      const dryInstall = spawnSync(
        "sh",
        [scriptPath, "--install", "--dry-run", "--actor", "operator", "--project-dir", REPO_ROOT],
        { encoding: "utf8" },
      );
      expect(dryInstall.status).toBe(0);
      expect(dryInstall.stdout).toContain("install app.overload.feishu ");

      // 2. Dry-run uninstall includes app.overload.feishu
      const dryUninstall = spawnSync(
        "sh",
        [scriptPath, "--uninstall", "--dry-run", "--project-dir", REPO_ROOT],
        { encoding: "utf8" },
      );
      expect(dryUninstall.status).toBe(0);
      expect(dryUninstall.stdout).toContain("uninstall app.overload.feishu ");

      // 3. Status check includes app.overload.feishu
      const statusOut = spawnSync(
        "sh",
        [scriptPath, "--status", "--project-dir", REPO_ROOT],
        { encoding: "utf8" },
      );
      expect(statusOut.status).toBe(0);
      expect(statusOut.stdout).toContain("app.overload.feishu ");

      // 4. Render plists (including XML special character escaping in stateDir & actor) and validate with plistlib / plutil
      const renderRun = spawnSync(
        "sh",
        [
          scriptPath,
          "--actor",
          "operator<ops>",
          "--project-dir",
          REPO_ROOT,
          "--state-dir",
          customStateDir,
          "--render-dir",
          renderDir,
        ],
        { encoding: "utf8" },
      );
      expect(renderRun.status).toBe(0);

      const renderedFeishuPath = join(renderDir, "app.overload.feishu.plist");
      expect(existsSync(renderedFeishuPath)).toBe(true);

      const feishuPlist = parsePlistXml(renderedFeishuPath);
      expect(feishuPlist.Label).toBe("app.overload.feishu");
      expect(feishuPlist.RunAtLoad).toBe(true);
      expect(feishuPlist.KeepAlive).toBe(true);
      expect(feishuPlist.StandardOutPath).toBe(join(customStateDir, "logs", "feishu.log"));
      expect(feishuPlist.StandardErrorPath).toBe(join(customStateDir, "logs", "feishu.err"));

      const progArgs = feishuPlist.ProgramArguments as string[];
      expect(progArgs[1]).toBe(join(REPO_ROOT, "src", "adapters", "daemon.ts"));
      expect(progArgs[2]).toBe("--state-dir");
      expect(progArgs[3]).toBe(customStateDir);

      const envVars = feishuPlist.EnvironmentVariables as Record<string, string>;
      expect(envVars.OVERLOAD_ROOT).toBe(REPO_ROOT);
      expect(envVars.OVERLOAD_ACTOR).toBe("operator<ops>");
      expect(envVars.OVERLOAD_STATE_DIR).toBe(customStateDir);

      // Verify every rendered plist in renderDir is valid Apple PropertyList XML
      for (const file of readdirSync(renderDir).filter(f => f.endsWith(".plist"))) {
        const parsed = parsePlistXml(join(renderDir, file));
        expect(typeof parsed.Label).toBe("string");
      }
    });
  });
});
