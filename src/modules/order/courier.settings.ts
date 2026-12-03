/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { type Request } from 'express';
import { z } from 'zod';
import { executeDbOperation } from '../../config/database.js';
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { COURIER_ORDER, type CourierCode, type CourierState, isAvailable, pickCourier } from '../../services/couriers/courier.logic.js';
import { COURIERS } from '../../services/couriers/courierRegistry.js';

/** Current switches for every courier, merged with what the code supports. */
export async function courierStates(tx: Prisma.TransactionClient) {
  const rows = await tx.courierSetting.findMany();
  return COURIER_ORDER.map(courier => {
    const row = rows.find(r => r.courier === courier);
    const adapter = COURIERS[courier];
    return {
      courier,
      label: adapter.label,
      integrated: adapter.integrated,
      configured: adapter.configured(),
      isEnabled: row?.isEnabled ?? false,
      isPaused: row?.isPaused ?? false,
      pauseReason: row?.pauseReason ?? null,
      updatedAt: row?.updatedAt ?? null,
    };
  });
}

export async function chooseCourier(tx: Prisma.TransactionClient, preferred?: string | null) {
  const states: CourierState[] = await courierStates(tx);
  return pickCourier(states, (preferred ?? null) as CourierCode | null);
}

/** Buyers: couriers taking parcels right now, for the checkout choice. */
const listAvailable = () =>
  executeDbOperation(
    async prisma =>
      (await courierStates(prisma)).filter(isAvailable).map(s => ({ courier: s.courier, label: s.label })),
    'List available couriers'
  );

/** Throws when a buyer picks a courier that is not taking parcels. */
export async function assertCourierAvailable(tx: Prisma.TransactionClient, courier: string) {
  const state = (await courierStates(tx)).find(s => s.courier === courier);
  if (!state || !isAvailable(state)) {
    throw new AppError(
      `${state?.label ?? 'That courier'} is not taking parcels right now. Choose another courier.`,
      409
    );
  }
}

const requireAdminId = async (tx: Prisma.TransactionClient, email: string | undefined) => {
  const user = email
    ? await tx.user.findUnique({
        where: { email, deletedAt: null, status: 'ACTIVE' },
        select: { id: true, assignedRole: { select: { role: true } } },
      })
    : null;
  if (!user?.assignedRole.some(r => ['ADMIN', 'SUPERADMIN'].includes(String(r.role)))) {
    throw new AppError('Admin access required.', 403);
  }
  return user.id;
};

const adminList = (req: Request) =>
  executeDbOperation(async prisma => {
    await requireAdminId(prisma, req.user?.email);
    const states = await courierStates(prisma);
    const waiting = await prisma.order.count({ where: { courierStatus: 'awaiting_courier' } });
    return { couriers: states.map(s => ({ ...s, available: isAvailable(s) })), ordersWaitingForCourier: waiting };
  }, 'Admin list couriers');

const UpdateSchema = z
  .object({
    isEnabled: z.boolean().optional(),
    isPaused: z.boolean().optional(),
    pauseReason: z.string().trim().max(300).nullable().optional(),
  })
  .strict();

const adminUpdate = (req: Request) => {
  const courier = String(req.params.courier ?? '').toUpperCase();
  if (!(COURIER_ORDER as readonly string[]).includes(courier)) {throw new AppError('Unknown courier.', 404);}
  const input = UpdateSchema.parse(req.body ?? {});
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        const adminId = await requireAdminId(tx, req.user?.email);
        const code = courier as CourierCode;
        const adapter = COURIERS[code];
        if (input.isEnabled && !adapter.integrated) {
          throw new AppError(`${adapter.label} is not connected to Aloskill yet, so it cannot be turned on.`, 409);
        }
        if (input.isEnabled && !adapter.configured()) {
          throw new AppError(`${adapter.label} API credentials are missing on the server.`, 409);
        }
        const before = await tx.courierSetting.findUnique({ where: { courier: code } });
        const data = {
          ...(input.isEnabled !== undefined ? { isEnabled: input.isEnabled } : {}),
          ...(input.isPaused !== undefined
            ? { isPaused: input.isPaused, pauseReason: input.isPaused ? (input.pauseReason ?? null) : null }
            : {}),
          updatedById: adminId,
        };
        const saved = await tx.courierSetting.upsert({
          where: { courier: code },
          create: { courier: code, ...data },
          update: data,
        });
        await tx.auditLog.create({
          data: {
            userId: adminId,
            action: 'COURIER_SETTINGS_UPDATED',
            entityType: 'COURIER',
            entityId: code,
            changesBefore: before ? { isEnabled: before.isEnabled, isPaused: before.isPaused, pauseReason: before.pauseReason } : undefined,
            changesAfter: { isEnabled: saved.isEnabled, isPaused: saved.isPaused, pauseReason: saved.pauseReason },
          },
        });
        const state = (await courierStates(tx)).find(s => s.courier === code)!;
        return { ...state, available: isAvailable(state) };
      }),
    'Admin update courier'
  );
};

export const courierSettingsService = { listAvailable, adminList, adminUpdate };
