// The skill end to end: Alexa request in, Alexa speech and Supabase writes out, with an
// in-memory Supabase client.
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { TEST_TOKEN, createFakeSupabase, entriesOf, entryRow, intentEnvelope, slotValue, speech } from "./fakes.mjs";

process.env.NESTLING_API_TOKEN = TEST_TOKEN;
process.env.TIMEZONE = "UTC";
delete process.env.ALEXA_SKILL_ID;

const { handler } = await import("../dist/index.js");
const { setClientFactoryForTests, getLastEntry, getClient } = await import("../dist/supabase.js");

const T0 = Date.parse("2026-01-01T20:00:00.000Z");
const MIN = 60_000;

let fake;
function useFake(options = {}) {
  fake = createFakeSupabase({
    babies: [
      { id: "baby-1", nickname: "Ada", created_at: "2025-06-01T00:00:00Z" },
      { id: "baby-2", nickname: "Second", created_at: "2025-09-01T00:00:00Z" },
    ],
    ...options,
  });
  setClientFactoryForTests(() => fake.client);
  return fake;
}

beforeEach(() => useFake());

async function say(intent, slots) {
  return speech(await handler(intentEnvelope(intent, slots), {}));
}

function clock(t) {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  return { at: (minutes) => t.mock.timers.setTime(T0 + minutes * MIN) };
}

// ---------------------------------------------------------------------------
// Reading entries
// ---------------------------------------------------------------------------

test("getLastEntry parses the JSON string in entries.data", async () => {
  useFake({
    entries: [
      entryRow({
        id: "f1",
        type: "feed",
        timestamp: "2026-01-01T18:00:00.000Z",
        data: { type: "Bottle", amount: 120, side: "Left", timestamp: "2026-01-01T18:00:00.000Z" },
      }),
    ],
  });
  const entry = await getLastEntry("baby-1", "feed");
  assert.equal(entry.type, "Bottle");
  assert.equal(entry.amount, 120);
  assert.equal(entry.side, "Left");
  assert.equal(entry._timestamp, "2026-01-01T18:00:00.000Z");
  assert.equal(entry["0"], undefined, "not spread character by character");
});

test("getLastEntry returns the newest entry, and treats bad data as empty", async () => {
  useFake({
    entries: [
      entryRow({ id: "n1", type: "nappy", timestamp: "2026-01-01T10:00:00.000Z", data: { type: "Wet" } }),
      { ...entryRow({ id: "n2", type: "nappy", timestamp: "2026-01-01T11:00:00.000Z", data: {} }), data: "{not json" },
    ],
  });
  const entry = await getLastEntry("baby-1", "nappy");
  assert.deepEqual(entry, { _timestamp: "2026-01-01T11:00:00.000Z" });
  assert.equal(await getLastEntry("baby-1", "sleep"), null);
});

test("last feed and last nappy read the stored type", async (t) => {
  clock(t).at(0);
  useFake({
    entries: [
      entryRow({ id: "f1", type: "feed", timestamp: new Date(T0 - 90 * MIN).toISOString(), data: { type: "Bottle", amount: 90 } }),
      entryRow({ id: "n1", type: "nappy", timestamp: new Date(T0 - 30 * MIN).toISOString(), data: { type: "Both" } }),
    ],
  });
  assert.match(await say("LastFeedIntent"), /^Last Bottle was 1 hour and 30 minutes ago, at /);
  assert.equal(await say("LastNappyIntent"), "Last nappy was wet and dirty, 30 minutes ago.");
});

// ---------------------------------------------------------------------------
// Bottle, solids, nappy
// ---------------------------------------------------------------------------

test("a 4 ounce bottle is saved as 120 ml", async () => {
  const text = await say("LogBottleIntent", [slotValue("amount", "4"), slotValue("unit", "oz", "ounce")]);
  assert.equal(text, "Logged 120 ml bottle for Ada.");
  const [{ row, data }] = entriesOf(fake.db, "feed");
  assert.equal(row.baby_id, "baby-1");
  assert.equal(data.type, "Bottle");
  assert.equal(data.amount, 120);
  assert.equal(data.source, "manual");
});

test("a bottle in ml is saved as given", async () => {
  assert.equal(await say("LogBottleIntent", [slotValue("amount", "150"), slotValue("unit", "ml", "ml")]), "Logged 150 ml bottle for Ada.");
  assert.equal(await say("LogBottleIntent", [slotValue("amount", "90")]), "Logged 90 ml bottle for Ada.");
  assert.deepEqual(entriesOf(fake.db, "feed").map((e) => e.data.amount), [150, 90]);
});

test("a bottle with no amount is saved without one, and an unheard amount is not saved", async () => {
  assert.equal(await say("LogBottleIntent"), "Logged bottle feed for Ada.");
  assert.equal(entriesOf(fake.db, "feed")[0].data.amount, null);
  assert.match(await say("LogBottleIntent", [slotValue("amount", "?")]), /didn't catch the amount/);
  assert.equal(entriesOf(fake.db, "feed").length, 1);
});

test("nappy types are saved in the form the apps read", async () => {
  const cases = [
    [slotValue("nappyType", "Dirty"), "Dirty", "dirty"],
    [slotValue("nappyType", "poop", "dirty"), "Dirty", "dirty"],
    [slotValue("nappyType", "Wet"), "Wet", "wet"],
    [slotValue("nappyType", "pee", "wet"), "Wet", "wet"],
    [slotValue("nappyType", "Mixed", "wet and dirty"), "Both", "wet and dirty"],
    [slotValue("nappyType", "Mixed"), "Both", "wet and dirty"],
  ];
  for (const [slot, stored, spoken] of cases) {
    assert.equal(await say("LogNappyIntent", [slot]), `Logged ${spoken} nappy for Ada.`);
    assert.equal(entriesOf(fake.db, "nappy").at(-1).data.type, stored, slot.value);
  }
});

test("baby names and food are escaped for SSML", async () => {
  useFake({ babies: [{ id: "baby-1", nickname: `Ada & "Bo" <3 O'Neil`, created_at: "2025-06-01" }] });
  const name = "Ada &amp; &quot;Bo&quot; &lt;3 O&apos;Neil";
  assert.equal(await say("LogSolidsIntent", [slotValue("food", "mac & cheese <yum>")]), `Logged mac &amp; cheese &lt;yum&gt; for ${name}.`);
  // The stored note is plain text, not escaped
  assert.equal(entriesOf(fake.db, "feed")[0].data.notes, "Alexa: mac & cheese <yum>");
  assert.match(speech(await handler(intentEnvelope(undefined), {})), new RegExp(`for ${name}\\. What`));
});

test("entries are saved with a canonical source, never alexa", async (t) => {
  const c = clock(t);
  c.at(0);
  await say("LogNappyIntent", [slotValue("nappyType", "wet")]);
  await say("LogBottleIntent", [slotValue("amount", "100")]);
  await say("LogSolidsIntent", [slotValue("food", "banana")]);
  await say("StartSleepIntent");
  await say("StartNursingIntent", [slotValue("side", "left")]);
  c.at(20);
  await say("StopSleepIntent");
  await say("StopNursingIntent");
  const sources = fake.db.entries.map((row) => [JSON.parse(row.data).notes, JSON.parse(row.data).source]);
  assert.deepEqual(sources, [
    ["Alexa", "manual"],
    ["Alexa", "manual"],
    ["Alexa: banana", "manual"],
    ["Alexa", "timer"],
    ["Alexa", "timer"],
  ]);
});

test("each request looks up the baby once", async () => {
  await say("LogNappyIntent", [slotValue("nappyType", "wet")]);
  assert.equal(fake.log.selects.filter((s) => s.table === "babies").length, 1);
});

// ---------------------------------------------------------------------------
// Sleep timer
// ---------------------------------------------------------------------------

test("sleep timer: start, pause, resume, stop subtracts the pause", async (t) => {
  const c = clock(t);
  c.at(0);
  assert.match(await say("StartSleepIntent"), /^Started sleep timer at /);
  let [{ row, data }] = entriesOf(fake.db, "sleep");
  assert.equal(data.isActive, true);
  assert.equal(data.start, new Date(T0).toISOString());
  assert.equal(row.start_at, new Date(T0).toISOString());
  assert.equal(row.baby_id, "baby-1");

  assert.match(await say("StartSleepIntent"), /already running/);
  assert.equal(entriesOf(fake.db, "sleep").length, 1);

  c.at(30);
  assert.match(await say("PauseSleepIntent"), /^Sleep timer paused/);
  assert.equal(entriesOf(fake.db, "sleep")[0].data.pausedAt, new Date(T0 + 30 * MIN).toISOString());
  assert.match(await say("PauseSleepIntent"), /already paused/);

  c.at(45);
  assert.match(await say("ResumeSleepIntent"), /^Sleep timer resumed/);
  ({ data } = entriesOf(fake.db, "sleep")[0]);
  assert.equal(data.pausedAt, undefined);
  assert.equal(data.pausedMs, 15 * MIN);
  assert.match(await say("ResumeSleepIntent"), /not paused/);

  c.at(100);
  const text = await say("StopSleepIntent");
  assert.match(text, /, 1 hour and 25 minutes\.$/); // 100 minutes less a 15 minute pause
  ({ row, data } = entriesOf(fake.db, "sleep")[0]);
  assert.equal(data.isActive, false);
  assert.equal(data.durationMinutes, 85);
  assert.equal(data.end, new Date(T0 + 100 * MIN).toISOString());
  assert.equal(row.end_at, data.end);
  assert.equal(data.pausedAt, undefined, "pause fields removed when stopped");
  assert.equal(data.pausedMs, undefined);
  assert.equal(data.source, "timer");

  assert.match(await say("StopSleepIntent"), /No sleep timer is running/);
});

test("sleep stopped while paused ends when the pause began", async (t) => {
  const c = clock(t);
  c.at(0);
  await say("StartSleepIntent");
  c.at(10);
  await say("PauseSleepIntent");
  c.at(20);
  await say("ResumeSleepIntent");
  c.at(60);
  await say("PauseSleepIntent");
  c.at(90);
  assert.match(await say("StopSleepIntent"), /, 50 minutes\.$/); // 60 minutes less a 10 minute pause
  const { row, data } = entriesOf(fake.db, "sleep")[0];
  assert.equal(data.end, new Date(T0 + 60 * MIN).toISOString());
  assert.equal(row.end_at, data.end);
  assert.equal(data.durationMinutes, 50);
});

test("stopping a timer started by an older version fixes its source", async (t) => {
  clock(t).at(60);
  useFake({
    entries: [
      entryRow({
        id: "s1",
        type: "sleep",
        timestamp: new Date(T0).toISOString(),
        data: { type: "sleep", start: new Date(T0).toISOString(), end: null, source: "alexa", isActive: true },
      }),
    ],
  });
  assert.match(await say("StopSleepIntent"), /, 1 hour\.$/);
  assert.equal(entriesOf(fake.db, "sleep")[0].data.source, "timer");
});

// ---------------------------------------------------------------------------
// Nursing timer
// ---------------------------------------------------------------------------

test("nursing timer: start, switch sides, stop saves the duration", async (t) => {
  const c = clock(t);
  c.at(0);
  assert.match(await say("StartNursingIntent", [slotValue("side", "Left", "left")]), /^Started nursing on left side at /);
  let [{ data }] = entriesOf(fake.db, "feed");
  assert.equal(data.type, "Breastfeeding");
  assert.equal(data.side, "Left");
  assert.equal(data.isActive, true);
  assert.equal(data.duration, null);

  assert.match(await say("StartNursingIntent"), /already being tracked/);
  assert.equal(entriesOf(fake.db, "feed").length, 1);

  c.at(8);
  assert.match(await say("SwitchSidesIntent"), /^Switched to right side/);
  assert.equal(entriesOf(fake.db, "feed")[0].data.side, "Right");

  c.at(15);
  assert.equal(await say("StopNursingIntent"), "Logged 15 minutes breastfeed on right side for Ada.");
  ({ data } = entriesOf(fake.db, "feed")[0]);
  assert.equal(data.isActive, false);
  assert.equal(data.duration, 15 * 60);
  assert.equal(data.source, "timer");

  assert.match(await say("StopNursingIntent"), /No nursing session is active/);
  assert.match(await say("SwitchSidesIntent"), /No nursing session is active/);
});

test("nursing on both sides does not switch", async (t) => {
  clock(t).at(0);
  await say("StartNursingIntent");
  assert.match(await say("SwitchSidesIntent"), /already set to both sides/);
  assert.equal(entriesOf(fake.db, "feed")[0].data.side, "Both");
});

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

test("a failed sign-in is not kept: the next request signs in again", async () => {
  useFake({
    signIn: (_credentials, attempt) =>
      attempt === 1
        ? { data: { session: null }, error: { message: "network down" } }
        : { data: { session: { expires_at: Math.floor(Date.now() / 1000) + 3600, expires_in: 3600 } }, error: null },
  });
  await assert.rejects(getClient(), /Auth failed: network down/);
  // The skill turns the error into a spoken apology instead of crashing
  assert.match(await say("LogNappyIntent", [slotValue("nappyType", "wet")]), /^Logged wet nappy/);
  assert.equal(fake.log.signIns, 2);
});

test("the API token is decoded into email and password", async () => {
  let seen;
  useFake({
    signIn: (credentials) => {
      seen = credentials;
      return { data: { session: { expires_at: Math.floor(Date.now() / 1000) + 3600 } }, error: null };
    },
  });
  await getClient();
  assert.deepEqual(seen, { email: "test@example.com", password: "secret" });
});

test("a valid session is reused, and one near expiry is replaced", async (t) => {
  const c = clock(t);
  c.at(0);
  const now = () => Math.floor(Date.now() / 1000);
  useFake({ signIn: () => ({ data: { session: { expires_at: now() + 3600 } }, error: null }) });
  const first = await getClient();
  c.at(30);
  assert.equal(await getClient(), first);
  assert.equal(fake.log.signIns, 1);
  // 59 minutes in, the token has 60 seconds left: inside the 120 second margin
  c.at(59);
  await getClient();
  assert.equal(fake.log.signIns, 2);
});

test("an expired token is replaced even if the client was created earlier", async (t) => {
  const c = clock(t);
  c.at(0);
  useFake({
    signIn: () => ({ data: { session: { expires_at: Math.floor(Date.now() / 1000) + 600 } }, error: null }),
  });
  await say("LogNappyIntent", [slotValue("nappyType", "wet")]);
  c.at(15); // token expired 5 minutes ago (Lambda was frozen)
  await say("LogNappyIntent", [slotValue("nappyType", "dirty")]);
  assert.equal(fake.log.signIns, 2);
  assert.equal(entriesOf(fake.db, "nappy").length, 2);
});

test("a missing API token gives a spoken error, not a crash", async () => {
  const saved = process.env.NESTLING_API_TOKEN;
  delete process.env.NESTLING_API_TOKEN;
  try {
    assert.match(await say("LogNappyIntent", [slotValue("nappyType", "wet")]), /something went wrong/);
  } finally {
    process.env.NESTLING_API_TOKEN = saved;
  }
});
