import assert from "node:assert/strict";
import { test } from "node:test";

import { MapyError, geocode, normalizeItem } from "../src/mapy.mjs";
import { cleanQuery, runLocatePlace } from "../src/tool.mjs";

// A response in the shape documented by the Mapy.com OpenAPI spec
// (https://api.mapy.com/v1/docs/geocode/openapi.json), with two municipalities
// that share a name, which is the case this tool exists for.
const RICANY_NEAR = {
  name: "Říčany",
  label: "Město",
  position: { lon: 14.6543, lat: 49.9917 },
  type: "regional.municipality",
  location: "Česko",
  regionalStructure: [
    { name: "Říčany", type: "regional.municipality" },
    { name: "Okres Praha-východ", type: "regional.region" },
    { name: "Středočeský kraj", type: "regional.region" },
    { name: "Česko", type: "regional.country", isoCode: "CZ" },
  ],
};
const RICANY_FAR = {
  name: "Říčany",
  label: "Obec",
  position: { lon: 16.3936, lat: 49.2151 },
  type: "regional.municipality",
  location: "Česko",
  regionalStructure: [
    { name: "Říčany", type: "regional.municipality" },
    { name: "Okres Brno-venkov", type: "regional.region" },
    { name: "Jihomoravský kraj", type: "regional.region" },
    { name: "Česko", type: "regional.country", isoCode: "CZ" },
  ],
};

/** A real fetch Response, so the client's streaming body reader is exercised. */
const jsonResponse = (body, status = 200) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

const BASE_REQUEST = { query: "Říčany", limit: 5, lang: "cs", apiKey: "secret-key", userAgent: "test/1" };

const CONFIG = {
  apiKey: "secret-key",
  home: { lat: 50.0875, lon: 14.4213 },
  homeLabel: null,
  radiusKm: 40,
  lang: "cs",
  problems: [],
};

/** Parse the JSON text a successful tool result carries. */
const parseResult = (result) => JSON.parse(result.content[0].text);

test("geocode sends the key in a header, never in the URL, and refuses redirects", async () => {
  let seen;
  const fetchImpl = async (url, options) => {
    seen = { url, options };
    return jsonResponse({ items: [RICANY_NEAR] });
  };
  const items = await geocode({ ...BASE_REQUEST, query: "Říčany & x=1?lang=ru", fetchImpl });

  assert.equal(seen.url.origin + seen.url.pathname, "https://api.mapy.com/v1/geocode");
  assert.equal(seen.url.searchParams.get("query"), "Říčany & x=1?lang=ru");
  // Untrusted text must not be able to add or override parameters.
  assert.deepEqual([...seen.url.searchParams.keys()].sort(), ["lang", "limit", "query"]);
  assert.equal(seen.url.searchParams.get("lang"), "cs");
  assert.ok(!seen.url.href.includes("secret-key"));
  assert.equal(seen.options.headers["X-Mapy-Api-Key"], "secret-key");
  assert.equal(seen.options.redirect, "error");
  assert.ok(seen.options.signal instanceof AbortSignal);
  assert.equal(items.length, 1);
});

test("normalizeItem keeps district and region and drops items without coordinates", () => {
  assert.deepEqual(normalizeItem(RICANY_NEAR), {
    name: "Říčany",
    label: "Město",
    type: "regional.municipality",
    location: "Česko",
    municipality: "Říčany",
    municipality_parts: [],
    regions: ["Okres Praha-východ", "Středočeský kraj"],
    country_code: "CZ",
    zip: null,
    lat: 49.9917,
    lon: 14.6543,
  });
  assert.equal(normalizeItem({ name: "x", position: { lat: "49", lon: 14 } }), null);
  assert.equal(normalizeItem({ name: "x", position: { lat: 99, lon: 14 } }), null);
  assert.equal(normalizeItem({ name: "x" }), null);
  assert.equal(normalizeItem(null), null);
});

test("normalizeItem keeps the postcode and municipality parts of an address", () => {
  // The example item from the Mapy.com OpenAPI spec.
  const item = normalizeItem({
    name: "Týnská ulička 610/7",
    label: "Adresa",
    position: { lon: 14.42212, lat: 50.08861 },
    type: "regional.address",
    location: "Praha 1 - Staré Město, Česko",
    regionalStructure: [
      { name: "610/7", type: "regional.address" },
      { name: "Týnská ulička", type: "regional.street" },
      { name: "Staré město 1", type: "regional.municipality_part" },
      { name: "Praha 1", type: "regional.municipality_part" },
      { name: "Praha", type: "regional.municipality" },
      { name: "Okres Hlavní město Praha", type: "regional.region" },
      { name: "Hlavní město Praha", type: "regional.region" },
      { name: "Česko", type: "regional.country", isoCode: "CZ" },
    ],
    zip: "15000",
  });
  assert.equal(item.zip, "15000");
  assert.deepEqual(item.municipality_parts, ["Staré město 1", "Praha 1"]);
  assert.equal(item.municipality, "Praha");
});

test("normalizeItem tolerates a missing regional structure", () => {
  const item = normalizeItem({ name: "x", position: { lat: 50, lon: 14 } });
  assert.equal(item.municipality, null);
  assert.deepEqual(item.regions, []);
  assert.equal(item.country_code, null);
});

test("geocode turns HTTP failures into actionable MapyErrors without leaking the key", async () => {
  const cases = [
    [401, /rejected the API key/],
    [403, /rejected the API key/],
    [422, /invalid/],
    [429, /limit reached/],
    [503, /server problem/],
    [418, /unexpected status/],
  ];
  for (const [status, pattern] of cases) {
    await assert.rejects(
      geocode({ ...BASE_REQUEST, fetchImpl: async () => jsonResponse({}, status) }),
      (error) => error instanceof MapyError && pattern.test(error.message) && !error.message.includes("secret-key"),
      `status ${status}`,
    );
  }
});

test("geocode reports network failures and timeouts as MapyErrors", async () => {
  await assert.rejects(
    geocode({
      ...BASE_REQUEST,
      fetchImpl: async () => {
        throw new TypeError("fetch failed: proxy 10.0.0.1 with secret-key");
      },
    }),
    (error) => error instanceof MapyError && /Could not reach/.test(error.message) && !/secret-key|10\.0/.test(error.message),
  );
  await assert.rejects(
    geocode({
      ...BASE_REQUEST,
      fetchImpl: async () => {
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      },
    }),
    (error) => error instanceof MapyError && /did not answer/.test(error.message),
  );
});

test("geocode rejects malformed and oversized bodies", async () => {
  for (const body of ["<html>captive portal</html>", { nothing: true }, { items: "no" }, "null"]) {
    await assert.rejects(geocode({ ...BASE_REQUEST, fetchImpl: async () => jsonResponse(body) }), MapyError);
  }
  const huge = JSON.stringify({ items: [], padding: "x".repeat(1_000_001) });
  await assert.rejects(geocode({ ...BASE_REQUEST, fetchImpl: async () => jsonResponse(huge) }), MapyError);
});

test("geocode measures the body limit in bytes, not characters", async () => {
  // 600,000 two-byte characters: under the limit as characters, over it as bytes.
  const multibyte = JSON.stringify({ items: [], padding: "ř".repeat(600_000) });
  assert.ok(multibyte.length < 1_000_000);
  await assert.rejects(geocode({ ...BASE_REQUEST, fetchImpl: async () => jsonResponse(multibyte) }), MapyError);
});

test("geocode decodes multi-byte characters split across network chunks", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ items: [RICANY_NEAR] }));
  // One byte per chunk guarantees every two-byte character is split.
  const body = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const items = await geocode({ ...BASE_REQUEST, fetchImpl: async () => new Response(body) });
  assert.equal(items[0].name, "Říčany");
  assert.deepEqual(items[0].regions, ["Okres Praha-východ", "Středočeský kraj"]);
});

test("cleanQuery removes control characters and collapses whitespace", () => {
  assert.equal(cleanQuery("  Říčany\r\n\tu  Prahy\u0000 "), "Říčany u Prahy");
  assert.equal(cleanQuery("\n\t"), "");
});

test("cleanQuery removes invisible formatting characters", () => {
  // Zero-width space inside a word, right-to-left override, and a C1 control.
  assert.equal(cleanQuery("Čern\u200bokostelecká\u202e, Říčany\u0085"), "Černokostelecká, Říčany");
});

test("locate_place returns every candidate with distance, direction and radius flag", async () => {
  const result = await runLocatePlace({ query: "Říčany" }, CONFIG, {
    geocode: async () => [normalizeItem(RICANY_NEAR), normalizeItem(RICANY_FAR)],
  });
  assert.equal(result.isError, undefined);
  const output = parseResult(result);

  assert.equal(output.count, 2);
  assert.deepEqual(output.home, { lat: 50.0875, lon: 14.4213 });
  assert.equal(output.radius_km, 40);
  // One Říčany is ~20 km away, the other ~170 km: the summary must say "mixed"
  // so the model does not present either as the answer.
  assert.equal(output.radius_summary, "mixed");
  assert.match(output.note, /disagree/);
  const [near, far] = output.candidates;
  assert.ok(near.distance_km > 15 && near.distance_km < 25, `near ${near.distance_km}`);
  assert.equal(near.within_radius, true);
  assert.equal(near.direction, "SE");
  assert.ok(far.distance_km > 160 && far.distance_km < 180, `far ${far.distance_km}`);
  assert.equal(far.within_radius, false);
  assert.match(output.attribution, /Mapy\.com/);
  assert.match(output.distance_method, /straight line/);
});

test("locate_place passes the cleaned query, default limit and configured language", async () => {
  let seen;
  await runLocatePlace({ query: "  Kolín\n" }, { ...CONFIG, lang: "en" }, {
    geocode: async (request) => {
      seen = request;
      return [];
    },
  });
  assert.equal(seen.query, "Kolín");
  assert.equal(seen.limit, 5);
  assert.equal(seen.lang, "en");
  assert.equal(seen.apiKey, "secret-key");
});

test("locate_place omits distance fields when no home point is configured", async () => {
  const result = await runLocatePlace({ query: "Říčany" }, { ...CONFIG, home: null, radiusKm: null }, {
    geocode: async () => [normalizeItem(RICANY_NEAR)],
  });
  const output = parseResult(result);
  assert.equal("home" in output, false);
  assert.equal("radius_km" in output, false);
  assert.equal("radius_summary" in output, false);
  assert.equal("distance_km" in output.candidates[0], false);
  assert.equal("within_radius" in output.candidates[0], false);
});

test("locate_place reports distance without a verdict when no radius is configured", async () => {
  const result = await runLocatePlace({ query: "Říčany" }, { ...CONFIG, radiusKm: null }, {
    geocode: async () => [normalizeItem(RICANY_NEAR)],
  });
  const output = parseResult(result);
  assert.equal(typeof output.candidates[0].distance_km, "number");
  assert.equal("within_radius" in output.candidates[0], false);
  assert.equal("radius_summary" in output, false);
});

test("locate_place does not round a place just outside the radius into it", async () => {
  // 0.2700° of latitude north of home is 30.02 km: it is displayed as 30 km
  // but lies outside a 30 km radius, so the flag must come from the exact value.
  const justOutside = { ...normalizeItem(RICANY_NEAR), lat: CONFIG.home.lat + 0.27, lon: CONFIG.home.lon };
  const result = await runLocatePlace({ query: "x" }, { ...CONFIG, radiusKm: 30 }, {
    geocode: async () => [justOutside],
  });
  const output = parseResult(result);
  assert.equal(output.candidates[0].distance_km, 30);
  assert.equal(output.candidates[0].within_radius, false);
  assert.equal(output.radius_summary, "all_outside");
});

test("locate_place summarizes unanimous radius results", async () => {
  const within = await runLocatePlace({ query: "x" }, CONFIG, { geocode: async () => [normalizeItem(RICANY_NEAR)] });
  assert.equal(parseResult(within).radius_summary, "all_within");
  assert.equal("note" in parseResult(within), false);
});

test("locate_place explains an empty result instead of failing", async () => {
  const result = await runLocatePlace({ query: "silnice II/101" }, CONFIG, { geocode: async () => [] });
  assert.equal(result.isError, undefined);
  const output = parseResult(result);
  assert.equal(output.count, 0);
  assert.deepEqual(output.candidates, []);
  assert.equal("radius_summary" in output, false);
  assert.match(output.note, /Nothing found/);
});

test("locate_place validates its arguments without calling the API", async () => {
  const neverCalled = {
    geocode: async () => {
      throw new Error("the API must not be called for invalid input");
    },
  };
  const bad = [
    [{}, /"query" is required/],
    [{ query: 42 }, /"query" is required/],
    [{ query: " \n " }, /"query" is empty/],
    [{ query: "x".repeat(151) }, /151 characters/],
    [{ query: "Kolín", limit: 0 }, /"limit" must be/],
    [{ query: "Kolín", limit: 16 }, /"limit" must be/],
    [{ query: "Kolín", limit: 2.5 }, /"limit" must be/],
    [{ query: "Kolín", limit: "many" }, /"limit" must be/],
    [null, /"query" is required/],
  ];
  for (const [args, pattern] of bad) {
    const result = await runLocatePlace(args, CONFIG, neverCalled);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(result.content[0].text, pattern);
  }
});

test("locate_place accepts the boundary limits and a numeric string", async () => {
  for (const limit of [1, 15, "7"]) {
    let seen;
    await runLocatePlace({ query: "Kolín", limit }, CONFIG, {
      geocode: async (request) => {
        seen = request.limit;
        return [];
      },
    });
    assert.equal(seen, Number(limit));
  }
});

test("locate_place reports configuration problems before doing anything", async () => {
  const result = await runLocatePlace({ query: "Kolín" }, { ...CONFIG, problems: ["MAPY_API_KEY is not set."] }, {
    geocode: async () => {
      throw new Error("must not be called");
    },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not configured correctly/);
  assert.match(result.content[0].text, /MAPY_API_KEY is not set/);
});

test("locate_place surfaces API errors as readable tool errors and rethrows bugs", async () => {
  const apiFailure = await runLocatePlace({ query: "Kolín" }, CONFIG, {
    geocode: async () => {
      throw new MapyError("Mapy.com rejected the API key (HTTP 401).");
    },
  });
  assert.equal(apiFailure.isError, true);
  assert.match(apiFailure.content[0].text, /rejected the API key/);

  await assert.rejects(
    runLocatePlace({ query: "Kolín" }, CONFIG, {
      geocode: async () => {
        throw new TypeError("bug");
      },
    }),
    TypeError,
  );
});
