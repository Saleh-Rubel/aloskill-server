import crypto from 'crypto';
import type { RequestHandler } from 'express';
import { isIP } from 'net';
import { config } from '../config/env.js';

declare module 'express-serve-static-core' {
  interface Request {
    /** The visitor's IP as reported by our own Next.js server (see trustedClient). */
    trustedClientIp?: string;
    /** The visitor's browser user agent as reported by our own Next.js server. */
    trustedClientUserAgent?: string;
  }
}

export const INTERNAL_KEY_HEADER = 'x-internal-key';
export const CLIENT_IP_HEADER = 'x-client-ip';
export const CLIENT_UA_HEADER = 'x-client-user-agent';

const sameSecret = (given: string, expected: string): boolean => {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
};

/**
 * Logins, sign-ups and token refreshes reach the API from the Next.js server,
 * not from the visitor's browser, so `req.ip` is the same for everyone. When
 * the request carries the shared INTERNAL_API_KEY, accept the visitor IP and
 * user agent it forwards. Without the key the forwarded values are dropped, so
 * nobody else can pick an IP for themselves.
 */
export const trustedClient: RequestHandler = (req, _res, next) => {
  const key = req.headers[INTERNAL_KEY_HEADER];
  const ip = req.headers[CLIENT_IP_HEADER];
  const userAgent = req.headers[CLIENT_UA_HEADER];

  if (
    config.INTERNAL_API_KEY &&
    typeof key === 'string' &&
    sameSecret(key, config.INTERNAL_API_KEY) &&
    typeof ip === 'string' &&
    isIP(ip.trim())
  ) {
    req.trustedClientIp = ip.trim();
    if (typeof userAgent === 'string' && userAgent) {
      req.trustedClientUserAgent = userAgent.slice(0, 500);
    }
  }

  delete req.headers[INTERNAL_KEY_HEADER];
  delete req.headers[CLIENT_IP_HEADER];
  delete req.headers[CLIENT_UA_HEADER];
  next();
};
