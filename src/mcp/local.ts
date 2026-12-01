/** Parts of the local MCP server (server.ts): the server itself and its HTTP mode. */
import { createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Nestling } from "../client.js";
import { registerNestlingTools, SERVER_VERSION } from "./tools.js";

/** Public host of the hosted server, which serves the tool icons */
const HOSTED_ORIGIN = "https://mcp.nestling-app.com";

/** A new server. Each connection needs its own, because one McpServer serves one transport. */
export function createMcpServer(client: Nestling, timezone: string): McpServer {
  const server = new McpServer({ name: "nestling", version: SERVER_VERSION });
  registerNestlingTools(server, { client, issuer: HOSTED_ORIGIN, local: { timezone } });
  return server;
}

// ── HTTP mode ──

const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour without a request
const MAX_SESSIONS = 100;

export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "::1" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

export interface HttpOptions {
  /** Makes the MCP server for each new session */
  createServer: () => McpServer;
  /** Address the server listens on */
  hostname: string;
  /** When set, every /mcp request must send it as a bearer token */
  authToken?: string;
  /** Extra host names to accept on a loopback address, such as a tunnel's */
  allowedHosts?: string[];
}

interface Session {
  transport: WebStandardStreamableHTTPServerTransport;
  lastUsedAt: number;
}

function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Host name in a URL, or null when the URL is missing or invalid. */
function hostnameOf(url: string | null): string | null {
  try {
    return url === null ? null : new URL(url).hostname;
  } catch {
    return null;
  }
}

/** Request handler for HTTP mode. */
export function createHttpHandler({ createServer, hostname, authToken, allowedHosts = [] }: HttpOptions): (req: Request) => Promise<Response> {
  /** Least recently used first */
  const sessions = new Map<string, Session>();
  const allowed = new Set(allowedHosts.map((host) => host.trim().toLowerCase()).filter(Boolean));
  const isAllowedHost = (host: string | null) => host !== null && (isLoopbackHost(host) || allowed.has(host));

  /**
   * DNS rebinding check. A website can point its own domain at 127.0.0.1 to reach this server
   * through the user's browser, but the browser still sends that domain as Host and Origin.
   */
  const isLocalRequest = (req: Request) => {
    const host = req.headers.get("host");
    const origin = req.headers.get("origin");
    return isAllowedHost(hostnameOf(host && `http://${host}`)) && (origin === null || isAllowedHost(hostnameOf(origin)));
  };

  const closeSession = (id: string) => {
    const session = sessions.get(id);
    sessions.delete(id);
    session?.transport.close().catch(() => {});
  };

  const addSession = (id: string, transport: Session["transport"]) => {
    for (const oldest of sessions.keys()) {
      if (sessions.size < MAX_SESSIONS) break;
      closeSession(oldest);
    }
    sessions.set(id, { transport, lastUsedAt: Date.now() });
  };

  return async (req) => {
    const { pathname } = new URL(req.url);

    if (pathname === "/health") return Response.json({ status: "ok" });
    if (pathname !== "/mcp") return new Response("Not Found", { status: 404 });

    if (isLoopbackHost(hostname) && !isLocalRequest(req)) {
      return new Response("Host not allowed. To use a tunnel, add its host name to MCP_ALLOWED_HOSTS.", { status: 403 });
    }
    if (authToken) {
      const bearer = req.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
      if (!bearer || !sameSecret(bearer, authToken)) {
        return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
    }

    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastUsedAt >= SESSION_TTL_MS) closeSession(id);
    }

    const sessionId = req.headers.get("mcp-session-id");
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (sessionId && session) {
      session.lastUsedAt = now;
      sessions.delete(sessionId);
      sessions.set(sessionId, session); // re-adding moves it to the end
      return session.transport.handleRequest(req);
    }
    if (req.method !== "POST" || sessionId) return new Response("Session not found", { status: 404 });

    const transport: Session["transport"] = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => addSession(id, transport),
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await createServer().connect(transport);
    return transport.handleRequest(req);
  };
}
