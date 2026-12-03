// Thin client for the Mapy.com REST geocoding endpoint.
// API reference: https://developer.mapy.com/rest-api-mapy-cz/function/geocoding/
// OpenAPI:       https://api.mapy.com/v1/docs/geocode/openapi.json

import { isValidCoordinate } from "./geo.mjs";

/** The only host this server ever talks to. Never taken from user input. */
const GEOCODE_URL = "https://api.mapy.com/v1/geocode";

/** Give up on a hung connection instead of blocking the assistant forever. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Upper bound on the response body we are willing to parse. A real answer with
 * 15 results is a few kilobytes; anything near this size is not a geocode
 * response and must not be fed to the model.
 */
const MAX_RESPONSE_BYTES = 1_000_000;

/** API limits, from the OpenAPI spec (query maxLength 150, limit 1..15). */
export const MAX_QUERY_LENGTH = 150;
export const MAX_LIMIT = 15;
export const DEFAULT_LIMIT = 5;

/**
 * An error whose message is safe and useful to show to the model / the user.
 * Everything thrown out of this module is one of these, so callers never leak
 * a raw stack trace or a request header into a tool result.
 */
export class MapyError extends Error {
  constructor(message) {
    super(message);
    this.name = "MapyError";
  }
}

/**
 * Pick the names of one level of the administrative hierarchy out of
 * `regionalStructure` (ordered smallest first by the API).
 */
function namesOfType(structure, type) {
  return structure
    .filter((entry) => entry?.type === type && typeof entry.name === "string")
    .map((entry) => entry.name);
}

/**
 * Convert one raw API item to the compact shape this server returns, or null
 * when the item lacks usable coordinates (we never invent a position).
 *
 * `regions` keeps every `regional.region` entry because the API reports both
 * the district ("Okres Kolín") and the region ("Středočeský kraj") under the
 * same type; the district is what disambiguates same-named municipalities.
 */
export function normalizeItem(item) {
  const lat = item?.position?.lat;
  const lon = item?.position?.lon;
  if (!isValidCoordinate(lat, lon)) return null;

  const structure = Array.isArray(item.regionalStructure) ? item.regionalStructure : [];
  const country = structure.find((entry) => entry?.type === "regional.country");
  const text = (value) => (typeof value === "string" && value ? value : null);

  return {
    name: text(item.name),
    label: text(item.label),
    type: text(item.type),
    location: text(item.location),
    municipality: namesOfType(structure, "regional.municipality")[0] ?? null,
    // City districts / villages belonging to the municipality ("Praha 9").
    municipality_parts: namesOfType(structure, "regional.municipality_part"),
    regions: namesOfType(structure, "regional.region"),
    country_code: text(country?.isoCode),
    // Only present for some address results; a strong disambiguator when it is.
    zip: text(item.zip),
    lat,
    lon,
  };
}

/**
 * Geocode `query` and return an array of normalized candidates (possibly
 * empty), in the API's relevance order.
 *
 * `fetchImpl` is injectable so tests run without network access.
 * Throws MapyError for every failure mode, with a message that tells the
 * reader what to do about it.
 */
export async function geocode({ query, limit, lang, apiKey, userAgent, fetchImpl = fetch }) {
  const url = new URL(GEOCODE_URL);
  // URLSearchParams percent-encodes the value, so text taken from an untrusted
  // e-mail cannot add parameters or change the path.
  url.searchParams.set("query", query);
  url.searchParams.set("lang", lang);
  url.searchParams.set("limit", String(limit));

  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        // Header, not the `apikey` query parameter: URLs end up in logs.
        "X-Mapy-Api-Key": apiKey,
        Accept: "application/json",
        "User-Agent": userAgent,
      },
      // The key must never follow a redirect to another host.
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      throw new MapyError(`Mapy.com did not answer within ${REQUEST_TIMEOUT_MS / 1000} s. Try again later.`);
    }
    // Deliberately generic: the underlying message can contain proxy details.
    throw new MapyError("Could not reach api.mapy.com. Check the internet connection and try again.");
  }

  if (!response.ok) throw new MapyError(describeHttpError(response.status));

  let body;
  try {
    body = JSON.parse(await readBodyLimited(response));
  } catch {
    throw new MapyError("Mapy.com returned a response that is not valid geocoding JSON.");
  }
  if (!body || !Array.isArray(body.items)) {
    throw new MapyError("Mapy.com returned a response without a result list.");
  }

  return body.items.map(normalizeItem).filter((item) => item !== null);
}

/**
 * Read the response body as text, giving up as soon as it exceeds
 * MAX_RESPONSE_BYTES. Returns the decoded string; throws when over the limit.
 *
 * The body is consumed chunk by chunk so an oversized (or endless) response is
 * abandoned early instead of being buffered whole and measured afterwards.
 */
async function readBodyLimited(response) {
  // Cheap early exit when the server states the size up front.
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) throw new Error("oversized");
  if (!response.body) return "";

  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  for await (const chunk of response.body) {
    received += chunk.byteLength;
    if (received > MAX_RESPONSE_BYTES) {
      await response.body.cancel().catch(() => {});
      throw new Error("oversized");
    }
    // `stream: true` keeps a multi-byte character split across chunks intact.
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** Map an HTTP status to a sentence that says what went wrong and what to do. */
function describeHttpError(status) {
  if (status === 401 || status === 403) {
    return `Mapy.com rejected the API key (HTTP ${status}). Check MAPY_API_KEY and the key's restrictions (allowed services, IP) at https://developer.mapy.com/.`;
  }
  if (status === 422) {
    return "Mapy.com rejected the query as invalid (HTTP 422). Send only a short place name or address.";
  }
  if (status === 429) {
    return "Mapy.com rate limit or monthly credit limit reached (HTTP 429). Try again later or check the credit balance at https://developer.mapy.com/.";
  }
  if (status >= 500) {
    return `Mapy.com is having a server problem (HTTP ${status}). Try again later.`;
  }
  return `Mapy.com answered with an unexpected status (HTTP ${status}).`;
}
