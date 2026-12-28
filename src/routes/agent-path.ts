const POOL_NAME_RE = /^[a-z0-9_-]+$/;
const MAX_DECODE_ROUNDS = 8;

/**
 * The pool an agent endpoint names, or undefined. The raw pathname must be
 * byte-equal to `/agent/` plus a well-formed pool name: no decoding, case
 * folding, slash collapsing, trailing slash, extra segment, or `%`.
 */
export function agentEndpointPool(path: string): string | undefined {
  if (!path.startsWith("/agent/")) return undefined;
  const pool = path.slice("/agent/".length);
  return POOL_NAME_RE.test(pool) ? pool : undefined;
}

/**
 * Whether a pathname belongs to the agent namespace: anything that starts
 * with `/agent` once every escape is decoded, case is folded, and slashes are
 * collapsed. This is deliberately wider than Access's own matching, so no
 * path the edge bypasses can fall through to a human route.
 */
export function isAgentPath(path: string): boolean {
  return isUnder("/agent", path);
}

/** The same wide match for downloads, whose edge also lets every caller through. */
export function isDownloadPath(path: string): boolean {
  return isUnder("/download", path);
}

function isUnder(prefix: string, path: string): boolean {
  let value = path;
  for (let round = 0; value.includes("%"); round++) {
    if (round === MAX_DECODE_ROUNDS) return true;
    const decoded = value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (decoded === value) break;
    value = decoded;
  }
  return value
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .toLowerCase()
    .startsWith(prefix);
}
