// The single tool this server exposes: `locate_place`.
//
// It deliberately returns ALL candidates instead of a single "best" hit. Place
// names repeat (in Czechia 591 municipality names are shared by 1,503
// municipalities), so a tool that silently picks one would turn an ambiguous
// name into a confident wrong distance.

import { compassDirection, haversineKm } from "./geo.mjs";
import { DEFAULT_LIMIT, MAX_LIMIT, MAX_QUERY_LENGTH, MapyError, geocode } from "./mapy.mjs";

export const TOOL_NAME = "locate_place";

/** Shown wherever the data is shown; required by the Mapy.com API terms. */
const ATTRIBUTION = "Geocoding data: Mapy.com (© Seznam.cz, a.s. and others)";

/** Tool definition as returned by `tools/list`. */
export const TOOL_DEFINITION = {
  name: TOOL_NAME,
  title: "Locate a place and measure its distance from home",
  description:
    "Find where a place is: turns a place name or address into GPS coordinates with its municipality, " +
    "district/region and country, using the Mapy.com geocoder (best coverage in Czechia). When a home " +
    "point is configured, each candidate also gets its straight-line distance and compass direction " +
    "from home, and whether it lies within the configured radius. " +
    "Returns several candidates because place names repeat: compare them with the context you have " +
    "(district, postcode when present, nearby town) and say so when it stays ambiguous instead of picking one. " +
    "Send ONLY the place (e.g. 'Černokostelecká, Říčany' or 'Kolín'), never names of people, " +
    "phone numbers or other text: the query is sent to Mapy.com.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        minLength: 1,
        maxLength: MAX_QUERY_LENGTH,
        description:
          "Place to find: address, street with municipality, municipality, or point of interest. " +
          "Adding the district or a nearby town helps with ambiguous names.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: MAX_LIMIT,
        default: DEFAULT_LIMIT,
        description: "Maximum number of candidates to return.",
      },
    },
    required: ["query"],
  },
  // Hints for the client: the tool only reads, and it does call an external service.
  annotations: { readOnlyHint: true, openWorldHint: true },
};

/** Build a tool result that reports a problem the model can read and act on. */
function errorResult(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * Clean the query: control characters and line breaks become spaces, invisible
 * formatting characters are removed, runs of whitespace collapse. Returns the
 * cleaned string (may be empty).
 *
 * The text often originates in an e-mail, so it is untrusted. It cannot break
 * out of the URL (it is percent-encoded later); this keeps junk out, such as a
 * zero-width space pasted inside a street name that would make the geocoder
 * miss a place it knows.
 */
export function cleanQuery(value) {
  return value
    .replace(/\p{Cc}+/gu, " ") // C0 and C1 control characters, incl. line breaks
    .replace(/\p{Cf}+/gu, "") // zero-width and bidirectional-override characters
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Validate `limit`. Returns a number, or a string describing the problem.
 * Accepts numeric strings because some clients serialize integers that way.
 */
function resolveLimit(value) {
  if (value === undefined || value === null) return DEFAULT_LIMIT;
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (!Number.isInteger(number) || number < 1 || number > MAX_LIMIT) {
    return `"limit" must be a whole number from 1 to ${MAX_LIMIT}.`;
  }
  return number;
}

/** Round to one decimal: sub-100 m precision would be false accuracy here. */
const roundKm = (km) => Math.round(km * 10) / 10;

/**
 * Add distance, direction and the radius flag to one candidate.
 * Fields that cannot be computed (no home, no radius) are left out entirely
 * rather than returned as null, so the output never suggests a measurement
 * that was not made.
 */
function withDistance(candidate, config) {
  if (!config.home) return candidate;
  const km = haversineKm(config.home, candidate);
  const enriched = {
    ...candidate,
    distance_km: roundKm(km),
    direction: compassDirection(config.home, candidate),
  };
  // Compare the unrounded value so a place at 30.04 km is not let into a
  // 30 km radius by rounding.
  if (config.radiusKm !== null) enriched.within_radius = km <= config.radiusKm;
  return enriched;
}

/**
 * Summarize the radius check across all candidates:
 * "all_within", "all_outside", or "mixed" (candidates disagree, so the place
 * must be disambiguated before the answer means anything).
 */
function radiusSummary(candidates) {
  const inside = candidates.filter((candidate) => candidate.within_radius).length;
  if (inside === candidates.length) return "all_within";
  return inside === 0 ? "all_outside" : "mixed";
}

/**
 * Run the tool. Returns an MCP `CallToolResult`-shaped object
 * (`{ content, isError? }`); never throws for user-level problems, because the
 * model can only react to errors it can read in the result.
 *
 * `deps.geocode` is injectable for tests.
 */
export async function runLocatePlace(args, config, deps = {}) {
  const geocodeImpl = deps.geocode ?? geocode;

  if (config.problems.length > 0) {
    return errorResult(`The server is not configured correctly:\n- ${config.problems.join("\n- ")}`);
  }

  if (typeof args?.query !== "string") {
    return errorResult('"query" is required and must be text: the place name or address to find.');
  }
  const query = cleanQuery(args.query);
  if (!query) return errorResult('"query" is empty. Provide a place name or address.');
  if (query.length > MAX_QUERY_LENGTH) {
    // Not truncated silently: cutting an address mid-way would geocode a
    // different place than the one that was asked for.
    return errorResult(
      `"query" is ${query.length} characters; the limit is ${MAX_QUERY_LENGTH}. Send only the place itself.`,
    );
  }

  const limit = resolveLimit(args.limit);
  if (typeof limit === "string") return errorResult(limit);

  let found;
  try {
    found = await geocodeImpl({
      query,
      limit,
      lang: config.lang,
      apiKey: config.apiKey,
      userAgent: deps.userAgent ?? "mapy-geocode-mcp",
    });
  } catch (error) {
    if (error instanceof MapyError) return errorResult(error.message);
    throw error; // A programming error: let the protocol layer report it.
  }

  const candidates = found.map((candidate) => withDistance(candidate, config));
  const output = { query, count: candidates.length };

  if (config.home) {
    output.home = { lat: config.home.lat, lon: config.home.lon };
    if (config.homeLabel) output.home.label = config.homeLabel;
    output.distance_method = "straight line (great circle), not driving distance";
  }
  if (config.radiusKm !== null && config.home) {
    output.radius_km = config.radiusKm;
    if (candidates.length > 0) output.radius_summary = radiusSummary(candidates);
  }
  output.candidates = candidates;

  if (candidates.length === 0) {
    output.note =
      "Nothing found. Try a simpler query: just the municipality, or the street plus municipality. " +
      "Road numbers and kilometre markers are usually not resolvable.";
  } else if (output.radius_summary === "mixed") {
    output.note =
      "Candidates disagree about the radius. Decide which one is meant from the district/region " +
      "or other context, or report the place as ambiguous.";
  }
  output.attribution = ATTRIBUTION;

  return { content: [{ type: "text", text: JSON.stringify(output, null, 2) }] };
}
