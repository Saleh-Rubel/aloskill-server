/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
/* eslint-disable @typescript-eslint/no-unnecessary-condition */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */

import crypto from 'crypto';
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { AppError, ForbiddenError, UnauthorizedError } from '../../middleware/errorHandler.js';
import { UserRole, UserStatus } from '../../generated/client.js';
import type { DeviceInfo } from '../../types/deviceSessionStore.js';
import { DeviceFingerprint } from '../../utils/deviceFingerprint.js';
import { hash, verifyHash } from '../../utils/hashing.js';
import { encryptPhoneNumber } from '../../utils/phoneNumber.js';

const REFRESH_TOKEN_TTL = 7 * 24 * 60 * 60 * 1000;

const LOGIN_USER_SELECT = {
  id: true,
  email: true,
  status: true,
  avatarUrl: true,
  assignedRole: {
    select: {
      role: true,
    },
  },
  studentProfile: {
    select: {
      displayName: true,
    },
  },
  instructorProfile: {
    select: {
      displayName: true,
    },
  },
  emailVerificationTokenHash: true,
  passwordResetTokenHash: true,
};

const buildUserProfile = (user: {
  id: string;
  email: string;
  status: UserStatus;
  avatarUrl: string | null;
  assignedRole: { role: string }[];
  studentProfile?: { displayName: string } | null;
  instructorProfile?: { displayName: string } | null;
  emailVerificationTokenHash?: string | null;
  passwordResetTokenHash?: string | null;
}) => ({
  id: user.id,
  email: user.email,
  status: user.status,
  role: user.assignedRole.map(data => data.role),
  displayName: user.studentProfile?.displayName ?? user.instructorProfile?.displayName,
  profilePicture: user.avatarUrl,
  emailVerificationToken: user.emailVerificationTokenHash,
  passwordResetToken: user.passwordResetTokenHash,
});

const generateRefreshToken = () => {
  const refreshToken = crypto.randomBytes(64).toString('hex');

  return {
    refreshToken,
    hashedToken: crypto.createHash('sha256').update(refreshToken).digest('hex'),
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL),
  };
};

const hashRefreshToken = (token: string) => {
  return crypto.createHash('sha256').update(token).digest('hex');
};

const authHeadersValidate = (req: Request) => {
  const authHeader = req.headers.authorization;
  if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.substring(7);
  }
  return null;
};

const loginUser = async (req: Request) => {
  const data = req.body;
  const deviceData = req.deviceInfo as DeviceInfo;
  const deviceId = DeviceFingerprint.generateDeviceId(deviceData);
  const { refreshToken, hashedToken, expiresAt } = generateRefreshToken();

  if (data.password && data.googleId) {
    throw new Error('Cannot use both password and Google ID');
  }
  if (!data.password && !data.googleId) {
    throw new Error('Invalid login method');
  }
  if (!data.email) {
    throw new Error('Email is not provided for login');
  }

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findFirst({
      where: {
        email: data.email,
        deletedAt: null,
      },
      include: { sessions: { include: { refreshTokens: true } }, assignedRole: true },
    });
  });

  if (!user) {
    throw new Error('User does not exist');
  }

  if (user.status !== UserStatus.ACTIVE) {
    throw new Error('Your account has been deactivated or Suspended');
  }

  const hasAdminRole = user.assignedRole.some(role => role.role === UserRole.ADMIN);

  // Same message as a wrong password, so this page can't be used to find admin emails.
  if (hasAdminRole) {
    throw new Error('Invalid email or password');
  }

  // Enforce device limit (3 devices max)
  const activeSessions = user.sessions.filter(session => session.isActive);
  if (activeSessions.length >= 3) {
    throw new Error('Device limit exceeded');
  }

  if (data.googleId) {
    if (!user.googleId) {
      throw new Error('Invalid login method');
    }
    if (user.googleId !== data.googleId) {
      throw new Error('Google ID mismatch for existing user');
    }

    const result = await executeDbOperation(async prisma => {
      const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

      return await prisma.$transaction(async tx => {
        // Update user last login
        const updatedUser = await tx.user.update({
          where: { id: user.id },
          data: {
            lastLogin: new Date(),
            lastLoginIP: deviceData.ipAddress,
          },
          select: LOGIN_USER_SELECT,
        });

        // Check for existing session on this device
        const existingSession = await tx.userSession.findUnique({
          where: { userId_deviceId: { userId: user.id, deviceId } },
          include: {
            refreshTokens: {
              where: { revoked: false },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        });

        let newRefreshToken;

        if (existingSession) {
          // === ROTATE REFRESH TOKEN ===
          const oldToken = existingSession.refreshTokens[0];
          if (oldToken) {
            newRefreshToken = await tx.refreshToken.create({
              data: {
                token: hashedToken,
                sessionId: existingSession.id,
                expiresAt,
                replacesToken: { connect: { id: oldToken.id } },
              },
            });

            await tx.refreshToken.update({
              where: { id: oldToken.id },
              data: {
                revoked: true,
                revokedAt: new Date(),
                replacedByTokenId: newRefreshToken.id,
              },
            });
          } else {
            // First token for this session
            newRefreshToken = await tx.refreshToken.create({
              data: {
                token: hashedToken,
                sessionId: existingSession.id,
                expiresAt,
              },
            });
          }

          // Update session
          await tx.userSession.update({
            where: { id: existingSession.id },
            data: {
              sessionToken: hashRefreshToken(crypto.randomBytes(64).toString('hex')),
              expiresAt,
              lastActivity: new Date(),
              ipAddress: deviceData.ipAddress,
              userAgent: deviceData.userAgent,
              isActive: true,
            },
          });
        } else {
          // === NEW SESSION ===
          const fingerprint = DeviceFingerprint.generateFromDeviceInfo(deviceData);
          const { location, ...otherDeviceData } = deviceData;
          const newSession = await tx.userSession.create({
            data: {
              deviceId,
              deviceFingerprint: fingerprint,
              userId: user.id,
              sessionToken: hashRefreshToken(crypto.randomBytes(64).toString('hex')),
              // ...deviceData,
              ...otherDeviceData, // Spread everything EXCEPT location
              ...location, // Map location to geoLocation
              expiresAt: sessionExpiresAt,
              refreshTokens: {
                create: {
                  token: hashedToken,
                  expiresAt,
                },
              },
            },
            include: { refreshTokens: true },
          });

          newRefreshToken = newSession.refreshTokens[0];
        }

        return { updatedUser, newRefreshToken };
      });
    }, 'Update Google ID User');

    const { updatedUser } = result;

    return {
      user: buildUserProfile(updatedUser),
      refreshToken,
    };
  }

  if (data.password) {
    if (!data.password || typeof data.password !== 'string' || data.password.trim() === '') {
      throw new Error('Invalid Password');
    }
    if (!user.password) {
      throw new Error('Invalid login method');
    }
    if (!user.isEmailVerified) {
      throw new Error('Please Verify Your Email');
    } else if (user.lockUntil && user.lockUntil > new Date()) {
      throw new Error(`Account locked. Try again after ${user.lockUntil.toLocaleTimeString()}`);
    }

    const isPasswordValid = await verifyHash(data.password as string, user.password);

    if (!isPasswordValid) {
      const updateUserFailedAttempt = await executeDbOperation(async prisma => {
        return await prisma.user.update({
          where: {
            id: user.id,
          },
          data: (() => {
            const shouldResetAttempts =
              !user.failedLoginAt || user.failedLoginAt < new Date(Date.now() - 30 * 60 * 1000);
            const newAttemptCount = shouldResetAttempts ? 1 : user.loginAttempts + 1;

            const updatePayload: any = shouldResetAttempts
              ? {
                  loginAttempts: 1,
                  failedLoginAt: new Date(),
                }
              : {
                  loginAttempts: { increment: 1 },
                };

            if (newAttemptCount >= 5) {
              const lockUntilTime = new Date(Date.now() + 1 * 60 * 60 * 1000);
              updatePayload.lockUntil = lockUntilTime;
            }
            return updatePayload;
          })(),
        });
      }, 'update user');
      throw new Error(
        updateUserFailedAttempt.lockUntil
          ? `Account locked. Try again after ${updateUserFailedAttempt.lockUntil.toLocaleTimeString()}`
          : 'Incorrect password'
      );
    }

    const result = await executeDbOperation(async prisma => {
      const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

      return await prisma.$transaction(async tx => {
        // Update user last login
        const updatedUser = await tx.user.update({
          where: { id: user.id },
          data: {
            loginAttempts: 0,
            lockUntil: null,
            failedLoginAt: null,
            lastLogin: new Date(),
            lastLoginIP: deviceData.ipAddress,
          },
          select: LOGIN_USER_SELECT,
        });

        // Check for existing session on this device
        const existingSession = await tx.userSession.findUnique({
          where: { userId_deviceId: { userId: user.id, deviceId } },
          include: {
            refreshTokens: {
              where: { revoked: false },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        });

        let newRefreshToken;

        if (existingSession) {
          // === ROTATE REFRESH TOKEN ===
          const oldToken = existingSession.refreshTokens[0];
          if (oldToken) {
            newRefreshToken = await tx.refreshToken.create({
              data: {
                token: hashedToken,
                sessionId: existingSession.id,
                expiresAt,
                replacesToken: { connect: { id: oldToken.id } },
              },
            });

            await tx.refreshToken.update({
              where: { id: oldToken.id },
              data: {
                revoked: true,
                revokedAt: new Date(),
                replacedByTokenId: newRefreshToken.id,
              },
            });
          } else {
            // First token for this session
            newRefreshToken = await tx.refreshToken.create({
              data: {
                token: hashedToken,
                sessionId: existingSession.id,
                expiresAt,
              },
            });
          }

          // Update session
          await tx.userSession.update({
            where: { id: existingSession.id },
            data: {
              sessionToken: hashRefreshToken(crypto.randomBytes(64).toString('hex')),
              expiresAt,
              lastActivity: new Date(),
              ipAddress: deviceData.ipAddress,
              userAgent: deviceData.userAgent,
              isActive: true,
            },
          });
        } else {
          // === NEW SESSION ===
          const fingerprint = DeviceFingerprint.generateFromDeviceInfo(deviceData);
          const { location, ...otherDeviceData } = deviceData;
          const newSession = await tx.userSession.create({
            data: {
              deviceId,
              deviceFingerprint: fingerprint,
              userId: user.id,
              sessionToken: hashRefreshToken(crypto.randomBytes(64).toString('hex')),
              // ...deviceData,
              ...otherDeviceData,
              ...location,
              expiresAt: sessionExpiresAt,
              refreshTokens: {
                create: {
                  token: hashedToken,
                  expiresAt,
                },
              },
            },
            include: { refreshTokens: true },
          });

          newRefreshToken = newSession.refreshTokens[0];
        }

        return { updatedUser, newRefreshToken };
      });
    }, 'Update Credentials User');

    const { updatedUser } = result;

    return {
      user: buildUserProfile(updatedUser),
      refreshToken,
    };
  }

  throw new Error('Invalid login payload');
};

// One message for every credential failure, so the admin login can't be used
// to find out which emails exist or belong to an admin.
export const ADMIN_LOGIN_FAILED = 'Invalid email or password';
const ADMIN_MAX_FAILED_ATTEMPTS = 5;
const ADMIN_FAILED_WINDOW_MS = 30 * 60 * 1000;
const ADMIN_LOCK_MS = 60 * 60 * 1000;
const ADMIN_MAX_ACTIVE_SESSIONS = 3;

// Verifying against a throwaway hash when the email is unknown keeps the
// response time the same as for a real account with a wrong password.
let dummyHashPromise: Promise<string> | null = null;
const burnPasswordCheck = async (password: string): Promise<void> => {
  dummyHashPromise ??= hash(crypto.randomBytes(16).toString('hex'));
  await verifyHash(password, await dummyHashPromise).catch(() => false);
};

// Shown on Admin → Security (audit log). A failed write must never block or
// unblock a sign-in, so errors are swallowed.
const recordAdminLoginAudit = async (
  userId: string,
  action: 'ADMIN_LOGIN_SUCCESS' | 'ADMIN_LOGIN_FAILED' | 'ADMIN_LOGIN_LOCKED',
  req: Request
): Promise<void> => {
  const deviceData = req.deviceInfo;
  await executeDbOperation(
    prisma =>
      prisma.auditLog.create({
        data: {
          userId,
          action,
          entityType: 'USER',
          entityId: userId,
          ipAddress: req.trustedClientIp ?? deviceData?.ipAddress ?? null,
          userAgent: (req.trustedClientUserAgent ?? deviceData?.userAgent)?.slice(0, 500) ?? null,
        },
      }),
    'Admin login audit'
  ).catch(() => undefined);
};

const loginAdmin = async (req: Request) => {
  const data = req.body as { email?: unknown; password?: unknown };
  const deviceData = req.deviceInfo as DeviceInfo;
  const deviceId = DeviceFingerprint.generateDeviceId(deviceData);
  const { refreshToken, hashedToken, expiresAt } = generateRefreshToken();

  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  const password = typeof data.password === 'string' ? data.password : '';
  if (!email || !password) {
    throw new UnauthorizedError(ADMIN_LOGIN_FAILED);
  }

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findFirst({
      where: {
        email: { equals: email, mode: 'insensitive' },
        deletedAt: null,
      },
      include: { sessions: { include: { refreshTokens: true } }, assignedRole: true },
    });
  });

  const hasAdminRole = !!user?.assignedRole.some(role => role.role === UserRole.ADMIN);

  // Unknown email, not an admin, or no password set (Google-only account):
  // all look exactly like a wrong password.
  if (!user || !hasAdminRole || !user.password) {
    await burnPasswordCheck(password);
    throw new UnauthorizedError(ADMIN_LOGIN_FAILED);
  }

  // A locked account is reported without checking the password, so guessing
  // can't continue while the lock is on.
  if (user.lockUntil && user.lockUntil > new Date()) {
    throw new AppError('Too many failed attempts. Please try again later.', 429);
  }

  const isPasswordValid = await verifyHash(password, user.password);

  if (!isPasswordValid) {
    const shouldResetAttempts =
      !user.failedLoginAt || user.failedLoginAt < new Date(Date.now() - ADMIN_FAILED_WINDOW_MS);
    const newAttemptCount = shouldResetAttempts ? 1 : user.loginAttempts + 1;
    const locks = newAttemptCount >= ADMIN_MAX_FAILED_ATTEMPTS;

    await executeDbOperation(async prisma => {
      return await prisma.user.update({
        where: { id: user.id },
        data: {
          ...(shouldResetAttempts
            ? { loginAttempts: 1, failedLoginAt: new Date() }
            : { loginAttempts: { increment: 1 } }),
          ...(locks ? { lockUntil: new Date(Date.now() + ADMIN_LOCK_MS) } : {}),
        },
      });
    }, 'update Admin');
    await recordAdminLoginAudit(user.id, locks ? 'ADMIN_LOGIN_LOCKED' : 'ADMIN_LOGIN_FAILED', req);

    if (locks) {
      throw new AppError('Too many failed attempts. Please try again later.', 429);
    }
    throw new UnauthorizedError(ADMIN_LOGIN_FAILED);
  }

  // Only someone who knows the password gets told about the account's state.
  if (user.status !== UserStatus.ACTIVE) {
    throw new ForbiddenError('This account is suspended or deactivated');
  }
  if (!user.isEmailVerified) {
    throw new ForbiddenError('Please verify your email first');
  }

  // Signing in again on a device that already has a session reuses it, so the
  // limit only blocks a genuinely new device.
  const activeSessions = user.sessions.filter(session => session.isActive);
  const isKnownDevice = activeSessions.some(session => session.deviceId === deviceId);
  if (!isKnownDevice && activeSessions.length >= ADMIN_MAX_ACTIVE_SESSIONS) {
    throw new ForbiddenError(
      'Signed in on too many devices. Sign out on another device, or ask another admin to end a session.'
    );
  }

  const result = await executeDbOperation(async prisma => {
    const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    return await prisma.$transaction(async tx => {
      // Update user last login
      const updatedUser = await tx.user.update({
        where: { id: user.id },
        data: {
          loginAttempts: 0,
          lockUntil: null,
          failedLoginAt: null,
          lastLogin: new Date(),
          lastLoginIP: deviceData.ipAddress,
        },
        select: LOGIN_USER_SELECT,
      });

      // Check for existing session on this device
      const existingSession = await tx.userSession.findUnique({
        where: { userId_deviceId: { userId: user.id, deviceId } },
        include: {
          refreshTokens: {
            where: { revoked: false },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      });

      let newRefreshToken;

      if (existingSession) {
        // === ROTATE REFRESH TOKEN ===
        const oldToken = existingSession.refreshTokens[0];
        if (oldToken) {
          newRefreshToken = await tx.refreshToken.create({
            data: {
              token: hashedToken,
              sessionId: existingSession.id,
              expiresAt,
              replacesToken: { connect: { id: oldToken.id } },
            },
          });

          await tx.refreshToken.update({
            where: { id: oldToken.id },
            data: {
              revoked: true,
              revokedAt: new Date(),
              replacedByTokenId: newRefreshToken.id,
            },
          });
        } else {
          // First token for this session
          newRefreshToken = await tx.refreshToken.create({
            data: {
              token: hashedToken,
              sessionId: existingSession.id,
              expiresAt,
            },
          });
        }

        // Update session
        await tx.userSession.update({
          where: { id: existingSession.id },
          data: {
            sessionToken: hashRefreshToken(crypto.randomBytes(64).toString('hex')),
            expiresAt,
            lastActivity: new Date(),
            ipAddress: deviceData.ipAddress,
            userAgent: deviceData.userAgent,
            isActive: true,
          },
        });
      } else {
        // === NEW SESSION ===
        const fingerprint = DeviceFingerprint.generateFromDeviceInfo(deviceData);
        const { location, ...otherDeviceData } = deviceData;
        const newSession = await tx.userSession.create({
          data: {
            deviceId,
            deviceFingerprint: fingerprint,
            userId: user.id,
            sessionToken: hashRefreshToken(crypto.randomBytes(64).toString('hex')),
            // ...deviceData,
            ...otherDeviceData,
            ...location,
            expiresAt: sessionExpiresAt,
            refreshTokens: {
              create: {
                token: hashedToken,
                expiresAt,
              },
            },
          },
          include: { refreshTokens: true },
        });

        newRefreshToken = newSession.refreshTokens[0];
      }

      return { updatedUser, newRefreshToken };
    });
  }, 'Update Credentials Admin');

  await recordAdminLoginAudit(user.id, 'ADMIN_LOGIN_SUCCESS', req);
  const { updatedUser } = result;

  return {
    user: buildUserProfile(updatedUser),
    refreshToken,
  };
};

/** Encrypted phone columns for a student profile, or nulls when no phone was given. */
const optionalPhoneFields = (phoneNumber: unknown) => {
  const phone = typeof phoneNumber === 'string' ? phoneNumber.trim() : '';
  return phone
    ? { encryptedPhone: encryptPhoneNumber(phone), phoneLastFour: phone.slice(-4) }
    : { encryptedPhone: null, phoneLastFour: null };
};

const registerStudent = async (req: Request) => {
  const data = req.body;

  const deviceData = req.deviceInfo as DeviceInfo;
  const { location, ...othersDeviceData } = deviceData;

  const { password, googleId } = data;
  if (!password && !googleId) {
    throw new Error('Password or Google ID must be provided');
  }
  if (password && googleId) {
    throw new Error('Cannot use both password and Google ID');
  }

  const { refreshToken, hashedToken, expiresAt } = generateRefreshToken();

  const existingUser = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        email: data.email,
      },
    });
  }, 'User Exist');

  if (!existingUser) {
    if (password) {
      const hashedPassword = await hash(password as string);
      data.password = hashedPassword;
      const { email, avatarUrl, password: hashPassword, phoneNumber, ...restData } = data;
      Object.assign(restData, optionalPhoneFields(phoneNumber));

      const user = await executeDbOperation(async prisma => {
        return await prisma.user.create({
          data: {
            email,
            password: hashPassword,
            avatarUrl,
            emailVerificationTokenHash: crypto.randomBytes(64).toString('hex'),
            emailVerificationExpires: new Date(Date.now() + 6 * 60 * 60 * 1000),
            assignedRole: {
              create: {
                role: UserRole.STUDENT,
              },
            },
            studentProfile: {
              create: {
                ...restData,
              },
            },
          },
          select: {
            ...LOGIN_USER_SELECT,
            emailVerificationTokenHash: true,
          },
        });
      }, 'create user');

      return {
        user: buildUserProfile(user),
        refreshToken,
      };
    }
    if (googleId) {
      const user = await executeDbOperation(async prisma => {
        // One-tap Google sign-up: phone and gender are usually absent and are
        // collected later (checkout, profile settings) instead of placeholders.
        const { email, avatarUrl, phoneNumber, googleId: google, ...restData } = data;
        Object.assign(restData, optionalPhoneFields(phoneNumber));

        return await prisma.user.create({
          data: {
            email,
            avatarUrl,
            googleId: google,
            isEmailVerified: true,
            status: UserStatus.ACTIVE,
            lastLogin: new Date(),
            lastLoginIP: deviceData.ipAddress,
            sessions: {
              create: {
                deviceId: DeviceFingerprint.generateDeviceId(deviceData),
                deviceFingerprint: DeviceFingerprint.generateFromDeviceInfo(deviceData),
                sessionToken: hashedToken,
                ...othersDeviceData,
                ...location,
                expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
                refreshTokens: {
                  create: {
                    token: hashedToken,
                    expiresAt,
                  },
                },
              },
            },
            assignedRole: {
              create: {
                role: UserRole.STUDENT,
              },
            },
            studentProfile: {
              create: {
                ...restData,
              },
            },
          },
          select: {
            ...LOGIN_USER_SELECT,
            emailVerificationTokenHash: true,
          },
        });
      }, 'create user');

      return {
        user: buildUserProfile(user),
        refreshToken,
      };
    }
  }

  if (existingUser) {
    if (password) {
      if (existingUser.status !== UserStatus.ACTIVE) {
        throw new Error('Your account is Inactive or Suspended');
      }
      if (existingUser.password && existingUser.emailVerificationTokenHash) {
        throw new Error('Email already sent, verify it and try to login');
      }
      if (existingUser.password) {
        throw new Error('User already exists with email');
      }
      const updateUserWithPassword = await executeDbOperation(async prisma => {
        return prisma.user.update({
          where: {
            id: existingUser.id,
          },
          data: {
            password: await hash(password as string),
          },
          select: LOGIN_USER_SELECT,
        });
      }, 'Update Password User');

      return {
        user: buildUserProfile(updateUserWithPassword),
        refreshToken,
      };
    }

    if (googleId) {
      if (existingUser.googleId) {
        throw new Error('User already exists with google');
      }
      const updateUserWithGoogleID = await executeDbOperation(async prisma => {
        return await prisma.user.update({
          where: {
            id: existingUser.id,
          },
          data: {
            googleId: googleId as string,
            emailVerificationTokenHash: null,
            emailVerificationExpires: null,
            isEmailVerified: true,
            status: UserStatus.ACTIVE,
          },
          select: LOGIN_USER_SELECT,
        });
      }, 'Update Google ID User');

      return {
        user: buildUserProfile(updateUserWithGoogleID),
        refreshToken,
      };
    }
  }
};

const registerInstructor = async (req: Request) => {
  const data = req.body;
  if (data.DOB) {
    data.DOB = new Date(data.DOB as string);
  }

  if (!data.email) {
    throw new Error('User Email not found');
  }

  const existingUser = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        email: data.email,
      },
      select: LOGIN_USER_SELECT,
    });
  }, 'User Exist in Instructor Registration');

  if (!existingUser) {
    if (!data.password) {
      throw new Error('Password Required for Instructor Registration');
    }
    const hashedPassword = await hash(data.password as string);
    data.password = hashedPassword;
    const { email, password, profileImage, phoneNumber, skills, socialAccount, ...restData } = data;
    const encryptedPhoneNumber = encryptPhoneNumber(phoneNumber as string);
    restData.encryptedPhone = encryptedPhoneNumber;
    restData.phoneLastFour = phoneNumber.slice(-4);

    const user = await executeDbOperation(async prisma => {
      return await prisma.user.create({
        data: {
          email,
          password,
          avatarUrl: profileImage,
          emailVerificationTokenHash: crypto.randomBytes(64).toString('hex'),
          emailVerificationExpires: new Date(Date.now() + 6 * 60 * 60 * 1000),
          studentProfile: {
            create: {
              displayName: restData.displayName,
              encryptedPhone: restData.encryptedPhone,
              phoneLastFour: restData.phoneLastFour,
              gender: restData.gender,
              bio: restData.bio,
            },
          },
          assignedRole: {
            create: {
              role: UserRole.STUDENT,
            },
          },
          instructorProfile: {
            create: {
              ...restData,
              skills: {
                createMany: {
                  data: skills.map((skillName: string) => ({
                    skill: skillName,
                  })),
                  skipDuplicates: true,
                },
              },
              socialAccount: {
                createMany: {
                  data: socialAccount.map((social: any) => ({ ...social })),
                  skipDuplicates: true,
                },
              },
            },
          },
        },
        select: {
          ...LOGIN_USER_SELECT,
          emailVerificationTokenHash: true,
        },
      });
    }, 'create instructor profile');

    return buildUserProfile(user);
  }

  if (existingUser.status === UserStatus.INACTIVE) {
    throw new Error('Your account has been deactivated or Suspended');
  }

  if (existingUser?.instructorProfile) {
    throw new Error('Profile Already Exists with this email');
  }

  // === If user exist but does not have an instructor profile ===
  const {
    email: _email,
    password: _password,
    profileImage,
    phoneNumber,
    skills,
    socialAccount,
    ...restData
  } = data;
  const encryptedPhoneNumber = encryptPhoneNumber(phoneNumber as string);
  restData.encryptedPhone = encryptedPhoneNumber;
  restData.phoneLastFour = phoneNumber.slice(-4);

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.update({
      where: {
        email: data.email,
      },
      data: {
        avatarUrl: profileImage,
        instructorProfile: {
          create: {
            ...restData,
            skills: {
              createMany: {
                data: skills.map((skillName: string) => ({
                  skill: skillName,
                })),
                skipDuplicates: true,
              },
            },
            socialAccount: {
              createMany: {
                data: socialAccount.map((social: any) => ({ ...social })),
                skipDuplicates: true,
              },
            },
          },
        },
      },
      select: {
        ...LOGIN_USER_SELECT,
      },
    });
  }, 'create instructor profile');

  return buildUserProfile(user);
};

const verifyUser = async (req: Request) => {
  const { id, token } = req.body;

  if (!id || typeof id !== 'string') {
    throw new Error('Invalid User');
  }

  if (!token || typeof token !== 'string') {
    throw new Error('Invalid Token');
  }

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        id,
      },
    });
  });

  if (!user) {
    throw new Error('User Does Not Exist');
  } else {
    if (user.status === UserStatus.INACTIVE || user.status === UserStatus.SUSPENDED) {
      throw new Error('Your account has been deactivated or suspended');
    }
    if (user.emailVerificationTokenHash !== token) {
      throw new Error('Invalid Verification Link');
    } else {
      if (new Date(user.emailVerificationExpires as unknown as number) < new Date()) {
        throw new Error('Link Expired');
      } else {
        const updateUser = await executeDbOperation(async prisma => {
          return await prisma.user.update({
            where: {
              id,
            },
            data: {
              isEmailVerified: true,
              status: UserStatus.ACTIVE,
              emailVerificationTokenHash: null,
              emailVerificationExpires: null,
            },
            select: LOGIN_USER_SELECT,
          });
        }, 'Verify Email');
        return updateUser;
      }
    }
  }
};

const resendVerificationEmail = async (req: Request) => {
  const { email } = req.body;

  if (!email || typeof email !== 'string') {
    throw new Error('Invalid email address');
  }

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });
  });

  if (!user) {
    throw new Error('User not found');
  }

  if (user.status === UserStatus.INACTIVE) {
    throw new Error('Your account has been deactivated or Suspended');
  }

  if (user.isEmailVerified) {
    throw new Error('Email is already verified');
  }

  const verificationToken = crypto.randomBytes(64).toString('hex');
  const verificationExpires = new Date(Date.now() + 12 * 60 * 60 * 1000);

  const updatedUser = await executeDbOperation(async prisma => {
    return await prisma.user.update({
      where: { id: user.id },
      data: {
        emailVerificationTokenHash: verificationToken,
        emailVerificationExpires: verificationExpires,
        status: UserStatus.PENDING_VERIFICATION,
      },
      select: {
        ...LOGIN_USER_SELECT,
        emailVerificationTokenHash: true,
      },
    });
  }, 'Resend Verification Email');

  return buildUserProfile(updatedUser);
};

const forgotPassword = async (req: Request) => {
  const { email } = req.body;

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        email,
      },
    });
  }, 'find User in forgot password');

  if (!user) {
    throw new Error('User Does Not Exist');
  } else {
    if (user.status !== UserStatus.ACTIVE) {
      throw new Error('Your account has been deactivated or Suspended');
    }
    if (!user.password) {
      throw new Error('User not registered');
    } else if (!user.isEmailVerified) {
      throw new Error('Please Verify Your Email first');
    } else {
      const refreshToken = crypto.randomBytes(64).toString('hex');

      const forgotPasswordUser = await executeDbOperation(async prisma => {
        return await prisma.user.update({
          where: {
            id: user.id,
          },
          data: {
            passwordResetTokenHash: refreshToken,
            passwordResetExpires: new Date(Date.now() + 12 * 60 * 60 * 1000),
          },
          select: {
            ...LOGIN_USER_SELECT,
            passwordResetTokenHash: true,
          },
        });
      }, 'Forgot Password');
      return buildUserProfile(forgotPasswordUser);
    }
  }
};

const resetPassword = async (req: Request) => {
  const { confirmPassword } = req.body;
  const { id, token } = req.query;

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        id: id as string,
      },
    });
  }, 'find User in Reset Password');

  if (!user) {
    throw new Error('User Not Found');
  }
  if (user.status !== UserStatus.ACTIVE) {
    throw new Error('Your account has been deactivated or Suspended');
  }
  if (user.passwordResetTokenHash !== token) {
    throw new Error('Invalid Reset Token');
  } else {
    if (new Date(user.passwordResetExpires as unknown as number) < new Date()) {
      throw new Error('Password Reset Link Expired');
    } else {
      const hashedConfirmPassword = await hash(confirmPassword as string);
      const updatedUser = await executeDbOperation(async prisma => {
        return await prisma.user.update({
          where: {
            id: user.id,
          },
          data: {
            password: hashedConfirmPassword,
            passwordChangedAt: new Date(),
            passwordResetTokenHash: null,
            passwordResetExpires: null,
          },
          select: LOGIN_USER_SELECT,
        });
      }, 'updatedUser in Reset Password');
      return updatedUser;
    }
  }
};

const changePassword = async (req: Request) => {
  const { id, token, oldPassword, newPassword } = req.body;

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        id: id as string,
      },
    });
  }, 'find User in Reset Password');

  if (!user) {
    throw new Error('User Not Found');
  }
  if (user.status !== UserStatus.ACTIVE) {
    throw new Error('Your account has been deactivated or Suspended');
  }
  if (user.passwordResetTokenHash !== token) {
    throw new Error('Invalid Reset Token');
  } else {
    if (new Date(user.passwordResetExpires as unknown as number) < new Date()) {
      throw new Error('Password Reset Link Expired');
    } else {
      const isOldPasswordValid = await verifyHash(oldPassword as string, user.password as string);
      if (!isOldPasswordValid) {
        throw new Error('Invalid Old Password');
      } else {
        const hashedNewPassword = await hash(newPassword as string);
        const updatedUser = await executeDbOperation(async prisma => {
          return await prisma.user.update({
            where: {
              id: user.id,
            },
            data: {
              password: hashedNewPassword,
              passwordChangedAt: new Date(),
              passwordResetTokenHash: null,
              passwordResetExpires: null,
            },
            select: LOGIN_USER_SELECT,
          });
        }, 'updatedUser in Reset Password');
        return updatedUser;
      }
    }
  }
};

// === Logout from current device ===
const logoutCurrentDevice = async (req: Request) => {
  const refreshToken = authHeadersValidate(req);
  if (!refreshToken || typeof refreshToken !== 'string') {
    throw new Error('Invalid refresh token');
  }

  const hashedToken = hashRefreshToken(refreshToken);

  const session = await executeDbOperation(async prisma => {
    return await prisma.userSession.findFirst({
      where: { refreshTokens: { some: { token: hashedToken } } },
      include: { refreshTokens: true },
    });
  }, 'Find Session in Logout Current Device');

  if (!session) {
    throw new Error('Session not found or already logged out');
  }

  if (!session.isActive) {
    throw new Error('Already Logged Out');
  }

  const updateRefreshTokenAndSession = await executeDbOperation(async prisma => {
    return await prisma.$transaction([
      prisma.refreshToken.updateMany({
        where: {
          sessionId: session.id,
          id: { in: session.refreshTokens.map(t => t.id) },
          revoked: false,
        },
        data: {
          revoked: true,
          revokedAt: new Date(),
        },
      }),
      prisma.userSession.update({
        where: { id: session.id },
        data: {
          isActive: false,
          isCompromised: false,
          expiresAt: new Date(),
          updatedAt: new Date(),
        },
        select: { id: true, userId: true },
      }),
    ]);
  }, 'Update RefreshToken in Logout current Device');

  const [revokedTokens, updatedSession] = updateRefreshTokenAndSession as unknown as [
    { count: number },
    { count: number; userId: string },
  ];

  if (!revokedTokens || !updatedSession) {
    throw new Error('Logout operation failed.');
  }

  if (revokedTokens.count === 0) {
    throw new Error('No active refresh tokens found to revoke.');
  }

  if (updatedSession.count === 0) {
    throw new Error('No active session found for this device.');
  }

  return {
    user: updatedSession.userId,
  };
};

// === Logout from all devices ===
const logoutAllDevices = async (req: Request) => {
  // === 1️⃣ Extract refresh token from cookie
  const refreshToken = authHeadersValidate(req);
  if (!refreshToken || typeof refreshToken !== 'string') {
    throw new Error('Invalid or missing refresh token.');
  }

  // === 2️⃣ Hash token for lookup
  const hashedToken = hashRefreshToken(refreshToken);

  // === 3️⃣ Find session and associated user
  const session = await executeDbOperation(async prisma => {
    return await prisma.userSession.findFirst({
      where: { refreshTokens: { some: { token: hashedToken, revoked: false } } },
      select: { id: true, userId: true },
    });
  }, 'Find user from refresh token during logout-all-devices');

  if (!session) {
    throw new Error('Active session not found or already logged out.');
  }

  // === 4️⃣ Revoke all refresh tokens + deactivate all user sessions
  const [revokedTokens, updatedSessions] = await executeDbOperation(async prisma => {
    return await prisma.$transaction([
      prisma.refreshToken.updateMany({
        // Only this user's tokens. Without the session filter this revoked
        // every refresh token on the platform and logged out all users.
        where: {
          revoked: false,
          session: { userId: session.userId },
        },
        data: {
          revoked: true,
          revokedAt: new Date(),
        },
      }),
      prisma.userSession.updateMany({
        where: { userId: session.userId, isActive: true },
        data: {
          isActive: false,
          expiresAt: new Date(),
          updatedAt: new Date(),
        },
      }),
    ]);
  }, 'Revoke all refresh tokens and deactivate sessions');

  if (!revokedTokens || !updatedSessions) {
    throw new Error(
      'Unexpected database response. Logout operation failed. Please try again later.'
    );
  }

  return {
    message: 'Successfully logged out of all devices.',
    loggedOutDevices:
      updatedSessions.count > 0 ? `Logged out ${updatedSessions.count} sessions.` : '',
  };
};

// === Refresh access token ===
const refreshAccessToken = async (req: Request) => {
  const { refreshToken, hashedToken, expiresAt } = generateRefreshToken();
  const oldRefreshToken = authHeadersValidate(req);

  if (!oldRefreshToken || typeof oldRefreshToken !== 'string') {
    throw new Error('Refresh token not provided');
  }

  const hashedOldToken = hashRefreshToken(oldRefreshToken);

  // 1️⃣ Find the existing refresh token
  const existingToken = await executeDbOperation(async prisma => {
    return await prisma.refreshToken.findUnique({
      where: { token: hashedOldToken },
      include: { session: true },
    });
  }, 'Find Existing Refresh Token');

  if (!existingToken) {
    throw new Error('Token not found');
  }

  // Check if expired or revoked
  if (existingToken.revoked) {
    await executeDbOperation(async prisma => {
      return await prisma.userSession.update({
        where: { id: existingToken.sessionId as string },
        data: { isActive: false },
      });
    }, 'Deactivate Session on Revoked Token');
    throw new Error('Refresh token is revoked.');
  }

  if (existingToken.expiresAt < new Date()) {
    throw new Error('Refresh token is expired.');
  }

  // Check if session is active and not expired
  if (existingToken.session) {
    if (!existingToken.session.isActive || existingToken.session.expiresAt < new Date()) {
      throw new Error('Session is inactive or expired.');
    }
  }

  // 3️⃣ Transaction to rotate tokens
  const rotateRefreshToken = await executeDbOperation(async prisma => {
    return await prisma.$transaction(async tx => {
      const revokedToken = await tx.refreshToken.update({
        where: { id: existingToken.id },
        data: {
          revoked: true,
          revokedAt: new Date(),
        },
      });

      const newToken = await tx.refreshToken.create({
        data: {
          token: hashedToken,
          sessionId: existingToken.sessionId,
          expiresAt,
          replacesToken: { connect: { id: existingToken.id } },
        },
      });

      await tx.refreshToken.update({
        where: { id: existingToken.id },
        data: { replacedByTokenId: newToken.id },
      });

      const updatedSession = await tx.userSession.update({
        where: { id: existingToken.sessionId as string },
        data: { lastActivity: new Date() },
        include: {
          user: {
            select: LOGIN_USER_SELECT,
          },
        },
      });

      return { revokedToken, newToken, updatedSession };
    });
  }, 'Rotate Tokens');

  if (!rotateRefreshToken) {
    throw new Error('Token rotation failed: no transaction result received.');
  }

  const { revokedToken, newToken, updatedSession } = rotateRefreshToken;

  if (!revokedToken || !newToken || !updatedSession) {
    throw new Error('Token rotation incomplete: missing data from transaction.');
  }

  if (!revokedToken.revoked) {
    throw new Error('Old refresh token was not properly revoked.');
  }

  if (newToken.expiresAt <= new Date()) {
    throw new Error('New refresh token has invalid expiry date.');
  }

  if (updatedSession.isActive === false) {
    throw new Error('Session was inactive during rotation.');
  }

  return {
    user: buildUserProfile(updatedSession.user),
    refreshToken,
  };
};

export const authService = {
  loginUser,
  loginAdmin,
  registerStudent,
  registerInstructor,
  verifyUser,
  resendVerificationEmail,
  forgotPassword,
  resetPassword,
  logoutCurrentDevice,
  logoutAllDevices,
  changePassword,
  refreshAccessToken,
};
