import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { clearConfigCache, configFile, loadConfig, saveConfig } from "./config.js";

let root: string;
let dir: string;
let saved: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nestling-config-"));
  dir = join(root, "nestling");
  saved = process.env.NESTLING_CONFIG_DIR;
  process.env.NESTLING_CONFIG_DIR = dir;
  clearConfigCache();
});

afterEach(() => {
  if (saved === undefined) delete process.env.NESTLING_CONFIG_DIR;
  else process.env.NESTLING_CONFIG_DIR = saved;
  clearConfigCache();
  rmSync(root, { recursive: true, force: true });
});

const mode = (p: string) => statSync(p).mode & 0o777;

describe("config", () => {
  test("missing file loads as null", () => {
    expect(loadConfig()).toBeNull();
  });

  test("corrupt or invalid file loads as null", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(configFile(), "{not json");
    expect(loadConfig()).toBeNull();
    clearConfigCache();
    writeFileSync(configFile(), JSON.stringify({ apiToken: 5 }));
    expect(loadConfig()).toBeNull();
  });

  test("load is cached until clearConfigCache", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ apiToken: "a" }));
    expect(loadConfig()?.apiToken).toBe("a");
    writeFileSync(configFile(), JSON.stringify({ apiToken: "b" }));
    expect(loadConfig()?.apiToken).toBe("a");
    clearConfigCache();
    expect(loadConfig()?.apiToken).toBe("b");
  });

  test("a missing file result is cached too", () => {
    expect(loadConfig()).toBeNull();
    mkdirSync(dir, { recursive: true });
    writeFileSync(configFile(), JSON.stringify({ apiToken: "a" }));
    expect(loadConfig()).toBeNull();
  });

  test("save updates the cache and the file", () => {
    saveConfig({ apiToken: "x", timezone: "Europe/London" });
    expect(loadConfig()).toEqual({ apiToken: "x", timezone: "Europe/London" });
    expect(JSON.parse(readFileSync(configFile(), "utf-8")).apiToken).toBe("x");
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  test("mutating a loaded config does not change the cache", () => {
    saveConfig({ apiToken: "x" });
    const c = loadConfig()!;
    c.apiToken = "changed";
    expect(loadConfig()?.apiToken).toBe("x");
  });

  test("new dir is 0700 and file is 0600", () => {
    saveConfig({ apiToken: "x" });
    expect(mode(dir)).toBe(0o700);
    expect(mode(configFile())).toBe(0o600);
  });

  test("tightens an existing 0755 dir and 0644 file", () => {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    writeFileSync(configFile(), "{}");
    chmodSync(configFile(), 0o644);
    saveConfig({ apiToken: "x" });
    expect(mode(dir)).toBe(0o700);
    expect(mode(configFile())).toBe(0o600);
  });
});
