#!/usr/bin/env bun
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Nestling } from "../client.js";
import { isValidTimeZone } from "../time.js";
import { createHttpHandler, createMcpServer, isLoopbackHost } from "./local.js";

// ── Environment ──

const NESTLING_API_TOKEN = process.env.NESTLING_API_TOKEN;
// Set but empty means the computer's own zone; not set means UTC
const NESTLING_TIMEZONE =
  process.env.NESTLING_TIMEZONE === ""
    ? Intl.DateTimeFormat().resolvedOptions().timeZone
    : (process.env.NESTLING_TIMEZONE ?? "UTC");

if (!NESTLING_API_TOKEN) {
  console.error("Missing required env var: NESTLING_API_TOKEN");
  process.exit(1);
}

if (!isValidTimeZone(NESTLING_TIMEZONE)) {
  console.error(`Unknown NESTLING_TIMEZONE: ${NESTLING_TIMEZONE}. Use an IANA name such as Europe/London.`);
}

// Scoped keys (nst_live_…) go through the Nestling API; older tokens sign in directly
const client = Nestling.fromToken(NESTLING_API_TOKEN, { apiBaseUrl: process.env.NESTLING_API_BASE_URL || undefined });

// ── Start ──

function serveHttp(): void {
  const port = parseInt(process.env.PORT ?? "8787", 10);
  // Only this computer can connect unless HOST says otherwise
  const hostname = process.env.HOST || "127.0.0.1";
  const authToken = process.env.MCP_AUTH_TOKEN;

  if (!isLoopbackHost(hostname) && !authToken) {
    console.error(
      `\n*** WARNING: HOST=${hostname} lets other computers connect, and MCP_AUTH_TOKEN is not set. ***\n` +
        "*** Anyone who can reach this port can read and add to your baby's data. ***\n" +
        "*** Set MCP_AUTH_TOKEN to a long random value, or remove HOST. ***\n",
    );
  }

  Bun.serve({
    port,
    hostname,
    fetch: createHttpHandler({
      createServer: () => createMcpServer(client, NESTLING_TIMEZONE),
      hostname,
      authToken,
      allowedHosts: process.env.MCP_ALLOWED_HOSTS?.split(","),
    }),
  });

  console.error(`Nestling MCP server (HTTP) listening on http://${isLoopbackHost(hostname) ? "localhost" : hostname}:${port}/mcp`);
}

async function main() {
  await client.signIn();

  if (process.argv.includes("--http")) {
    serveHttp();
  } else {
    await createMcpServer(client, NESTLING_TIMEZONE).connect(new StdioServerTransport());
  }
}

main().catch((err) => {
  console.error("Failed to start nestling MCP server:", err.message);
  process.exit(1);
});
