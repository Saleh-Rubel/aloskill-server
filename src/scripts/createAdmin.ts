/**
 * Make someone an Aloskill admin. Run it on the server (Coolify → API app →
 * Terminal), never from the website:
 *
 *   node dist/scripts/createAdmin.js someone@example.com            (production image)
 *   npm run admin:create -- someone@example.com                     (local, from source)
 *   node dist/scripts/createAdmin.js someone@example.com --reset-password
 *
 * - If the email already has an account, it gets the ADMIN role and keeps its
 *   current password. Its other roles stay.
 * - If not, a new verified, active account is created with a random password,
 *   printed once here. Sign in, then change it with "Forgot password".
 * - --reset-password: for an existing admin who lost the password (or never
 *   saw it), sets a new random password and prints it once.
 *
 * New admins get full access. Narrow it on Admin → Team if needed.
 */
import crypto from 'crypto';
import { connectDatabase } from '../config/database.js';
import { UserRole, UserStatus } from '../generated/client.js';
import { hash } from '../utils/hashing.js';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 24 random characters, no look-alikes, plus symbols so it passes any policy.
const randomPassword = (): string => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return `${Array.from(crypto.randomBytes(20), byte => alphabet[byte % alphabet.length]).join('')}-#9a`;
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const resetPassword = args.includes('--reset-password');
  const email = (args.find(arg => !arg.startsWith('--')) ?? '').trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    console.error('Usage: node dist/scripts/createAdmin.js <email> [--reset-password]');
    process.exitCode = 1;
    return;
  }

  const prisma = await connectDatabase();
  try {
    const existing = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      include: { assignedRole: true },
    });

    if (existing) {
      if (existing.deletedAt) {
        console.error(`${email} belongs to a deleted account. Restore it first.`);
        process.exitCode = 1;
        return;
      }
      const isAdmin = existing.assignedRole.some(role => role.role === UserRole.ADMIN);
      if (resetPassword) {
        if (!isAdmin) {
          console.error(`${email} is not an admin. Run without --reset-password first to make it one.`);
          process.exitCode = 1;
          return;
        }
        const password = randomPassword();
        await prisma.$transaction([
          prisma.user.update({
            where: { id: existing.id },
            data: {
              password: await hash(password),
              passwordChangedAt: new Date(),
              passwordResetTokenHash: null,
              passwordResetExpires: null,
            },
          }),
          prisma.auditLog.create({
            data: { userId: existing.id, action: 'ADMIN_PASSWORD_RESET_BY_SCRIPT', entityType: 'USER', entityId: existing.id },
          }),
        ]);
        console.log(`New password for ${existing.email} (shown once): ${password}`);
        console.log('Sign in at /alo/auth/admin.');
        if (existing.status !== UserStatus.ACTIVE || !existing.isEmailVerified) {
          console.log(`Note: the account is ${existing.status}${existing.isEmailVerified ? '' : ', email not verified'}; it can't sign in until that's fixed.`);
        }
        return;
      }
      if (isAdmin) {
        console.log(`${email} is already an admin. Nothing changed.`);
        console.log('Lost the password? Add --reset-password to set a new one.');
        return;
      }
      await prisma.$transaction([
        prisma.userRoleAssignment.create({ data: { userId: existing.id, role: UserRole.ADMIN } }),
        prisma.auditLog.create({
          data: {
            userId: existing.id,
            action: 'ADMIN_ROLE_GRANTED_BY_SCRIPT',
            entityType: 'USER',
            entityId: existing.id,
          },
        }),
      ]);
      console.log(`${email} is now an admin. They sign in with their current password.`);
      if (!existing.password) {
        console.log('This account has no password yet (Google sign-up). Use "Forgot password" to set one.');
      }
      if (existing.status !== UserStatus.ACTIVE || !existing.isEmailVerified) {
        console.log(`Note: the account is ${existing.status}${existing.isEmailVerified ? '' : ', email not verified'}; it can't sign in until that's fixed.`);
      }
      return;
    }

    if (resetPassword) {
      console.error(`No account found for ${email}. Run without --reset-password to create the admin.`);
      process.exitCode = 1;
      return;
    }
    const password = randomPassword();

    const user = await prisma.user.create({
      data: {
        email,
        password: await hash(password),
        isEmailVerified: true,
        status: UserStatus.ACTIVE,
        assignedRole: { create: { role: UserRole.ADMIN } },
      },
    });
    await prisma.auditLog.create({
      data: { userId: user.id, action: 'ADMIN_CREATED_BY_SCRIPT', entityType: 'USER', entityId: user.id },
    });

    console.log(`Created admin ${email}`);
    console.log(`Temporary password (shown once): ${password}`);
    console.log('Sign in at /alo/auth/admin, then change it with "Forgot password".');
  } finally {
    await prisma.$disconnect();
  }
};

main().catch((error: unknown) => {
  console.error('Could not create the admin:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
