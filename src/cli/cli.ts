#!/usr/bin/env bun
import { Nestling } from "../client.js";
import type { FeedSide, FeedType, NappyType } from "../types.js";
import { NestlingError } from "../types.js";
import { parseUserDateTime } from "../parseDateTime.js";
import { ageString, checkTimeZone, createEscapeFilter, parseArgs, parseDays, parseTags } from "./helpers.js";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

// ── Config file ──

const CONFIG_DIR = path.join(os.homedir(), ".config", "nestling");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

interface Config {
  apiToken: string;
  timezone?: string;
}

const FEED_TYPES = ["Breastfeeding", "Bottle", "Solids", "Expressing"] as const;
const FEED_SIDES = ["Left", "Right", "Both"] as const;
const NAPPY_TYPES = ["Wet", "Dirty", "Both"] as const;

async function askLine(question: string): Promise<string> {
  const rl = await import("readline");
  const iface = rl.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise((resolve) => iface.question(question, (answer: string) => resolve(answer.trim())));
  } finally {
    iface.close();
  }
}

async function askHiddenLine(question: string): Promise<string> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
    return askLine(question);
  }

  process.stdout.write(question);
  process.stdin.resume();
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");

  return await new Promise((resolve, reject) => {
    let answer = "";
    const removeEscapes = createEscapeFilter();

    const cleanup = () => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };

    const onData = (chunk: string | Buffer) => {
      const text = removeEscapes(chunk.toString());

      for (const char of text) {
        if (char === "\u0003") {
          cleanup();
          reject(new Error("Cancelled"));
          return;
        }

        if (char === "\r" || char === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(answer.trim());
          return;
        }

        if (char === "\u007f" || char === "\b") {
          answer = answer.slice(0, -1);
          continue;
        }

        if (char >= " ") {
          answer += char;
        }
      }
    };

    process.stdin.on("data", onData);
  });
}

function isConfig(value: unknown): value is Config {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<Config & { refreshToken?: string }>;
  return (
    (typeof candidate.apiToken === "string" || typeof candidate.refreshToken === "string") &&
    (candidate.timezone === undefined || typeof candidate.timezone === "string")
  );
}

/** The config file, read once per run. Undefined until then. */
let savedConfig: Config | null | undefined;

function loadConfig(): Config | null {
  if (savedConfig === undefined) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
      savedConfig = isConfig(parsed) ? parsed : null;
    } catch {
      savedConfig = null;
    }
  }
  return savedConfig;
}

/** Time zone from --tz, which overrides the environment and the config file */
let timeZoneOption: string | undefined;

function getTimeZone(): string | undefined {
  return timeZoneOption ?? process.env.NESTLING_TIMEZONE ?? loadConfig()?.timezone;
}

function saveConfig(config: Config): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n", {
    mode: 0o600,
  });
  fs.chmodSync(CONFIG_FILE, 0o600);
  savedConfig = config;
}

function getConfig(): Config {
  // Env vars take precedence
  const envToken = process.env.NESTLING_API_TOKEN;

  if (envToken) {
    return {
      apiToken: envToken,
      timezone: process.env.NESTLING_TIMEZONE,
    };
  }

  const config = loadConfig();
  if (config) {
    // Migrate old refreshToken configs
    if (!config.apiToken && (config as any).refreshToken) {
      console.error("Your saved config uses the old refresh token format.");
      console.error("Please re-run the login command for this checkout or install.");
      process.exit(1);
    }
    return config;
  }

  console.error("Not logged in. Run `nestling login` if installed, or `bun run nestling -- login` from this checkout.");
  process.exit(1);
}

async function getClient(): Promise<Nestling> {
  const config = getConfig();
  const client = new Nestling({
    apiToken: config.apiToken,
  });
  await client.signIn();
  return client;
}

// ── Helpers ──

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  const timeZone = getTimeZone();
  return d.toLocaleString(undefined, timeZone ? { timeZone } : undefined);
}

function formatDuration(minutes: number | null): string {
  if (minutes === null) return "—";
  const total = Math.round(minutes);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function daysAgoRange(days: number): { start: Date; end: Date } {
  const end = new Date();
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  return { start, end };
}

function resolveTime(input: string): string {
  const tz = getTimeZone();
  return parseUserDateTime(input, tz ? { timezone: tz } : undefined);
}

function printJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

function normalizeChoice<T extends readonly string[]>(
  value: string,
  allowed: T,
  label: string,
): T[number] {
  const normalized = value.trim().toLowerCase();
  const match = allowed.find((candidate) => candidate.toLowerCase() === normalized);
  if (!match) {
    throw new NestlingError(
      `${label} must be one of: ${allowed.join(", ")}`,
      "validation",
      false,
      `Provide ${label} as one of: ${allowed.join(", ")}.`,
    );
  }
  return match;
}

// ── Commands ──

async function cmdLogin(): Promise<void> {
  console.log("Nestling CLI Login");
  console.log("Enter your API token from the Nestling app.\n");

  const refreshToken = await askHiddenLine(
    "API Token (from Nestling app → Settings → Data → API Token): ",
  );
  const timezone = await askLine("Timezone (e.g. Europe/London, leave blank for UTC): ");
  if (timezone) checkTimeZone(timezone);

  // Verify credentials
  const client = new Nestling({ apiToken: refreshToken });
  try {
    await client.signIn();
    const user = await client.getUser();
    const babies = await client.babies.list();
    await client.close();

    saveConfig({
      apiToken: refreshToken,
      timezone: timezone || undefined,
    });

    console.log(`\n✓ Authenticated as ${user.email}! Found ${babies.length} child(ren).`);
    console.log(`  Config saved to ${CONFIG_FILE}`);
  } catch (err) {
    console.error(
      `\n✗ Authentication failed: ${err instanceof Error ? err.message : err}`,
    );
    process.exit(1);
  }
}

async function cmdBabies(json: boolean): Promise<void> {
  const client = await getClient();
  const babies = await client.babies.list();
  await client.close();

  if (json) {
    printJson(babies);
    return;
  }

  if (babies.length === 0) {
    console.log("No babies found.");
    return;
  }

  for (const b of babies) {
    const age = b.birthDate ? ageString(b.birthDate) : "";
    console.log(`• ${b.nickname ?? "Unnamed"} (id: ${b.id})${age ? `  ${age}` : ""}`);
  }
}

async function resolveBabyId(client: Nestling, babyArg?: string): Promise<string> {
  const babies = await client.babies.list();
  if (babies.length === 0) {
    console.error("No babies found on this account.");
    process.exit(1);
  }
  if (babyArg) {
    const match = babies.find(
      (b) =>
        b.id === babyArg ||
        b.nickname?.toLowerCase() === babyArg.toLowerCase(),
    );
    if (!match) {
      console.error(`Baby not found: ${babyArg}`);
      console.error(`Available: ${babies.map((b) => b.nickname ?? b.id).join(", ")}`);
      process.exit(1);
    }
    return match.id;
  }
  return babies[0].id;
}

async function cmdSleepHistory(days: number, babyArg: string | undefined, json: boolean): Promise<void> {
  const client = await getClient();
  const babyId = await resolveBabyId(client, babyArg);
  const range = daysAgoRange(days);
  const entries = await client.sleep.list(babyId, range);
  await client.close();

  if (json) { printJson(entries); return; }
  if (entries.length === 0) { console.log("No sleep entries."); return; }

  for (const e of entries) {
    console.log(`  ${formatDate(e.start)} → ${formatDate(e.end)}  ${formatDuration(e.durationMinutes)}${e.notes ? `  "${e.notes}"` : ""}`);
  }
  console.log(`\n${entries.length} sleep session(s) in the last ${days} day(s).`);
}

async function cmdFeedHistory(days: number, babyArg: string | undefined, json: boolean): Promise<void> {
  const client = await getClient();
  const babyId = await resolveBabyId(client, babyArg);
  const range = daysAgoRange(days);
  const entries = await client.feed.list(babyId, range);
  await client.close();

  if (json) { printJson(entries); return; }
  if (entries.length === 0) { console.log("No feed entries."); return; }

  for (const e of entries) {
    const details = [
      e.type,
      e.amountMl != null ? `${e.amountMl}ml` : null,
      e.durationSeconds != null ? `${Math.round(e.durationSeconds / 60)}m` : null,
      e.side,
    ].filter(Boolean).join(", ");
    console.log(`  ${formatDate(e.timestamp)}  ${details}${e.notes ? `  "${e.notes}"` : ""}`);
  }
  console.log(`\n${entries.length} feed(s) in the last ${days} day(s).`);
}

async function cmdNappyHistory(days: number, babyArg: string | undefined, json: boolean): Promise<void> {
  const client = await getClient();
  const babyId = await resolveBabyId(client, babyArg);
  const range = daysAgoRange(days);
  const entries = await client.nappies.list(babyId, range);
  await client.close();

  if (json) { printJson(entries); return; }
  if (entries.length === 0) { console.log("No nappy entries."); return; }

  for (const e of entries) {
    console.log(`  ${formatDate(e.timestamp)}  ${e.type ?? "unknown"}${e.notes ? `  "${e.notes}"` : ""}`);
  }
  console.log(`\n${entries.length} nappy change(s) in the last ${days} day(s).`);
}

async function cmdDiaryHistory(days: number, babyArg: string | undefined, json: boolean): Promise<void> {
  const client = await getClient();
  const babyId = await resolveBabyId(client, babyArg);
  const range = daysAgoRange(days);
  const entries = await client.diary.list(babyId, range);
  await client.close();

  if (json) { printJson(entries); return; }
  if (entries.length === 0) { console.log("No diary entries."); return; }

  for (const e of entries) {
    const tags = e.tags?.length ? ` [${e.tags.join(", ")}]` : "";
    console.log(`  ${formatDate(e.timestamp)}  ${e.text ?? ""}${tags}`);
  }
  console.log(`\n${entries.length} diary entry/entries in the last ${days} day(s).`);
}

async function cmdSleepLog(start: string, end: string, babyArg: string | undefined, notes?: string): Promise<void> {
  const client = await getClient();
  const babyId = await resolveBabyId(client, babyArg);
  const id = await client.sleep.create(babyId, { start: resolveTime(start), end: resolveTime(end), notes });
  await client.close();
  console.log(`✓ Sleep logged (${id})`);
}

async function cmdFeedLog(
  timestamp: string,
  type: string,
  babyArg: string | undefined,
  opts: { amountMl?: number; durationSeconds?: number; side?: string; notes?: string },
): Promise<void> {
  const client = await getClient();
  const babyId = await resolveBabyId(client, babyArg);
  const feedType = normalizeChoice(type, FEED_TYPES, "type") as FeedType;
  const feedSide = opts.side
    ? (normalizeChoice(opts.side, FEED_SIDES, "side") as FeedSide)
    : undefined;
  const id = await client.feed.create(babyId, {
    timestamp: resolveTime(timestamp),
    type: feedType,
    amountMl: opts.amountMl,
    durationSeconds: opts.durationSeconds,
    side: feedSide,
    notes: opts.notes,
  });
  await client.close();
  console.log(`✓ Feed logged (${id})`);
}

async function cmdNappyLog(timestamp: string, type: string, babyArg: string | undefined, notes?: string): Promise<void> {
  const client = await getClient();
  const babyId = await resolveBabyId(client, babyArg);
  const nappyType = normalizeChoice(type, NAPPY_TYPES, "type") as NappyType;
  const id = await client.nappies.create(babyId, {
    timestamp: resolveTime(timestamp),
    type: nappyType,
    notes,
  });
  await client.close();
  console.log(`✓ Nappy logged (${id})`);
}

async function cmdDiaryLog(
  timestamp: string,
  text: string,
  babyArg: string | undefined,
  tags?: string[],
): Promise<void> {
  const client = await getClient();
  const babyId = await resolveBabyId(client, babyArg);
  const id = await client.diary.create(babyId, { timestamp: resolveTime(timestamp), text, tags });
  await client.close();
  console.log(`✓ Diary entry logged (${id})`);
}

// ── Usage ──

function printUsage(): void {
  console.log(`
nestling — CLI for the Nestling baby tracking app (https://www.nestling-app.com)

Usage: nestling <command> [options]

Setup:
  login                            Interactive setup (saves to ~/.config/nestling/config.json)
  babies [--json]                  List babies on your account

Sleep:
  sleep log --start <time> --end <time> [--notes <text>]
  sleep history [--days <n>] [--json]

Feed:
  feed log --at <time> --type <Breastfeeding|Bottle|Solids|Expressing> [--amount <ml>] [--duration <sec>] [--side <Left|Right|Both>] [--notes <text>]
  feed history [--days <n>] [--json]

Nappy:
  nappy log --at <time> --type <Wet|Dirty|Both> [--notes <text>]
  nappy history [--days <n>] [--json]

Diary:
  diary log --at <time> --text <text> [--tags <tag1,tag2>]
  diary history [--days <n>] [--json]

Time formats (all commands accept these):
  ISO 8601:     2026-05-07T20:00:00Z
  Date + time:  2026-05-07 8pm, 2026-05-07 20:00
  Relative day: today 3pm, yesterday 8:30pm, tomorrow 7am
  Time only:    3pm, 3:30pm, 15:30 (assumes today)
  Relative:     now, 5 minutes ago, 2 hours ago, 30m ago

Global options (these work before or after the command):
  --baby <name|id>                 Select a specific baby (defaults to first)
  --tz <zone>                      Use this time zone for this command (e.g. Europe/London)
  --help                           Show this help message
`);
}

// ── Main ──

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printUsage();
    process.exit(0);
  }

  try {
    const { command, subcommand, getFlag, json: jsonFlag } = parseArgs(args);
    const babyArg = getFlag("--baby");
    const tz = getFlag("--tz");
    if (tz !== undefined) timeZoneOption = checkTimeZone(tz);
    const daysArg = getFlag("--days");
    const days = daysArg === undefined ? 7 : parseDays(daysArg);

    switch (command) {
      case "login":
        await cmdLogin();
        break;

      case "babies":
      case "children":
        await cmdBabies(jsonFlag);
        break;

      case "sleep":
        if (subcommand === "log") {
          const start = getFlag("--start");
          const end = getFlag("--end");
          if (!start || !end) {
            console.error("Usage: nestling sleep log --start <ISO> --end <ISO> [--notes <text>]");
            process.exit(1);
          }
          await cmdSleepLog(start, end, babyArg, getFlag("--notes"));
        } else if (subcommand === "history") {
          await cmdSleepHistory(days, babyArg, jsonFlag);
        } else {
          await cmdSleepHistory(days, babyArg, jsonFlag);
        }
        break;

      case "feed":
        if (subcommand === "log") {
          const at = getFlag("--at");
          const type = getFlag("--type");
          if (!at || !type) {
            console.error("Usage: nestling feed log --at <ISO> --type <Breastfeeding|Bottle|Solids|Expressing>");
            process.exit(1);
          }
          await cmdFeedLog(at, type, babyArg, {
            amountMl: getFlag("--amount") ? parseFloat(getFlag("--amount")!) : undefined,
            durationSeconds: getFlag("--duration") ? parseFloat(getFlag("--duration")!) : undefined,
            side: getFlag("--side"),
            notes: getFlag("--notes"),
          });
        } else if (subcommand === "history") {
          await cmdFeedHistory(days, babyArg, jsonFlag);
        } else {
          await cmdFeedHistory(days, babyArg, jsonFlag);
        }
        break;

      case "nappy":
      case "diaper":
        if (subcommand === "log") {
          const at = getFlag("--at");
          const type = getFlag("--type");
          if (!at || !type) {
            console.error("Usage: nestling nappy log --at <ISO> --type <Wet|Dirty|Both>");
            process.exit(1);
          }
          await cmdNappyLog(at, type, babyArg, getFlag("--notes"));
        } else if (subcommand === "history") {
          await cmdNappyHistory(days, babyArg, jsonFlag);
        } else {
          await cmdNappyHistory(days, babyArg, jsonFlag);
        }
        break;

      case "diary":
        if (subcommand === "log") {
          const at = getFlag("--at");
          const text = getFlag("--text");
          if (!at || !text) {
            console.error("Usage: nestling diary log --at <ISO> --text <text>");
            process.exit(1);
          }
          const tagsStr = getFlag("--tags");
          const tags = tagsStr ? parseTags(tagsStr) : undefined;
          await cmdDiaryLog(at, text, babyArg, tags);
        } else if (subcommand === "history") {
          await cmdDiaryHistory(days, babyArg, jsonFlag);
        } else {
          await cmdDiaryHistory(days, babyArg, jsonFlag);
        }
        break;

      default:
        console.error(command ? `Unknown command: ${command}` : "No command given.");
        printUsage();
        process.exit(1);
    }
  } catch (err) {
    if (err instanceof NestlingError) {
      console.error(`✗ ${err.name}: ${err.message}`);
      if (err.recovery) console.error(`  ${err.recovery}`);
    } else {
      console.error(`✗ ${err instanceof Error ? err.message : err}`);
    }
    process.exit(1);
  }
}

main();
