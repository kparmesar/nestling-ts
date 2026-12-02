// Scoped API keys (nst_live_…): the skill talks only to the Nestling API, never to Supabase.
// Legacy base64 tokens are covered by handlers.test.mjs and keep the direct Supabase path.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { SCOPED_KEY, createFakeApi, entriesOf, entryRow, intentEnvelope, slotValue, speech } from "./fakes.mjs";

process.env.NESTLING_API_TOKEN = SCOPED_KEY;
process.env.TIMEZONE = "UTC";
delete process.env.ALEXA_SKILL_ID;
delete process.env.NESTLING_API_BASE_URL;

const { handler } = await import("../dist/index.js");
const { setClientFactoryForTests, setFetchForTests, getBaby, insertEntry, updateEntry, findActiveEntry, getLastEntry } =
  await import("../dist/supabase.js");

const T0 = Date.parse("2026-01-01T20:00:00.000Z");
const MIN = 60_000;

// Any use of Supabase fails the test
let supabaseUsed = 0;
setClientFactoryForTests(() => {
  supabaseUsed += 1;
  throw new Error("Supabase must not be used with a scoped key");
});

let api;
function useApi(options = {}) {
  api = createFakeApi({
    babies: [
      { id: "baby-2", nickname: "Second", created_at: "2025-09-01T00:00:00Z" },
      { id: "baby-1", nickname: "Ada", created_at: "2025-06-01T00:00:00Z" },
    ],
    ...options,
  });
  setFetchForTests(api.fetch);
  return api;
}

beforeEach(() => {
  process.env.NESTLING_API_TOKEN = SCOPED_KEY;
  supabaseUsed = 0;
  useApi();
});

async function say(intent, slots) {
  return speech(await handler(intentEnvelope(intent, slots), {}));
}

function clock(t) {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  return { at: (minutes) => t.mock.timers.setTime(T0 + minutes * MIN) };
}

test("getBaby returns the oldest baby from the API, with the key as a bearer token", async () => {
  assert.deepEqual(await getBaby(), { id: "baby-1", name: "Ada" });
  const [request] = api.log.requests;
  assert.equal(request.method, "GET");
  assert.equal(request.path, "/v1/babies");
  assert.equal(request.auth, `Bearer ${SCOPED_KEY}`);
  assert.equal(supabaseUsed, 0);
});

test("the API base URL can be changed, and a trailing slash is ignored", async () => {
  const seen = [];
  setFetchForTests((input, init) => {
    seen.push(input);
    return api.fetch(input.replace("https://staging.example.com", "https://mcp.nestling-app.com"), init);
  });
  process.env.NESTLING_API_BASE_URL = "https://staging.example.com/";
  try {
    await getBaby();
  } finally {
    delete process.env.NESTLING_API_BASE_URL;
  }
  assert.deepEqual(seen, ["https://staging.example.com/v1/babies"]);
});

test("insertEntry posts the row the apps store, and the server sets updated_at", async () => {
  const id = await insertEntry("baby-1", "nappy", { type: "Wet", timestamp: "2026-01-01T10:00:00.000Z" });
  const post = api.log.requests.find((r) => r.method === "POST");
  assert.equal(post.path, "/v1/entries");
  assert.equal(post.body.id, id);
  assert.equal(post.body.baby_id, "baby-1");
  assert.equal(post.body.type, "nappy");
  assert.equal(post.body.timestamp, "2026-01-01T10:00:00.000Z");
  assert.equal(post.body.updated_at, undefined);
  assert.equal(typeof post.body.data, "string", "data is a JSON string, as the apps store it");
  assert.deepEqual(JSON.parse(post.body.data), { id, babyId: "baby-1", type: "Wet", timestamp: "2026-01-01T10:00:00.000Z", updatedAt: JSON.parse(post.body.data).updatedAt });
});

test("findActiveEntry asks for the 5 newest entries and finds the running timer", async () => {
  useApi({
    entries: [
      entryRow({ id: "s1", type: "sleep", timestamp: "2026-01-01T08:00:00.000Z", data: { isActive: false } }),
      entryRow({ id: "s2", type: "sleep", timestamp: "2026-01-01T09:00:00.000Z", data: { isActive: true, start: "2026-01-01T09:00:00.000Z" } }),
      entryRow({ id: "f1", type: "feed", timestamp: "2026-01-01T09:30:00.000Z", data: { isActive: true } }),
    ],
  });
  const active = await findActiveEntry("baby-1", "sleep");
  assert.equal(active.id, "s2");
  assert.equal(active.data.start, "2026-01-01T09:00:00.000Z");
  assert.deepEqual(api.log.requests[0].query, { baby_id: "baby-1", type: "sleep", order: "timestamp.desc", limit: "5" });
  assert.equal(await findActiveEntry("baby-1", "feed").then((e) => e.id), "f1");
});

test("findActiveEntry fails loudly instead of reporting no timer", async () => {
  process.env.NESTLING_API_TOKEN = "nst_live_" + "00".repeat(24); // revoked
  await assert.rejects(findActiveEntry("baby-1", "sleep"), /Nestling API 401/);
  // So starting sleep cannot add a second timer when the check fails
  assert.match(await say("StartSleepIntent"), /something went wrong/);
  assert.equal(api.db.entries.length, 0);
});

test("getLastEntry returns the newest entry with its timestamp", async () => {
  useApi({
    entries: [
      entryRow({ id: "f1", type: "feed", timestamp: "2026-01-01T17:00:00.000Z", data: { type: "Solids" } }),
      entryRow({ id: "f2", type: "feed", timestamp: "2026-01-01T18:00:00.000Z", data: { type: "Bottle", amount: 120 } }),
    ],
  });
  const entry = await getLastEntry("baby-1", "feed");
  assert.equal(entry.type, "Bottle");
  assert.equal(entry.amount, 120);
  assert.equal(entry._timestamp, "2026-01-01T18:00:00.000Z");
  assert.equal(api.log.requests[0].query.limit, "1");
  assert.equal(await getLastEntry("baby-1", "nappy"), null);
});

test("updateEntry patches a running timer through /v1/active-timers", async () => {
  useApi({ entries: [entryRow({ id: "s1", type: "sleep", timestamp: "2026-01-01T09:00:00.000Z", data: { isActive: true } })] });
  await updateEntry("s1", { id: "s1", babyId: "baby-1", isActive: false, end: "2026-01-01T10:00:00.000Z" }, { endAt: "2026-01-01T10:00:00.000Z" });
  const patch = api.log.requests.find((r) => r.method === "PATCH");
  assert.equal(patch.path, "/v1/active-timers/s1");
  assert.equal(patch.body.end_at, "2026-01-01T10:00:00.000Z");
  assert.equal(patch.body.updated_at, undefined);
  assert.equal(JSON.parse(patch.body.data).isActive, false);
  assert.equal(JSON.parse(api.db.entries[0].data).isActive, false);
});

test("updateEntry cannot change a saved entry", async () => {
  useApi({ entries: [entryRow({ id: "s1", type: "sleep", timestamp: "2026-01-01T09:00:00.000Z", data: { isActive: false } })] });
  await assert.rejects(updateEntry("s1", { isActive: true }), /Failed to update entry: Nestling API 403/);
});

test("sleep timer end to end: start, pause, resume, stop", async (t) => {
  const c = clock(t);
  c.at(0);
  assert.match(await say("StartSleepIntent"), /^Started sleep timer at /);
  assert.match(await say("StartSleepIntent"), /already running/);
  c.at(30);
  assert.match(await say("PauseSleepIntent"), /^Sleep timer paused/);
  c.at(45);
  assert.match(await say("ResumeSleepIntent"), /^Sleep timer resumed/);
  c.at(100);
  assert.match(await say("StopSleepIntent"), /, 1 hour and 25 minutes\.$/);
  const [{ row, data }] = entriesOf(api.db, "sleep");
  assert.equal(data.isActive, false);
  assert.equal(data.durationMinutes, 85);
  assert.equal(row.end_at, new Date(T0 + 100 * MIN).toISOString());
  assert.equal(row.baby_id, "baby-1");
  assert.match(await say("StopSleepIntent"), /No sleep timer is running/);
  assert.equal(supabaseUsed, 0);
});

test("nursing, bottle, nappy and last-feed intents work with a scoped key", async (t) => {
  const c = clock(t);
  c.at(0);
  await say("StartNursingIntent", [slotValue("side", "left", "Left")]);
  c.at(10);
  await say("SwitchSidesIntent");
  c.at(20);
  assert.match(await say("StopNursingIntent"), /20 minutes/);
  assert.equal(await say("LogBottleIntent", [slotValue("amount", "4"), slotValue("unit", "oz", "ounce")]), "Logged 120 ml bottle for Ada.");
  assert.equal(await say("LogNappyIntent", [slotValue("nappyType", "Dirty")]), "Logged dirty nappy for Ada.");
  c.at(50);
  assert.match(await say("LastFeedIntent"), /^Last Bottle was 30 minutes ago/);
  assert.equal(entriesOf(api.db, "feed").length, 2);
  assert.equal(entriesOf(api.db, "nappy")[0].data.type, "Dirty");
  assert.equal(supabaseUsed, 0);
});

test("an account with no babies gets a spoken error", async () => {
  useApi({ members: [] });
  assert.match(await say("LogNappyIntent", [slotValue("nappyType", "wet")]), /something went wrong|No babies/i);
});
