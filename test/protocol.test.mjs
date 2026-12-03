import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { handleMessage, handlePayload } from "../src/protocol.mjs";
import { runStdioServer } from "../src/stdio.mjs";

const CONFIG = { apiKey: "k", home: { lat: 50.0875, lon: 14.4213 }, homeLabel: null, radiusKm: null, lang: "cs", problems: [] };
const KOLIN = {
  name: "Kolín", label: "Město", type: "regional.municipality", location: "Česko",
  municipality: "Kolín", regions: ["Okres Kolín", "Středočeský kraj"], country_code: "CZ",
  lat: 50.0282, lon: 15.2012,
};
const context = (overrides = {}) => ({
  config: CONFIG,
  deps: { geocode: async () => [KOLIN] },
  log: () => {},
  ...overrides,
});
const request = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
const SERVER_INFO_KEY = "io.modelcontextprotocol/serverInfo";
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";

test("initialize echoes a supported handshake version", async () => {
  const response = await handleMessage(request("initialize", { protocolVersion: "2025-06-18", capabilities: {} }), context());
  assert.equal(response.id, 1);
  assert.equal(response.result.protocolVersion, "2025-06-18");
  assert.deepEqual(response.result.capabilities, { tools: {} });
  assert.equal(response.result.serverInfo.name, "mapy-geocode-mcp");
  assert.match(response.result.serverInfo.version, /^\d+\.\d+\.\d+/);
});

test("initialize offers the newest handshake version for an unknown one", async () => {
  const response = await handleMessage(request("initialize", { protocolVersion: "1999-01-01" }), context());
  assert.equal(response.result.protocolVersion, "2025-11-25");
});

test("server/discover advertises versions, capabilities and cache hints", async () => {
  const response = await handleMessage(
    request("server/discover", { _meta: { [VERSION_KEY]: "2026-07-28" } }),
    context(),
  );
  assert.equal(response.result.resultType, "complete");
  assert.ok(response.result.supportedVersions.includes("2026-07-28"));
  assert.ok(response.result.supportedVersions.includes("2024-11-05"));
  assert.deepEqual(response.result.capabilities, { tools: {} });
  assert.equal(response.result.cacheScope, "public");
  assert.equal(typeof response.result.ttlMs, "number");
  assert.equal(response.result._meta[SERVER_INFO_KEY].name, "mapy-geocode-mcp");
});

test("a stateless request with an unknown protocol version is rejected with the supported list", async () => {
  const response = await handleMessage(request("tools/list", { _meta: { [VERSION_KEY]: "2099-01-01" } }), context());
  assert.equal(response.error.code, -32022);
  assert.equal(response.error.data.requested, "2099-01-01");
  assert.ok(response.error.data.supported.includes("2026-07-28"));
});

test("tools/list returns the single tool with a valid schema", async () => {
  const response = await handleMessage(request("tools/list"), context());
  assert.equal(response.result.resultType, "complete");
  assert.equal(response.result.tools.length, 1);
  const [tool] = response.result.tools;
  assert.equal(tool.name, "locate_place");
  assert.equal(tool.inputSchema.type, "object");
  assert.deepEqual(tool.inputSchema.required, ["query"]);
  assert.equal(tool.annotations.readOnlyHint, true);
});

test("tools/list never exposes configuration", async () => {
  const secret = context({ config: { ...CONFIG, apiKey: "TOP-SECRET-KEY" } });
  for (const method of ["tools/list", "server/discover", "initialize"]) {
    const response = await handleMessage(request(method), secret);
    const text = JSON.stringify(response);
    assert.ok(!text.includes("TOP-SECRET-KEY"), method);
    assert.ok(!text.includes("50.0875"), method);
  }
});

test("tools/call runs the tool and returns its text content", async () => {
  const response = await handleMessage(
    request("tools/call", { name: "locate_place", arguments: { query: "Kolín" } }, "abc"),
    context(),
  );
  assert.equal(response.id, "abc");
  assert.equal(response.result.resultType, "complete");
  const output = JSON.parse(response.result.content[0].text);
  assert.equal(output.candidates[0].municipality, "Kolín");
  assert.ok(output.candidates[0].distance_km > 50 && output.candidates[0].distance_km < 60);
});

test("tools/call with invalid arguments is a tool error, not a protocol error", async () => {
  const response = await handleMessage(request("tools/call", { name: "locate_place", arguments: {} }), context());
  assert.equal(response.error, undefined);
  assert.equal(response.result.isError, true);
});

test("tools/call with an unknown tool is a protocol error", async () => {
  const response = await handleMessage(request("tools/call", { name: "delete_everything" }), context());
  assert.equal(response.error.code, -32602);
});

test("an unexpected exception becomes a generic internal error and is logged locally", async () => {
  const logged = [];
  const response = await handleMessage(
    request("tools/call", { name: "locate_place", arguments: { query: "Kolín" } }),
    context({
      deps: {
        geocode: async () => {
          throw new TypeError("secret detail");
        },
      },
      log: (line) => logged.push(line),
    }),
  );
  assert.equal(response.error.code, -32603);
  assert.ok(!JSON.stringify(response).includes("secret detail"));
  assert.ok(logged.some((line) => line.includes("secret detail")));
});

test("ping is answered and unknown methods are rejected", async () => {
  assert.equal((await handleMessage(request("ping"), context())).result.resultType, "complete");
  assert.equal((await handleMessage(request("resources/list"), context())).error.code, -32601);
});

test("notifications and stray responses get no answer", async () => {
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, context()), null);
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} }, context()), null);
  assert.equal(await handleMessage({ jsonrpc: "2.0", id: 5, result: {} }, context()), null);
});

test("malformed requests are rejected as invalid", async () => {
  for (const bad of [42, "text", null, {}, { jsonrpc: "1.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 1 }]) {
    const response = await handleMessage(bad, context());
    assert.equal(response.error.code, -32600, JSON.stringify(bad));
  }
  const badId = await handleMessage({ jsonrpc: "2.0", id: { a: 1 }, method: "ping" }, context());
  assert.equal(badId.error.code, -32600);
  assert.equal(badId.id, null);
});

test("batches are answered as arrays, skipping notifications", async () => {
  const responses = await handlePayload(
    [request("ping", undefined, 1), { jsonrpc: "2.0", method: "notifications/initialized" }, request("tools/list", undefined, 2)],
    context(),
  );
  assert.deepEqual(responses.map((response) => response.id), [1, 2]);
  assert.equal(await handlePayload([{ jsonrpc: "2.0", method: "notifications/initialized" }], context()), null);
  assert.equal((await handlePayload([], context())).error.code, -32600);
});

/** Run the stdio loop in-process over the given input lines; returns parsed stdout lines and stderr text. */
async function runLines(lines, { env = { MAPY_API_KEY: "k" }, deps } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let out = "";
  let err = "";
  output.on("data", (chunk) => (out += chunk));
  errorOutput.on("data", (chunk) => (err += chunk));
  const done = runStdioServer({ input, output, errorOutput, env, deps });
  input.end(lines.join(""));
  await done;
  return { responses: out.split("\n").filter(Boolean).map((line) => JSON.parse(line)), err };
}

test("stdio loop handles CRLF, blank lines and invalid JSON, and drains before finishing", async () => {
  const slowGeocode = async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return [KOLIN];
  };
  const { responses, err } = await runLines(
    [
      `${JSON.stringify(request("initialize", { protocolVersion: "2025-06-18" }, 1))}\r\n`,
      "\n",
      "this is not json\n",
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      // Last line: the input ends while this call is still in flight.
      `${JSON.stringify(request("tools/call", { name: "locate_place", arguments: { query: "Kolín" } }, 2))}\n`,
    ],
    { deps: { geocode: slowGeocode } },
  );
  assert.equal(responses.length, 3);
  assert.equal(responses.find((response) => response.id === 1).result.protocolVersion, "2025-06-18");
  assert.equal(responses.find((response) => response.id === null).error.code, -32700);
  assert.equal(JSON.parse(responses.find((response) => response.id === 2).result.content[0].text).count, 1);
  assert.match(err, /started \(stdio\)/);
});

test("stdio loop starts without a key and explains the problem on the first call", async () => {
  const { responses, err } = await runLines(
    [`${JSON.stringify(request("tools/call", { name: "locate_place", arguments: { query: "Kolín" } }, 1))}\n`],
    { env: {} },
  );
  assert.equal(responses[0].result.isError, true);
  assert.match(responses[0].result.content[0].text, /MAPY_API_KEY is not set/);
  assert.match(err, /configuration problem: MAPY_API_KEY is not set/);
});

test("stdio loop ends quietly when the input pipe breaks", async () => {
  const input = new PassThrough();
  const errorOutput = new PassThrough();
  let err = "";
  errorOutput.on("data", (chunk) => (err += chunk));
  const done = runStdioServer({ input, output: new PassThrough(), errorOutput, env: { MAPY_API_KEY: "k" } });
  input.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  await done; // must resolve instead of throwing an uncaught exception
  assert.match(err, /input error: read ECONNRESET/);
});

test("stdio loop echoes the parsed home point on stderr only", async () => {
  const { responses, err } = await runLines([], { env: { MAPY_API_KEY: "k", MAPY_HOME: "50.0875,14.4213" } });
  assert.equal(responses.length, 0);
  assert.match(err, /home point: latitude 50\.0875, longitude 14\.4213/);
});

// A hang here must fail fast, not sit until the CI job limit.
test("the real executable speaks MCP over stdio and keeps stdout clean", { timeout: 20_000 }, async () => {
  const bin = fileURLToPath(new URL("../bin/mapy-geocode-mcp.mjs", import.meta.url));
  // No MAPY_API_KEY on purpose: the process must not touch the network in tests.
  const child = spawn(process.execPath, [bin], { env: { ...process.env, MAPY_API_KEY: "" }, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stdin.end(
    `${JSON.stringify(request("initialize", { protocolVersion: "2025-11-25" }, 1))}\n` +
      `${JSON.stringify(request("tools/list", undefined, 2))}\n`,
  );
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0);
  // Every stdout line must be a JSON-RPC message: a stray log line would break the client.
  const responses = out.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(responses.length, 2);
  assert.equal(responses.find((response) => response.id === 2).result.tools[0].name, "locate_place");
});
