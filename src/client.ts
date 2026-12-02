import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  type NestlingOptions,
  type Baby,
  type Membership,
  type RawEntry,
  type SleepEntry,
  type FeedEntry,
  type NappyEntry,
  type DiaryEntry,
  type DateRange,
  type EntryType,
  type CreateSleepInput,
  type CreateFeedInput,
  type CreateNappyInput,
  type CreateDiaryInput,
  AuthenticationError,
  BabyNotFoundError,
  InvalidDateRangeError,
  NestlingError,
} from "./types.js";
import {
  normalizeIsoDateTime,
  parseIsoDateTime,
  validateDateRange,
  validateNonNegativeNumber,
} from "./validation.js";

/** Rows per request. Matches Supabase's default row limit, so a short page is the last one. */
const PAGE_SIZE = 1000;

/** Scoped API keys start with this. Every other token is a legacy email + password token. */
export const SCOPED_KEY_PREFIX = "nst_live_";
const DEFAULT_API_BASE_URL = "https://mcp.nestling-app.com";

export class Nestling {
  private supabaseClient: SupabaseClient | null = null;
  private userId: string | null = null;
  private authenticated = false;
  /** True for `nst_live_` keys: every call goes through the Nestling API, never Supabase. */
  readonly scoped: boolean;
  private readonly apiBaseUrl: string;

  public readonly babies: BabiesDomain;
  public readonly sleep: SleepDomain;
  public readonly feed: FeedDomain;
  public readonly nappies: NappyDomain;
  public readonly diary: DiaryDomain;

  /** Nestling Supabase project URL — same for all users */
  static readonly SUPABASE_URL = "https://qfpmkjoyxoizztghpalf.supabase.co";
  /** Nestling Supabase anon key — public, safe to embed */
  static readonly SUPABASE_ANON_KEY = "sb_publishable_ff_weK7w5-LCnovg6snqXQ_lG3Je_28";

  constructor(private opts: NestlingOptions) {
    this.scoped = opts.apiToken.startsWith(SCOPED_KEY_PREFIX);
    this.apiBaseUrl = (opts.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, "");

    this.babies = new BabiesDomain(this);
    this.sleep = new SleepDomain(this);
    this.feed = new FeedDomain(this);
    this.nappies = new NappyDomain(this);
    this.diary = new DiaryDomain(this);
  }

  /** A client for an API key (`nst_live_…`) or a legacy API token. */
  static fromToken(token: string, opts: Omit<NestlingOptions, "apiToken"> = {}): Nestling {
    return new Nestling({ ...opts, apiToken: token });
  }

  /** The Supabase client, made on first use so scoped keys never create one. */
  private get supabase(): SupabaseClient {
    this.supabaseClient ??= createClient(Nestling.SUPABASE_URL, Nestling.SUPABASE_ANON_KEY, {
      auth: { autoRefreshToken: true, persistSession: false },
    });
    return this.supabaseClient;
  }

  /**
   * Call the Nestling API with a scoped key. Returns the parsed JSON body.
   * `babyId` names the baby a request is about, so a refusal reads as "baby not found".
   */
  async request<T>(method: "GET" | "POST", path: string, body?: unknown, babyId?: string): Promise<T> {
    const doFetch = this.opts.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
    let res: Response;
    try {
      res = await doFetch(`${this.apiBaseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.opts.apiToken}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new NestlingError("Could not reach Nestling", "network", true, "Check your connection and retry the request.");
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      // Handled below by status
    }
    if (res.ok) return parsed as T;

    const { error, code } = (parsed && typeof parsed === "object" ? parsed : {}) as { error?: unknown; code?: unknown };
    const message = typeof error === "string" ? error : `Nestling API returned ${res.status}`;
    if (res.status === 401) throw new AuthenticationError(message);
    if (res.status === 403 && code === "not_a_member" && babyId) throw new BabyNotFoundError(babyId);
    if (res.status === 403) throw new NestlingError(message, "permission", false, "This API key cannot do that. Create a new key in the Nestling app if needed.");
    if (res.status === 429) throw new NestlingError(message, "rate_limited", true, "Wait a minute, then retry the request.");
    if (res.status === 409) throw new NestlingError(message, "conflict", false, "Refresh and try again.");
    if (res.status >= 400 && res.status < 500) throw new NestlingError(message, "validation", false, "Check the request and try again.");
    throw new NestlingError(message, "api", true, "Retry the request.");
  }

  /** Decode a base64-encoded API token into email + password */
  private static decodeApiToken(token: string): { email: string; password: string } {
    let decoded: string;
    try {
      decoded = atob(token);
    } catch {
      throw new AuthenticationError(
        "Invalid API token format. Generate a new one from the Nestling app (Settings → Data → API Token).",
      );
    }
    const idx = decoded.indexOf("\n");
    if (idx === -1) {
      throw new AuthenticationError(
        "Invalid API token format. Generate a new one from the Nestling app (Settings → Data → API Token).",
      );
    }
    return { email: decoded.substring(0, idx), password: decoded.substring(idx + 1) };
  }

  /** Authenticate using the API token and return the user ID */
  async signIn(): Promise<string> {
    if (this.scoped) {
      // Checks the key; there is no session to start
      const { user } = await this.request<{ user: { id: string; email: string } }>("GET", "/v1/me");
      this.userId = user.id;
      this.authenticated = true;
      return this.userId;
    }
    const { email, password } = Nestling.decodeApiToken(this.opts.apiToken);
    const { data, error } = await this.supabase.auth.signInWithPassword({
      email,
      password,
    });
    if (error || !data.user) {
      throw new AuthenticationError(
        error?.message ?? "Sign-in failed — token may be invalid or revoked",
        error != null && !isRefusal(error.status),
      );
    }
    this.userId = data.user.id;
    this.authenticated = true;
    return this.userId;
  }

  /** Ensure authenticated, sign in if needed */
  async ensureAuth(): Promise<string> {
    if (this.authenticated && this.userId) return this.userId;
    return this.signIn();
  }

  /** Get the underlying Supabase client (RLS-scoped to the signed-in user). Not available for scoped keys. */
  getClient(): SupabaseClient {
    if (this.scoped) {
      throw new NestlingError("Scoped API keys do not connect to the database directly", "configuration", false, "Use the client's babies and entries methods instead.");
    }
    return this.supabase;
  }

  /** Get current user email */
  async getUser(): Promise<{ id: string; email: string }> {
    if (this.scoped) {
      const { user } = await this.request<{ user: { id: string; email: string } }>("GET", "/v1/me");
      return { id: user.id, email: user.email ?? "" };
    }
    await this.ensureAuth();
    const { data } = await this.supabase.auth.getUser();
    if (!data.user) throw new AuthenticationError("No active session");
    return { id: data.user.id, email: data.user.email ?? "" };
  }

  /**
   * End this client's session. The API token belongs to the user's own account, and Supabase
   * signs out every device by default, so the scope must stay "local" to keep the app signed in.
   */
  async close(): Promise<void> {
    // Scoped keys have no session, and an unused Supabase client has nothing to end
    if (!this.scoped && this.supabaseClient) await this.supabaseClient.auth.signOut({ scope: "local" });
    this.authenticated = false;
    this.userId = null;
  }
}

// ── Babies domain ──

class BabiesDomain {
  constructor(private client: Nestling) {}

  /** List all babies the user has access to */
  async list(): Promise<Baby[]> {
    if (this.client.scoped) {
      const { babies } = await this.client.request<{ babies: Record<string, unknown>[] }>("GET", "/v1/babies");
      return (babies ?? []).map(mapBaby);
    }
    await this.client.ensureAuth();
    const { data, error } = await this.client
      .getClient()
      .from("babies")
      .select("id, owner_id, nickname, birth_date, created_at")
      .order("created_at", { ascending: true });

    if (error) throw new NestlingError(error.message, "api", true, "Retry the request.");
    return (data ?? []).map(mapBaby);
  }

  /** Get a single baby by ID */
  async get(babyId: string): Promise<Baby> {
    if (this.client.scoped) {
      const baby = (await this.list()).find((b) => b.id.toLowerCase() === babyId.toLowerCase());
      if (!baby) throw new BabyNotFoundError(babyId);
      return baby;
    }
    await this.client.ensureAuth();
    const { data, error } = await this.client
      .getClient()
      .from("babies")
      .select("id, owner_id, nickname, birth_date, created_at")
      .eq("id", babyId)
      .single();

    if (error || !data) throw new BabyNotFoundError(babyId);
    return mapBaby(data);
  }
}

// ── Generic entries domain (read) ──

class EntriesDomain<T> {
  constructor(
    protected client: Nestling,
    protected entryType: EntryType,
    private decode: (raw: RawEntry) => T,
    private effectiveTimestamp: (raw: RawEntry, decoded: T) => string | null = (raw) => raw.timestamp,
  ) {}

  /** List entries for a baby within a date range */
  async list(babyId: string, range: DateRange): Promise<T[]> {
    validateDateRange(range);
    if (!this.client.scoped) await this.client.ensureAuth();

    return (await this.fetchEntries(babyId, range))
      .map((raw) => {
        const decoded = this.decode(raw);
        return {
          decoded,
          effectiveTimestamp: this.effectiveTimestamp(raw, decoded),
        };
      })
      .filter(({ effectiveTimestamp }) => isWithinDateRange(effectiveTimestamp, range))
      .sort((left, right) => compareDateTimeStrings(left.effectiveTimestamp, right.effectiveTimestamp))
      .map(({ decoded }) => decoded);
  }

  /** Read every row in the range, one page at a time */
  private async fetchEntries(babyId: string, range: DateRange): Promise<RawEntry[]> {
    // Keyed by id: an entry added between requests can shift a row onto the next page as well
    const rows = new Map<string, RawEntry>();
    for (let offset = 0; ; offset += PAGE_SIZE) {
      if (this.client.scoped) {
        const query = new URLSearchParams({
          baby_id: babyId,
          type: this.entryType,
          from: range.start.toISOString(),
          to: range.end.toISOString(),
          order: "timestamp.asc",
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        const { entries } = await this.client.request<{ entries: RawEntry[] }>("GET", `/v1/entries?${query}`, undefined, babyId);
        const page = entries ?? [];
        for (const row of page) rows.set(row.id, row);
        if (page.length < PAGE_SIZE) return [...rows.values()];
        continue;
      }
      const { data, error } = await this.client
        .getClient()
        .from("entries")
        .select("id, baby_id, type, data, start_at, end_at, timestamp, updated_at")
        .eq("baby_id", babyId)
        .eq("type", this.entryType)
        .gte("timestamp", range.start.toISOString())
        .lte("timestamp", range.end.toISOString())
        .order("timestamp", { ascending: true })
        .order("id", { ascending: true }) // stable order when timestamps match
        .range(offset, offset + PAGE_SIZE - 1);
      if (error) throw new NestlingError(error.message, "api", true, "Retry the request.");

      const page = (data ?? []) as RawEntry[];
      for (const row of page) rows.set(row.id, row);
      if (page.length < PAGE_SIZE) return [...rows.values()];
    }
  }

  /** Insert a new entry row */
  protected async insert(
    entryId: string,
    babyId: string,
    data: Record<string, unknown>,
    timestamp: string,
    bounds?: { startAt?: string; endAt?: string },
  ): Promise<string> {
    if (this.client.scoped) {
      // Insert only: the API refuses an id that already exists
      await this.client.request("POST", "/v1/entries", {
        id: entryId,
        baby_id: babyId,
        type: this.entryType,
        data,
        start_at: bounds?.startAt ?? null,
        end_at: bounds?.endAt ?? null,
        timestamp,
      }, babyId);
      return entryId;
    }
    await this.client.ensureAuth();
    const now = new Date().toISOString();
    const { error } = await this.client
      .getClient()
      .from("entries")
      .insert({
        id: entryId,
        baby_id: babyId,
        type: this.entryType,
        data: JSON.stringify(data),
        start_at: bounds?.startAt ?? null,
        end_at: bounds?.endAt ?? null,
        timestamp,
        updated_at: now,
      });
    if (error) throw new NestlingError(error.message, "api", true, "Retry the request.");
    return entryId;
  }
}

// ── Sleep domain ──

class SleepDomain extends EntriesDomain<SleepEntry> {
  constructor(client: Nestling) {
    super(
      client,
      "sleep",
      decodeSleep,
      (raw, decoded) => decoded.start ?? raw.start_at,
    );
  }

  /** Create a new sleep session */
  async create(babyId: string, input: CreateSleepInput): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const start = parseIsoDateTime(input.start, "start");
    const end = parseIsoDateTime(input.end, "end");
    if (start >= end) throw new InvalidDateRangeError("Sleep start must be before end");
    const startAt = start.toISOString();
    const endAt = end.toISOString();
    const durationMinutes = Math.round((end.getTime() - start.getTime()) / 60000);
    return this.insert(
      id,
      babyId,
      {
        id,
        babyId,
        start: startAt,
        end: endAt,
        durationMinutes,
        type: "sleep",
        source: "manual",
        isActive: false,
        notes: input.notes ?? null,
        updatedAt: now,
      },
      startAt,
      { startAt, endAt },
    );
  }
}

// ── Feed domain ──

class FeedDomain extends EntriesDomain<FeedEntry> {
  constructor(client: Nestling) {
    super(client, "feed", decodeFeed);
  }

  /** Create a new feed entry */
  async create(babyId: string, input: CreateFeedInput): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const timestamp = normalizeIsoDateTime(input.timestamp, "timestamp");
    validateNonNegativeNumber(input.durationSeconds, "durationSeconds");
    validateNonNegativeNumber(input.amountMl, "amountMl");
    return this.insert(
      id,
      babyId,
      {
        id,
        babyId,
        timestamp,
        type: input.type,
        duration: input.durationSeconds ?? null,
        amount: input.amountMl ?? null,
        side: input.side ?? null,
        notes: input.notes ?? null,
        updatedAt: now,
      },
      timestamp,
    );
  }
}

// ── Nappy domain ──

class NappyDomain extends EntriesDomain<NappyEntry> {
  constructor(client: Nestling) {
    super(client, "nappy", decodeNappy);
  }

  /** Create a new nappy entry */
  async create(babyId: string, input: CreateNappyInput): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const timestamp = normalizeIsoDateTime(input.timestamp, "timestamp");
    return this.insert(
      id,
      babyId,
      {
        id,
        babyId,
        timestamp,
        type: input.type,
        notes: input.notes ?? null,
        updatedAt: now,
      },
      timestamp,
    );
  }
}

// ── Diary domain ──

class DiaryDomain extends EntriesDomain<DiaryEntry> {
  constructor(client: Nestling) {
    super(client, "diary", decodeDiary);
  }

  /** Create a new diary entry */
  async create(babyId: string, input: CreateDiaryInput): Promise<string> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const timestamp = normalizeIsoDateTime(input.timestamp, "timestamp");
    return this.insert(
      id,
      babyId,
      {
        id,
        babyId,
        timestamp,
        text: input.text,
        tags: input.tags ?? [],
        updatedAt: now,
      },
      timestamp,
    );
  }
}

// ── Decoders ──

function decodeSleep(raw: RawEntry): SleepEntry {
  const d = entryData(raw.data);
  const start = stringValue(d.start) ?? stringValue(d.startTime) ?? raw.start_at;
  const end = stringValue(d.end) ?? stringValue(d.endTime) ?? raw.end_at;
  let durationMinutes = numberValue(d.durationMinutes);
  if (durationMinutes === null && start && end) {
    // Null when either time is not a valid date
    durationMinutes = numberValue(
      Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60000),
    );
  }
  return {
    id: raw.id,
    start: start ?? null,
    end: end ?? null,
    durationMinutes,
    type: stringValue(d.type),
    source: stringValue(d.source),
    notes: stringValue(d.notes),
  };
}

function decodeFeed(raw: RawEntry): FeedEntry {
  const d = entryData(raw.data);
  return {
    id: raw.id,
    timestamp: raw.timestamp,
    type: stringValue(d.type),
    durationSeconds: numberValue(d.duration) ?? numberValue(d.durationSeconds),
    amountMl: numberValue(d.amount) ?? numberValue(d.amountMl),
    side: stringValue(d.side),
    notes: stringValue(d.notes),
  };
}

function isWithinDateRange(value: string | null, range: DateRange): boolean {
  if (!value) return false;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed >= range.start && parsed <= range.end;
}

function compareDateTimeStrings(left: string | null, right: string | null): number {
  const leftTime = left ? new Date(left).getTime() : Number.POSITIVE_INFINITY;
  const rightTime = right ? new Date(right).getTime() : Number.POSITIVE_INFINITY;
  return leftTime - rightTime;
}

function decodeNappy(raw: RawEntry): NappyEntry {
  const d = entryData(raw.data);
  return {
    id: raw.id,
    timestamp: raw.timestamp,
    type: stringValue(d.type),
    notes: stringValue(d.notes),
  };
}

function decodeDiary(raw: RawEntry): DiaryEntry {
  const d = entryData(raw.data);
  return {
    id: raw.id,
    timestamp: raw.timestamp,
    text: stringValue(d.text),
    tags: Array.isArray(d.tags) ? d.tags.filter((tag): tag is string => typeof tag === "string") : null,
  };
}

// ── Helpers ──

/** True when Supabase refused the credentials, rather than failing, timing out or rate limiting. */
function isRefusal(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function entryData(data: RawEntry["data"]): Record<string, unknown> {
  if (!data) return {};
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return data;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function mapBaby(row: Record<string, unknown>): Baby {
  return {
    id: row.id as string,
    ownerId: row.owner_id as string,
    nickname: (row.nickname as string) ?? null,
    birthDate: (row.birth_date as string) ?? null,
    createdAt: row.created_at as string,
  };
}
