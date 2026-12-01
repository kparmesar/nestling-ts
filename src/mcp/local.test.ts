import { describe, expect, setSystemTime, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Nestling } from "../client.js";
import { createHttpHandler, createMcpServer, isLoopbackHost, type HttpOptions } from "./local.js";
import { registerNestlingTools } from "./tools.js";

const BABY = "11111111-1111-4111-8111-111111111111";

function fakeClient() {
  const calls = { babies: 0, nappies: [] as string[], diary: [] as string[] };
  const baby = (id: string, nickname: string) => ({ id, ownerId: "u", nickname, birthDate: null, createdAt: "2026-01-01T00:00:00Z" });
  const empty = { list: async () => [] };
  const client = {
    babies: { list: async () => { calls.babies += 1; return [baby(BABY, "Ada"), baby("22222222-2222-4222-8222-222222222222", "Theo")]; } },
    sleep: empty,
    feed: empty,
    nappies: { ...empty, create: async (_: string, input: { timestamp: string }) => { calls.nappies.push(input.timestamp); return "n1"; } },
    diary: { ...empty, create: async (_: string, input: { text: string }) => { calls.diary.push(input.text); return "d1"; } },
  } as unknown as Nestling;
  return { client, calls };
}

async function connect(server: McpServer): Promise<Client> {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("createMcpServer", () => {
  test("keeps every original tool and does not ask for OAuth", async () => {
    const mcp = await connect(createMcpServer(fakeClient().client, "Europe/London"));
    const { tools } = await mcp.listTools();
    const names = tools.map((t) => t.name);
    for (const name of [
      "get_capabilities", "get_user", "list_babies", "get_baby", "list_sleep", "list_feeds", "list_nappies",
      "list_diary", "create_sleep", "create_feed", "create_nappy", "create_diary",
    ]) expect(names).toContain(name);
    expect(JSON.stringify(tools)).not.toContain("oauth2");

    const { structuredContent } = await mcp.callTool({ name: "get_capabilities", arguments: {} });
    const { data } = structuredContent as { data: { tools: string[]; timezone: string } };
    expect(data.timezone).toBe("Europe/London");
    expect([...data.tools].sort()).toEqual([...names].sort());
  });

  test("reads times in the configured zone, and ISO times without an offset as before", async () => {
    const { client, calls } = fakeClient();
    const mcp = await connect(createMcpServer(client, "America/New_York"));
    const log = (args: object) => mcp.callTool({ name: "create_nappy", arguments: { babyId: BABY, type: "Wet", ...args } });
    await log({ timestamp: "2026-07-07 8pm" });
    await log({ timestamp: "2026-07-07T20:00" });
    await log({ timestamp: "2026-07-07T20:00", timezone: "Asia/Tokyo" });
    expect(calls.nappies).toEqual(["2026-07-08T00:00:00.000Z", new Date("2026-07-07T20:00").toISOString(), "2026-07-07T11:00:00.000Z"]);
  });

  test("an unknown configured zone is an error before anything is saved", async () => {
    const { client, calls } = fakeClient();
    const mcp = await connect(createMcpServer(client, "Nowhere"));
    const result = await mcp.callTool({ name: "create_nappy", arguments: { babyId: BABY, type: "Wet", timestamp: "now" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("NESTLING_TIMEZONE");
    expect(calls.nappies).toEqual([]);
  });
});

describe("shared tools", () => {
  const hosted = (client: Nestling) => {
    const server = new McpServer({ name: "t", version: "1" });
    registerNestlingTools(server, { client, issuer: "https://mcp.example.com" });
    return connect(server);
  };

  test("the hosted server still declares OAuth for every tool", async () => {
    const { tools } = await (await hosted(fakeClient().client)).listTools();
    for (const tool of tools) expect(JSON.stringify(tool._meta)).toContain("oauth2");
  });

  test("show_day reads the baby list once and uses the first baby", async () => {
    const { client, calls } = fakeClient();
    const result = await (await hosted(client)).callTool({ name: "show_day", arguments: {} });
    expect(result.structuredContent).toMatchObject({ baby: { name: "Ada" } });
    expect(calls.babies).toBe(1);
  });

  test("get_day_summary still asks which baby", async () => {
    const result = await (await hosted(fakeClient().client)).callTool({ name: "get_day_summary", arguments: {} });
    expect(result.isError).toBe(true);
  });

  test("create_diary rejects blank text and trims the rest", async () => {
    const { client, calls } = fakeClient();
    const mcp = await hosted(client);
    const save = (text: string) => mcp.callTool({ name: "create_diary", arguments: { babyId: BABY, timestamp: "now", text } });
    expect((await save("   ")).isError).toBe(true);
    await save(" First smile ");
    expect(calls.diary).toEqual(["First smile"]);
  });
});

describe("createHttpHandler", () => {
  const handlerFor = (opts: Partial<HttpOptions> = {}) =>
    createHttpHandler({ createServer: () => createMcpServer(fakeClient().client, "UTC"), hostname: "127.0.0.1", ...opts });

  const post = (body: object, headers: Record<string, string> = {}) =>
    new Request("http://localhost:8787/mcp", {
      method: "POST",
      headers: { Host: "localhost:8787", "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
  const initialize = (headers?: Record<string, string>) =>
    post({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }, headers);
  const listTools = (session: string) => post({ id: 2, method: "tools/list" }, { "Mcp-Session-Id": session });

  async function open(handle: (req: Request) => Promise<Response>): Promise<string> {
    const res = await handle(initialize());
    expect(res.status).toBe(200);
    await res.text();
    return res.headers.get("mcp-session-id")!;
  }

  test("serves several clients at once", async () => {
    const handle = handlerFor();
    const ids = [await open(handle), await open(handle)];
    expect(ids[0]).not.toBe(ids[1]);
    for (const id of ids) {
      const res = await handle(listTools(id));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("list_babies");
    }
  });

  test("ends sessions after an hour without use", async () => {
    const handle = handlerFor();
    const start = Date.now();
    try {
      const id = await open(handle);
      setSystemTime(new Date(start + 59 * 60 * 1000));
      expect((await handle(listTools(id))).status).toBe(200);
      setSystemTime(new Date(start + 118 * 60 * 1000));
      expect((await handle(listTools(id))).status).toBe(200);
      setSystemTime(new Date(start + 179 * 60 * 1000));
      expect((await handle(listTools(id))).status).toBe(404);
    } finally {
      setSystemTime();
    }
  });

  test("keeps at most 100 sessions and drops the least recently used", async () => {
    const handle = handlerFor();
    const first = await open(handle);
    const second = await open(handle);
    for (let i = 0; i < 98; i += 1) await open(handle);
    await (await handle(listTools(first))).text();
    await open(handle);
    expect((await handle(listTools(first))).status).toBe(200);
    expect((await handle(listTools(second))).status).toBe(404);
  });

  test("on a loopback address, rejects other hosts and origins", async () => {
    const handle = handlerFor();
    const status = async (headers: Record<string, string>) => (await handle(initialize(headers))).status;
    expect(await status({ Host: "evil.example:8787" })).toBe(403);
    expect(await status({ Host: "127.0.0.1.evil.example" })).toBe(403);
    expect(await status({ Origin: "https://evil.example" })).toBe(403);
    expect(await status({ Origin: "null" })).toBe(403);
    expect(await status({ Host: "127.0.0.1:8787", Origin: "http://localhost:6274" })).toBe(200);
    expect(await status({ Host: "[::1]:8787" })).toBe(200);
  });

  test("accepts a tunnel named in allowedHosts", async () => {
    const handle = handlerFor({ allowedHosts: [" My-Tunnel.ngrok.io "] });
    expect((await handle(initialize({ Host: "my-tunnel.ngrok.io" }))).status).toBe(200);
    expect((await handle(initialize({ Host: "other.ngrok.io" }))).status).toBe(403);
  });

  test("accepts any host name on a public address", async () => {
    expect((await handlerFor({ hostname: "0.0.0.0" })(initialize({ Host: "baby.example" }))).status).toBe(200);
  });

  test("needs the bearer token when one is set", async () => {
    const handle = handlerFor({ hostname: "0.0.0.0", authToken: "secret" });
    expect((await handle(initialize())).status).toBe(401);
    expect((await handle(initialize({ Authorization: "Bearer wrong" }))).status).toBe(401);
    expect((await handle(initialize({ Authorization: "Bearer secret" }))).status).toBe(200);
    expect((await handle(new Request("http://localhost/health"))).status).toBe(200);
  });
});

test("isLoopbackHost", () => {
  for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "::1", "[::1]"]) expect(isLoopbackHost(host)).toBe(true);
  for (const host of ["0.0.0.0", "::", "", "192.168.1.2", "127.0.0.1.evil.example", "localhost.evil.example"]) {
    expect(isLoopbackHost(host)).toBe(false);
  }
});
