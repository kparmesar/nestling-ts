import { describe, expect, spyOn, test } from "bun:test";
import { Nestling } from "./client.js";
import { AuthenticationError, BabyNotFoundError, NestlingError } from "./types.js";

const RANGE = { start: new Date("2026-01-01T00:00:00Z"), end: new Date("2027-01-01T00:00:00Z") };

type Row = Record<string, unknown> & { id: string };

/** A client whose queries return what `page` gives for each range, without using the network. */
function clientWithPages(page: (from: number, to: number) => Row[]) {
  const client = new Nestling({ apiToken: btoa("parent@example.com\npassword") });
  client.ensureAuth = async () => "user-1";
  const ranges: [number, number][] = [];
  const query: Record<string, unknown> = {};
  for (const method of ["select", "eq", "gte", "lte", "order"]) query[method] = () => query;
  query.range = async (from: number, to: number) => {
    ranges.push([from, to]);
    return { data: page(from, to), error: null };
  };
  client.getClient().from = (() => query) as never;
  return { client, ranges };
}

const nappy = (i: number): Row => ({
  id: `n${i}`,
  timestamp: new Date(RANGE.start.getTime() + i * 60_000).toISOString(),
  data: JSON.stringify({ type: "Wet" }),
});

describe("listing entries", () => {
  test("reads past the first 1,000", async () => {
    const all = Array.from({ length: 2500 }, (_, i) => nappy(i));
    const { client, ranges } = clientWithPages((from, to) => all.slice(from, to + 1));
    const entries = await client.nappies.list("b1", RANGE);
    expect(entries.map((e) => e.id)).toEqual(all.map((r) => r.id));
    expect(ranges).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
  });

  test("makes one request when the first page is not full", async () => {
    const { client, ranges } = clientWithPages(() => [nappy(1)]);
    expect(await client.nappies.list("b1", RANGE)).toHaveLength(1);
    expect(ranges).toHaveLength(1);
  });

  test("keeps one copy of a row that appears on two pages", async () => {
    const all = Array.from({ length: 1200 }, (_, i) => nappy(i));
    // An entry added between requests moves the last row onto the second page
    const { client } = clientWithPages((from, to) => (from === 0 ? all.slice(0, to + 1) : all.slice(from - 1)));
    expect(await client.nappies.list("b1", RANGE)).toHaveLength(1200);
  });
});

test("a sleep with an invalid end has no length instead of NaN", async () => {
  const start = "2026-05-01T10:00:00Z";
  const { client } = clientWithPages(() => [
    { id: "s1", timestamp: start, data: { start, end: "not a date" } },
    { id: "s2", timestamp: start, data: { start, end: "2026-05-01T11:30:00Z" } },
  ]);
  const sleeps = await client.sleep.list("b1", RANGE);
  expect(sleeps.map((s) => s.durationMinutes)).toEqual([null, 90]);
});

test("close ends only this session, so the user's app stays signed in", async () => {
  const client = new Nestling({ apiToken: "unused" });
  const signOut = spyOn(client.getClient().auth, "signOut").mockResolvedValue({ error: null });
  await client.close();
  expect(signOut).toHaveBeenCalledWith({ scope: "local" });
});

test("sign-in errors are retryable only when the password was not checked", async () => {
  const cases: [number | undefined, boolean][] = [[400, false], [401, false], [0, true], [429, true], [500, true], [503, true], [undefined, true]];
  for (const [status, retryable] of cases) {
    const client = new Nestling({ apiToken: btoa("parent@example.com\npassword") });
    spyOn(client.getClient().auth, "signInWithPassword").mockResolvedValue({
      data: { user: null, session: null },
      error: { message: "failed", status },
    } as never);
    const error = await client.signIn().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AuthenticationError);
    expect((error as AuthenticationError).retryable).toBe(retryable);
  }
});

// ── Scoped API keys (nst_live_…) ──

describe("scoped API keys", () => {
  const KEY = "nst_live_" + "ab".repeat(24);
  const BABY = "a0a0a0a0-0000-4000-8000-00000000000a";

  interface Seen { method: string; url: URL; auth: string | null; body: any; }

  /** A client whose API calls are answered by `respond`, recording every request. */
  function scopedClient(respond: (req: Seen) => Response | Promise<Response>, opts: { apiBaseUrl?: string } = {}) {
    const seen: Seen[] = [];
    const client = Nestling.fromToken(KEY, {
      ...opts,
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        const req = { method: init?.method ?? "GET", url: new URL(input), auth: headers.get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : undefined };
        seen.push(req);
        return respond(req);
      },
    });
    return { client, seen };
  }

  test("lists babies through the API, with the key as a bearer token, and never touches Supabase", async () => {
    const { client, seen } = scopedClient(() =>
      Response.json({ babies: [{ id: BABY, owner_id: "u1", nickname: "Ada", birth_date: "2025-06-01", created_at: "2025-06-01T00:00:00Z" }] }),
    );
    const supabaseMade = () => (client as unknown as { supabaseClient: unknown }).supabaseClient !== null;
    expect(await client.babies.list()).toEqual([{ id: BABY, ownerId: "u1", nickname: "Ada", birthDate: "2025-06-01", createdAt: "2025-06-01T00:00:00Z" }]);
    expect(seen[0].url.href).toBe("https://mcp.nestling-app.com/v1/babies");
    expect(seen[0].auth).toBe(`Bearer ${KEY}`);
    expect(() => client.getClient()).toThrow(NestlingError);
    await client.close(); // nothing to sign out
    expect(supabaseMade()).toBe(false);
  });

  test("uses a custom API base URL", async () => {
    const { client, seen } = scopedClient(() => Response.json({ babies: [] }), { apiBaseUrl: "https://staging.example.com/" });
    await client.babies.list();
    expect(seen[0].url.href).toBe("https://staging.example.com/v1/babies");
  });

  test("babies.get finds one baby, or says it was not found", async () => {
    const { client } = scopedClient(() => Response.json({ babies: [{ id: BABY, owner_id: "u1", nickname: "Ada", birth_date: null, created_at: "x" }] }));
    expect((await client.babies.get(BABY.toUpperCase())).nickname).toBe("Ada");
    expect(client.babies.get("other")).rejects.toBeInstanceOf(BabyNotFoundError);
  });

  test("reads entries in pages of 1,000 until a short page", async () => {
    const all = Array.from({ length: 2500 }, (_, i) => nappy(i));
    const { client, seen } = scopedClient(({ url }) => {
      const offset = Number(url.searchParams.get("offset"));
      return Response.json({ entries: all.slice(offset, offset + Number(url.searchParams.get("limit"))) });
    });
    const entries = await client.nappies.list(BABY, RANGE);
    expect(entries.map((e) => e.id)).toEqual(all.map((r) => r.id));
    expect(seen.map((r) => r.url.searchParams.get("offset"))).toEqual(["0", "1000", "2000"]);
    const q = seen[0].url.searchParams;
    expect(seen[0].url.pathname).toBe("/v1/entries");
    expect(Object.fromEntries(q)).toEqual({
      baby_id: BABY, type: "nappy", from: RANGE.start.toISOString(), to: RANGE.end.toISOString(), order: "timestamp.asc", limit: "1000", offset: "0",
    });
  });

  test("creates entries with an insert through the API", async () => {
    const { client, seen } = scopedClient(() => Response.json({ entry: {} }, { status: 201 }));
    const id = await client.sleep.create(BABY, { start: "2026-05-01T10:00:00Z", end: "2026-05-01T11:30:00Z", notes: "nap" });
    expect(seen[0].method).toBe("POST");
    expect(seen[0].url.pathname).toBe("/v1/entries");
    expect(seen[0].body).toMatchObject({
      id, baby_id: BABY, type: "sleep", start_at: "2026-05-01T10:00:00.000Z", end_at: "2026-05-01T11:30:00.000Z", timestamp: "2026-05-01T10:00:00.000Z",
    });
    expect(seen[0].body.data).toMatchObject({ id, babyId: BABY, durationMinutes: 90, notes: "nap", isActive: false });

    await client.feed.create(BABY, { timestamp: "2026-05-01T12:00:00Z", type: "Bottle", amountMl: 120 });
    await client.nappies.create(BABY, { timestamp: "2026-05-01T12:00:00Z", type: "Wet" });
    await client.diary.create(BABY, { timestamp: "2026-05-01T12:00:00Z", text: "hi" });
    expect(seen.map((r) => r.body.type)).toEqual(["sleep", "feed", "nappy", "diary"]);
  });

  test("signIn and getUser check the key with /v1/me", async () => {
    const { client, seen } = scopedClient(() => Response.json({ user: { id: "u1", email: "parent@example.com" } }));
    expect(await client.signIn()).toBe("u1");
    expect(await client.getUser()).toEqual({ id: "u1", email: "parent@example.com" });
    expect(seen.map((r) => r.url.pathname)).toEqual(["/v1/me", "/v1/me"]);
  });

  test("maps API errors to Nestling errors", async () => {
    const cases: [Response | Error, (e: unknown) => void][] = [
      [Response.json({ error: "Invalid or revoked API key" }, { status: 401 }), (e) => {
        expect(e).toBeInstanceOf(AuthenticationError);
        expect((e as AuthenticationError).retryable).toBe(false);
      }],
      [Response.json({ error: "no", code: "not_a_member" }, { status: 403 }), (e) => expect(e).toBeInstanceOf(BabyNotFoundError)],
      [Response.json({ error: "This key cannot add entries", code: "insufficient_scope" }, { status: 403 }), (e) => {
        expect(e).not.toBeInstanceOf(BabyNotFoundError);
        expect((e as NestlingError).category).toBe("permission");
      }],
      [Response.json({ error: "exists" }, { status: 409 }), (e) => expect((e as NestlingError).category).toBe("conflict")],
      [Response.json({ error: "slow down" }, { status: 429 }), (e) => expect((e as NestlingError).retryable).toBe(true)],
      [new Response("bad gateway", { status: 502 }), (e) => {
        expect((e as NestlingError).retryable).toBe(true);
        expect((e as NestlingError).message).toBe("Nestling API returned 502");
      }],
      [new TypeError("offline"), (e) => {
        expect((e as NestlingError).category).toBe("network");
        expect((e as NestlingError).retryable).toBe(true);
      }],
    ];
    for (const [answer, check] of cases) {
      const { client } = scopedClient(() => {
        if (answer instanceof Error) throw answer;
        return answer.clone();
      });
      const error = await client.nappies.create(BABY, { timestamp: "2026-05-01T12:00:00Z", type: "Wet" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NestlingError);
      check(error);
    }
  });

  test("legacy tokens still sign in with Supabase", async () => {
    const client = Nestling.fromToken(btoa("parent@example.com\npassword"));
    expect(client.scoped).toBe(false);
    const signIn = spyOn(client.getClient().auth, "signInWithPassword").mockResolvedValue({
      data: { user: { id: "legacy" }, session: {} }, error: null,
    } as never);
    expect(await client.signIn()).toBe("legacy");
    expect(signIn).toHaveBeenCalledWith({ email: "parent@example.com", password: "password" });
  });
});
