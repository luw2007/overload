import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { PersonalMemoryStore } from "../src/personal-agent/memory";
import { issueExchangeTicket } from "../src/web/auth-tickets";
import { authorizeTakeoverUpgradeRequest, createOverloadV2WebHandler, startWebServer, WEB_OPERATOR_COOKIE } from "../src/web/server";
import { TakeoverProxyPool } from "../src/web/takeover-proxy";
import {
  renderGovernanceView,
  sanitizeTakeoverUrl,
} from "../src/web/static/v2/views/governance.js";

const ORIGIN = "http://127.0.0.1:4173";
const OPERATOR_TOKEN = "op_tok_w3b_wiring_secret_12345678";
const HMAC_SECRET = "w3b_ticket_hmac_secret_2026";

function extractCookiePair(setCookie: string | null): string {
  expect(setCookie).not.toBeNull();
  return setCookie!.split(";")[0]!.trim();
}

describe("Wave 3B Thin Wiring: createOverloadV2WebHandler E2E Pipeline", () => {
  test("1. INV-08: GET / serves Overload 2.0 4-tab index.html with 200 and ZERO Set-Cookie", async () => {
    const db = new Database(":memory:");
    const handle = createOverloadV2WebHandler({ db, operatorToken: OPERATOR_TOKEN });

    const res = await handle(new Request(`${ORIGIN}/`, { method: "GET" }));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");

    const html = await res.text();
    expect(html).toContain('/v2/boot.js');
    expect(html).toContain('data-tabs="focus,topics,memory,governance,plugins"');
  });

  test("2. INV-08: GET /auth/exchange redeems single-use ticket -> 302 + HttpOnly cookie, replay -> 401 without Set-Cookie", async () => {
    const db = new Database(":memory:");
    let now = 1_764_662_400_000;
    const handle = createOverloadV2WebHandler({
      db,
      operatorToken: OPERATOR_TOKEN,
      hmacSecret: HMAC_SECRET,
      nowMs: () => now,
    });

    const issued = issueExchangeTicket(db, {
      targetPath: "/topics",
      focusRef: "topic:release-v2",
      nowMs: now,
      hmacSecret: HMAC_SECRET,
    });

    now += 1_000;
    const first = await handle(new Request(`${ORIGIN}${issued.exchangePath}`, { method: "GET" }));
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/topics?focus=topic%3Arelease-v2");
    const cookieHeader = first.headers.get("set-cookie");
    expect(cookieHeader).toContain(`${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}`);
    expect(cookieHeader).toContain("HttpOnly");
    expect(cookieHeader).toContain("SameSite=Lax");

    now += 1_000;
    const replay = await handle(new Request(`${ORIGIN}${issued.exchangePath}`, { method: "GET" }));
    expect(replay.status).toBe(401);
    expect(replay.headers.get("set-cookie")).toBeNull();
    expect(((await replay.json()) as { reason: string }).reason).toBe("already_consumed");
  });

  test("3. Dead route tombstone: GET & POST /api/proactive/context return 410 Gone", async () => {
    const db = new Database(":memory:");
    const handle = createOverloadV2WebHandler({ db, operatorToken: OPERATOR_TOKEN });

    for (const method of ["GET", "POST"] as const) {
      const res = await handle(new Request(`${ORIGIN}/api/proactive/context`, { method }));
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({
        error: "route_removed",
        replacement: "/api/v2/events/stream",
      });
    }
  });

  test("4. /api/v2/memory/patch, /api/v2/selection/chips, and /api/v2/takeover/sessions block unauthenticated (401) and succeed with exchanged session", async () => {
    const db = new Database(":memory:");
    const memoryStore = new PersonalMemoryStore(db);
    memoryStore.create("profile", "owner", {
      title: "Owner Profile",
      text: "# Owner Profile\n\n## Rules\n- Keep briefs crisp\n",
      summary: "seed",
    });

    const upstreamForwarded: Array<{ url: string; auth: string | null }> = [];
    const takeoverPool = new TakeoverProxyPool({
      port: 4173,
      fetcher: async (url, init) => {
        const headers = new Headers(init.headers);
        upstreamForwarded.push({ url, auth: headers.get("authorization") });
        return new Response("novnc-ok", { status: 200 });
      },
    });

    const handle = createOverloadV2WebHandler({
      db,
      operatorToken: OPERATOR_TOKEN,
      takeoverPool,
    });

    // Unauthenticated requests MUST fail with 401
    expect(
      (
        await handle(
          new Request(`${ORIGIN}/api/v2/memory/patch`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              docKey: "profile/owner",
              expectedRevision: 1,
              operation: { op: "append_bullet", heading: "Rules", bullet: "Blocked" },
            }),
          }),
        )
      ).status,
    ).toBe(401);

    expect(
      (await handle(new Request(`${ORIGIN}/api/v2/selection/chips`, { method: "GET" }))).status,
    ).toBe(401);

    expect(
      (await handle(new Request(`${ORIGIN}/api/v2/takeover/sessions`, { method: "GET" }))).status,
    ).toBe(401);

    // Exchange one-time ticket for real session cookie
    const ticket = issueExchangeTicket(db, { targetPath: "/" });
    const exchange = await handle(new Request(`${ORIGIN}${ticket.exchangePath}`));
    const cookie = extractCookiePair(exchange.headers.get("set-cookie"));

    // Memory CAS patch -> 200 OK
    const patchRes = await handle(
      new Request(`${ORIGIN}/api/v2/memory/patch`, {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          docKey: "profile/owner",
          expectedRevision: 1,
          operation: { op: "append_bullet", heading: "Rules", bullet: "Wired via W3B" },
        }),
      }),
    );
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { revision: number }).revision).toBe(2);

    // Selection chip create & list -> 201 + 200
    const chipPost = await handle(
      new Request(`${ORIGIN}/api/v2/selection/chips`, {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({ panel: "topics", text: "Key decision note", label: "Decision" }),
      }),
    );
    expect(chipPost.status).toBe(201);

    const chipList = await handle(
      new Request(`${ORIGIN}/api/v2/selection/chips`, {
        method: "GET",
        headers: { Cookie: cookie },
      }),
    );
    expect(chipList.status).toBe(200);
    expect(((await chipList.json()) as { count: number }).count).toBe(1);

    // Takeover session create, list, proxy forward, and revoke
    const tkCreate = await handle(
      new Request(`${ORIGIN}/api/v2/takeover/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", Cookie: cookie, Origin: ORIGIN },
        body: JSON.stringify({
          topicId: "topic-w3b",
          upstreamUrl: "http://127.0.0.1:6080/vnc",
          upstreamSecret: "secret-vnc-token",
        }),
      }),
    );
    expect(tkCreate.status).toBe(201);
    const createdSession = (await tkCreate.json()) as {
      sessionHandle: string;
      entryUrl: string;
    };
    expect(createdSession.entryUrl).toContain(`/takeover/${createdSession.sessionHandle}`);

    const tkList = await handle(
      new Request(`${ORIGIN}/api/v2/takeover/sessions`, {
        method: "GET",
        headers: { Cookie: cookie },
      }),
    );
    expect(tkList.status).toBe(200);
    expect(((await tkList.json()) as { count: number }).count).toBe(1);

    const unauthProxyRes = await handle(
      new Request(`${ORIGIN}/takeover/${createdSession.sessionHandle}/index.html`, {
        method: "GET",
      }),
    );
    expect(unauthProxyRes.status).toBe(401);

    const proxyRes = await handle(
      new Request(`${ORIGIN}/takeover/${createdSession.sessionHandle}/index.html`, {
        method: "GET",
        headers: { Cookie: cookie },
      }),
    );
    expect(proxyRes.status).toBe(200);
    expect(upstreamForwarded[0]?.auth).toBe("Bearer secret-vnc-token");

    const tkRevoke = await handle(
      new Request(`${ORIGIN}/api/v2/takeover/sessions/${createdSession.sessionHandle}`, {
        method: "DELETE",
        headers: { Cookie: cookie, Origin: ORIGIN },
      }),
    );
    expect(tkRevoke.status).toBe(200);
    expect(((await tkRevoke.json()) as { revoked: boolean }).revoked).toBe(true);
  });

  test("5. Static /v2/shell.js & /v2/boot.js serve JS modules and block path traversal (/v2/../../etc/passwd)", async () => {
    const db = new Database(":memory:");
    const handle = createOverloadV2WebHandler({ db, operatorToken: OPERATOR_TOKEN });

    const shellRes = await handle(new Request(`${ORIGIN}/v2/shell.js`, { method: "GET" }));
    expect(shellRes.status).toBe(200);
    expect(shellRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(await shellRes.text()).toContain("WORKBENCH_TABS");

    const bootRes = await handle(new Request(`${ORIGIN}/v2/boot.js`, { method: "GET" }));
    expect(bootRes.status).toBe(200);
    expect(bootRes.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(await bootRes.text()).toContain("bootWorkbench");

    // Raw traversal (normalized by Fetch Request to /etc/passwd -> 404 or 400) & percent-encoded traversal (400) MUST be blocked
    const rawTraversal = await handle(
      new Request(`${ORIGIN}/v2/../../etc/passwd`, { method: "GET" }),
    );
    expect([400, 404]).toContain(rawTraversal.status);
    expect(await rawTraversal.text()).not.toContain("root:");

    const encodedTraversal = await handle(
      new Request(`${ORIGIN}/v2/..%2f..%2fetc/passwd`, { method: "GET" }),
    );
    expect(encodedTraversal.status).toBe(400);
    expect(await encodedTraversal.json()).toEqual({ error: "invalid_path" });
  });

  test("6. Governance alignment: rejects protocol-relative // URLs and supports backend sessionHandle + entryUrl", () => {
    expect(sanitizeTakeoverUrl("//evil.example/vnc")).toBeNull();
    expect(sanitizeTakeoverUrl("http://127.0.0.1:4173/takeover/abc123")).toBe(
      "http://127.0.0.1:4173/takeover/abc123",
    );

    const html = renderGovernanceView({
      takeoverSessions: [
        {
          sessionHandle: "handle_xyz_01",
          topicId: "topic-1",
          entryUrl: "http://127.0.0.1:4173/takeover/handle_xyz_01",
          status: "active",
        },
      ],
    });
    expect(html).toContain('data-session-id="handle_xyz_01"');
    expect(html).toContain('href="http://127.0.0.1:4173/takeover/handle_xyz_01"');
  });
});


describe("P0-3: /takeover/:handle WebSocket upgrade operator authentication", () => {
  test("rejects unauthenticated or replayed WS upgrades with 401 and accepts valid session cookie or single-use ticket", async () => {
    const db = new Database(":memory:");
    let now = 1_764_662_500_000;
    const authOptions = {
      operatorToken: OPERATOR_TOKEN,
      actor: "owner",
      cookieName: WEB_OPERATOR_COOKIE,
      strictOriginForCookie: true,
    };

    // 1) Unauthenticated upgrade -> 401
    const unauth = authorizeTakeoverUpgradeRequest(
      new Request(`${ORIGIN}/takeover/deadbeef/websockify`, { headers: { upgrade: "websocket" } }),
      db,
      authOptions,
      { hmacSecret: HMAC_SECRET, nowMs: now },
    );
    expect(unauth.ok).toBe(false);
    if (!unauth.ok) expect(unauth.response.status).toBe(401);

    // 2) Valid operator cookie -> allowed
    const byCookie = authorizeTakeoverUpgradeRequest(
      new Request(`${ORIGIN}/takeover/deadbeef/websockify?resize=scale`, {
        headers: { upgrade: "websocket", origin: ORIGIN, cookie: `${WEB_OPERATOR_COOKIE}=${OPERATOR_TOKEN}` },
      }),
      db,
      authOptions,
      { hmacSecret: HMAC_SECRET, nowMs: now },
    );
    expect(byCookie.ok).toBe(true);
    if (byCookie.ok) {
      expect(byCookie.method).toBe("session");
      expect(byCookie.sanitizedSearch).toBe("?resize=scale");
    }

    // 3) Single-use exchange ticket -> allowed once with ticket stripped, replay -> 401
    const issued = issueExchangeTicket(db, {
      targetPath: "/takeover/deadbeef",
      focusRef: "takeover:deadbeef",
      nowMs: now,
      hmacSecret: HMAC_SECRET,
    });
    const ticketUrl = `${ORIGIN}/takeover/deadbeef/websockify?ticket=${encodeURIComponent(issued.ticket)}&resize=remote`;
    const byTicket = authorizeTakeoverUpgradeRequest(
      new Request(ticketUrl, { headers: { upgrade: "websocket" } }),
      db,
      authOptions,
      { hmacSecret: HMAC_SECRET, nowMs: now + 1000 },
    );
    expect(byTicket.ok).toBe(true);
    if (byTicket.ok) {
      expect(byTicket.method).toBe("ticket");
      expect(byTicket.sanitizedSearch).toBe("?resize=remote");
    }

    const replayTicket = authorizeTakeoverUpgradeRequest(
      new Request(ticketUrl, { headers: { upgrade: "websocket" } }),
      db,
      authOptions,
      { hmacSecret: HMAC_SECRET, nowMs: now + 2000 },
    );
    expect(replayTicket.ok).toBe(false);
    if (!replayTicket.ok) expect(replayTicket.response.status).toBe(401);

    // 4) Live startWebServer rejects unauthenticated WebSocket upgrade with 401 before calling srv.upgrade
    const pool = new TakeoverProxyPool();
    const session = pool.createSession({
      topicId: "topic-ws-auth",
      upstreamUrl: "http://127.0.0.1:5901",
      upstreamSecret: "vnc-secret-ws",
    });
    const srv = startWebServer({
      db,
      port: 0,
      operatorToken: OPERATOR_TOKEN,
      hmacSecret: HMAC_SECRET,
      takeoverPool: pool,
    });
    try {
      const http = await import("node:http");
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: "127.0.0.1",
          port: srv.port,
          path: `/takeover/${session.sessionHandle}/websockify`,
          method: "GET",
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version": "13",
          },
        });
        req.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("upgrade", (_res, socket) => {
          socket.destroy();
          resolve(101);
        });
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(401);
    } finally {
      srv.stop(true);
      db.close();
    }
  });
});
