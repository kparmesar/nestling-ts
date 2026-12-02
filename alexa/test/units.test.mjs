// Pure helpers: slot normalization, SSML escaping, spoken times and durations, and the
// interaction model that feeds them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { bottleMl, normalizeNappyType, normalizeSide, spokenNappyType, spokenSide } from "../dist/normalize.js";
import { escapeSsml } from "../dist/ssml.js";
import { addPause, minutesAgo, sleepResult, spokenDuration } from "../dist/time.js";

const model = JSON.parse(readFileSync(new URL("../skill/interactionModel.json", import.meta.url), "utf8"))
  .interactionModel.languageModel;

test("nappy type is case-insensitive and maps synonyms", () => {
  for (const spoken of ["Dirty", "DIRTY", " dirty ", "Poop", "poo", "Soiled", "number two"]) {
    assert.equal(normalizeNappyType(spoken), "Dirty", spoken);
  }
  for (const spoken of ["Wet", "wet", "WET", "wee", "pee", undefined, ""]) {
    assert.equal(normalizeNappyType(spoken), "Wet", String(spoken));
  }
  for (const spoken of ["Mixed", "Both", "Wet and Dirty", "dirty and wet", "pee and poo"]) {
    assert.equal(normalizeNappyType(spoken), "Both", spoken);
  }
  assert.equal(spokenNappyType("Both"), "wet and dirty");
  assert.equal(spokenNappyType("Dirty"), "dirty");
});

test("every NAPPY_TYPE value and synonym normalizes to the matching type", () => {
  const expected = { wet: "Wet", dirty: "Dirty", both: "Both" };
  const type = model.types.find((t) => t.name === "NAPPY_TYPE");
  for (const value of type.values) {
    for (const spoken of [value.name.value, ...(value.name.synonyms ?? [])]) {
      // "wee" and "pee" are not in the switch: entity resolution sends the canonical value
      // instead, and the default is Wet anyway.
      assert.equal(normalizeNappyType(spoken), expected[value.id], spoken);
    }
  }
});

test("feed side is case-insensitive and defaults to both", () => {
  assert.equal(normalizeSide("Left"), "Left");
  assert.equal(normalizeSide("right side"), "Right");
  assert.equal(normalizeSide("BOTH"), "Both");
  assert.equal(normalizeSide(undefined), "Both");
  assert.equal(spokenSide("Left"), "left side");
  assert.equal(spokenSide("Both"), "both sides");
});

test("bottle amount converts ounces to ml and passes ml through", () => {
  assert.equal(bottleMl("4", "oz"), 120);
  assert.equal(bottleMl("4", "ounce"), 120);
  assert.equal(bottleMl("4", "Ounces"), 120);
  assert.equal(bottleMl("4", "fluid ounces"), 120);
  assert.equal(bottleMl("2.5", "oz"), 75);
  assert.equal(bottleMl("120", "ml"), 120);
  assert.equal(bottleMl("120", undefined), 120);
  assert.equal(bottleMl(undefined, "oz"), undefined); // "log a bottle"
  assert.equal(bottleMl("?", "ml"), null); // Alexa did not hear a number
  assert.equal(bottleMl("0", "ml"), null);
  assert.equal(bottleMl("-5", "oz"), null);
});

test("every VOLUME_UNIT value and synonym gives the right ml amount", () => {
  const type = model.types.find((t) => t.name === "VOLUME_UNIT");
  const perUnit = { ml: 1, oz: 30 };
  for (const value of type.values) {
    for (const spoken of [value.name.value, ...(value.name.synonyms ?? [])]) {
      assert.equal(bottleMl("4", spoken), 4 * perUnit[value.id], spoken);
    }
  }
});

test("bottle utterances with an amount also carry a unit slot, so ounces are not logged as ml", () => {
  const intent = model.intents.find((i) => i.name === "LogBottleIntent");
  assert.deepEqual(
    intent.slots.map((s) => [s.name, s.type]),
    [
      ["amount", "AMAZON.NUMBER"],
      ["unit", "VOLUME_UNIT"],
    ],
  );
  const withAmount = intent.samples.filter((s) => s.includes("{amount}"));
  assert.ok(withAmount.some((s) => s.includes("{amount} {unit}")), "an '{amount} {unit}' utterance exists");
  for (const sample of withAmount) {
    // A fixed unit word is fine only for ml, which is the default
    assert.ok(sample.includes("{unit}") || /\{amount\} ml\b/.test(sample), `"${sample}" needs {unit}`);
    assert.doesNotMatch(sample, /\b(oz|ounces?)\b/, `"${sample}" names ounces without {unit}`);
  }
});

test("every slot used in a sample is declared on its intent", () => {
  for (const intent of model.intents) {
    const declared = new Set((intent.slots ?? []).map((s) => s.name));
    for (const sample of intent.samples ?? []) {
      for (const [, name] of sample.matchAll(/\{(\w+)\}/g)) {
        assert.ok(declared.has(name), `${intent.name}: "${sample}" uses undeclared {${name}}`);
      }
    }
  }
});

test("SSML escaping covers all five XML special characters", () => {
  assert.equal(escapeSsml(`Tom & "Jerry" <b>'s</b>`), "Tom &amp; &quot;Jerry&quot; &lt;b&gt;&apos;s&lt;/b&gt;");
  assert.equal(escapeSsml("plain"), "plain");
  assert.equal(escapeSsml("&amp;"), "&amp;amp;"); // escaped once, not decoded
});

test("spoken duration rounds to minutes before splitting hours", () => {
  assert.equal(spokenDuration(60 * 60), "1 hour");
  assert.equal(spokenDuration(59 * 60 + 45), "1 hour"); // 59.75 min rounds to 60, not "0 hours 60 minutes"
  assert.equal(spokenDuration(119 * 60 + 40), "2 hours"); // not "1 hour and 60 minutes"
  assert.equal(spokenDuration(90 * 60), "1 hour and 30 minutes");
  assert.equal(spokenDuration(61 * 60), "1 hour and 1 minute");
  assert.equal(spokenDuration(150 * 60), "2 hours and 30 minutes");
  assert.equal(spokenDuration(60), "1 minute");
  assert.equal(spokenDuration(25 * 60), "25 minutes");
  assert.equal(spokenDuration(10), "0 minutes");
  for (let s = 0; s < 6 * 3600; s += 7) {
    assert.doesNotMatch(spokenDuration(s), /\b60 minutes\b/, `${s}s`);
  }
});

test("minutes ago never says 60 minutes", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T12:00:00Z") });
  const ago = (min) => minutesAgo(new Date(Date.now() - min * 60_000).toISOString());
  assert.equal(ago(0.2), "just now");
  assert.equal(ago(1), "1 minute ago");
  assert.equal(ago(59.6), "1 hour ago");
  assert.equal(ago(60), "1 hour ago");
  assert.equal(ago(119.7), "2 hours ago");
  assert.equal(ago(125), "2 hours and 5 minutes ago");
});

test("sleep result subtracts finished pauses and a pause still running", () => {
  const start = "2026-01-01T20:00:00.000Z";
  const now = new Date("2026-01-01T22:00:00.000Z");
  // Two hours, 15 minutes of finished pauses
  assert.deepEqual(sleepResult(start, now, undefined, 15 * 60_000), {
    end: now.toISOString(),
    seconds: 105 * 60,
  });
  // Stopped while paused: ends when the pause began
  assert.deepEqual(sleepResult(start, now, "2026-01-01T21:30:00.000Z", 10 * 60_000), {
    end: "2026-01-01T21:30:00.000Z",
    seconds: 80 * 60,
  });
  // Bad pause values are ignored, and the result is never negative
  assert.equal(sleepResult(start, now, "not a date", "x").seconds, 120 * 60);
  assert.equal(sleepResult(start, now, undefined, 10 * 3600_000).seconds, 0);
});

test("addPause adds the pause that just ended to the total", () => {
  const now = new Date("2026-01-01T21:10:00.000Z");
  assert.equal(addPause(undefined, "2026-01-01T21:00:00.000Z", now), 10 * 60_000);
  assert.equal(addPause(5 * 60_000, "2026-01-01T21:00:00.000Z", now), 15 * 60_000);
  assert.equal(addPause(5 * 60_000, "2026-01-01T22:00:00.000Z", now), 5 * 60_000); // pause in the future
});
