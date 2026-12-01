/** Parsing and formatting for cli.ts that does not touch the terminal, files or network. */
import { NestlingError } from "../types.js";
import { isValidTimeZone } from "../time.js";

// ── Arguments ──

/** Options followed by a value. Any other "--option" is a switch. */
const VALUE_OPTIONS = new Set([
  "--baby", "--tz", "--days", "--start", "--end", "--at", "--type",
  "--amount", "--duration", "--side", "--notes", "--text", "--tags",
]);

export interface ParsedArgs {
  command: string | undefined;
  subcommand: string | undefined;
  /** Value of an option. The first one wins when it is repeated. */
  getFlag: (option: string) => string | undefined;
  json: boolean;
}

/** Options can appear anywhere, including before the command. */
export function parseArgs(args: string[]): ParsedArgs {
  const words: string[] = [];
  const values = new Map<string, string | undefined>();
  let json = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (VALUE_OPTIONS.has(arg)) {
      i += 1;
      if (args[i] === undefined && (arg === "--days" || arg === "--tz")) {
        throw invalid(`${arg} needs a value`, `For example: ${arg === "--days" ? "--days 7" : "--tz Europe/London"}`);
      }
      if (!values.has(arg)) values.set(arg, args[i]);
    } else if (arg === "--json") {
      json = true;
    } else if (!arg.startsWith("-")) {
      words.push(arg);
    }
  }

  return { command: words[0], subcommand: words[1], getFlag: (option) => values.get(option), json };
}

function invalid(message: string, recovery: string): NestlingError {
  return new NestlingError(message, "validation", false, recovery);
}

/** Value of --days: a whole number above 0. */
export function parseDays(value: string): number {
  const days = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(days) || days <= 0) {
    throw invalid("--days must be a whole number above 0", "For example: --days 7");
  }
  return days;
}

export function parseTags(value: string): string[] {
  return value.split(",").map((tag) => tag.trim()).filter(Boolean);
}

export function checkTimeZone(value: string): string {
  if (!isValidTimeZone(value)) {
    throw invalid(`Unknown time zone: ${value}`, "Use a name such as Europe/London.");
  }
  return value;
}

// ── Formatting ──

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

export function ageString(birthDate: string, now = new Date()): string {
  // Read "YYYY-MM-DD" as a local date. Date would read it as UTC, which can be the day before.
  const parts = birthDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const birth = parts ? new Date(+parts[1], +parts[2] - 1, +parts[3]) : new Date(birthDate);

  let months = (now.getFullYear() - birth.getFullYear()) * 12 + (now.getMonth() - birth.getMonth());
  if (now.getDate() < birth.getDate()) months -= 1; // this month is not complete yet

  if (months < 1) {
    // Calendar days, so a clock change does not lose one
    const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    return `${plural(Math.round((day(now) - day(birth)) / (24 * 60 * 60 * 1000)), "day")} old`;
  }
  if (months < 24) return `${plural(months, "month")} old`;
  const years = Math.floor(months / 12);
  const rem = months % 12;
  return rem > 0 ? `${years}y ${rem}m old` : `${years}y old`;
}

// ── Terminal input ──

/**
 * Removes terminal escape sequences (arrow keys, the markers around pasted text) from typed
 * input. Keeps its place between calls, because a sequence can be split across chunks.
 */
export function createEscapeFilter(): (chunk: string) => string {
  // "csi": ESC [ … up to a letter or ~    "ss3": ESC O and one character
  // "osc": ESC ] … up to BEL or ESC \
  let state: "text" | "esc" | "csi" | "ss3" | "osc" = "text";

  return (chunk) => {
    let text = "";
    for (const char of chunk) {
      if (char === "\u001b") {
        state = "esc";
      } else if (state !== "text" && char < " ") {
        // Enter, Ctrl-C and similar always work. BEL only ends a sequence.
        state = "text";
        if (char !== "\u0007") text += char;
      } else if (state === "esc") {
        state = char === "[" ? "csi" : char === "O" ? "ss3" : char === "]" ? "osc" : "text";
      } else if (state === "csi") {
        if (char >= "@" && char <= "~") state = "text";
      } else if (state === "ss3") {
        state = "text";
      } else if (state === "text") {
        text += char;
      }
    }
    // A chunk of only ESC is the Escape key, not the start of a sequence
    if (chunk === "\u001b") state = "text";
    return text;
  };
}
