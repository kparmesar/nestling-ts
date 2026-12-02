/**
 * Scoped API keys (`nst_live_…`) and the read/create data proxy behind them.
 *
 * Key management (`/v1/keys`) is authenticated with the user's own Supabase session JWT.
 * Data routes (`/v1/babies`, `/v1/entries`, `/v1/active-timers/:id`, `/v1/me`) are
 * authenticated with a scoped key. Keys are stored only as SHA-256 hashes, and every data
 * route checks baby membership itself, because the service role bypasses row level security.
 *
 * Scoped keys can read and add entries. They can never edit history, delete anything,
 * or touch babies, memberships, or the account. The one exception is a timer that is
 * still running (Alexa), which may be updated until it is stopped.
 */
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, errors as joseErrors, jwtVerify, type JWTPayload } from "jose";

export const SCOPED_KEY_PREFIX = "nst_live_";
const SCOPED_KEY_PATTERN = /^nst_live_[0-9a-f]{48}$/;
const DEFAULT_SUPABASE_URL = "https://qfpmkjoyxoizztghpalf.supabase.co";
/** Public publishable key, used only for the `/auth/v1/user` fallback. */
const SUPABASE_ANON_KEY = "sb_publishable_ff_weK7w5-LCnovg6snqXQ_lG3Je_28";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRY_TYPES = new Set(["sleep", "feed", "nappy", "diary"]);
const TIMER_TYPES = new Set(["sleep", "feed"]);
const ORDERS = new Set([
  "timestamp.asc", "timestamp.desc", "start_at.asc", "start_at.desc", "updated_at.asc", "updated_at.desc",
]);
const ENTRY_COLUMNS = "id,baby_id,type,data,start_at,end_at,timestamp,updated_at";
const KEY_COLUMNS = "id,label,key_prefix,scopes,created_at,last_used_at,expires_at";
const DEFAULT_LABEL = "AI Access";
const MAX_LABEL = 80;
const MAX_ACTIVE_KEYS = 25;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_DATA_BYTES = 32 * 1024;
const MAX_OFFSET = 1_000_000;
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 10_000;

export interface ScopedEnv {
  /** Service role (or `sb_secret_…`) key. Without it every /v1 route returns 503. */
  SUPABASE_SERVICE_ROLE_KEY?: string;
  SUPABASE_URL?: string;
}

interface Context { waitUntil(promise: Promise<unknown>): void; }

/** A scoped key that passed verification. Never holds the key or its hash. */
export interface VerifiedKey {
  id: string;
  userId: string;
  scopes: string[];
}

export interface ScopedDeps {
  ctx?: Context;
  /** Caller's IP, for limits that apply before a credential is known to be good. */
  clientIp?: string;
  /** The Worker's per-credential rate limiter. */
  isRateLimited: (bucket: string) => boolean;
  /**
   * A key already verified for this request (the hosted MCP server's in-process calls).
   * Used only when the request's bearer is the same key, and skips the rate limiter.
   */
  preverified?: { key: string; record: VerifiedKey };
}

// ── Small helpers ──

/** Thrown inside handlers; becomes a JSON error response. */
class ApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly code: string, public readonly headers: Record<string, string> = {}) {
    super(message);
  }
}

/** Supabase could not be reached or failed; the caller should retry. */
export class UpstreamError extends Error {}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

function supabaseUrl(env: ScopedEnv): string {
  return (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function isScopedKey(token: string): boolean {
  return token.startsWith(SCOPED_KEY_PREFIX);
}

/** A new random key: `nst_live_` + 24 random bytes in hex. */
export function generateScopedKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return SCOPED_KEY_PREFIX + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function bearer(req: Request): string | null {
  const match = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)\s*$/i);
  return match?.[1] ?? null;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** A PostgREST filter value. Only UUIDs and ISO times reach here, but quote anyway. */
function pgValue(value: string): string {
  return encodeURIComponent(value);
}

function isoOrNull(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 64) throw new ApiError(400, `${field} must be an ISO 8601 date-time`, "invalid_request");
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw new ApiError(400, `${field} must be an ISO 8601 date-time`, "invalid_request");
  return new Date(time).toISOString();
}

async function readJsonBody(req: Request, required: boolean): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new ApiError(413, "Request body is too large", "too_large");
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) throw new ApiError(413, "Request body is too large", "too_large");
  if (!text.trim()) {
    if (required) throw new ApiError(400, "Body must be a JSON object", "invalid_request");
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "Body must be a JSON object", "invalid_request");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ApiError(400, "Body must be a JSON object", "invalid_request");
  return parsed as Record<string, unknown>;
}

/** Entry data as a JSON object string, the form the apps store. */
function entryDataString(value: unknown): { text: string; object: Record<string, unknown> } {
  let object: unknown = value;
  if (typeof value === "string") {
    try {
      object = JSON.parse(value);
    } catch {
      throw new ApiError(400, "data must be a JSON object", "invalid_request");
    }
  }
  if (!object || typeof object !== "object" || Array.isArray(object)) throw new ApiError(400, "data must be a JSON object", "invalid_request");
  const text = JSON.stringify(object);
  if (new TextEncoder().encode(text).byteLength > MAX_DATA_BYTES) throw new ApiError(413, "data is too large", "too_large");
  return { text, object: object as Record<string, unknown> };
}

function parseStoredData(data: unknown): Record<string, unknown> {
  let value = data;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** `data.id` / `data.babyId`, when given, must name the row they are stored in. */
function checkDataIds(data: Record<string, unknown>, allowedIds: unknown[], allowedBabyIds: unknown[]): void {
  const same = (value: unknown, allowed: unknown[]) =>
    allowed.some((a) => typeof a === "string" && typeof value === "string" && a.toLowerCase() === value.toLowerCase());
  if (data.id !== undefined && !same(data.id, allowedIds)) throw new ApiError(400, "data.id must match the entry id", "invalid_request");
  if (data.babyId !== undefined && !same(data.babyId, allowedBabyIds)) throw new ApiError(400, "data.babyId must match baby_id", "invalid_request");
}

function sanitizeLabel(value: unknown): string {
  if (value === undefined || value === null) return DEFAULT_LABEL;
  if (typeof value !== "string") throw new ApiError(400, "label must be a string", "invalid_request");
  // Drop control characters, collapse whitespace, and cut to the column's limit
  const cleaned = [...value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim()]
    .slice(0, MAX_LABEL)
    .join("")
    .trim();
  return cleaned || DEFAULT_LABEL;
}

// ── Supabase access (service role) ──

async function upstream(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
  } catch {
    throw new UpstreamError("Supabase could not be reached");
  }
}

/** PostgREST call with the service role. Returns the parsed body; throws on failure. */
async function rest<T = unknown>(
  env: ScopedEnv,
  method: string,
  path: string,
  { body, prefer, conflictOk = false }: { body?: unknown; prefer?: string; conflictOk?: boolean } = {},
): Promise<{ status: number; data: T }> {
  const key = env.SUPABASE_SERVICE_ROLE_KEY!;
  const headers: Record<string, string> = { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;
  const res = await upstream(`${supabaseUrl(env)}/rest/v1/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (conflictOk && res.status === 409) return { status: 409, data: null as T };
  if (!res.ok) {
    console.error(`Supabase ${method} ${path.split("?")[0]} failed: ${res.status}`);
    throw new UpstreamError(`Supabase returned ${res.status}`);
  }
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
}

function requireConfigured(env: ScopedEnv): void {
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new ApiError(503, "Scoped API keys are not available right now", "not_configured", { "Retry-After": "60" });
  }
}

// ── Scoped key verification ──

interface KeyRow { id: string; user_id: string; scopes: string[] | null; expires_at: string | null; last_used_at: string | null; }

/**
 * Look up a scoped key by its hash. Null when it is unknown, malformed, revoked or expired.
 * Throws UpstreamError when Supabase cannot answer, so callers can tell "no" from "not now".
 */
export async function verifyScopedKey(key: string, env: ScopedEnv, ctx?: Context): Promise<VerifiedKey | null> {
  if (!SCOPED_KEY_PATTERN.test(key)) return null;
  if (!env.SUPABASE_SERVICE_ROLE_KEY) throw new UpstreamError("SUPABASE_SERVICE_ROLE_KEY is not set");
  const hash = await sha256Hex(key);
  const { data } = await rest<KeyRow[]>(
    env,
    "GET",
    `api_keys?select=id,user_id,scopes,expires_at,last_used_at&key_hash=eq.${hash}&revoked_at=is.null&limit=1`,
  );
  const row = data?.[0];
  if (!row) return null;
  const now = Date.now();
  if (row.expires_at && !(Date.parse(row.expires_at) > now)) return null;

  const lastUsed = row.last_used_at ? Date.parse(row.last_used_at) : NaN;
  if (!(now - lastUsed < LAST_USED_THROTTLE_MS)) {
    const touch = rest(env, "PATCH", `api_keys?id=eq.${pgValue(row.id)}`, {
      body: { last_used_at: new Date(now).toISOString() },
      prefer: "return=minimal",
    }).catch(() => {}); // only a hint; never fail the request over it
    if (ctx) ctx.waitUntil(touch);
  }
  return { id: row.id, userId: row.user_id, scopes: Array.isArray(row.scopes) ? row.scopes : [] };
}

// ── User session (JWT) verification ──

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwksFor(env: ScopedEnv) {
  const url = `${supabaseUrl(env)}/auth/v1/.well-known/jwks.json`;
  let jwks = jwksCache.get(url);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(url), { timeoutDuration: 5000, cooldownDuration: 30_000 });
    jwksCache.set(url, jwks);
  }
  return jwks;
}

/** Tests only: forget fetched signing keys. */
export function __resetJwksCacheForTests(): void {
  jwksCache.clear();
}

class NeedsFallback extends Error {}

function unauthorized(message = "Sign in again"): ApiError {
  return new ApiError(401, message, "invalid_token", { "WWW-Authenticate": 'Bearer error="invalid_token"' });
}

/** The signed-in, non-anonymous user behind a Supabase session JWT. */
async function verifyUserJwt(token: string, env: ScopedEnv): Promise<string> {
  let claims: JWTPayload;
  let alg: string | undefined;
  try {
    alg = decodeProtectedHeader(token).alg;
    claims = decodeJwt(token);
  } catch {
    throw unauthorized(); // malformed: never sent on to Supabase
  }
  // Expired tokens fail here, before any network call or fallback
  if (typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now()) throw unauthorized();

  let verified: JWTPayload | null = null;
  try {
    if (!alg || alg.startsWith("HS")) throw new NeedsFallback(); // shared-secret tokens: only Supabase can check them
    ({ payload: verified } = await jwtVerify(token, jwksFor(env), {
      issuer: `${supabaseUrl(env)}/auth/v1`,
      audience: "authenticated",
      algorithms: ["ES256", "RS256", "EdDSA"],
    }));
  } catch (e) {
    const fallback =
      e instanceof NeedsFallback ||
      e instanceof joseErrors.JWKSNoMatchingKey ||
      e instanceof joseErrors.JWKSTimeout ||
      e instanceof joseErrors.JWKSInvalid ||
      // A JWKS fetch that failed outright (network error or a non-200 answer)
      !(e instanceof joseErrors.JOSEError) ||
      (e instanceof joseErrors.JOSEError && e.code === "ERR_JOSE_GENERIC");
    if (!fallback) throw unauthorized();
  }

  if (!verified) verified = await userFromSupabase(token, env);
  const sub = verified.sub;
  if (!isUuid(sub) || verified.is_anonymous === true) throw unauthorized("Sign in with your Nestling account");
  return sub.toLowerCase();
}

/** Ask Supabase Auth about a token it signed with a key we cannot check here. */
async function userFromSupabase(token: string, env: ScopedEnv): Promise<JWTPayload> {
  const res = await upstream(`${supabaseUrl(env)}/auth/v1/user`, {
    headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
  });
  if (res.status === 401 || res.status === 403) throw unauthorized();
  if (!res.ok) throw new UpstreamError(`Supabase Auth returned ${res.status}`);
  const user = (await res.json()) as { id?: unknown; is_anonymous?: unknown };
  return { sub: typeof user.id === "string" ? user.id : undefined, is_anonymous: user.is_anonymous === true };
}

// ── Membership ──

async function memberBabyIds(env: ScopedEnv, userId: string): Promise<string[]> {
  const { data } = await rest<{ baby_id: string }[]>(env, "GET", `memberships?select=baby_id&user_id=eq.${pgValue(userId)}`);
  return [...new Set((data ?? []).map((m) => m.baby_id))];
}

async function isMember(env: ScopedEnv, userId: string, babyId: string): Promise<boolean> {
  const { data } = await rest<unknown[]>(
    env,
    "GET",
    `memberships?select=baby_id&user_id=eq.${pgValue(userId)}&baby_id=eq.${pgValue(babyId)}&limit=1`,
  );
  return (data?.length ?? 0) > 0;
}

function notMember(): ApiError {
  return new ApiError(403, "This key cannot access that baby", "not_a_member");
}

function requireScope(key: VerifiedKey, scope: "read" | "create"): void {
  if (!key.scopes.includes(scope)) {
    throw new ApiError(403, scope === "read" ? "This key cannot read data" : "This key cannot add entries", "insufficient_scope");
  }
}

// ── Route handlers: key management ──

async function createKey(req: Request, env: ScopedEnv, userId: string): Promise<Response> {
  const body = await readJsonBody(req, false);
  const label = sanitizeLabel(body.label);
  if (body.revokeOthers !== undefined && typeof body.revokeOthers !== "boolean") {
    throw new ApiError(400, "revokeOthers must be true or false", "invalid_request");
  }
  const revokeOthers = body.revokeOthers === true;

  if (!revokeOthers) {
    const { data: active } = await rest<unknown[]>(env, "GET", `api_keys?select=id&user_id=eq.${pgValue(userId)}&revoked_at=is.null&limit=${MAX_ACTIVE_KEYS}`);
    if ((active?.length ?? 0) >= MAX_ACTIVE_KEYS) {
      throw new ApiError(409, "You have too many keys. Remove one, then try again.", "too_many_keys");
    }
  }

  const key = generateScopedKey();
  const { data: rows } = await rest<Record<string, unknown>[]>(env, "POST", `api_keys?select=id,label,key_prefix,scopes,created_at`, {
    body: { user_id: userId, label, key_prefix: key.slice(0, 16), key_hash: await sha256Hex(key), scopes: ["read", "create"] },
    prefer: "return=representation",
  });
  const row = rows?.[0];
  if (!row || !isUuid(row.id)) throw new UpstreamError("Key was not saved");

  // Revoke the older keys only after the new one exists, so the user is never left without one
  let warning: string | undefined;
  if (revokeOthers) {
    try {
      await rest(env, "PATCH", `api_keys?user_id=eq.${pgValue(userId)}&revoked_at=is.null&id=neq.${pgValue(row.id)}`, {
        body: { revoked_at: new Date().toISOString() },
        prefer: "return=minimal",
      });
    } catch {
      warning = "Your new key works, but older keys could not be removed. Try again.";
    }
  }

  return json({
    id: row.id,
    key,
    key_prefix: row.key_prefix,
    label: row.label,
    scopes: row.scopes ?? ["read", "create"],
    created_at: row.created_at,
    ...(warning ? { warning } : {}),
  }, 201);
}

async function listKeys(env: ScopedEnv, userId: string): Promise<Response> {
  const { data } = await rest<Record<string, unknown>[]>(
    env,
    "GET",
    `api_keys?select=${KEY_COLUMNS}&user_id=eq.${pgValue(userId)}&revoked_at=is.null&order=created_at.desc`,
  );
  return json({ keys: data ?? [] });
}

async function revokeKey(env: ScopedEnv, userId: string, id: string): Promise<Response> {
  if (!isUuid(id)) throw new ApiError(404, "Key not found", "not_found");
  const { data } = await rest<unknown[]>(
    env,
    "PATCH",
    `api_keys?select=id&id=eq.${pgValue(id.toLowerCase())}&user_id=eq.${pgValue(userId)}&revoked_at=is.null`,
    { body: { revoked_at: new Date().toISOString() }, prefer: "return=representation" },
  );
  if (!data?.length) throw new ApiError(404, "Key not found", "not_found");
  return json({ revoked: true });
}

// ── Route handlers: data proxy ──

async function getMe(env: ScopedEnv, key: VerifiedKey): Promise<Response> {
  requireScope(key, "read");
  const res = await upstream(`${supabaseUrl(env)}/auth/v1/admin/users/${pgValue(key.userId)}`, {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY!, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY!}` },
  });
  if (!res.ok) throw new UpstreamError(`Supabase Auth returned ${res.status}`);
  const user = (await res.json()) as { email?: unknown };
  return json({ user: { id: key.userId, email: typeof user.email === "string" ? user.email : "" } });
}

async function listBabies(env: ScopedEnv, key: VerifiedKey): Promise<Response> {
  requireScope(key, "read");
  const ids = (await memberBabyIds(env, key.userId)).filter(isUuid);
  if (ids.length === 0) return json({ babies: [] });
  const { data } = await rest<unknown[]>(
    env,
    "GET",
    `babies?select=id,owner_id,nickname,birth_date,created_at&id=in.(${ids.map(pgValue).join(",")})&order=created_at.asc,id.asc`,
  );
  return json({ babies: data ?? [] });
}

function intParam(value: string | null, name: string, min: number, max: number, fallback: number): number {
  if (value === null || value === "") return fallback;
  if (!/^\d+$/.test(value)) throw new ApiError(400, `${name} must be a whole number from ${min} to ${max}`, "invalid_request");
  const n = Number(value);
  if (n < min || n > max) throw new ApiError(400, `${name} must be a whole number from ${min} to ${max}`, "invalid_request");
  return n;
}

async function listEntries(url: URL, env: ScopedEnv, key: VerifiedKey): Promise<Response> {
  requireScope(key, "read");
  const q = url.searchParams;
  const babyId = q.get("baby_id");
  if (!isUuid(babyId)) throw new ApiError(400, "baby_id must be a UUID", "invalid_request");
  const type = q.get("type");
  if (type !== null && !ENTRY_TYPES.has(type)) throw new ApiError(400, "type must be sleep, feed, nappy or diary", "invalid_request");
  const from = isoOrNull(q.get("from") ?? undefined, "from");
  const to = isoOrNull(q.get("to") ?? undefined, "to");
  const order = q.get("order") ?? "timestamp.asc";
  if (!ORDERS.has(order)) throw new ApiError(400, `order must be one of: ${[...ORDERS].join(", ")}`, "invalid_request");
  const limit = intParam(q.get("limit"), "limit", 1, 1000, 1000);
  const offset = intParam(q.get("offset"), "offset", 0, MAX_OFFSET, 0);

  if (!(await isMember(env, key.userId, babyId))) throw notMember();

  const filters = [`baby_id=eq.${pgValue(babyId.toLowerCase())}`];
  if (type) filters.push(`type=eq.${type}`);
  if (from) filters.push(`timestamp=gte.${pgValue(from)}`);
  if (to) filters.push(`timestamp=lte.${pgValue(to)}`);
  // id breaks ties, so pages never skip or repeat rows that share a time
  const direction = order.endsWith(".desc") ? "desc" : "asc";
  const { data } = await rest<unknown[]>(
    env,
    "GET",
    `entries?select=${ENTRY_COLUMNS}&${filters.join("&")}&order=${order}.nullslast,id.${direction}&limit=${limit}&offset=${offset}`,
  );
  return json({ entries: data ?? [] });
}

async function createEntry(req: Request, env: ScopedEnv, key: VerifiedKey): Promise<Response> {
  requireScope(key, "create");
  const body = await readJsonBody(req, true);
  const babyId = body.baby_id;
  if (!isUuid(babyId)) throw new ApiError(400, "baby_id must be a UUID", "invalid_request");
  if (typeof body.type !== "string" || !ENTRY_TYPES.has(body.type)) {
    throw new ApiError(400, "type must be sleep, feed, nappy or diary", "invalid_request");
  }
  if (body.id !== undefined && body.id !== null && !isUuid(body.id)) throw new ApiError(400, "id must be a UUID", "invalid_request");
  const id = (isUuid(body.id) ? body.id : crypto.randomUUID()).toLowerCase();
  const { text: data, object } = entryDataString(body.data);
  checkDataIds(object, [id], [babyId]);
  const startAt = isoOrNull(body.start_at, "start_at") ?? null;
  const endAt = isoOrNull(body.end_at, "end_at") ?? null;
  const timestamp = isoOrNull(body.timestamp, "timestamp") ?? startAt ?? new Date().toISOString();
  // A running timer stays editable until stopped, so only an open sleep or feed may start as one
  if (object.isActive === true && (!TIMER_TYPES.has(body.type) || endAt !== null)) {
    throw new ApiError(400, "Only a sleep or feed timer with no end can be running", "invalid_request");
  }

  if (!(await isMember(env, key.userId, babyId))) throw notMember();

  // A plain insert: an existing id is a conflict, never an overwrite
  const { status, data: rows } = await rest<unknown[]>(env, "POST", `entries?select=${ENTRY_COLUMNS}`, {
    body: { id, baby_id: babyId.toLowerCase(), type: body.type, data, start_at: startAt, end_at: endAt, timestamp, updated_at: new Date().toISOString() },
    prefer: "return=representation",
    conflictOk: true,
  });
  if (status === 409) throw new ApiError(409, "An entry with this id already exists", "conflict");
  return json({ entry: rows?.[0] ?? null }, 201);
}

interface EntryRow { id: string; baby_id: string; type: string; data: unknown; updated_at: string | null; }

async function updateActiveTimer(req: Request, env: ScopedEnv, key: VerifiedKey, id: string): Promise<Response> {
  requireScope(key, "create");
  if (!isUuid(id)) throw new ApiError(404, "Entry not found", "not_found");
  const body = await readJsonBody(req, true);
  for (const field of ["id", "baby_id", "type"]) {
    if (body[field] !== undefined) throw new ApiError(400, `${field} cannot be changed`, "invalid_request");
  }

  const entryId = id.toLowerCase();
  const { data: found } = await rest<EntryRow[]>(env, "GET", `entries?select=${ENTRY_COLUMNS}&id=eq.${pgValue(entryId)}&limit=1`);
  const existing = found?.[0];
  // Someone else's entry looks the same as a missing one
  if (!existing || !(await isMember(env, key.userId, existing.baby_id))) throw new ApiError(404, "Entry not found", "not_found");
  const current = parseStoredData(existing.data);
  if (!TIMER_TYPES.has(existing.type) || current.isActive !== true) {
    throw new ApiError(403, "Only a running timer can be changed. Saved entries cannot be edited.", "entry_immutable");
  }

  const { text: data, object } = entryDataString(body.data);
  checkDataIds(object, [existing.id, current.id], [existing.baby_id, current.babyId]);
  const update: Record<string, unknown> = { data, updated_at: new Date().toISOString() };
  for (const field of ["start_at", "end_at", "timestamp"] as const) {
    const value = isoOrNull(body[field], field);
    if (value !== undefined) update[field] = value;
  }
  if (update.timestamp === null) throw new ApiError(400, "timestamp cannot be empty", "invalid_request");

  // Only if nothing changed the row since it was read (for example, the app stopping the timer)
  const unchanged = existing.updated_at === null ? "updated_at=is.null" : `updated_at=eq.${pgValue(existing.updated_at)}`;
  const { data: rows } = await rest<unknown[]>(
    env,
    "PATCH",
    `entries?select=${ENTRY_COLUMNS}&id=eq.${pgValue(entryId)}&baby_id=eq.${pgValue(existing.baby_id)}&${unchanged}`,
    { body: update, prefer: "return=representation" },
  );
  if (!rows?.length) throw new ApiError(409, "The timer changed at the same time. Try again.", "conflict");
  return json({ entry: rows[0] });
}

// ── Router ──

async function authenticateKey(req: Request, env: ScopedEnv, deps: ScopedDeps): Promise<VerifiedKey> {
  const token = bearer(req);
  if (!token || !isScopedKey(token)) throw unauthorized("Invalid or revoked API key");
  if (deps.preverified && deps.preverified.key === token) return deps.preverified.record;
  if (deps.isRateLimited(`key:${await sha256Hex(token)}`)) {
    throw new ApiError(429, "Too many requests. Please wait before retrying.", "rate_limited", { "Retry-After": "60" });
  }
  const record = await verifyScopedKey(token, env, deps.ctx);
  if (!record) throw unauthorized("Invalid or revoked API key");
  return record;
}

async function authenticateUser(req: Request, env: ScopedEnv, deps: ScopedDeps): Promise<string> {
  const token = bearer(req);
  if (!token) throw unauthorized();
  if (isScopedKey(token)) throw new ApiError(403, "Manage keys from the Nestling app, not with a key", "insufficient_scope");
  // Before the check, which may call Supabase Auth, so bad tokens cannot use up its limits
  if (deps.isRateLimited(`keys-ip:${deps.clientIp ?? "unknown"}`)) {
    throw new ApiError(429, "Too many requests. Please wait before retrying.", "rate_limited", { "Retry-After": "60" });
  }
  const userId = await verifyUserJwt(token, env);
  if (deps.isRateLimited(`user:${userId}`)) {
    throw new ApiError(429, "Too many requests. Please wait before retrying.", "rate_limited", { "Retry-After": "60" });
  }
  return userId;
}

/** A path segment, decoded. Bad percent-encoding is a missing resource, not a server error. */
function segment(raw: string, missing: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ApiError(404, missing, "not_found");
  }
}

function methodNotAllowed(allow: string): ApiError {
  return new ApiError(405, "Method not allowed", "method_not_allowed", { Allow: allow });
}

async function route(req: Request, url: URL, env: ScopedEnv, deps: ScopedDeps): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  requireConfigured(env);

  if (path === "/v1/keys") {
    if (req.method !== "GET" && req.method !== "POST") throw methodNotAllowed("GET, POST");
    const userId = await authenticateUser(req, env, deps);
    return req.method === "POST" ? createKey(req, env, userId) : listKeys(env, userId);
  }
  const keyMatch = path.match(/^\/v1\/keys\/([^/]+)$/);
  if (keyMatch) {
    if (req.method !== "DELETE") throw methodNotAllowed("DELETE");
    const userId = await authenticateUser(req, env, deps);
    return revokeKey(env, userId, segment(keyMatch[1], "Key not found"));
  }

  if (path === "/v1/me") {
    if (req.method !== "GET") throw methodNotAllowed("GET");
    return getMe(env, await authenticateKey(req, env, deps));
  }
  if (path === "/v1/babies") {
    if (req.method !== "GET") throw methodNotAllowed("GET");
    return listBabies(env, await authenticateKey(req, env, deps));
  }
  if (path === "/v1/entries") {
    if (req.method !== "GET" && req.method !== "POST") throw methodNotAllowed("GET, POST");
    const key = await authenticateKey(req, env, deps);
    return req.method === "POST" ? createEntry(req, env, key) : listEntries(url, env, key);
  }
  const timerMatch = path.match(/^\/v1\/active-timers\/([^/]+)$/);
  if (timerMatch) {
    if (req.method !== "PATCH") throw methodNotAllowed("PATCH");
    return updateActiveTimer(req, env, await authenticateKey(req, env, deps), segment(timerMatch[1], "Entry not found"));
  }
  throw new ApiError(404, "Not found", "not_found");
}

/** Handle a `/v1/*` request. Every failure becomes a JSON error without internal detail. */
export async function handleScopedApi(req: Request, env: ScopedEnv, deps: ScopedDeps): Promise<Response> {
  const url = new URL(req.url);
  try {
    return await route(req, url, env, deps);
  } catch (e) {
    if (e instanceof ApiError) return json({ error: e.message, code: e.code }, e.status, e.headers);
    if (!(e instanceof UpstreamError)) console.error("Scoped API error:", e instanceof Error ? e.message : "unknown");
    return json({ error: "Nestling could not complete the request. Try again shortly.", code: "unavailable" }, 503, { "Retry-After": "30" });
  }
}
