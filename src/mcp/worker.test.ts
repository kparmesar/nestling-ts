import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Nestling } from "../client.js";
import { AuthenticationError } from "../types.js";
import { b64url, b64urlDecode, decryptAuthCode, encryptAuthCode } from "./crypto.js";
import worker, { UsedCodeGuard, __usedAuthCodesForTests } from "./worker.js";

const ORIGIN = "https://mcp.example.com";
const env = { OAUTH_SECRET: "s".repeat(32) };
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CLIENT_ID = "client-1";
const VERIFIER = "v".repeat(43);

// Never contact Supabase
let signIn: ReturnType<typeof spyOn<Nestling, "signIn">>;
let close: ReturnType<typeof spyOn<Nestling, "close">>;
beforeEach(() => {
  signIn = spyOn(Nestling.prototype, "signIn").mockResolvedValue("user-1");
  close = spyOn(Nestling.prototype, "close").mockResolvedValue(undefined);
});
afterEach(() => {
  signIn.mockRestore();
  close.mockRestore();
  setSystemTime();
});

let seq = 0;
/** A new API token each time, so tests do not share cached clients or limits. */
const newToken = () => btoa(`parent${++seq}@example.com\npassword`);

const call = (path: string, init?: RequestInit, e: { OAUTH_SECRET: string } = env) =>
  worker.fetch(new Request(ORIGIN + path, init), e);

async function authorize(opts: { token?: string; clientId?: string; headers?: Record<string, string> } = {}) {
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))));
  return call("/oauth/authorize", {
    method: "POST",
    redirect: "manual",
    headers: opts.headers,
    body: new URLSearchParams({
      token: opts.token ?? newToken(),
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      client_id: opts.clientId ?? CLIENT_ID,
      state: "xyz",
    }),
  });
}

async function newCode(opts?: Parameters<typeof authorize>[0]): Promise<string> {
  const res = await authorize(opts);
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location")!).searchParams.get("code")!;
}

const redeem = (params: Record<string, string>) =>
  call("/oauth/token", { method: "POST", body: new URLSearchParams(params) });

describe("OAUTH_SECRET", () => {
  test("every endpoint returns 500 when it is missing, empty or short", async () => {
    for (const secret of [undefined, "", "s".repeat(31)]) {
      for (const path of ["/health", "/oauth/authorize", "/.well-known/oauth-authorization-server"]) {
        expect((await call(path, undefined, { OAUTH_SECRET: secret as string })).status).toBe(500);
      }
      const mcp = await call("/mcp", { method: "POST", body: "{}" }, { OAUTH_SECRET: secret as string });
      expect(mcp.status).toBe(500);
    }
  });

  test("no key is made from a missing secret", async () => {
    expect(encryptAuthCode({}, undefined as unknown as string, "access")).rejects.toThrow("OAUTH_SECRET");
    expect(decryptAuthCode("AAAA", "", "access")).rejects.toThrow("OAUTH_SECRET");
  });
});

describe("response headers", () => {
  const initialize = {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  };

  test("CORS and security headers are on every kind of response", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("png"));
    const responses = [
      await call("/mcp", { method: "OPTIONS" }),
      await call("/mcp", initialize),
      await call("/mcp", { method: "POST", body: '{"method":"tools/call"}' }),
      await call("/mcp"),
      await call("/oauth/authorize"),
      await call("/oauth/register", { method: "POST", body: "{" }),
      await redeem({ grant_type: "nope" }),
      await authorize(),
      await call("/.well-known/oauth-authorization-server"),
      await call("/.well-known/oauth-protected-resource/mcp"),
      await call("/icon.png"),
      await call("/missing"),
    ];
    fetchSpy.mockRestore();
    expect(responses.map((r) => r.status)).toEqual([200, 200, 401, 405, 400, 400, 400, 302, 200, 200, 200, 404]);
    for (const res of responses) {
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(res.headers.get("access-control-allow-headers")).toContain("MCP-Protocol-Version");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=");
    }
    expect(responses[2].headers.get("www-authenticate")).toContain("resource_metadata");
    expect(await responses[1].text()).toContain('"serverInfo"');
  });

  test("HTML pages set their own HSTS value", async () => {
    const res = await call("/oauth/authorize");
    expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
  });

  test("the icon returns 502 when its source cannot be reached", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
    const res = await call("/icon.png");
    fetchSpy.mockRestore();
    expect(res.status).toBe(502);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("POST /oauth/authorize", () => {
  test("accepts the browser's own form submission", async () => {
    for (const headers of [
      { "Sec-Fetch-Site": "same-origin", Origin: ORIGIN },
      { "Sec-Fetch-Site": "same-origin", Origin: "null" }, // a page loaded with "no-referrer"
      { "Sec-Fetch-Site": "none" },
      { Origin: ORIGIN },
      {},
    ] as Record<string, string>[]) {
      expect((await authorize({ headers })).status).toBe(302);
    }
  });

  test("rejects a form posted from another site, before signing in", async () => {
    for (const headers of [
      { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" },
      { "Sec-Fetch-Site": "same-site", Origin: "https://other.example.com" },
      { Origin: "https://evil.example" },
      { Origin: "null" },
    ] as Record<string, string>[]) {
      expect((await authorize({ headers })).status).toBe(403);
    }
    expect(signIn).not.toHaveBeenCalled();
  });

  test("the sign-in page lets older browsers send their Origin", async () => {
    const res = await call(`/oauth/authorize?redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=abc`);
    expect(res.status).toBe(200);
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
  });

  test("a body that is not a form returns 400", async () => {
    const res = await call("/oauth/authorize", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(400);
  });

  test("a file in place of the token returns 400", async () => {
    const body = new FormData();
    body.set("token", new File(["x"], "token.txt"));
    body.set("redirect_uri", REDIRECT);
    body.set("code_challenge", "abc");
    expect((await call("/oauth/authorize", { method: "POST", body })).status).toBe(400);
  });
});

describe("POST /oauth/token with a code", () => {
  const full = (code: string) => ({
    grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: REDIRECT, client_id: CLIENT_ID,
  });

  test("issues tokens when everything matches", async () => {
    const res = await redeem(full(await newCode()));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { access_token: string }).access_token).toStartWith("nst1_");
  });

  test("rejects a missing or different redirect_uri or client_id", async () => {
    const good = full(await newCode());
    const { redirect_uri: _r, ...noRedirect } = good;
    const { client_id: _c, ...noClient } = good;
    for (const params of [noRedirect, noClient, { ...good, redirect_uri: "http://localhost/cb" }, { ...good, client_id: "other" }]) {
      const res = await redeem(params);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_grant" });
    }
  });

  test("does not need client_id when none was used to sign in", async () => {
    const { client_id: _c, ...noClient } = full(await newCode({ clientId: "" }));
    expect((await redeem(noClient)).status).toBe(200);
  });

  test("a code works only once", async () => {
    const params = full(await newCode());
    expect((await redeem(params)).status).toBe(200);
    const second = await redeem(params);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ error: "invalid_grant" });
  });

  test("a failed attempt does not burn a good code", async () => {
    __usedAuthCodesForTests.clear();
    const good = full(await newCode());
    expect((await redeem({ ...good, code_verifier: "w".repeat(43) })).status).toBe(400);
    expect((await redeem({ ...good, client_id: "other" })).status).toBe(400);
    expect(__usedAuthCodesForTests.size).toBe(0);
    expect((await redeem(good)).status).toBe(200);
    expect(__usedAuthCodesForTests.size).toBe(1);
  });

  test("a JSON body that is not an object returns 400", async () => {
    const res = await call("/oauth/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: "null" });
    expect(res.status).toBe(400);
  });
});

describe("POST /oauth/token with a refresh token", () => {
  async function newRefreshToken(): Promise<string> {
    const res = await redeem({
      grant_type: "authorization_code", code: await newCode(), code_verifier: VERIFIER, redirect_uri: REDIRECT, client_id: CLIENT_ID,
    });
    return ((await res.json()) as { refresh_token: string }).refresh_token;
  }
  const refresh = (refresh_token: string) => redeem({ grant_type: "refresh_token", refresh_token });

  test("checks with Supabase even when the client is cached, then closes that session", async () => {
    const token = await newRefreshToken();
    signIn.mockClear();
    expect((await refresh(token)).status).toBe(200);
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("fails at once when the API token was replaced", async () => {
    const token = await newRefreshToken();
    signIn.mockRejectedValue(new AuthenticationError("Invalid login credentials"));
    const res = await refresh(token);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });

  test("an outage asks the app to retry and never locks the account", async () => {
    const token = await newRefreshToken();
    signIn.mockRejectedValue(new AuthenticationError("fetch failed", true));
    for (let i = 0; i < 12; i += 1) {
      const res = await refresh(token);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    }
    signIn.mockResolvedValue("user-1");
    expect((await refresh(token)).status).toBe(200);
  });
});

describe("client cache", () => {
  test("keeps at most 500 clients, and closes evicted ones only when idle", async () => {
    const start = Date.now() + 24 * 60 * 60 * 1000; // expires anything cached by other tests
    setSystemTime(new Date(start));
    await authorize();
    setSystemTime(new Date(start + 10 * 60 * 1000));
    await call("/health"); // closes the expired clients
    close.mockClear();

    for (let i = 0; i < 501; i += 1) await authorize();
    expect(close).toHaveBeenCalledTimes(1); // the first client had been idle for 10 minutes

    setSystemTime(new Date(start + 13 * 60 * 1000));
    await call("/health");
    expect(close).toHaveBeenCalledTimes(2); // the other evicted client is idle now
  });
});

describe("b64url", () => {
  test("handles buffers too large for one function call", () => {
    const big = new Uint8Array(1_000_000).map((_, i) => i % 251);
    expect(b64urlDecode(b64url(big))).toEqual(big);
  });

  test("uses the URL-safe alphabet without padding", () => {
    expect(b64url(new Uint8Array([251, 255, 254, 0]))).toBe("-__-AA");
  });
});

describe("UsedCodeGuard", () => {
  test("stays within its limit and drops expired entries first", () => {
    const guard = new UsedCodeGuard(5000);
    for (let i = 0; i < 6000; i++) expect(guard.consume(`c${i}`, 1_000_000, 0)).toBe(false);
    expect(guard.size).toBeLessThanOrEqual(5000);
    expect(guard.consume("c5999", 1_000_000, 0)).toBe(true);
    expect(guard.consume("c0", 1_000_000, 0)).toBe(false); // oldest was dropped

    const small = new UsedCodeGuard(10);
    for (let i = 0; i < 5; i++) small.consume(`old${i}`, 100, 0);
    for (let i = 0; i < 5; i++) small.consume(`new${i}`, 10_000, 0);
    small.consume("later", 20_000, 500); // old ones expired, not the new ones
    expect(small.size).toBe(6);
    expect(small.consume("new0", 10_000, 500)).toBe(true);
    expect(small.consume("old0", 20_000, 500)).toBe(false);
  });
});

describe("GET /icon.png caching", () => {
  const png = () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });

  test("works without a cache and sets Cache-Control", async () => {
    expect((globalThis as { caches?: unknown }).caches).toBeUndefined();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(png());
    const res = await call("/icon.png");
    fetchSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    expect((await res.arrayBuffer()).byteLength).toBe(4);
  });

  test("serves a cache hit and stores a miss under the URL without its query", async () => {
    const stored = new Map<string, Response>();
    const fake = {
      default: {
        match: async (r: Request) => stored.get(r.url)?.clone(),
        put: async (r: Request, res: Response) => { stored.set(r.url, res); },
      },
    };
    (globalThis as { caches?: unknown }).caches = fake;
    const waits: Promise<unknown>[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => png()) as unknown as typeof fetch);
    try {
      const miss = await worker.fetch(new Request(ORIGIN + "/icon.png?x=1"), env, { waitUntil: (p) => { waits.push(p); } });
      await Promise.all(waits);
      expect(miss.status).toBe(200);
      expect((await miss.arrayBuffer()).byteLength).toBe(4);
      expect([...stored.keys()]).toEqual([ORIGIN + "/icon.png"]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const hit = await call("/icon.png?y=2");
      expect(hit.status).toBe(200);
      expect(hit.headers.get("cache-control")).toBe("public, max-age=86400");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
      delete (globalThis as { caches?: unknown }).caches;
    }
  });
});
