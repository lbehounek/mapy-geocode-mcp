import assert from "node:assert/strict";
import { test } from "node:test";

import { loadConfig, parseLatLon } from "../src/config.mjs";
import { compassDirection, haversineKm, isValidCoordinate } from "../src/geo.mjs";

// Reference points (WGS84). Expected distances were computed independently
// with the Vincenty formula on the WGS84 ellipsoid, so these tests do not just
// re-run the implementation's own arithmetic.
const PRAGUE = { lat: 50.0875, lon: 14.4213 };
const BRNO = { lat: 49.1951, lon: 16.6068 };
const KOLIN = { lat: 50.0282, lon: 15.2012 };

test("haversineKm matches known distances within 0.5 %", () => {
  // Vincenty reference values: Prague–Brno 186.454 km, Prague–Kolín 56.236 km.
  const pragueBrno = haversineKm(PRAGUE, BRNO);
  assert.ok(Math.abs(pragueBrno - 186.454) < 186.454 * 0.005, `got ${pragueBrno}`);
  const pragueKolin = haversineKm(PRAGUE, KOLIN);
  assert.ok(Math.abs(pragueKolin - 56.236) < 56.236 * 0.005, `got ${pragueKolin}`);
});

test("haversineKm is zero for identical points and symmetric", () => {
  assert.equal(haversineKm(PRAGUE, PRAGUE), 0);
  assert.ok(Math.abs(haversineKm(PRAGUE, BRNO) - haversineKm(BRNO, PRAGUE)) < 1e-9);
});

test("haversineKm stays finite for antipodal points", () => {
  const km = haversineKm({ lat: 0, lon: 0 }, { lat: 0, lon: 180 });
  assert.ok(Number.isFinite(km));
  assert.ok(Math.abs(km - 20015) < 5, `got ${km}`); // half the circumference
});

test("compassDirection reports the eight sectors", () => {
  const origin = { lat: 50, lon: 14 };
  assert.equal(compassDirection(origin, { lat: 51, lon: 14 }), "N");
  assert.equal(compassDirection(origin, { lat: 49, lon: 14 }), "S");
  assert.equal(compassDirection(origin, { lat: 50, lon: 15 }), "E");
  assert.equal(compassDirection(origin, { lat: 50, lon: 13 }), "W");
  assert.equal(compassDirection(PRAGUE, BRNO), "SE");
  assert.equal(compassDirection(BRNO, PRAGUE), "NW");
});

test("compassDirection is null for the same point", () => {
  assert.equal(compassDirection(PRAGUE, PRAGUE), null);
});

test("isValidCoordinate rejects out-of-range and non-numeric values", () => {
  assert.equal(isValidCoordinate(50, 14), true);
  assert.equal(isValidCoordinate(91, 14), false);
  assert.equal(isValidCoordinate(50, 181), false);
  assert.equal(isValidCoordinate(Number.NaN, 14), false);
  assert.equal(isValidCoordinate("50", 14), false);
});

test("parseLatLon accepts plain decimals and hemisphere letters", () => {
  assert.deepEqual(parseLatLon("50.0875,14.4213"), { lat: 50.0875, lon: 14.4213 });
  assert.deepEqual(parseLatLon(" 50.0875 ; 14.4213 "), { lat: 50.0875, lon: 14.4213 });
  assert.deepEqual(parseLatLon("50.0875N, 14.4213E"), { lat: 50.0875, lon: 14.4213 });
  assert.deepEqual(parseLatLon("33.9S, 18.4E"), { lat: -33.9, lon: 18.4 });
  assert.deepEqual(parseLatLon("40.7N, 74.0W"), { lat: 40.7, lon: -74.0 });
  assert.deepEqual(parseLatLon("-33.9, 18.4"), { lat: -33.9, lon: 18.4 });
});

test("parseLatLon swaps a pair whose letters say longitude came first", () => {
  assert.deepEqual(parseLatLon("14.4213E, 50.0875N"), { lat: 50.0875, lon: 14.4213 });
});

test("parseLatLon rejects malformed input", () => {
  for (const bad of [
    "", "50.0875", "50.0875,14.4213,3", "abc,def", "50,0875;14,4213", // decimal commas
    "95,14", "50,190", // out of range
    "-50N,14E", // sign and letter contradict each other
    "50N,14N", "50E,14E", // both on the same axis
    "50E,14", // letter contradicts position and cannot be fixed by a swap
    null, undefined, 50,
  ]) {
    assert.equal(parseLatLon(bad), null, `should reject ${JSON.stringify(bad)}`);
  }
});

test("loadConfig returns a clean config for valid input", () => {
  const config = loadConfig({
    MAPY_API_KEY: "  test-key  ",
    MAPY_HOME: "50.0875N, 14.4213E",
    MAPY_HOME_LABEL: "office",
    MAPY_RADIUS_KM: "40",
    MAPY_LANG: "EN",
  });
  assert.deepEqual(config, {
    apiKey: "test-key",
    home: { lat: 50.0875, lon: 14.4213 },
    homeLabel: "office",
    radiusKm: 40,
    lang: "en",
    problems: [],
  });
});

test("loadConfig needs only the API key", () => {
  const config = loadConfig({ MAPY_API_KEY: "k" });
  assert.deepEqual(config.problems, []);
  assert.equal(config.home, null);
  assert.equal(config.radiusKm, null);
  assert.equal(config.lang, "cs");
});

test("loadConfig reports every problem instead of throwing", () => {
  const config = loadConfig({ MAPY_HOME: "somewhere", MAPY_RADIUS_KM: "-5", MAPY_LANG: "xx" });
  assert.equal(config.problems.length, 4);
  assert.match(config.problems[0], /MAPY_API_KEY is not set/);
  assert.match(config.problems[1], /MAPY_HOME must be/);
  assert.match(config.problems[2], /MAPY_RADIUS_KM must be a positive number/);
  assert.match(config.problems[3], /MAPY_LANG/);
  assert.equal(config.apiKey, "");
  assert.equal(config.lang, "cs"); // falls back so nothing downstream sees "xx"
});

test("loadConfig rejects keys that are not plain visible ASCII", () => {
  for (const key of [
    "abc\nX-Injected: 1", // line break: header injection
    "abc\u200b", // zero-width space copied from a web page; trim() keeps it
    "klíč–x", // non-ASCII
    "a\u0000b", // control character
    "two words", // inner space
  ]) {
    const config = loadConfig({ MAPY_API_KEY: key });
    assert.equal(config.apiKey, "", JSON.stringify(key));
    assert.match(config.problems[0], /MAPY_API_KEY contains/, JSON.stringify(key));
  }
});

test("loadConfig flags a radius without a home point", () => {
  const config = loadConfig({ MAPY_API_KEY: "k", MAPY_RADIUS_KM: "30" });
  assert.match(config.problems[0], /needs a home point/);
});
