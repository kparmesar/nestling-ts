import * as fs from "fs";
import * as path from "path";
import * as os from "os";

export interface Config {
  apiToken: string;
  timezone?: string;
}

/** Config directory. NESTLING_CONFIG_DIR overrides the default (used by tests). */
export function configDir(): string {
  return process.env.NESTLING_CONFIG_DIR || path.join(os.homedir(), ".config", "nestling");
}

export function configFile(): string {
  return path.join(configDir(), "config.json");
}

export function isConfig(value: unknown): value is Config {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<Config & { refreshToken?: string }>;
  return (
    (typeof candidate.apiToken === "string" || typeof candidate.refreshToken === "string") &&
    (candidate.timezone === undefined || typeof candidate.timezone === "string")
  );
}

/** The config file, read once per process. Undefined until then. */
let cached: Config | null | undefined;

/** Forget the cached config so the next load reads the disk again. */
export function clearConfigCache(): void {
  cached = undefined;
}

function copy(config: Config | null): Config | null {
  return config ? { ...config } : null;
}

export function loadConfig(): Config | null {
  if (cached === undefined) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configFile(), "utf-8"));
      cached = isConfig(parsed) ? parsed : null;
    } catch {
      cached = null;
    }
  }
  return copy(cached);
}

export function saveConfig(config: Config): void {
  const dir = configDir();
  const file = configFile();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = path.join(dir, `.config.json.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  fs.chmodSync(file, 0o600);
  cached = { ...config };
}
