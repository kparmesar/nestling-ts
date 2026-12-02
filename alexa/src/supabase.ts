import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://qfpmkjoyxoizztghpalf.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_ff_weK7w5-LCnovg6snqXQ_lG3Je_28";

// ── Scoped API keys (nst_live_…) ──
// A scoped key never signs in to Supabase. Every call goes through the Nestling API, which
// lets it read entries, add entries, and update a timer that is still running.

const SCOPED_KEY_PREFIX = "nst_live_";
const DEFAULT_API_BASE_URL = "https://mcp.nestling-app.com";
const API_TIMEOUT_MS = 6000; // Alexa waits about 8 seconds for an answer

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let apiFetch: FetchLike = (input, init) => fetch(input, init);

/** Tests only: use another fetch for Nestling API calls. */
export function setFetchForTests(fake?: FetchLike): void {
  apiFetch = fake ?? ((input, init) => fetch(input, init));
}

/** The scoped key from NESTLING_API_TOKEN, or null for a legacy token. */
function scopedKey(): string | null {
  const token = process.env.NESTLING_API_TOKEN?.trim();
  return token?.startsWith(SCOPED_KEY_PREFIX) ? token : null;
}

async function api<T>(key: string, method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> {
  const base = (process.env.NESTLING_API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/+$/, "");
  const res = await apiFetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  let parsed: unknown = null;
  try {
    parsed = await res.json();
  } catch {
    // Reported below by status
  }
  if (!res.ok) {
    const error = (parsed as { error?: unknown } | null)?.error;
    throw new Error(`Nestling API ${res.status}: ${typeof error === "string" ? error : "request failed"}`);
  }
  return parsed as T;
}

interface ApiEntry { id: string; data: unknown; timestamp: string; }

function entriesQuery(babyId: string, type: string, limit: number): string {
  const q = new URLSearchParams({ baby_id: babyId, type, order: "timestamp.desc", limit: String(limit) });
  return `/v1/entries?${q}`;
}

// ── Legacy API tokens (base64 email + password) ──

function decodeApiToken(token: string): { email: string; password: string } {
  const decoded = atob(token);
  const idx = decoded.indexOf("\n");
  if (idx === -1) throw new Error("Invalid API token format");
  return { email: decoded.substring(0, idx), password: decoded.substring(idx + 1) };
}

// Refresh timers stop while Lambda is frozen, so getClient() checks expiry itself instead
function defaultClientFactory(): SupabaseClient {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

let clientFactory: () => SupabaseClient = defaultClientFactory;

/** Tests only: use another Supabase client, and forget the signed-in session. */
export function setClientFactoryForTests(factory?: () => SupabaseClient): void {
  clientFactory = factory ?? defaultClientFactory;
  session = null;
}

/** Signed-in client, kept between invocations. Set only after sign-in works. */
let session: { client: SupabaseClient; expiresAt: number } | null = null;

// Longer than the 90 seconds at which the client starts its own refresh, so we always
// sign in again instead of using a refresh token from before Lambda froze.
const EXPIRY_MARGIN_S = 120;

export async function getClient(): Promise<SupabaseClient> {
  const now = Date.now() / 1000;
  if (session && session.expiresAt - now > EXPIRY_MARGIN_S) return session.client;
  session = null;

  const token = process.env.NESTLING_API_TOKEN;
  if (!token) throw new Error("NESTLING_API_TOKEN is not set");
  const { email, password } = decodeApiToken(token);
  const client = clientFactory();
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data.session) throw new Error(`Auth failed: ${error?.message ?? "no session"}`);

  session = { client, expiresAt: data.session.expires_at ?? now + data.session.expires_in };
  return client;
}

/** Entry data as an object. The apps store it as a JSON string; bad data becomes {}. */
function parseEntryData(data: unknown): Record<string, unknown> {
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

function babyWithName(row: { id: string; nickname?: unknown }): { id: string; name: string } {
  const nickname = row.nickname;
  return { id: row.id, name: typeof nickname === "string" && nickname.trim() ? nickname : "your baby" };
}

async function firstBaby(): Promise<{ id: string; name: string } | null> {
  const key = scopedKey();
  if (key) {
    // Already ordered by created_at, oldest first
    const { babies } = await api<{ babies: { id: string; nickname?: unknown }[] }>(key, "GET", "/v1/babies");
    return babies?.length ? babyWithName(babies[0]) : null;
  }
  const client = await getClient();
  const { data, error } = await client
    .from("babies")
    .select("id, nickname")
    .order("created_at", { ascending: true })
    .limit(1);
  if (error || !data?.length) return null;
  return babyWithName(data[0]);
}

/** The first baby on the account, with a name to speak. One query gives both. */
export async function getBaby(): Promise<{ id: string; name: string }> {
  const baby = await firstBaby();
  if (!baby) throw new Error("No babies found on this account.");
  return baby;
}

export async function getBabyId(): Promise<string> {
  return (await getBaby()).id;
}

export async function getBabyName(): Promise<string> {
  return (await firstBaby())?.name ?? "your baby";
}

export async function insertEntry(
  babyId: string,
  type: "sleep" | "feed" | "nappy",
  data: Record<string, unknown>,
  opts?: { startAt?: string; endAt?: string },
): Promise<string> {
  const key = scopedKey();
  const client = key ? null : await getClient();
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const timestamp = (opts?.startAt ?? data.timestamp ?? now) as string;
  const row = {
    id,
    baby_id: babyId,
    type,
    data: JSON.stringify({ id, babyId, ...data, updatedAt: now }),
    start_at: opts?.startAt ?? null,
    end_at: opts?.endAt ?? null,
    timestamp,
    updated_at: now,
  };
  if (key) {
    const { updated_at: _serverSetsThis, ...body } = row;
    try {
      await api(key, "POST", "/v1/entries", body);
    } catch (err) {
      throw new Error(`Failed to insert ${type}: ${(err as Error).message}`);
    }
    return id;
  }
  const { error } = await client!.from("entries").insert(row);
  if (error) throw new Error(`Failed to insert ${type}: ${error.message}`);
  return id;
}

export async function updateEntry(
  entryId: string,
  data: Record<string, unknown>,
  opts?: { startAt?: string; endAt?: string; timestamp?: string },
): Promise<void> {
  const key = scopedKey();
  const client = key ? null : await getClient();
  const now = new Date().toISOString();
  const update: Record<string, unknown> = {
    data: JSON.stringify({ ...data, updatedAt: now }),
    updated_at: now,
  };
  if (opts?.startAt !== undefined) update.start_at = opts.startAt;
  if (opts?.endAt !== undefined) update.end_at = opts.endAt;
  if (opts?.timestamp !== undefined) update.timestamp = opts.timestamp;
  if (key) {
    // Only a running timer can change; the API refuses to edit a saved entry
    const { updated_at: _serverSetsThis, ...body } = update;
    try {
      await api(key, "PATCH", `/v1/active-timers/${encodeURIComponent(entryId)}`, body);
    } catch (err) {
      throw new Error(`Failed to update entry: ${(err as Error).message}`);
    }
    return;
  }
  const { error } = await client!.from("entries").update(update).eq("id", entryId);
  if (error) throw new Error(`Failed to update entry: ${error.message}`);
}

export async function findActiveEntry(
  babyId: string,
  type: "sleep" | "feed",
): Promise<{ id: string; data: Record<string, unknown> } | null> {
  const key = scopedKey();
  if (key) {
    // An error is thrown, not read as "no timer", so a failed check never starts a second timer
    const { entries } = await api<{ entries: ApiEntry[] }>(key, "GET", entriesQuery(babyId, type, 5));
    for (const row of entries ?? []) {
      const parsed = parseEntryData(row.data);
      if (parsed.isActive === true) return { id: row.id, data: parsed };
    }
    return null;
  }
  const client = await getClient();
  const { data, error } = await client
    .from("entries")
    .select("id, data")
    .eq("baby_id", babyId)
    .eq("type", type)
    .order("timestamp", { ascending: false })
    .limit(5);
  if (error || !data?.length) return null;
  for (const row of data) {
    const parsed = parseEntryData(row.data);
    if (parsed.isActive === true) {
      return { id: row.id, data: parsed };
    }
  }
  return null;
}

export async function getLastEntry(
  babyId: string,
  type: "sleep" | "feed" | "nappy",
): Promise<Record<string, unknown> | null> {
  const key = scopedKey();
  if (key) {
    const { entries } = await api<{ entries: ApiEntry[] }>(key, "GET", entriesQuery(babyId, type, 1));
    if (!entries?.length) return null;
    return { ...parseEntryData(entries[0].data), _timestamp: entries[0].timestamp };
  }
  const client = await getClient();
  const { data, error } = await client
    .from("entries")
    .select("data, timestamp")
    .eq("baby_id", babyId)
    .eq("type", type)
    .order("timestamp", { ascending: false })
    .limit(1);
  if (error || !data?.length) return null;
  return { ...parseEntryData(data[0].data), _timestamp: data[0].timestamp };
}
