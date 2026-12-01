import { describe, expect, spyOn, test } from "bun:test";
import { Nestling } from "./client.js";
import { AuthenticationError } from "./types.js";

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
