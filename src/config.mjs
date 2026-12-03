// Reads the server's configuration from environment variables.
//
// Design rule: configuration mistakes never crash the process. An MCP client
// that fails to start a server usually shows the user nothing useful, so we
// start anyway, collect the problems, and report them in plain words the first
// time the tool is called (and on stderr at start-up).

import { isValidCoordinate } from "./geo.mjs";

/** Languages the Mapy.com geocode endpoint accepts for result names. */
export const SUPPORTED_LANGUAGES = [
  "cs", "de", "el", "en", "es", "fr", "it", "nl", "pl", "pt", "ru", "sk", "tr", "uk",
];

/** A header-safe API key: visible ASCII characters only, no whitespace. */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/**
 * One coordinate with an optional hemisphere letter: "50.0454", "50.0454N",
 * "-14.5" or "14.5W". Decimal point only; a decimal comma would be ambiguous
 * with the separator between latitude and longitude.
 */
const COORDINATE_PART = /^([+-]?\d+(?:\.\d+)?)\s*°?\s*([NSEW])?$/i;

/**
 * Parse a "latitude, longitude" string into `{ lat, lon }`, or return null if
 * it is not a valid pair.
 *
 * Accepts plain decimals ("50.0454125,14.5760342") and the hemisphere-suffixed
 * form people copy from map applications ("50.0454125N, 14.5760342E").
 * Order is always latitude first; a pair whose letters say otherwise
 * ("14.57E, 50.04N") is swapped instead of being silently misread.
 */
export function parseLatLon(text) {
  if (typeof text !== "string") return null;
  const parts = text.split(/[,;]/).map((part) => part.trim());
  if (parts.length !== 2) return null;

  const parsed = parts.map((part) => {
    const match = COORDINATE_PART.exec(part);
    if (!match) return null;
    const letter = match[2]?.toUpperCase() ?? null;
    let value = Number(match[1]);
    // South and west are negative. A sign AND a letter together is
    // contradictory input, so reject it rather than guess.
    if (letter && /^[+-]/.test(match[1])) return null;
    if (letter === "S" || letter === "W") value = -value;
    return { value, axis: letter ? ("NS".includes(letter) ? "lat" : "lon") : null };
  });
  if (parsed.some((part) => part === null)) return null;

  let [first, second] = parsed;
  if (first.axis === "lon" && second.axis === "lat") [first, second] = [second, first];
  // After the optional swap, any remaining letter must agree with its position.
  if (first.axis === "lon" || second.axis === "lat") return null;

  const point = { lat: first.value, lon: second.value };
  return isValidCoordinate(point.lat, point.lon) ? point : null;
}

/**
 * Build the runtime configuration from an environment object.
 *
 * Returns `{ apiKey, home, homeLabel, radiusKm, lang, problems }` where
 * `problems` is a list of human-readable strings (empty when all is well).
 * `home` and `radiusKm` are null when not configured; the tool then still
 * geocodes but reports no distance / no radius verdict.
 */
export function loadConfig(env = process.env) {
  const problems = [];
  const read = (name) => (typeof env[name] === "string" ? env[name].trim() : "");

  const apiKey = read("MAPY_API_KEY");
  if (!apiKey) {
    problems.push(
      "MAPY_API_KEY is not set. Create a free key at https://developer.mapy.com/ and put it in the server's env configuration.",
    );
  } else if (!PRINTABLE_ASCII.test(apiKey)) {
    // Covers three paste mistakes at once: a line break (a header-injection
    // vector), an invisible zero-width character copied from a web page, and
    // non-Latin text. `fetch` refuses such a header value before sending
    // anything, which would otherwise surface as a misleading "cannot reach
    // the server" error.
    problems.push(
      "MAPY_API_KEY contains a space, a line break, or an invisible / non-ASCII character; copy the key again as plain text.",
    );
  }

  let home = null;
  const homeRaw = read("MAPY_HOME");
  if (homeRaw) {
    home = parseLatLon(homeRaw);
    if (!home) {
      problems.push(
        `MAPY_HOME must be "latitude,longitude" in decimal degrees, for example "50.0875,14.4213" (got "${homeRaw}").`,
      );
    }
  }

  let radiusKm = null;
  const radiusRaw = read("MAPY_RADIUS_KM");
  if (radiusRaw) {
    const value = Number(radiusRaw);
    if (Number.isFinite(value) && value > 0) {
      radiusKm = value;
      // A radius without a centre cannot be evaluated; say so instead of
      // silently ignoring a setting the user clearly wanted.
      if (!homeRaw) problems.push("MAPY_RADIUS_KM is set but MAPY_HOME is not; the radius needs a home point.");
    } else {
      problems.push(`MAPY_RADIUS_KM must be a positive number of kilometres (got "${radiusRaw}").`);
    }
  }

  let lang = read("MAPY_LANG").toLowerCase() || "cs";
  if (!SUPPORTED_LANGUAGES.includes(lang)) {
    problems.push(`MAPY_LANG "${lang}" is not supported; use one of: ${SUPPORTED_LANGUAGES.join(", ")}.`);
    lang = "cs";
  }

  return {
    apiKey: problems.some((p) => p.startsWith("MAPY_API_KEY")) ? "" : apiKey,
    home,
    homeLabel: read("MAPY_HOME_LABEL") || null,
    radiusKm,
    lang,
    problems,
  };
}
