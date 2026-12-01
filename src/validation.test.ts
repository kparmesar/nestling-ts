import { describe, expect, test } from "bun:test";

import { InvalidDateRangeError, NestlingError } from "./types.js";
import {
  isIsoDateTimeString,
  normalizeIsoDateTime,
  validateDateRange,
  validateNonNegativeNumber,
} from "./validation.js";

describe("isIsoDateTimeString", () => {
  test("accepts ISO timestamps with a timezone", () => {
    expect(isIsoDateTimeString("2026-05-08T14:30:00Z")).toBe(true);
    expect(isIsoDateTimeString("2026-05-08T14:30:00+10:00")).toBe(true);
    expect(isIsoDateTimeString("2026-05-08T14:30Z")).toBe(true);
  });

  test("rejects non-ISO or timezone-less timestamps", () => {
    expect(isIsoDateTimeString("2026-05-08T14:30:00")).toBe(false);
    expect(isIsoDateTimeString("May 8 2026 14:30")).toBe(false);
  });
});

test("normalizeIsoDateTime canonicalizes valid timestamps", () => {
  expect(normalizeIsoDateTime("2026-05-08T14:30:00+02:00", "timestamp")).toBe(
    "2026-05-08T12:30:00.000Z",
  );
});

test("validateDateRange rejects invalid dates", () => {
  expect(() =>
    validateDateRange({
      start: new Date("not-a-date"),
      end: new Date("2026-05-08T14:30:00Z"),
    }),
  ).toThrow(InvalidDateRangeError);
});

test("validateDateRange rejects reversed ranges", () => {
  expect(() =>
    validateDateRange({
      start: new Date("2026-05-08T15:30:00Z"),
      end: new Date("2026-05-08T14:30:00Z"),
    }),
  ).toThrow(InvalidDateRangeError);
});

test("validateNonNegativeNumber rejects negative values", () => {
  expect(() => validateNonNegativeNumber(-1, "amountMl")).toThrow(NestlingError);
});

test("dates that do not exist are rejected, not moved to the next month", () => {
  for (const date of ["2026-02-30", "2026-02-31", "2026-04-31", "2026-02-29"]) {
    expect(isIsoDateTimeString(`${date}T10:00:00Z`)).toBe(false);
    expect(isIsoDateTimeString(`${date}T10:00:00-05:00`)).toBe(false);
    expect(() => normalizeIsoDateTime(`${date}T10:00:00Z`, "timestamp")).toThrow(NestlingError);
  }
  expect(isIsoDateTimeString("2028-02-29T10:00:00Z")).toBe(true);
  // The date is checked as written, even when UTC falls on another day
  expect(normalizeIsoDateTime("2026-02-28T23:30:00-05:00", "timestamp")).toBe("2026-03-01T04:30:00.000Z");
});
