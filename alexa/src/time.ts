// Helpers for time formatting in spoken responses

export function spokenTime(iso: string | Date): string {
  const d = typeof iso === "string" ? new Date(iso) : iso;
  const tz = process.env.TIMEZONE ?? "UTC";
  return d.toLocaleTimeString("en-GB", { hour: "numeric", minute: "2-digit", timeZone: tz });
}

export function spokenDuration(seconds: number): string {
  // Round first, so this never says "60 minutes"
  const total = Math.round(seconds / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h > 0 && m > 0) return `${h} hour${h > 1 ? "s" : ""} and ${m} minute${m !== 1 ? "s" : ""}`;
  if (h > 0) return `${h} hour${h > 1 ? "s" : ""}`;
  return `${m} minute${m !== 1 ? "s" : ""}`;
}

/**
 * When a sleep ended and how long it lasted without its pauses. `pausedMs` is the total of
 * finished pauses. A sleep stopped while paused ended when that pause began.
 */
export function sleepResult(
  start: string,
  now: Date,
  pausedAt: unknown,
  pausedMs: unknown,
): { end: string; seconds: number } {
  const startMs = new Date(start).getTime();
  const pauseStart = typeof pausedAt === "string" ? new Date(pausedAt).getTime() : NaN;
  const isPaused = pauseStart >= startMs && pauseStart <= now.getTime();
  const endMs = isPaused ? pauseStart : now.getTime();
  return {
    end: new Date(endMs).toISOString(),
    seconds: Math.max(0, endMs - startMs - totalPausedMs(pausedMs)) / 1000,
  };
}

/** Total of finished pauses after adding the pause that began at `pausedAt`. */
export function addPause(pausedMs: unknown, pausedAt: string, now: Date): number {
  const pause = now.getTime() - new Date(pausedAt).getTime();
  return totalPausedMs(pausedMs) + (pause > 0 ? pause : 0);
}

function totalPausedMs(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function minutesAgo(iso: string): string {
  const diff = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (diff < 1) return "just now";
  if (diff < 60) return `${diff} minute${diff !== 1 ? "s" : ""} ago`;
  const h = Math.floor(diff / 60);
  const m = diff % 60;
  if (m === 0) return `${h} hour${h > 1 ? "s" : ""} ago`;
  return `${h} hour${h > 1 ? "s" : ""} and ${m} minute${m !== 1 ? "s" : ""} ago`;
}
