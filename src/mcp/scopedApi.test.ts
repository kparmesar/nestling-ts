import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { Nestling } from "../client.js";
import { b64url } from "./crypto.js";
import { __resetJwksCacheForTests, sha256Hex } from "./scopedApi.js";
import worker from "./worker.js";

// ── An in-memory Supabase: PostgREST, Auth and JWKS ──

const SUPA = "https://supa.test";
const SERVICE_KEY = "service-role-key";
const ORIGIN = "https://mcp.example.com";
const env = { OAUTH_SECRET: "s".repeat(32), SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, SUPABASE_URL: SUPA };

type Row = Record<string, any>;
interface Logged { method: string; path: string; query: URLSearchParams; headers: Headers; body: any; }

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BABY_A = "a0a0a0a0-0000-4000-8000-00000000000a";
const BABY_A2 = "a2a2a2a2-0000-4000-8000-00000000000a";
const BABY_B = "b0b0b0b0-0000-4000-8000-00000000000b";

let db: Record<string, Row[]>;
let log: Logged[];
let fallbackUsers: Map<string, Row>;
let jwksDown: boolean;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

function reset() {
  db = {
    api_keys: [],
    memberships: [
      { user_id: USER_A, baby_id: BABY_A, role: "owner" },
      { user_id: USER_A, baby_id: BABY_A2, role: "member" },
      { user_id: USER_B, baby_id: BABY_B, role: "owner" },
    ],
    babies: [
      { id: BABY_A2, owner_id: USER_B, nickname: "Shared", birth_date: null, created_at: "2025-09-01T00:00:00Z" },
      { id: BABY_A, owner_id: USER_A, nickname: "Ada", birth_date: "2025-06-01", created_at: "2025-06-01T00:00:00Z" },
      { id: BABY_B, owner_id: USER_B, nickname: "Bea", birth_date: null, created_at: "2025-01-01T00:00:00Z" },
    ],
    entries: [],
  };
  log = [];
  fallbackUsers = new Map();
  jwksDown = false;
}

function filterFor(column: string, expr: string): (row: Row) => boolean {
  const dot = expr.indexOf(".");
  const op = expr.slice(0, dot);
  const value = expr.slice(dot + 1);
  switch (op) {
    case "eq": return (r) => String(r[column]) === value;
    case "neq": return (r) => String(r[column]) !== value;
    case "is": return (r) => (value === "null" ? r[column] == null : String(r[column]) === value);
    case "gte": return (r) => r[column] != null && r[column] >= value;
    case "lte": return (r) => r[column] != null && r[column] <= value;
    case "in": {
      const set = new Set(value.replace(/^\(|\)$/g, "").split(","));
      return (r) => set.has(String(r[column]));
    }
    default: throw new Error(`fake PostgREST: unsupported operator ${op}`);
  }
}

function project(row: Row, select: string | null): Row {
  if (!select || select === "*") return { ...row };
  return Object.fromEntries(select.split(",").map((c) => [c, row[c] ?? null]));
}

function sortRows(rows: Row[], order: string | null): Row[] {
  if (!order) return rows;
  const keys = order.split(",").map((part) => {
    const [col, dir] = part.split(".");
    return { col, desc: dir === "desc" };
  });
  return [...rows].sort((a, b) => {
    for (const { col, desc } of keys) {
      if (a[col] === b[col]) continue;
      if (a[col] == null) return 1; // nulls last
      if (b[col] == null) return -1;
      return (a[col] < b[col] ? -1 : 1) * (desc ? -1 : 1);
    }
    return 0;
  });
}

const RESERVED = new Set(["select", "order", "limit", "offset"]);

function postgrest(method: string, table: string, query: URLSearchParams, headers: Headers, body: any): Response {
  if (headers.get("apikey") !== SERVICE_KEY || headers.get("authorization") !== `Bearer ${SERVICE_KEY}`) {
    return Response.json({ message: "no service role" }, { status: 401 });
  }
  const rows = (db[table] ??= []);
  const filters = [...query.entries()].filter(([k]) => !RESERVED.has(k)).map(([k, v]) => filterFor(k, v));
  const matches = (r: Row) => filters.every((f) => f(r));
  const select = query.get("select");
  const wantsRows = headers.get("prefer")?.includes("return=representation");

  if (method === "GET") {
    let result = sortRows(rows.filter(matches), query.get("order"));
    const offset = Number(query.get("offset") ?? 0);
    result = result.slice(offset, query.has("limit") ? offset + Number(query.get("limit")) : undefined);
    return Response.json(result.map((r) => project(r, select)));
  }
  if (method === "POST") {
    const row: Row = { ...body };
    if (table === "api_keys") {
      Object.assign(row, { id: crypto.randomUUID(), created_at: new Date().toISOString(), last_used_at: null, revoked_at: null, expires_at: null, ...body });
      if (rows.some((r) => r.key_hash === row.key_hash)) return Response.json({ code: "23505" }, { status: 409 });
    }
    if (table === "entries" && rows.some((r) => r.id === row.id)) return Response.json({ code: "23505" }, { status: 409 });
    rows.push(row);
    return wantsRows ? Response.json([project(row, select)], { status: 201 }) : new Response(null, { status: 201 });
  }
  if (method === "PATCH") {
    const changed = rows.filter(matches);
    for (const r of changed) Object.assign(r, body);
    return wantsRows ? Response.json(changed.map((r) => project(r, select))) : new Response(null, { status: 204 });
  }
  return Response.json({ message: "unsupported" }, { status: 405 });
}

// Signing keys: the project's key (published in the JWKS) and an attacker's key
let projectKey: CryptoKey;
let attackerKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256", { extractable: true });
  projectKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: "project-key", alg: "ES256", use: "sig" };
  attackerKey = (await generateKeyPair("ES256")).privateKey;
});

async function fakeSupabase(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const req = input instanceof Request ? input : new Request(String(input), init);
  const url = new URL(req.url);
  if (url.origin !== SUPA) throw new Error(`unexpected fetch to ${url.origin}`);
  const text = req.method === "GET" ? "" : await req.text();
  const body = text ? JSON.parse(text) : undefined;
  log.push({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, body });

  if (url.pathname === "/auth/v1/.well-known/jwks.json") {
    if (jwksDown) throw new TypeError("fetch failed");
    return Response.json({ keys: [publicJwk] });
  }
  if (url.pathname === "/auth/v1/user") {
    const user = fallbackUsers.get(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
    return user ? Response.json(user) : Response.json({ msg: "invalid JWT" }, { status: 401 });
  }
  const admin = url.pathname.match(/^\/auth\/v1\/admin\/users\/(.+)$/);
  if (admin) return Response.json({ id: admin[1], email: `${admin[1].slice(0, 4)}@example.com` });
  const table = url.pathname.match(/^\/rest\/v1\/([a-z_]+)$/);
  if (table) return postgrest(req.method, table[1], url.searchParams, req.headers, body);
  return new Response("not found", { status: 404 });
}

beforeEach(() => {
  reset();
  __resetJwksCacheForTests();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fakeSupabase as typeof fetch);
});
afterEach(() => fetchSpy.mockRestore());

// ── Helpers ──

async function jwt(claims: Record<string, unknown> = {}, opts: { key?: CryptoKey; kid?: string; expiresIn?: number } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: "authenticated", is_anonymous: false, ...claims })
    .setProtectedHeader({ alg: "ES256", kid: opts.kid ?? "project-key" })
    .setSubject((claims.sub as string) ?? USER_A)
    .setIssuer(`${SUPA}/auth/v1`)
    .setAudience("authenticated")
    .setIssuedAt(now - 10)
    .setExpirationTime(now + (opts.expiresIn ?? 3600))
    .sign(opts.key ?? projectKey);
}

/** An HS256 token, which only Supabase Auth can check. */
function hsJwt(sub = USER_A, exp = Math.floor(Date.now() / 1000) + 3600): string {
  const enc = (o: object) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ sub, exp, aud: "authenticated" })}.c2lnbmF0dXJl`;
}

const call = (path: string, init: RequestInit = {}, e: Record<string, unknown> = env, ctx?: { waitUntil(p: Promise<unknown>): void }) =>
  worker.fetch(new Request(ORIGIN + path, init), e as typeof env, ctx);

const withBearer = (token: string, init: RequestInit = {}): RequestInit => ({
  ...init,
  headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers as Record<string, string>) },
});

async function createKey(user = USER_A, body: unknown = {}): Promise<{ id: string; key: string; key_prefix: string; label: string; scopes: string[] }> {
  const res = await call("/v1/keys", withBearer(await jwt({ sub: user }), { method: "POST", body: JSON.stringify(body) }));
  expect(res.status).toBe(201);
  return res.json() as never;
}

const restCalls = (table: string, method?: string) => log.filter((l) => l.path === `/rest/v1/${table}` && (!method || l.method === method));

function activeTimer(id: string, babyId = BABY_A, data: Row = {}, type = "sleep"): Row {
  return {
    id, baby_id: babyId, type, start_at: "2026-01-01T09:00:00.000Z", end_at: null, timestamp: "2026-01-01T09:00:00.000Z",
    updated_at: "2026-01-01T09:00:00.000Z", data: JSON.stringify({ id, babyId, isActive: true, start: "2026-01-01T09:00:00.000Z", ...data }),
  };
}

// ── Key management ──

describe("POST /v1/keys", () => {
  test("returns a new nst_live_ key once, and stores only its hash", async () => {
    const created = await createKey();
    expect(created.key).toMatch(/^nst_live_[0-9a-f]{48}$/);
    expect(created.key_prefix).toBe(created.key.slice(0, 16));
    expect(created.label).toBe("AI Access");
    expect(created.scopes).toEqual(["read", "create"]);
    const [row] = db.api_keys;
    expect(row.user_id).toBe(USER_A);
    expect(row.key_hash).toBe(await sha256Hex(created.key));
    expect(JSON.stringify(db)).not.toContain(created.key);
    expect(JSON.stringify(log.map((l) => l.body))).not.toContain(created.key);
  });

  test("every key is different", async () => {
    const keys = new Set<string>();
    for (let i = 0; i < 5; i += 1) keys.add((await createKey()).key);
    expect(keys.size).toBe(5);
  });

  test("cleans and limits the label", async () => {
    expect((await createKey(USER_A, { label: "  My\u0000 Claude\n\tkey  " })).label).toBe("My Claude key");
    expect((await createKey(USER_A, { label: "x".repeat(200) })).label).toHaveLength(80);
    expect((await createKey(USER_A, { label: " \u200b " })).label).toBe("AI Access");
    const res = await call("/v1/keys", withBearer(await jwt(), { method: "POST", body: JSON.stringify({ label: 5 }) }));
    expect(res.status).toBe(400);
  });

  test("revokeOthers revokes only this user's older keys, after the new key is saved", async () => {
    const old1 = await createKey();
    const old2 = await createKey();
    const other = await createKey(USER_B);
    log = [];
    const fresh = await createKey(USER_A, { revokeOthers: true });
    const byId = (id: string) => db.api_keys.find((k) => k.id === id)!;
    expect(byId(old1.id).revoked_at).not.toBeNull();
    expect(byId(old2.id).revoked_at).not.toBeNull();
    expect(byId(fresh.id).revoked_at).toBeNull();
    expect(byId(other.id).revoked_at).toBeNull();
    const writes = restCalls("api_keys").filter((l) => l.method !== "GET").map((l) => l.method);
    expect(writes).toEqual(["POST", "PATCH"]);
  });

  test("a body that is not JSON returns 400; an empty body is fine", async () => {
    const token = await jwt();
    expect((await call("/v1/keys", withBearer(token, { method: "POST", body: "{" }))).status).toBe(400);
    expect((await call("/v1/keys", withBearer(token, { method: "POST", body: "[]" }))).status).toBe(400);
    expect((await call("/v1/keys", withBearer(token, { method: "POST" }))).status).toBe(201);
  });

  test("limits how many keys one user can hold", async () => {
    for (let i = 0; i < 25; i += 1) await createKey();
    const res = await call("/v1/keys", withBearer(await jwt(), { method: "POST" }));
    expect(res.status).toBe(409);
    expect((await createKey(USER_A, { revokeOthers: true })).key).toStartWith("nst_live_");
  });
});

describe("GET /v1/keys", () => {
  test("lists this user's active keys without hashes", async () => {
    const a = await createKey(USER_A, { label: "Claude" });
    const revoked = await createKey();
    await createKey(USER_B);
    await call(`/v1/keys/${revoked.id}`, withBearer(await jwt(), { method: "DELETE" }));
    const res = await call("/v1/keys", withBearer(await jwt()));
    expect(res.status).toBe(200);
    const { keys } = (await res.json()) as { keys: Row[] };
    expect(keys.map((k) => k.id)).toEqual([a.id]);
    expect(Object.keys(keys[0]).sort()).toEqual(["created_at", "expires_at", "id", "key_prefix", "label", "last_used_at", "scopes"]);
    expect(JSON.stringify(keys)).not.toContain(db.api_keys[0].key_hash);
  });
});

describe("DELETE /v1/keys/:id", () => {
  test("revokes the user's own key once", async () => {
    const { id } = await createKey();
    const token = await jwt();
    const first = await call(`/v1/keys/${id}`, withBearer(token, { method: "DELETE" }));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ revoked: true });
    expect((await call(`/v1/keys/${id}`, withBearer(token, { method: "DELETE" }))).status).toBe(404);
  });

  test("cannot revoke another user's key, and rejects ids that are not UUIDs", async () => {
    const { id } = await createKey(USER_B);
    expect((await call(`/v1/keys/${id}`, withBearer(await jwt(), { method: "DELETE" }))).status).toBe(404);
    expect(db.api_keys[0].revoked_at).toBeNull();
    const before = log.length;
    expect((await call("/v1/keys/not-a-uuid", withBearer(await jwt(), { method: "DELETE" }))).status).toBe(404);
    expect(log.slice(before).some((l) => l.path === "/rest/v1/api_keys")).toBe(false);
    expect((await call("/v1/keys/%E0%A4%A", withBearer(await jwt(), { method: "DELETE" }))).status).toBe(404);
    expect((await call("/v1/active-timers/%E0%A4%A", withBearer("nst_live_" + "a".repeat(48), { method: "PATCH", body: "{}" }))).status).not.toBe(503);
  });
});

describe("session checks for /v1/keys", () => {
  const fallbackCalls = () => log.filter((l) => l.path === "/auth/v1/user").length;

  test("rejects a missing, malformed, expired, anonymous or forged session", async () => {
    const cases: [string, RequestInit][] = [
      ["missing", {}],
      ["malformed", withBearer("not.a.jwt")],
      ["garbage", withBearer("abc")],
      ["expired", withBearer(await jwt({}, { expiresIn: -60 }))],
      ["anonymous", withBearer(await jwt({ is_anonymous: true }))],
      ["forged", withBearer(await jwt({}, { key: attackerKey }))],
      ["no sub", withBearer(await jwt({ sub: "not-a-uuid" }))],
    ];
    for (const [name, init] of cases) {
      const res = await call("/v1/keys", init);
      expect({ name, status: res.status }).toEqual({ name, status: 401 });
    }
    // Expired, malformed and forged tokens are refused here, never sent on to Supabase
    expect(fallbackCalls()).toBe(0);
    expect(restCalls("api_keys").length).toBe(0);
  });

  test("an expired HS256 token is refused without asking Supabase", async () => {
    const res = await call("/v1/keys", withBearer(hsJwt(USER_A, Math.floor(Date.now() / 1000) - 5)));
    expect(res.status).toBe(401);
    expect(fallbackCalls()).toBe(0);
  });

  test("HS256 tokens, unknown key ids and a JWKS outage are checked with Supabase Auth", async () => {
    const hs = hsJwt();
    fallbackUsers.set(hs, { id: USER_A, is_anonymous: false });
    expect((await call("/v1/keys", withBearer(hs))).status).toBe(200);

    const unknownKid = await jwt({}, { kid: "rotated-key", key: attackerKey });
    expect((await call("/v1/keys", withBearer(unknownKid))).status).toBe(401); // Supabase does not know it
    fallbackUsers.set(unknownKid, { id: USER_A });
    expect((await call("/v1/keys", withBearer(unknownKid))).status).toBe(200);

    __resetJwksCacheForTests();
    jwksDown = true;
    const good = await jwt();
    fallbackUsers.set(good, { id: USER_A });
    expect((await call("/v1/keys", withBearer(good))).status).toBe(200);
    expect(fallbackCalls()).toBe(4);
  });

  test("an anonymous user from the fallback is refused", async () => {
    const hs = hsJwt();
    fallbackUsers.set(hs, { id: USER_A, is_anonymous: true });
    expect((await call("/v1/keys", withBearer(hs))).status).toBe(401);
  });

  test("session checks are rate limited per IP before Supabase Auth is asked", async () => {
    const headers = { "cf-connecting-ip": "203.0.113.9" };
    let last = 0;
    for (let i = 0; i < 121; i += 1) last = (await call("/v1/keys", withBearer(hsJwt(), { headers }))).status;
    expect(last).toBe(429);
    expect(fallbackCalls()).toBe(120);
  });

  test("a scoped key cannot manage keys", async () => {
    const { key } = await createKey();
    expect((await call("/v1/keys", withBearer(key, { method: "POST" }))).status).toBe(403);
    expect((await call("/v1/keys", withBearer(key))).status).toBe(403);
  });
});

// ── Data proxy ──

describe("scoped key checks", () => {
  test("unknown, malformed, revoked and expired keys get 401", async () => {
    const { id, key } = await createKey();
    const expired = await createKey();
    db.api_keys.find((k) => k.id === expired.id)!.expires_at = new Date(Date.now() - 1000).toISOString();
    expect((await call("/v1/babies", withBearer(key))).status).toBe(200);

    await call(`/v1/keys/${id}`, withBearer(await jwt(), { method: "DELETE" }));
    for (const token of [key, expired.key, "nst_live_" + "0".repeat(48)]) {
      const res = await call("/v1/babies", withBearer(token));
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: "Invalid or revoked API key" });
    }

    log = [];
    for (const token of ["nst_live_short", "nst_live_" + "Z".repeat(48), btoa("a@b.c\npw")]) {
      expect((await call("/v1/babies", withBearer(token))).status).toBe(401);
    }
    expect(log.length).toBe(0); // refused without a database call
  });

  test("last_used_at is updated at most every 5 minutes, after the response", async () => {
    const { key } = await createKey();
    const waits: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); } };
    await call("/v1/babies", withBearer(key), env, ctx);
    await Promise.all(waits);
    const firstUse = db.api_keys[0].last_used_at;
    expect(firstUse).not.toBeNull();
    await call("/v1/babies", withBearer(key), env, ctx);
    await Promise.all(waits);
    expect(restCalls("api_keys", "PATCH").length).toBe(1);
    db.api_keys[0].last_used_at = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    await call("/v1/babies", withBearer(key), env, ctx);
    await Promise.all(waits);
    expect(restCalls("api_keys", "PATCH").length).toBe(2);
  });

  test("the rate limiter applies to scoped keys", async () => {
    const { key } = await createKey();
    let last = 0;
    for (let i = 0; i < 121; i += 1) last = (await call("/v1/babies", withBearer(key))).status;
    expect(last).toBe(429);
  });

  test("without the service role key every /v1 route returns 503", async () => {
    const { SUPABASE_SERVICE_ROLE_KEY: _k, ...noKey } = env;
    for (const path of ["/v1/keys", "/v1/babies", "/v1/entries"]) {
      expect((await call(path, withBearer("nst_live_" + "a".repeat(48)), noKey)).status).toBe(503);
    }
  });

  test("a Supabase outage returns 503 without internal detail", async () => {
    const { key } = await createKey();
    fetchSpy.mockImplementation((async () => { throw new TypeError("connect ECONNREFUSED 10.0.0.1"); }) as never);
    const res = await call("/v1/babies", withBearer(key));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("ECONNREFUSED");
  });

  test("/v1 responses carry CORS and security headers, and never cache", async () => {
    const { key } = await createKey();
    for (const res of [await call("/v1/babies", withBearer(key)), await call("/v1/nope", withBearer(key)), await call("/v1/babies", { method: "OPTIONS" })]) {
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-methods")).toContain("PATCH");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect((await call("/v1/babies", withBearer(key))).headers.get("cache-control")).toBe("no-store");
  });

  test("there is no route to edit or delete data", async () => {
    const { key } = await createKey();
    const attempts: [string, string][] = [
      ["PUT", "/v1/entries"], ["PATCH", "/v1/entries"], ["DELETE", "/v1/entries"],
      ["POST", "/v1/babies"], ["DELETE", "/v1/babies"], ["PUT", "/v1/babies"],
      ["DELETE", `/v1/active-timers/${crypto.randomUUID()}`], ["PUT", `/v1/active-timers/${crypto.randomUUID()}`],
      ["DELETE", "/v1/me"], ["GET", "/v1/memberships"], ["DELETE", "/v1/users"],
    ];
    for (const [method, path] of attempts) {
      const status = (await call(path, withBearer(key, { method }))).status;
      expect({ method, path, status: [404, 405].includes(status) }).toEqual({ method, path, status: true });
    }
    expect(log.some((l) => l.method === "DELETE")).toBe(false);
  });
});

describe("GET /v1/me and /v1/babies", () => {
  test("/v1/me names the key's user", async () => {
    const { key } = await createKey();
    const res = await call("/v1/me", withBearer(key));
    expect(await res.json()).toEqual({ user: { id: USER_A, email: "aaaa@example.com" } });
  });

  test("lists only the babies the key's user belongs to, oldest first", async () => {
    const { key } = await createKey();
    const res = await call("/v1/babies", withBearer(key));
    const { babies } = (await res.json()) as { babies: Row[] };
    expect(babies.map((b) => b.nickname)).toEqual(["Ada", "Shared"]);
    expect(Object.keys(babies[0]).sort()).toEqual(["birth_date", "created_at", "id", "nickname", "owner_id"]);
  });

  test("a user with no memberships gets an empty list", async () => {
    db.memberships = [];
    const { key } = await createKey();
    expect(await (await call("/v1/babies", withBearer(key))).json()).toEqual({ babies: [] });
  });
});

describe("GET /v1/entries", () => {
  const entry = (i: number, babyId = BABY_A, type = "nappy"): Row => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, baby_id: babyId, type,
    data: JSON.stringify({ type: "Wet" }), start_at: null, end_at: null,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), updated_at: "2026-01-01T00:00:00.000Z",
  });

  test("returns the baby's entries in the Supabase row shape", async () => {
    db.entries = [entry(1), entry(2, BABY_A, "feed"), entry(3, BABY_B)];
    const { key } = await createKey();
    const res = await call(`/v1/entries?baby_id=${BABY_A}`, withBearer(key));
    expect(res.status).toBe(200);
    const { entries } = (await res.json()) as { entries: Row[] };
    expect(entries.map((e) => e.id)).toEqual([entry(1).id, entry(2).id]);
    expect(Object.keys(entries[0]).sort()).toEqual(["baby_id", "data", "end_at", "id", "start_at", "timestamp", "type", "updated_at"]);
  });

  test("a baby the user does not belong to gets 403", async () => {
    db.entries = [entry(3, BABY_B)];
    const { key } = await createKey();
    const res = await call(`/v1/entries?baby_id=${BABY_B}`, withBearer(key));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "not_a_member" });
    expect(restCalls("entries").length).toBe(0);
  });

  test("filters by type and time, orders, and pages", async () => {
    db.entries = Array.from({ length: 10 }, (_, i) => entry(i, BABY_A, i % 2 ? "feed" : "nappy"));
    const { key } = await createKey();
    const get = async (q: string) => ((await (await call(`/v1/entries?baby_id=${BABY_A}&${q}`, withBearer(key))).json()) as { entries: Row[] }).entries;
    expect((await get("type=feed")).length).toBe(5);
    const from = new Date(Date.UTC(2026, 0, 1, 0, 3)).toISOString();
    const to = new Date(Date.UTC(2026, 0, 1, 0, 6)).toISOString();
    expect((await get(`from=${from}&to=${to}`)).map((e) => e.timestamp)).toEqual([3, 4, 5, 6].map((m) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString()));
    expect((await get("order=timestamp.desc&limit=2")).map((e) => e.id)).toEqual([entry(9).id, entry(8).id]);
    expect((await get("limit=3&offset=3")).map((e) => e.id)).toEqual([entry(3).id, entry(4).id, entry(5).id]);
    const call0 = restCalls("entries", "GET")[0];
    expect(call0.query.get("order")).toBe("timestamp.asc.nullslast,id.asc");
  });

  test("rejects bad parameters", async () => {
    const { key } = await createKey();
    for (const q of [
      "", "baby_id=abc", `baby_id=${BABY_A}&type=poop`, `baby_id=${BABY_A}&order=data.desc`,
      `baby_id=${BABY_A}&order=timestamp.desc;drop`, `baby_id=${BABY_A}&limit=0`, `baby_id=${BABY_A}&limit=1001`,
      `baby_id=${BABY_A}&offset=-1`, `baby_id=${BABY_A}&from=yesterday`,
    ]) {
      expect({ q, status: (await call(`/v1/entries?${q}`, withBearer(key))).status }).toEqual({ q, status: 400 });
    }
  });
});

describe("POST /v1/entries", () => {
  const body = (extra: Row = {}) => ({ baby_id: BABY_A, type: "nappy", data: { type: "Wet" }, timestamp: "2026-01-01T10:00:00Z", ...extra });
  const post = (key: string, b: unknown) => call("/v1/entries", withBearer(key, { method: "POST", body: JSON.stringify(b) }));

  test("inserts a new entry and returns it", async () => {
    const { key } = await createKey();
    const id = crypto.randomUUID();
    const res = await post(key, body({ id }));
    expect(res.status).toBe(201);
    const { entry } = (await res.json()) as { entry: Row };
    expect(entry).toMatchObject({ id, baby_id: BABY_A, type: "nappy", timestamp: "2026-01-01T10:00:00.000Z" });
    expect(JSON.parse(db.entries[0].data)).toEqual({ type: "Wet" });
    expect(typeof db.entries[0].data).toBe("string"); // stored as the apps store it
    const insert = restCalls("entries", "POST")[0];
    expect(insert.headers.get("prefer") ?? "").not.toContain("merge-duplicates");
    expect(insert.query.has("on_conflict")).toBe(false);
  });

  test("makes an id when none is given, and accepts data as a JSON string", async () => {
    const { key } = await createKey();
    const res = await post(key, { baby_id: BABY_A, type: "diary", data: JSON.stringify({ text: "hi" }) });
    expect(res.status).toBe(201);
    expect(db.entries[0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(db.entries[0].timestamp).toBeString();
  });

  test("a baby the user does not belong to gets 403", async () => {
    const { key } = await createKey();
    expect((await post(key, body({ baby_id: BABY_B }))).status).toBe(403);
    expect(db.entries.length).toBe(0);
  });

  test("an existing id is a 409 and is never overwritten", async () => {
    const { key } = await createKey();
    const id = crypto.randomUUID();
    expect((await post(key, body({ id }))).status).toBe(201);
    const res = await post(key, body({ id, data: { type: "Dirty" } }));
    expect(res.status).toBe(409);
    expect(JSON.parse(db.entries[0].data).type).toBe("Wet");
    expect(db.entries.length).toBe(1);
  });

  test("rejects bad input", async () => {
    const { key } = await createKey();
    for (const bad of [
      body({ type: "account" }), body({ id: "123" }), body({ baby_id: "x" }), body({ data: [1] }), body({ data: "nope" }),
      body({ data: null }), body({ timestamp: "soon" }), body({ data: { babyId: BABY_B } }),
      body({ id: crypto.randomUUID(), data: { id: crypto.randomUUID() } }), [body()],
    ]) {
      expect((await post(key, bad)).status).toBe(400);
    }
    expect((await post(key, body({ data: { notes: "x".repeat(40_000) } }))).status).toBe(413);
    expect(db.entries.length).toBe(0);
  });

  test("only an open sleep or feed can be created as a running timer", async () => {
    const { key } = await createKey();
    const running = { data: { isActive: true } };
    expect((await post(key, body({ ...running, type: "nappy" }))).status).toBe(400);
    expect((await post(key, body({ ...running, type: "sleep", end_at: "2026-01-01T11:00:00Z" }))).status).toBe(400);
    expect((await post(key, body({ ...running, type: "sleep", start_at: "2026-01-01T10:00:00Z" }))).status).toBe(201);
    expect((await post(key, body({ ...running, type: "feed" }))).status).toBe(201);
  });

  test("a read-only key cannot add entries", async () => {
    const { id, key } = await createKey();
    db.api_keys.find((k) => k.id === id)!.scopes = ["read"];
    const res = await post(key, body());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "insufficient_scope" });
    expect((await call("/v1/babies", withBearer(key))).status).toBe(200);
  });
});

describe("PATCH /v1/active-timers/:id", () => {
  const patch = (key: string, id: string, b: unknown) => call(`/v1/active-timers/${id}`, withBearer(key, { method: "PATCH", body: JSON.stringify(b) }));

  test("updates a running timer", async () => {
    const id = crypto.randomUUID();
    db.entries = [activeTimer(id)];
    const { key } = await createKey();
    const data = { id, babyId: BABY_A, isActive: false, start: "2026-01-01T09:00:00.000Z", end: "2026-01-01T10:00:00.000Z" };
    const res = await patch(key, id, { data: JSON.stringify(data), end_at: "2026-01-01T10:00:00Z" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { entry: Row }).entry.end_at).toBe("2026-01-01T10:00:00.000Z");
    expect(JSON.parse(db.entries[0].data).isActive).toBe(false);
    expect(db.entries[0].updated_at).not.toBe("2026-01-01T09:00:00.000Z");
  });

  test("a saved (stopped) entry cannot be changed", async () => {
    const id = crypto.randomUUID();
    db.entries = [activeTimer(id, BABY_A, { isActive: false })];
    const before = JSON.stringify(db.entries);
    const { key } = await createKey();
    const res = await patch(key, id, { data: { isActive: true } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "entry_immutable" });
    expect(JSON.stringify(db.entries)).toBe(before);
  });

  test("only sleep and feed timers can change", async () => {
    const id = crypto.randomUUID();
    db.entries = [activeTimer(id, BABY_A, {}, "nappy")];
    const { key } = await createKey();
    expect((await patch(key, id, { data: { isActive: false } })).status).toBe(403);
  });

  test("another family's timer looks missing", async () => {
    const id = crypto.randomUUID();
    db.entries = [activeTimer(id, BABY_B)];
    const { key } = await createKey();
    expect((await patch(key, id, { data: { isActive: false } })).status).toBe(404);
    expect((await patch(key, crypto.randomUUID(), { data: {} })).status).toBe(404);
    expect(JSON.parse(db.entries[0].data).isActive).toBe(true);
  });

  test("cannot move a timer to another baby, retype it, or point its data elsewhere", async () => {
    const id = crypto.randomUUID();
    db.entries = [activeTimer(id)];
    const { key } = await createKey();
    expect((await patch(key, id, { baby_id: BABY_A2, data: {} })).status).toBe(400);
    expect((await patch(key, id, { type: "feed", data: {} })).status).toBe(400);
    expect((await patch(key, id, { data: { babyId: BABY_B } })).status).toBe(400);
    expect((await patch(key, id, { data: {}, timestamp: null })).status).toBe(400);
    expect(db.entries[0].baby_id).toBe(BABY_A);
  });

  test("a timer changed by someone else in between is a 409", async () => {
    const id = crypto.randomUUID();
    db.entries = [activeTimer(id)];
    const { key } = await createKey();
    // The app stops the timer between our read and our write
    const real = fetchSpy.getMockImplementation()!;
    fetchSpy.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.method === "PATCH" && req.url.includes("/rest/v1/entries")) db.entries[0].updated_at = "2026-01-01T09:30:00.000Z";
      return real(req);
    }) as never);
    expect((await patch(key, id, { data: { isActive: false } })).status).toBe(409);
  });
});

// ── OAuth and MCP with scoped keys ──

describe("OAuth and MCP with an nst_live_ key", () => {
  const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const VERIFIER = "v".repeat(43);
  let signIn: ReturnType<typeof spyOn<Nestling, "signIn">>;
  beforeEach(() => {
    signIn = spyOn(Nestling.prototype, "signIn").mockResolvedValue("legacy-user");
  });
  afterEach(() => signIn.mockRestore());

  async function authorize(token: string) {
    const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))));
    return call("/oauth/authorize", {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ token, redirect_uri: REDIRECT, code_challenge: challenge, client_id: "c1", state: "s" }),
    });
  }

  async function connect(token: string): Promise<{ access_token: string; refresh_token: string }> {
    const res = await authorize(token);
    expect(res.status).toBe(302);
    const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
    const tokenRes = await call("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: REDIRECT, client_id: "c1" }),
    });
    expect(tokenRes.status).toBe(200);
    return tokenRes.json() as never;
  }

  const refresh = (refresh_token: string) =>
    call("/oauth/token", { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token }) });

  const mcp = (bearer: string, name: string, args: Row = {}) =>
    call("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });

  test("sign-in, token, refresh and MCP tools all work, without Supabase Auth", async () => {
    const { key } = await createKey();
    const tokens = await connect(key);
    expect(tokens.access_token).toStartWith("nst1_");
    expect((await refresh(tokens.refresh_token)).status).toBe(200);

    const res = await mcp(tokens.access_token, "list_babies");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Ada");
    expect(text).toContain("Shared");
    expect(text).not.toContain("Bea");

    // The bare key works as a bearer too, like legacy tokens
    expect(await (await mcp(key, "get_user")).text()).toContain("aaaa@example.com");
    expect(signIn).not.toHaveBeenCalled();
    expect(log.some((l) => l.path.startsWith("/auth/v1/token"))).toBe(false);
  });

  test("MCP tools can add entries but only for the user's babies", async () => {
    const { key } = await createKey();
    const ok = await mcp(key, "create_nappy", { babyId: BABY_A, timestamp: "2026-01-01T10:00:00Z", type: "Wet" });
    expect(await ok.text()).not.toContain('"isError":true');
    expect(db.entries.length).toBe(1);
    const denied = await (await mcp(key, "create_nappy", { babyId: BABY_B, timestamp: "2026-01-01T10:00:00Z", type: "Wet" })).text();
    expect(denied).toContain("BabyNotFoundError");
    expect(db.entries.length).toBe(1);
  });

  test("a revoked key stops refresh and MCP at once", async () => {
    const { id, key } = await createKey();
    const tokens = await connect(key);
    await call(`/v1/keys/${id}`, withBearer(await jwt(), { method: "DELETE" }));
    const refreshed = await refresh(tokens.refresh_token);
    expect(refreshed.status).toBe(400);
    expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });
    const res = await mcp(tokens.access_token, "list_babies");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  test("a wrong key shows the form again, without trying a password sign-in", async () => {
    const res = await authorize("nst_live_" + "f".repeat(48));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("That key didn&#39;t work");
    expect(signIn).not.toHaveBeenCalled();
  });

  test("an outage asks the app to retry instead of dropping the connection", async () => {
    const { key } = await createKey();
    const tokens = await connect(key);
    fetchSpy.mockImplementation((async () => { throw new TypeError("offline"); }) as never);
    const res = await refresh(tokens.refresh_token);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect((await mcp(tokens.access_token, "list_babies")).status).toBe(503);
  });

  test("legacy base64 tokens keep the password sign-in and never touch api_keys", async () => {
    const legacy = btoa(`legacy-${crypto.randomUUID()}@example.com\npassword`);
    const tokens = await connect(legacy);
    expect(signIn).toHaveBeenCalled();
    signIn.mockClear();
    expect((await refresh(tokens.refresh_token)).status).toBe(200);
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(restCalls("api_keys").length).toBe(0);
  });
});
