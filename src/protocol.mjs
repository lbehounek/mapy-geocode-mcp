// MCP message handling (JSON-RPC 2.0), transport-agnostic.
//
// Hand-written instead of using an SDK: this server needs four methods, and
// having zero dependencies means `npx` installs nothing but this package, so
// there is no third-party code to audit or to be compromised upstream.
//
// Two protocol generations are served side by side:
//   * 2026-07-28 (stateless): no handshake; every request carries its protocol
//     version in `_meta`; `server/discover` advertises what we support.
//   * 2024-11-05 .. 2025-11-25 (handshake): `initialize` negotiates a version.
// Spec: https://modelcontextprotocol.io/specification/2026-07-28

import { readFileSync } from "node:fs";

import { TOOL_DEFINITION, TOOL_NAME, runLocatePlace } from "./tool.mjs";

/** Versions that start with an `initialize` handshake. */
const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** Stateless versions, negotiated per request through `_meta`. */
const STATELESS_VERSIONS = ["2026-07-28"];
const SUPPORTED_VERSIONS = [...STATELESS_VERSIONS, ...HANDSHAKE_VERSIONS];

const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

// JSON-RPC / MCP error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/**
 * The tool list never changes while the process runs, so clients may cache
 * discovery and `tools/list` for a day. "public": nothing in them is
 * user-specific (the API key and home point are never part of these results).
 */
const CACHE_HINT = { ttlMs: 86_400_000, cacheScope: "public" };

// Read the version from package.json so it cannot drift from the published one.
const PACKAGE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const SERVER_INFO = {
  name: PACKAGE.name,
  title: "Mapy.com geocoding (local)",
  version: PACKAGE.version,
};
export const USER_AGENT = `${PACKAGE.name}/${PACKAGE.version}`;

const INSTRUCTIONS =
  "Use locate_place to find out where a place is and how far it is from the configured home point. " +
  "Extract just the place from the source text before calling it. Distances are straight-line.";

const CAPABILITIES = { tools: {} };

/** Build a JSON-RPC success response; every result is tagged for 2026-07-28. */
function success(id, result) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      // `resultType` is mandatory from 2026-07-28 on; older clients ignore
      // unknown result fields, so sending it unconditionally is safe.
      resultType: "complete",
      ...result,
      _meta: { [META_SERVER_INFO]: SERVER_INFO },
    },
  };
}

/** Build a JSON-RPC error response. */
function failure(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

/** Response for a line that was not valid JSON at all. */
export function parseErrorResponse() {
  return failure(null, PARSE_ERROR, "Parse error: the message is not valid JSON.");
}

const isPlainObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Handle one JSON-RPC message. Returns the response object, or null when the
 * message is a notification (no `id`) and therefore must not be answered.
 *
 * `context` is `{ config, deps }`; see `runLocatePlace` for `deps`.
 */
export async function handleMessage(message, context) {
  if (!isPlainObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    // A response object (has `result`/`error`, no `method`) can arrive from a
    // confused client; answering it would start a ping-pong, so stay silent.
    if (isPlainObject(message) && ("result" in message || "error" in message)) return null;
    return failure(isPlainObject(message) ? (message.id ?? null) : null, INVALID_REQUEST, "Invalid request.");
  }

  const { id, method } = message;
  const isNotification = id === undefined;
  // Notifications (`notifications/initialized`, `notifications/cancelled`, ...)
  // need no action here: there is no session state and no long-running work.
  if (isNotification) return null;
  if (typeof id !== "string" && typeof id !== "number") {
    return failure(null, INVALID_REQUEST, "Invalid request: id must be a string or a number.");
  }

  const params = isPlainObject(message.params) ? message.params : {};

  // Stateless clients announce their version on every request. Reject versions
  // we do not know, with the list to choose from, as the spec requires.
  const requestedVersion = isPlainObject(params._meta) ? params._meta[META_PROTOCOL_VERSION] : undefined;
  if (requestedVersion !== undefined && !SUPPORTED_VERSIONS.includes(requestedVersion)) {
    return failure(id, UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version.", {
      supported: SUPPORTED_VERSIONS,
      requested: String(requestedVersion),
    });
  }

  switch (method) {
    case "server/discover":
      return success(id, {
        supportedVersions: SUPPORTED_VERSIONS,
        capabilities: CAPABILITIES,
        instructions: INSTRUCTIONS,
        ...CACHE_HINT,
      });

    case "initialize": {
      // Handshake rule: echo the client's version when we speak it, otherwise
      // offer our newest handshake version and let the client decide.
      const wanted = params.protocolVersion;
      const protocolVersion = HANDSHAKE_VERSIONS.includes(wanted) ? wanted : HANDSHAKE_VERSIONS[0];
      return success(id, {
        protocolVersion,
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }

    case "ping": // Removed in 2026-07-28, still sent by handshake-era clients.
      return success(id, {});

    case "tools/list":
      return success(id, { tools: [TOOL_DEFINITION], ...CACHE_HINT });

    case "tools/call": {
      if (params.name !== TOOL_NAME) {
        return failure(id, INVALID_PARAMS, `Unknown tool: ${JSON.stringify(params.name ?? null)}`);
      }
      const args = isPlainObject(params.arguments) ? params.arguments : {};
      try {
        const result = await runLocatePlace(args, context.config, { ...context.deps, userAgent: USER_AGENT });
        return success(id, result);
      } catch (error) {
        // Only programming errors reach this point. Log the detail locally and
        // return a generic message: stack traces do not belong in a model's context.
        context.log?.(`internal error in ${TOOL_NAME}: ${error?.stack ?? error}`);
        return failure(id, INTERNAL_ERROR, "Internal error while running the tool.");
      }
    }

    default:
      return failure(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

/**
 * Handle one decoded payload, which is either a single message or a JSON-RPC
 * batch (an array; allowed by protocol version 2025-03-26).
 * Returns the response, an array of responses, or null when nothing is owed.
 */
export async function handlePayload(payload, context) {
  if (!Array.isArray(payload)) return handleMessage(payload, context);
  if (payload.length === 0) return failure(null, INVALID_REQUEST, "Invalid request: empty batch.");
  const responses = (await Promise.all(payload.map((message) => handleMessage(message, context)))).filter(
    (response) => response !== null,
  );
  return responses.length > 0 ? responses : null;
}
