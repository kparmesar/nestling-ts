// Test helpers: an in-memory stand-in for the Supabase client, and Alexa request envelopes.

/** Base64 API token for test@example.com / secret, the format the apps hand out. */
export const TEST_TOKEN = Buffer.from("test@example.com\nsecret").toString("base64");

/**
 * Fake Supabase client. Supports the calls the skill makes: auth.signInWithPassword,
 * from(table).select().eq().order().limit(), insert(row), and update(values).eq().
 * Entry `data` is stored as a JSON string, as the apps store it.
 */
export function createFakeSupabase({ babies = [], entries = [], signIn } = {}) {
  const db = { babies: [...babies], entries: [...entries] };
  const log = { signIns: 0, inserts: [], updates: [], selects: [] };

  const client = {
    auth: {
      async signInWithPassword(credentials) {
        log.signIns += 1;
        if (signIn) return signIn(credentials, log.signIns);
        return {
          data: { session: { expires_at: Math.floor(Date.now() / 1000) + 3600, expires_in: 3600 } },
          error: null,
        };
      },
    },
    from(table) {
      return queryBuilder(table);
    },
  };

  function queryBuilder(table) {
    const state = { op: "select", filters: [], order: null, limit: Infinity, values: null };
    const run = () => {
      const rows = db[table] ?? (db[table] = []);
      const matches = (row) => state.filters.every(([col, val]) => row[col] === val);
      if (state.op === "update") {
        let count = 0;
        for (const row of rows) {
          if (matches(row)) {
            Object.assign(row, state.values);
            count += 1;
          }
        }
        log.updates.push({ table, filters: state.filters, values: state.values, count });
        return { data: null, error: null };
      }
      log.selects.push({ table, filters: state.filters });
      let result = rows.filter(matches);
      if (state.order) {
        const { col, ascending } = state.order;
        result = [...result].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (ascending ? 1 : -1));
      }
      return { data: result.slice(0, state.limit).map((row) => ({ ...row })), error: null };
    };
    const builder = {
      select() {
        return builder;
      },
      eq(col, val) {
        state.filters.push([col, val]);
        return builder;
      },
      order(col, { ascending = true } = {}) {
        state.order = { col, ascending };
        return builder;
      },
      limit(n) {
        state.limit = n;
        return builder;
      },
      update(values) {
        state.op = "update";
        state.values = values;
        return builder;
      },
      insert(row) {
        (db[table] ?? (db[table] = [])).push({ ...row });
        log.inserts.push({ table, row });
        return Promise.resolve({ data: null, error: null });
      },
      then(resolve, reject) {
        try {
          resolve(run());
        } catch (err) {
          reject(err);
        }
      },
    };
    return builder;
  }

  return { client, db, log };
}

/** Parsed `data` of every entry of one type, newest last (insertion order). */
export function entriesOf(db, type) {
  return db.entries.filter((row) => row.type === type).map((row) => ({ row, data: JSON.parse(row.data) }));
}

/** An entries row as the apps store it. */
export function entryRow({ id, babyId = "baby-1", type, timestamp, data }) {
  return {
    id,
    baby_id: babyId,
    type,
    timestamp,
    data: JSON.stringify({ id, babyId, ...data }),
    start_at: null,
    end_at: null,
    updated_at: timestamp,
  };
}

/** Slot as Alexa sends it. `resolved` is the canonical value from entity resolution. */
export function slotValue(name, value, resolved) {
  const s = { name, value, confirmationStatus: "NONE" };
  if (resolved) {
    s.resolutions = {
      resolutionsPerAuthority: [
        {
          authority: "amzn1.er-authority.echo-sdk.test",
          status: { code: "ER_SUCCESS_MATCH" },
          values: [{ value: { name: resolved, id: resolved } }],
        },
      ],
    };
  }
  return s;
}

/** Alexa request envelope for an intent (or a LaunchRequest when name is undefined). */
export function intentEnvelope(name, slots = []) {
  const request = name
    ? {
        type: "IntentRequest",
        requestId: "req-1",
        timestamp: new Date().toISOString(),
        locale: "en-GB",
        dialogState: "COMPLETED",
        intent: { name, confirmationStatus: "NONE", slots: Object.fromEntries(slots.map((s) => [s.name, s])) },
      }
    : { type: "LaunchRequest", requestId: "req-1", timestamp: new Date().toISOString(), locale: "en-GB" };
  return {
    version: "1.0",
    session: {
      new: true,
      sessionId: "session-1",
      application: { applicationId: "amzn1.ask.skill.test" },
      user: { userId: "user-1" },
      attributes: {},
    },
    context: {
      System: {
        application: { applicationId: "amzn1.ask.skill.test" },
        user: { userId: "user-1" },
        device: { deviceId: "device-1", supportedInterfaces: {} },
        apiEndpoint: "https://api.amazonalexa.com",
      },
    },
    request,
  };
}

/** Text Alexa would say, without the <speak> wrapper. */
export function speech(responseEnvelope) {
  const ssml = responseEnvelope.response.outputSpeech?.ssml ?? "";
  return ssml.replace(/^<speak>/, "").replace(/<\/speak>$/, "");
}

/** A scoped API key in the format the Nestling API hands out. */
export const SCOPED_KEY = "nst_live_" + "ab12".repeat(12);

/**
 * Fake Nestling API (the /v1 scoped-key proxy), with the same rules as the real one:
 * the key must match, babies are limited to memberships, entries are insert-only, and only
 * a running timer can be changed. `members` lists the baby IDs the key's user belongs to.
 */
export function createFakeApi({ babies = [], entries = [], members, key = SCOPED_KEY } = {}) {
  const db = { babies: [...babies], entries: [...entries] };
  const memberOf = new Set(members ?? babies.map((b) => b.id));
  const log = { requests: [] };
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

  async function fakeFetch(input, init = {}) {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    log.requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: init.headers?.Authorization });
    if (init.headers?.Authorization !== `Bearer ${key}`) return reply(401, { error: "Invalid or revoked API key" });

    if (method === "GET" && url.pathname === "/v1/babies") {
      const list = db.babies.filter((b) => memberOf.has(b.id)).sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return reply(200, { babies: list });
    }
    if (url.pathname === "/v1/entries") {
      if (method === "GET") {
        const q = url.searchParams;
        if (!memberOf.has(q.get("baby_id"))) return reply(403, { error: "This key cannot access that baby", code: "not_a_member" });
        const [col, dir] = (q.get("order") ?? "timestamp.asc").split(".");
        const rows = db.entries
          .filter((e) => e.baby_id === q.get("baby_id") && (!q.get("type") || e.type === q.get("type")))
          .sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (dir === "desc" ? -1 : 1));
        return reply(200, { entries: rows.slice(0, Number(q.get("limit") ?? 1000)).map((r) => ({ ...r })) });
      }
      if (method === "POST") {
        if (!memberOf.has(body.baby_id)) return reply(403, { error: "This key cannot access that baby", code: "not_a_member" });
        if (db.entries.some((e) => e.id === body.id)) return reply(409, { error: "An entry with this id already exists", code: "conflict" });
        const row = { ...body, updated_at: new Date().toISOString() };
        db.entries.push(row);
        return reply(201, { entry: row });
      }
    }
    const timer = url.pathname.match(/^\/v1\/active-timers\/(.+)$/);
    if (timer && method === "PATCH") {
      const row = db.entries.find((e) => e.id === decodeURIComponent(timer[1]));
      if (!row || !memberOf.has(row.baby_id)) return reply(404, { error: "Entry not found", code: "not_found" });
      if (JSON.parse(row.data).isActive !== true) return reply(403, { error: "Only a running timer can be changed.", code: "entry_immutable" });
      Object.assign(row, body, { updated_at: new Date().toISOString() });
      return reply(200, { entry: row });
    }
    return reply(404, { error: "Not found" });
  }

  return { fetch: fakeFetch, db, log };
}
