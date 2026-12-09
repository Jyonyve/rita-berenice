// CSR static-SPA fallback policy for the Express host.
//
// The browser owns routing: direct access or refresh of a client route must
// answer the CSR shell (`dist/client/index.html`) so the client router can
// render it. Everything else must NOT be disguised as the shell:
//   - unknown /api (including /api/auth) answers JSON/API 404,
//   - private runtime image prefixes stay behind their verify/access handlers,
//   - legacy /temp_image originals stay 404,
//   - missing hashed/static assets (a file extension in the path) stay 404.
//
// This module is intentionally pure so the policy is unit-testable without
// booting Express or touching the database.

// Browser routes rendered by the client router. `/` is the landing page;
// `/auth/*` renders the SuperTokens login UI; the rest are protected pages
// the client guards with SessionAuth after the shell loads.
const SPA_FALLBACK_PREFIXES = [
  '/character',
  '/chat',
  '/user',
  '/history',
  '/document',
  '/term',
  '/lore',
  '/auth',
  '/error',
] as const;

// Private runtime images served only through the authenticated image handler.
const RUNTIME_IMAGE_PREFIXES = ['/assets/character', '/assets/profile', '/assets/user'] as const;

// File extensions that always denote a static asset request. A missing asset
// must 404 rather than serve the SPA shell.
const STATIC_ASSET_EXTENSIONS = new Set([
  '.js',
  '.css',
  '.json',
  '.ico',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.avif',
  '.webp',
  '.woff',
  '.woff2',
  '.map',
  '.txt',
  '.xml',
]);

const matchesPrefix = (pathname: string, prefix: string): boolean =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

const extensionOf = (pathname: string): string => {
  const lastSegment = pathname.split('/').pop() ?? '';
  const dot = lastSegment.lastIndexOf('.');
  return dot > 0 ? lastSegment.slice(dot).toLowerCase() : '';
};

/**
 * Returns true when a GET request path should answer the CSR shell
 * (`index.html`) so the client router can render it.
 */
export const shouldServeSpaFallback = (rawPath: string): boolean => {
  if (!rawPath) {
    return false;
  }
  let pathname: string;
  try {
    const stripped = rawPath.split('?')[0].split('#')[0];
    if (!stripped) {
      return false;
    }
    pathname = decodeURIComponent(stripped);
  } catch {
    return false;
  }
  if (!pathname.startsWith('/')) {
    return false;
  }
  // API (including SuperTokens `/api/auth/*`) is never a browser route.
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return false;
  }
  // Private runtime images and legacy originals never fall through to the shell.
  if (pathname === '/temp_image' || pathname.startsWith('/temp_image/')) {
    return false;
  }
  if (RUNTIME_IMAGE_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix))) {
    return false;
  }
  // The landing page is always a browser route.
  if (pathname === '/') {
    return true;
  }
  // Missing static assets must 404 rather than serve the shell.
  if (STATIC_ASSET_EXTENSIONS.has(extensionOf(pathname))) {
    return false;
  }
  return SPA_FALLBACK_PREFIXES.some((prefix) => matchesPrefix(pathname, prefix));
};

export const explicitlyAcceptsHtml = (accept: string | undefined, preferred: string | false): boolean =>
  /(?:^|,)\s*text\/html\s*(?:;|,|$)/i.test(accept ?? '') && preferred === 'html';

/** True only for browser document navigations to unknown extensionless paths. */
export const shouldServeNotFoundPage = (method: string, acceptsHtml: boolean, rawPath: string): boolean => {
  if ((method !== 'GET' && method !== 'HEAD') || !acceptsHtml) return false;
  if (!rawPath || rawPath === '/' || rawPath === '/index.html') return false;
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPath.split('?')[0].split('#')[0]);
  } catch {
    return false;
  }
  if (!pathname.startsWith('/') || pathname.startsWith('/api/') || pathname === '/api') return false;
  if (
    pathname === '/healthz' ||
    pathname === '/readyz' ||
    matchesPrefix(pathname, '/assets') ||
    matchesPrefix(pathname, '/temp_image')
  )
    return false;
  if (extensionOf(pathname) || shouldServeSpaFallback(pathname)) return false;
  return true;
};
