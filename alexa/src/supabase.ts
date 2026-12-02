import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const SUPABASE_URL = "https://qfpmkjoyxoizztghpalf.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_ff_weK7w5-LCnovg6snqXQ_lG3Je_28";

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

async function firstBaby(): Promise<{ id: string; name: string } | null> {
  const client = await getClient();
  const { data, error } = await client
    .from("babies")
    .select("id, nickname")
    .order("created_at", { ascending: true })
    .limit(1);
  if (error || !data?.length) return null;
  const nickname = data[0].nickname;
  return { id: data[0].id, name: typeof nickname === "string" && nickname.trim() ? nickname : "your baby" };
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
  const client = await getClient();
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
  const { error } = await client.from("entries").insert(row);
  if (error) throw new Error(`Failed to insert ${type}: ${error.message}`);
  return id;
}

export async function updateEntry(
  entryId: string,
  data: Record<string, unknown>,
  opts?: { startAt?: string; endAt?: string; timestamp?: string },
): Promise<void> {
  const client = await getClient();
  const now = new Date().toISOString();
  const update: Record<string, unknown> = {
    data: JSON.stringify({ ...data, updatedAt: now }),
    updated_at: now,
  };
  if (opts?.startAt !== undefined) update.start_at = opts.startAt;
  if (opts?.endAt !== undefined) update.end_at = opts.endAt;
  if (opts?.timestamp !== undefined) update.timestamp = opts.timestamp;
  const { error } = await client.from("entries").update(update).eq("id", entryId);
  if (error) throw new Error(`Failed to update entry: ${error.message}`);
}

export async function findActiveEntry(
  babyId: string,
  type: "sleep" | "feed",
): Promise<{ id: string; data: Record<string, unknown> } | null> {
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
