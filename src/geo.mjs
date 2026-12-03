// Pure geometry helpers. No I/O, so they are trivially testable.

/** Mean Earth radius in km (IUGG). Good to ~0.5 % for straight-line distances. */
const EARTH_RADIUS_KM = 6371.0088;

/** Eight-point compass rose, clockwise from north, 45° per sector. */
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

const toRad = (deg) => (deg * Math.PI) / 180;

/**
 * Great-circle ("as the crow flies") distance between two WGS84 points.
 * Returns kilometres as a number.
 *
 * Haversine is used rather than the spherical law of cosines because it stays
 * numerically stable for the short distances this tool mostly deals with.
 */
export function haversineKm(from, to) {
  const dLat = toRad(to.lat - from.lat);
  const dLon = toRad(to.lon - from.lon);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(from.lat)) * Math.cos(toRad(to.lat)) * Math.sin(dLon / 2) ** 2;
  // Clamp: rounding can push `a` a hair above 1 for antipodal points, which
  // would make asin return NaN.
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(Math.min(1, a)));
}

/**
 * Compass direction of `to` as seen from `from` ("N", "NE", ... "NW").
 * Returns null when the two points coincide, because a bearing is undefined
 * there and atan2 would otherwise report a misleading "N".
 */
export function compassDirection(from, to) {
  if (from.lat === to.lat && from.lon === to.lon) return null;
  const lat1 = toRad(from.lat);
  const lat2 = toRad(to.lat);
  const dLon = toRad(to.lon - from.lon);
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  const bearing = (Math.atan2(y, x) * 180) / Math.PI; // -180..180, 0 = north
  // Shift by half a sector so that e.g. 350°..10° both land on "N".
  return COMPASS[Math.round(((bearing + 360) % 360) / 45) % 8];
}

/** True when `lat`/`lon` are finite numbers inside the valid WGS84 range. */
export function isValidCoordinate(lat, lon) {
  return (
    Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
  );
}
