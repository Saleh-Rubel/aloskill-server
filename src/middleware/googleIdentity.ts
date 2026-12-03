import type { RequestHandler } from 'express';
import { OAuth2Client } from 'google-auth-library';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { AppError, UnauthorizedError, ValidationError } from './errorHandler.js';

const googleClient = new OAuth2Client();

const allowedAudiences = (): string[] =>
  (config.GOOGLE_LOGIN_CLIENT_IDS || config.GOOGLE_CLIENT_ID)
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);

/**
 * Proves a Google sign-in on the server before /auth/login or /auth/register
 * trust it.
 *
 * Previously the API accepted `{ email, googleId }` from the client as-is, so
 * anyone could log in as (or link a Google ID to) any account. Now a Google
 * request must carry the Google-signed `googleIdToken`; it is verified against
 * Google's keys and our client ID, and `email` / `googleId` are overwritten
 * with the verified values. Password requests pass through unchanged.
 */
export const verifyGoogleIdentity: RequestHandler = async (req, _res, next) => {
  try {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || (body.googleId === undefined && body.googleIdToken === undefined)) {
      next();
      return;
    }

    if (body.password !== undefined) {
      throw new ValidationError('Cannot use both password and Google sign-in.');
    }

    const idToken = body.googleIdToken;
    if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > 4096) {
      throw new UnauthorizedError('A valid Google ID token is required for Google sign-in.');
    }

    const audience = allowedAudiences();
    if (audience.length === 0) {
      throw new AppError('Google sign-in is not configured on the server.', 503);
    }

    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({ idToken, audience });
      payload = ticket.getPayload();
    } catch (error) {
      logger.warn('Rejected Google ID token', { error: (error as Error).message });
      throw new UnauthorizedError('Google sign-in could not be verified.');
    }

    if (!payload?.sub || !payload.email || payload.email_verified !== true) {
      throw new UnauthorizedError('Your Google account email is not verified.');
    }

    body.email = payload.email;
    body.googleId = payload.sub;
    if (body.avatarUrl === undefined && payload.picture) {
      body.avatarUrl = payload.picture;
    }
    delete body.googleIdToken;

    next();
  } catch (error) {
    next(error);
  }
};
