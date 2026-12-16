// Access control. The page is a shell on every configured machine, so each request must prove two things:
// it carries the secret this run printed, and it comes from this page (not another site open in the browser).
import crypto from 'node:crypto';

export const COOKIE = 'lab_console';

export function newSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

/** Constant-time comparison that is also safe for values of different lengths. */
export function sameSecret(given, secret) {
  if (typeof given !== 'string' || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

export function cookieValue(header, name = COOKIE) {
  for (const part of (header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/** True when the request's cookie holds this run's secret. */
export function hasSession(req, secret) {
  return sameSecret(cookieValue(req.headers.cookie), secret);
}

/**
 * True when the request was made by this page. Browsers send Origin on WebSocket handshakes and on POSTs,
 * and a page on another site cannot forge it.
 */
export function fromThisPage(req, port) {
  const origin = req.headers.origin;
  return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

/** True when the Host header names this machine, which defeats DNS-rebinding from an outside site. */
export function localHost(req, port) {
  const host = req.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}
