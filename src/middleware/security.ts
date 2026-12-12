import cors from 'cors';
import type { Request, RequestHandler } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import slowDown from 'express-slow-down';
import helmet from 'helmet';
import { config } from '../config/env.js';

// Rate limiting configuration
export const instructorQueryLimiter = rateLimit({
  windowMs: 1000,
  max: 3,
  message: {
    error: 'Too many Instructor Searches',
    message: 'Please try again later.',
  },
});

// Requests from this machine (the Next.js server rendering pages, or local
// development). Express reports IPv4 loopback as "::ffff:127.0.0.1" and IPv6
// loopback as "::1", so a plain '127.0.0.1' check misses them and every
// local request ends up throttled.
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// In production the Next.js server calls the API over the Docker network
// (BACKEND_INTERNAL_API_URL), so its requests come from a private address.
// Requests through the public proxy carry the visitor's address instead
// ('trust proxy' is 1), so a visitor can't appear to come from here.
// Coolify's Docker network can also be IPv6: unique local fc00::/7 (fc.., fd..)
// and link-local fe80::/10.
const PRIVATE_IPV4 = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const PRIVATE_IPV6 = /^(?:f[cd][0-9a-f]{0,2}|fe[89ab][0-9a-f]?):/i;
const isLoopback = (req: Request): boolean => {
  const ip = (req.ip ?? '').replace(/^::ffff:/, '');
  return LOOPBACK_IPS.has(req.ip ?? '') || LOOPBACK_IPS.has(ip) || PRIVATE_IPV4.test(ip) || PRIVATE_IPV6.test(ip);
};

// generalLimiter is mounted on /api/v1 in app.ts and again on many routers.
// express-rate-limit counts every pass, so without this a request to those
// routes used 2 of the 100 allowed, and the admin panel ran out quickly.
const countedByGeneralLimiter = new WeakSet<Request>();
const alreadyCounted = (req: Request): boolean => {
  if (countedByGeneralLimiter.has(req)) {return true;}
  countedByGeneralLimiter.add(req);
  return false;
};

/**
 * Rate-limit key: the visitor's IP that our Next.js server forwarded (see
 * trustedClient), else the connecting IP. Without this every login from the
 * website counts against one shared bucket, the Next.js server's address.
 */
const visitorKey = (req: Request): string =>
  ipKeyGenerator(req.trustedClientIp ?? req.ip ?? 'unknown');

export const generalLimiter = rateLimit({
  keyGenerator: visitorKey,
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: {
    error: 'Too many requests',
    message: 'Please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => {
    // Assessment autosaves have their own authenticated limiter.
    if (req.path === '/health' || isLoopback(req) || /^\/api\/v1\/assessments(?:\/|$)/.test(req.originalUrl)) {
      return true;
    }
    return alreadyCounted(req);
  },
});

// Stricter limits for authentication endpoints
export const authLimiter = rateLimit({
  keyGenerator: visitorKey,
  windowMs: 15 * 60 * 1000,
  max: 50,
  message: {
    error: 'Too many login attempts',
    message: 'Please try again in 15 minutes.',
  },
  standardHeaders: true,
});

// Admin sign-in attempts per email address. Logins reach the API from the
// Next.js server, so the IP-based limits above see one address for everyone;
// counting per email still caps guessing against a single admin account.
// It answers exactly like the account lock in authService.loginAdmin, and kicks
// in first, so an unknown email and a real admin look the same.
export const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 4,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => {
    const email: unknown = (req.body as { email?: unknown } | undefined)?.email;
    return `admin-login:${typeof email === 'string' ? email.trim().toLowerCase() : ''}`;
  },
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      message: 'Too many failed attempts. Please try again later.',
      timestamp: new Date().toISOString(),
    });
  },
});

// Request slowing down (gradual response delay)
export const speedLimiter = slowDown({
  windowMs: 15 * 60 * 1000,
  delayAfter: 50,
  delayMs: () => 100,
  skip: (req: Request) => isLoopback(req),
});

export const corsOptions = {
  origin: [config.FRONTEND_URL, 'http://localhost:3000'],
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  exposedHeaders: ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Set-Cookie'],
  credentials: true,
  maxAge: 600,
};

// Security headers configuration
export const helmetOptions = {
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https:'],
    },
  },
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  },
  frameguard: { action: 'deny' as const },
  noSniff: true,
  xssFilter: true,
  hidePoweredBy: true,
};

/** Largest single file accepted by /course/instructor-file-upload (multer enforces it). */
export const FILE_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

// Request size limiting middleware
export const requestSizeLimiter: RequestHandler = (req, res, next) => {
  const contentLength = parseInt(req.headers['content-length'] ?? '0');

  const isAssignmentUpload = req.method === 'POST' && /^\/api\/v1\/assessments\/lessons\/[a-f0-9-]+\/files(?:\?|$)/i.test(req.originalUrl);
  // Book PDFs, product files and settings images go through this route (admins
  // and instructors only); multer caps the file itself at FILE_UPLOAD_MAX_BYTES.
  const isFileUpload =
    req.method === 'POST' && /^\/api\/v1\/course\/instructor-file-upload(?:\?|$)/i.test(req.originalUrl);
  // Multipart headers add a small amount beyond the file cap enforced by multer.
  const maximum = isAssignmentUpload
    ? 10 * 1024 * 1024 + 64 * 1024
    : isFileUpload
      ? FILE_UPLOAD_MAX_BYTES + 64 * 1024
      : 5 * 1024 * 1024;
  if (contentLength > maximum) {
    return res.status(413).json({
      success: false,
      error: 'Request too large',
      message: isAssignmentUpload
        ? 'Assignment files must be at most 10 MB.'
        : isFileUpload
          ? `Files must be at most ${FILE_UPLOAD_MAX_BYTES / 1024 / 1024} MB.`
          : 'Request body must be less than 5MB',
    });
  }

  next();
};

// Export all security middlewares
export const securityMiddlewares = [cors(corsOptions), helmet(helmetOptions), requestSizeLimiter];
