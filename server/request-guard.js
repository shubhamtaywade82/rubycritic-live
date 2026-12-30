// Request guard for the local API.
//
// CORS only decides whether a browser page may read a response. It does not stop the request itself: a "simple"
// cross-origin request (a POST with a text/plain, form or multipart body, or a POST with no body) is sent, and the
// handler runs. The guard enforces what CORS does not:
//   - Host, which blocks DNS rebinding (a rebound page reaches this server under its own host name);
//   - Origin on state-changing requests, which blocks cross-site POST and DELETE;
//   - body type on state-changing requests, which refuses the types a browser sends without a preflight.
// A request with no Origin header is not from a browser page (curl, the CLI, tests), so it is allowed.

export const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SIMPLE_BODY_TYPES = new Set(['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']);

/** True when a Host header is present and not on the allowlist. Browsers always send Host. */
export function hostRefused(headers, allowedHosts) {
  const host = headers.host;
  return host !== undefined && !allowedHosts.has(String(host).toLowerCase());
}

/** True when an Origin header is present and not on the allowlist. An opaque origin ("null") is refused. */
export function originRefused(headers, allowedOrigins) {
  const origin = headers.origin;
  return origin !== undefined && !allowedOrigins.has(origin);
}

/** True when the request body type is one a browser sends cross-origin without a preflight. */
export function bodyTypeRefused(headers) {
  const type = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  return SIMPLE_BODY_TYPES.has(type);
}
