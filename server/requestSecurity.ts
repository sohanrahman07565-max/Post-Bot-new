export interface RequestSecurityLike {
  method?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  get?: (name: string) => string | undefined;
}

function readHeader(req: RequestSecurityLike, name: string): string {
  const value = req.headers?.[name.toLowerCase()] ?? req.get?.(name);
  if (Array.isArray(value)) return String(value[0] || '').trim();
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeHost(value: string): string {
  const first = String(value || '').split(',')[0].trim();
  if (!first) return '';
  try {
    const parsed = new URL(first.includes('://') ? first : `https://${first}`);
    return parsed.host.toLowerCase();
  } catch {
    return '';
  }
}

function urlMatchesHost(value: string, expectedHost: string): boolean {
  if (!value || !expectedHost) return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.host.toLowerCase() === expectedHost;
  } catch {
    return false;
  }
}

/**
 * Same-origin protection for state-changing panel requests.
 * Custom XHR requests are accepted; browsers cannot attach this header cross-site
 * without a CORS preflight. When Origin is omitted by an embedded webview, use
 * Referer as a strict same-host fallback instead of rejecting every request.
 */
export function verifySameOriginMutation(req: RequestSecurityLike): boolean {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;

  if (readHeader(req, 'x-requested-with').toLowerCase() === 'xmlhttprequest') return true;

  const forwardedHost = readHeader(req, 'x-forwarded-host');
  const requestHost = readHeader(req, 'host');
  const expectedHost = normalizeHost(forwardedHost || requestHost);
  if (!expectedHost) return false;

  const origin = readHeader(req, 'origin');
  if (origin) return urlMatchesHost(origin, expectedHost);

  const referer = readHeader(req, 'referer');
  return urlMatchesHost(referer, expectedHost);
}
