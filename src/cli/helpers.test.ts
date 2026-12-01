import { describe, expect, test } from "bun:test";
import { ageString, checkTimeZone, createEscapeFilter, parseArgs, parseDays, parseTags } from "./helpers.js";

describe("parseArgs", () => {
  test("finds the command when options come first", () => {
    const parsed = parseArgs(["--baby", "Eloise", "--json", "--tz", "Europe/London", "sleep", "history", "--days", "3"]);
    expect(parsed.command).toBe("sleep");
    expect(parsed.subcommand).toBe("history");
    expect(parsed.getFlag("--baby")).toBe("Eloise");
    expect(parsed.getFlag("--tz")).toBe("Europe/London");
    expect(parsed.getFlag("--days")).toBe("3");
    expect(parsed.json).toBe(true);
  });

  test("keeps working when options come last", () => {
    const parsed = parseArgs(["nappy", "log", "--at", "now", "--type", "Wet", "--baby", "Ada"]);
    expect([parsed.command, parsed.subcommand]).toEqual(["nappy", "log"]);
    expect(parsed.getFlag("--baby")).toBe("Ada");
    expect(parsed.json).toBe(false);
  });

  test("does not read an option's value as a command or option", () => {
    const parsed = parseArgs(["--baby", "sleep", "diary", "log", "--text", "--json"]);
    expect(parsed.command).toBe("diary");
    expect(parsed.getFlag("--text")).toBe("--json");
    expect(parsed.json).toBe(false);
  });

  test("the first of a repeated option wins", () => {
    expect(parseArgs(["--baby", "Ada", "--baby", "Theo"]).getFlag("--baby")).toBe("Ada");
  });

  test("--days and --tz need a value", () => {
    expect(() => parseArgs(["sleep", "--days"])).toThrow("needs a value");
    expect(() => parseArgs(["sleep", "--tz"])).toThrow("needs a value");
  });
});

test("parseDays accepts only whole numbers above 0", () => {
  expect(parseDays("30")).toBe(30);
  for (const bad of ["0", "-1", "abc", "1.5", "7d", "", "Infinity"]) {
    expect(() => parseDays(bad)).toThrow("--days");
  }
});

test("parseTags drops empty tags", () => {
  expect(parseTags("milestone, ,funny,,")).toEqual(["milestone", "funny"]);
});

test("checkTimeZone rejects unknown zones", () => {
  expect(checkTimeZone("Europe/London")).toBe("Europe/London");
  expect(() => checkTimeZone("London")).toThrow("Unknown time zone");
});

describe("ageString", () => {
  const on = (y: number, m: number, d: number) => new Date(y, m - 1, d, 9);

  test("counts days until the first full month", () => {
    expect(ageString("2026-01-31", on(2026, 2, 1))).toBe("1 day old");
    expect(ageString("2026-01-31", on(2026, 1, 31))).toBe("0 days old");
    expect(ageString("2026-01-15", on(2026, 2, 14))).toBe("30 days old");
  });

  test("counts full months and years", () => {
    expect(ageString("2026-01-15", on(2026, 2, 15))).toBe("1 month old");
    expect(ageString("2026-01-15", on(2026, 4, 14))).toBe("2 months old");
    expect(ageString("2024-01-15", on(2026, 1, 14))).toBe("23 months old");
    expect(ageString("2024-01-15", on(2026, 1, 15))).toBe("2y old");
    expect(ageString("2024-01-15", on(2026, 4, 20))).toBe("2y 3m old");
  });
});

describe("createEscapeFilter", () => {
  test("keeps pasted text and drops the paste markers", () => {
    expect(createEscapeFilter()("\u001b[200~abc123==\u001b[201~\r")).toBe("abc123==\r");
  });

  test("drops arrow keys, function keys and OSC sequences", () => {
    expect(createEscapeFilter()("a\u001b[Ab\u001bOPc\u001b[1;5Cd\u001b]0;title\u0007e\u001b]0;t\u001b\\f")).toBe("abcdef");
  });

  test("handles a sequence split across chunks", () => {
    const filter = createEscapeFilter();
    expect(filter("\u001b[20") + filter("0~abc")).toBe("abc");
  });

  test("a lone Escape key does not swallow the next key", () => {
    const filter = createEscapeFilter();
    expect(filter("\u001b") + filter("a")).toBe("a");
  });

  test("Enter and Ctrl-C work inside an unfinished sequence", () => {
    expect(createEscapeFilter()("\u001b[\r")).toBe("\r");
    expect(createEscapeFilter()("\u001b]\u0003")).toBe("\u0003");
  });
});
