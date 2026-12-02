import type { Request } from 'express';
import { z } from 'zod';
import { executeDbOperation, DatabaseQueryError } from '../../config/database.js';
import type { Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { realtimeService } from '../../realtime/realtime.service.js';
import { notificationService } from '../notification/notification.service.js';
import { messagesQuerySchema, sendMessageSchema } from './chat.validation.js';

type DbClient = Prisma.TransactionClient;
type Database = Parameters<Parameters<typeof executeDbOperation>[0]>[0];
const db = <T>(work: (prisma: Database) => Promise<T>, label: string) =>
  executeDbOperation(work, label).catch((error: unknown) => {
    if (error instanceof DatabaseQueryError && error.cause instanceof AppError) throw error.cause;
    throw error;
  });
const displayNameSelect = {
  id: true, email: true, avatarUrl: true, status: true, deletedAt: true,
  studentProfile: { select: { displayName: true } },
  instructorProfile: { select: { displayName: true, status: true, deletedAt: true } },
  assignedRole: { select: { role: true } },
} as const;
type PersonRecord = Prisma.UserGetPayload<{ select: typeof displayNameSelect }>;
const serializeUser = (user: PersonRecord) => ({
  id: user.id, email: user.email, avatarUrl: user.avatarUrl,
  displayName: user.instructorProfile?.displayName ?? user.studentProfile?.displayName ?? user.email,
  roles: user.assignedRole.map(item => item.role),
});
const isInstructor = (user: PersonRecord) => user.assignedRole.some(item => item.role === 'INSTRUCTOR') &&
  user.instructorProfile?.status === 'APPROVED' && !user.instructorProfile.deletedAt;
const currentUser = async (prisma: DbClient, req: Request) => {
  const user = await prisma.user.findFirst({
    where: { ...(req.user.id ? { id: req.user.id } : { email: req.user.email }), deletedAt: null, status: 'ACTIVE' },
    select: displayNameSelect,
  });
  if (!user) throw new AppError('Active user account required.', 403);
  return user;
};
const taughtBy = (userId: string): Prisma.CourseWhereInput => ({
  deletedAt: null,
  OR: [{ createdBy: { userId } }, { courseInstructors: { some: { instructor: { userId } } } }],
});
// Try both directions: an instructor may also be a student in another instructor's course.
const canMessage = async (prisma: DbClient, firstId: string, secondId: string) => {
  if (firstId === secondId) return false;
  const users = await prisma.user.findMany({
    where: { id: { in: [firstId, secondId] }, deletedAt: null, status: 'ACTIVE' }, select: displayNameSelect,
  });
  if (users.length !== 2) return false;
  const pairs = users.flatMap(instructor => {
    const student = users.find(user => user.id !== instructor.id);
    return isInstructor(instructor) && student?.assignedRole.some(item => item.role === 'STUDENT')
      ? [{ userId: student.id, course: taughtBy(instructor.id) }] : [];
  });
  return pairs.length > 0 && Boolean(await prisma.enrollment.findFirst({
    where: { status: { in: ['ACTIVE', 'COMPLETED'] }, deletedAt: null, OR: pairs }, select: { id: true },
  }));
};
const listEligibleContacts = async (req: Request) => db(async prisma => {
  const me = await currentUser(prisma, req);
  const [teaching, learning] = await Promise.all([
    isInstructor(me) ? prisma.enrollment.findMany({
      where: { status: { in: ['ACTIVE', 'COMPLETED'] }, deletedAt: null, course: taughtBy(me.id),
        user: { status: 'ACTIVE', deletedAt: null, assignedRole: { some: { role: 'STUDENT' } } } },
      select: { user: { select: displayNameSelect } },
    }) : Promise.resolve([]),
    me.assignedRole.some(item => item.role === 'STUDENT') ? prisma.enrollment.findMany({
      where: { userId: me.id, status: { in: ['ACTIVE', 'COMPLETED'] }, deletedAt: null, course: { deletedAt: null } },
      select: { course: { select: {
        createdBy: { select: { user: { select: displayNameSelect } } },
        courseInstructors: { select: { instructor: { select: { user: { select: displayNameSelect } } } } },
      } } },
    }) : Promise.resolve([]),
  ]);
  const teachers = learning.flatMap(item => [
    ...(item.course.createdBy?.user ? [item.course.createdBy.user] : []),
    ...item.course.courseInstructors.map(entry => entry.instructor.user),
  ]).filter(isInstructor);
  const contacts = [...teaching.map(item => item.user), ...teachers]
    .filter(user => user.id !== me.id && user.status === 'ACTIVE' && !user.deletedAt);
  return [...new Map(contacts.map(user => [user.id, serializeUser(user)])).values()]
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}, 'List eligible chat contacts');
const createDirectConversation = async (req: Request) => db(async prisma => {
  const me = await currentUser(prisma, req), participantId = String(req.body.participantId);
  if (participantId === me.id) throw new AppError('You cannot message yourself.', 400);
  if (!await canMessage(prisma, me.id, participantId)) throw new AppError('Messaging is available between an instructor and a student enrolled in their course.', 403);
  const directKey = [me.id, participantId].sort().join(':');
  const conversation = await prisma.conversation.upsert({
    where: { directKey },
    create: { directKey, participants: { create: [{ userId: me.id }, { userId: participantId }] } },
    update: {}, select: { id: true },
  });
  // Starting an existing direct chat restores it only for the current user.
  await prisma.conversationParticipant.updateMany({ where: { conversationId: conversation.id, userId: me.id }, data: { isArchived: false } });
  return conversation;
}, 'Create direct conversation');
const listConversations = async (req: Request) => db(async prisma => {
  const me = await currentUser(prisma, req);
  const memberships = await prisma.conversationParticipant.findMany({
    where: { userId: me.id, isArchived: false },
    orderBy: [{ conversation: { lastMessageAt: 'desc' } }, { conversationId: 'asc' }],
    select: { lastReadAt: true, conversation: { select: {
      id: true, lastMessageAt: true,
      participants: { where: { userId: { not: me.id } }, select: { lastReadAt: true, user: { select: displayNameSelect } } },
      messages: { where: { deletedAt: null }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1,
        select: { id: true, content: true, senderId: true, createdAt: true } },
    } } },
  });
  if (!memberships.length) return [];
  const unread = await prisma.message.groupBy({
    by: ['conversationId'], _count: { _all: true },
    where: { senderId: { not: me.id }, deletedAt: null, OR: memberships.map(item => ({
      conversationId: item.conversation.id, ...(item.lastReadAt ? { createdAt: { gt: item.lastReadAt } } : {}),
    })) },
  });
  const counts = new Map(unread.map(item => [item.conversationId, item._count._all]));
  return memberships.map(({ conversation, lastReadAt }) => ({
    id: conversation.id, lastMessageAt: conversation.lastMessageAt, lastReadAt,
    participantLastReadAt: conversation.participants[0]?.lastReadAt ?? null,
    participant: conversation.participants[0]?.user ? serializeUser(conversation.participants[0].user) : null,
    lastMessage: conversation.messages[0] ?? null, unreadCount: counts.get(conversation.id) ?? 0,
  }));
}, 'List conversations');
const assertMembership = async (prisma: DbClient, conversationId: string, userId: string) => {
  const participant = await prisma.conversationParticipant.findUnique({
    where: { conversationId_userId: { conversationId, userId } }, select: { id: true, lastReadAt: true },
  });
  if (!participant) throw new AppError('Conversation not found.', 404);
  return participant;
};
const messageSelect = {
  id: true, clientId: true, conversationId: true, content: true, type: true, senderId: true,
  createdAt: true, editedAt: true, sender: { select: displayNameSelect },
} as const;
const listMessages = async (req: Request) => {
  const { limit, before } = messagesQuerySchema.parse(req.query);
  const parts = before?.split('|') ?? [];
  const [timestamp, cursorId, extra] = parts;
  const date = timestamp ? new Date(timestamp) : null;
  if (date && (Number.isNaN(date.getTime()) || extra !== undefined || (parts.length === 2 && !z.uuid().safeParse(cursorId).success)))
    throw new AppError('Invalid message cursor.', 400);
  return db(async prisma => {
    const me = await currentUser(prisma, req), conversationId = String(req.params.id);
    await assertMembership(prisma, conversationId, me.id);
    const messages = await prisma.message.findMany({
      where: { conversationId, deletedAt: null, ...(date ? {
        OR: [{ createdAt: { lt: date } }, ...(cursorId ? [{ createdAt: date, id: { lt: cursorId } }] : [])],
      } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, select: messageSelect,
    });
    const hasMore = messages.length > limit;
    const page = hasMore ? messages.slice(0, limit) : messages;
    const oldest = page.at(-1);
    return { items: page.reverse().map(message => ({ ...message, sender: serializeUser(message.sender) })),
      nextCursor: hasMore && oldest ? `${oldest.createdAt.toISOString()}|${oldest.id}` : null };
  }, 'List messages');
};
const sendMessage = async (req: Request) => {
  const { content, clientId } = sendMessageSchema.shape.body.parse(req.body);
  const result = await db(async prisma => {
    const me = await currentUser(prisma, req), conversationId = String(req.params.id);
    return prisma.$transaction(async tx => {
      // Serialize sender retries, including the same clientId used in different chats.
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${me.id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM conversations WHERE id = ${conversationId} FOR UPDATE`;
      await assertMembership(tx, conversationId, me.id);
      if (clientId) {
        const existing = await tx.message.findUnique({
          where: { senderId_clientId: { senderId: me.id, clientId } }, select: { ...messageSelect, deletedAt: true },
        });
        if (existing) {
          if (existing.conversationId !== conversationId || existing.content !== content || existing.deletedAt)
            throw new AppError('This message request was already used. Start a new message.', 409);
          const { deletedAt: _deletedAt, ...message } = existing;
          return { message: { ...message, sender: serializeUser(message.sender) }, recipients: [], duplicate: true };
        }
      }
      const others = await tx.conversationParticipant.findMany({
        where: { conversationId, userId: { not: me.id } },
        select: { userId: true, user: { select: { assignedRole: { select: { role: true } } } } },
      });
      if (others.length !== 1 || !await canMessage(tx, me.id, others[0]!.userId))
        throw new AppError('You can send messages only while connected through an active or completed course enrollment.', 403);
      const created = await tx.message.create({ data: { conversationId, senderId: me.id, content, clientId }, select: messageSelect });
      await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: created.createdAt } });
      await tx.conversationParticipant.updateMany({ where: { conversationId }, data: { isArchived: false } });
      return { message: { ...created, sender: serializeUser(created.sender) }, recipients: others, duplicate: false };
    });
  }, 'Send message');
  if (!result.duplicate) {
    realtimeService.emitToUsers([result.message.senderId, ...result.recipients.map(item => item.userId)], 'message:new', result.message);
    // A notification failure must not turn a persisted message into a failed send.
    await Promise.allSettled(result.recipients.map(recipient => notificationService.create({
      userId: recipient.userId, type: 'NEW_MESSAGE', title: `New message from ${result.message.sender.displayName}`,
      message: 'Open your conversation to read the message.', actorId: result.message.senderId,
      entityType: 'CONVERSATION', entityId: result.message.conversationId, metadata: { messageId: result.message.id },
      actionUrl: `${recipient.user.assignedRole.some(item => item.role === 'INSTRUCTOR') ? '/dashboard/instructor/message' : '/dashboard/student/message'}?conversation=${result.message.conversationId}`,
    })));
  }
  return result.message;
};
const markRead = async (req: Request) => db(async prisma => {
  const me = await currentUser(prisma, req), conversationId = String(req.params.id);
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM conversations WHERE id = ${conversationId} FOR UPDATE`;
    const member = await assertMembership(tx, conversationId, me.id);
    const message = await tx.message.findFirst({
      where: { conversationId, ...(req.body?.messageId ? { id: String(req.body.messageId) } : { deletedAt: null }) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { createdAt: true },
    });
    if (req.body?.messageId && !message) throw new AppError('Message not found in this conversation.', 404);
    const readAt = message && (!member.lastReadAt || message.createdAt > member.lastReadAt) ? message.createdAt : member.lastReadAt;
    if (readAt) await tx.conversationParticipant.update({ where: { id: member.id }, data: { lastReadAt: readAt } });
    const members = await tx.conversationParticipant.findMany({ where: { conversationId }, select: { userId: true } });
    return { readAt, members };
  });
  realtimeService.emitToUsers(result.members.map(item => item.userId), 'conversation:read', { conversationId, userId: me.id, readAt: result.readAt });
  return { conversationId, readAt: result.readAt };
}, 'Mark conversation read');
const deleteMessage = async (req: Request) => db(async prisma => {
  const me = await currentUser(prisma, req), conversationId = String(req.params.id), id = String(req.params.messageId);
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM conversations WHERE id = ${conversationId} FOR UPDATE`;
    await assertMembership(tx, conversationId, me.id);
    const message = await tx.message.findFirst({ where: { id, conversationId }, select: { senderId: true, deletedAt: true } });
    if (!message) throw new AppError('Message not found.', 404);
    if (message.senderId !== me.id) throw new AppError('You can delete only your own messages.', 403);
    const deletedAt = message.deletedAt ?? new Date();
    if (!message.deletedAt) {
      await tx.message.update({ where: { id }, data: { deletedAt } });
      const latest = await tx.message.findFirst({ where: { conversationId, deletedAt: null }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { createdAt: true } });
      await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: latest?.createdAt ?? null } });
    }
    const members = await tx.conversationParticipant.findMany({ where: { conversationId }, select: { userId: true } });
    return { payload: { id, conversationId, deletedAt }, members };
  });
  realtimeService.emitToUsers(result.members.map(item => item.userId), 'message:deleted', result.payload);
  return result.payload;
}, 'Delete own message');

const adminSearch = async (req: Request) => db(async prisma => {
  const admin = await currentUser(prisma, req);
  if (!admin.assignedRole.some(item => item.role === 'ADMIN')) throw new Error('Admin access required.');
  const query = String(req.query.q).trim();
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 20);
  const where = { content: { contains: query, mode: 'insensitive' as const }, deletedAt: null };
  const [total, messages] = await Promise.all([
    prisma.message.count({ where }),
    prisma.message.findMany({
      where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit,
      select: {
        id: true, content: true, createdAt: true, conversationId: true,
        sender: { select: displayNameSelect },
        conversation: { select: { participants: { select: { user: { select: displayNameSelect } } } } },
      },
    }),
  ]);
  await prisma.auditLog.create({ data: {
    userId: admin.id, action: 'ADMIN_MESSAGE_SEARCH', entityType: 'MESSAGE', entityId: 'SEARCH',
    changesAfter: { query, resultCount: total, page }, ipAddress: req.ip, userAgent: req.get('user-agent'),
  } });
  return { items: messages.map(message => ({ ...message, sender: serializeUser(message.sender), participants: message.conversation.participants.map(item => serializeUser(item.user)), conversation: undefined })), total, page, pages: Math.ceil(total / limit) };
}, 'Admin search messages');

const adminConversation = async (req: Request) => db(async prisma => {
  const admin = await currentUser(prisma, req);
  if (!admin.assignedRole.some(item => item.role === 'ADMIN')) throw new Error('Admin access required.');
  const conversationId = req.params.id as string;
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { id: true, participants: { select: { user: { select: displayNameSelect } } }, messages: { where: { deletedAt: null }, orderBy: { createdAt: 'asc' }, take: 200, select: { id: true, content: true, senderId: true, createdAt: true, sender: { select: displayNameSelect } } } },
  });
  if (!conversation) throw new Error('Conversation not found.');
  await prisma.auditLog.create({ data: { userId: admin.id, action: 'ADMIN_CONVERSATION_VIEW', entityType: 'CONVERSATION', entityId: conversationId, ipAddress: req.ip, userAgent: req.get('user-agent') } });
  return { ...conversation, participants: conversation.participants.map(item => serializeUser(item.user)), messages: conversation.messages.map(message => ({ ...message, sender: serializeUser(message.sender) })) };
}, 'Admin view conversation');

export const chatService = { listEligibleContacts, createDirectConversation, listConversations, listMessages, sendMessage, markRead, deleteMessage, adminSearch, adminConversation };
