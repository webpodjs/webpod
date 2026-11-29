// Where a relay session's Durable Object runs. Cloudflare creates a Durable Object near the data
// center that first asks for it, which is the one the client's WebSocket reached; a location hint
// asks for a region instead (best effort, only when the object is created; README "Placement").

/** Durable Object location hints (developers.cloudflare.com/durable-objects/reference/data-location). */
export const LOCATION_HINTS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"];

const MIDDLE_EAST = new Set(["AE", "BH", "CY", "IL", "IQ", "IR", "JO", "KW", "LB", "OM", "PS", "QA", "SA", "SY", "YE"]);

/** The region of a client from `request.cf` (continent, country, longitude); null if unknown. */
export function regionOf(cf) {
  const lon = Number(cf?.longitude);
  switch (cf?.continent) {
    case "NA":
      return Number.isFinite(lon) && lon < -100 ? "wnam" : "enam";
    case "SA":
      return "sam";
    case "EU":
      return Number.isFinite(lon) && lon >= 20 ? "eeur" : "weur";
    case "AS":
      return MIDDLE_EAST.has(cf.country) ? "me" : "apac";
    case "OC":
      return "oc";
    case "AF":
      return "afr";
    default:
      return null;
  }
}

/**
 * The location hint for a `/v1/connect` request: `?region=` (a hint, `auto` for the client's
 * region from `request.cf`, `none` for Cloudflare's placement), else the `RELAY_REGION` variable
 * (same values), else none. Throws a RangeError for anything else.
 */
export function locationHint(url, cf, env) {
  const region = (url.searchParams.get("region") ?? env.RELAY_REGION ?? "none").toLowerCase();
  if (region === "none" || region === "") return null;
  if (region === "auto") return regionOf(cf);
  if (LOCATION_HINTS.includes(region)) return region;
  throw new RangeError(`unknown region ${region}: use one of auto, none, ${LOCATION_HINTS.join(", ")}`);
}
