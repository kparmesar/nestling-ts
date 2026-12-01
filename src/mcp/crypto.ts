/** Encryption for the stateless OAuth codes and tokens issued by worker.ts. */

const MIN_SECRET_LENGTH = 32;

/** True when `secret` is set and long enough to encrypt with. */
export function isStrongSecret(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH;
}

export function b64url(buf: Uint8Array): string {
  // Spreading a large buffer into one call overflows the call stack
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < buf.length; i += CHUNK) {
    bin += String.fromCharCode(...buf.subarray(i, i + CHUNK));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b);
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

async function deriveKey(secret: string, purpose = ""): Promise<CryptoKey> {
  // A missing secret would still hash, as "undefined:access", into a key anyone can derive
  if (!isStrongSecret(secret)) throw new Error("OAUTH_SECRET is missing or too short");
  // Auth codes use the bare secret (unchanged so in-flight codes survive deploys); access tokens use a separate key
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(purpose ? `${secret}:${purpose}` : secret));
  return crypto.subtle.importKey("raw", hash, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptAuthCode(payload: object, secret: string, purpose = ""): Promise<string> {
  const key = await deriveKey(secret, purpose);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(payload)));
  const buf = new Uint8Array(12 + ct.byteLength);
  buf.set(iv);
  buf.set(new Uint8Array(ct), 12);
  return b64url(buf);
}

export async function decryptAuthCode(code: string, secret: string, purpose = ""): Promise<any> {
  const key = await deriveKey(secret, purpose);
  const buf = b64urlDecode(code);
  const iv = buf.slice(0, 12);
  const ct = buf.slice(12);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(pt));
}
