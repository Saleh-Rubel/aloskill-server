/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Homepage reward games that give a first-time visitor a personal discount
 * coupon: "quiz" (Play & win, a short quiz) and "founder" (Founder Mode, a
 * 5-decision startup simulation, see founder.logic.ts). Each game has its
 * own settings row, prizes and rounds. A lead-generation funnel, so:
 *
 * - Anyone can read the questions; claiming a prize needs a signed-in,
 *   email-verified account (sign-in already requires a verified email, and we
 *   check again here).
 * - One play per account per game and round. Scoring and the prize draw happen here,
 *   never in the browser, and a per-user advisory lock stops double claims.
 * - The prize is a normal reward coupon (coupons.ownerUserId): only the winner
 *   can use it, once, until it expires (validHours, for urgency). With
 *   firstPurchaseOnly it also works only on a first purchase, and buyers who
 *   already bought are told the game is for new customers.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { type Prisma } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { hasEarlierPurchase } from '../coupon/coupon.service.js';
import { currentUser } from '../learning/learning.access.js';
import { MAX_STARS, playStory, publicStory, STORIES, STORY_KINDS, type StoryKind } from './story.logic.js';
import { rewardCode } from './gamification.logic.js';
import {
  checkPrizeSetup,
  DEFAULT_PRIZES,
  DEFAULT_QUESTIONS,
  DEFAULT_WHEEL_PRIZES,
  describePrize,
  drawPrize,
  grade,
  type PromoPrize,
  type PromoQuestion,
  PromoRuleError,
  prizeOdds,
  publicQuestions,
} from './promoGame.logic.js';
import {
  GameKindSchema,
  PlaySchema,
  StoryPlaySchema,
  PromoPrizeSchema,
  PromoQuestionSchema,
  UpdatePromoGameSchema,
} from './promoGame.validation.js';

type Db = Prisma.TransactionClient;
type Actor = { user?: { id?: string; email?: string } };

const COUNTED = { notIn: ['FAILED', 'CANCELLED'] } as Prisma.EnumOrderStatusFilter;

export const GAME_KINDS = ['quiz', ...STORY_KINDS, 'wheel'] as const;
export type GameKind = (typeof GAME_KINDS)[number];
const ROW_ID = (kind: GameKind) => (kind === 'quiz' ? 'default' : kind);
const isStory = (kind: GameKind): kind is StoryKind => (STORY_KINDS as readonly string[]).includes(kind);

/** Starting settings for each game. Every game starts switched off. */
const DEFAULTS: Record<GameKind, { title: string; subtitle: string; prizes: PromoPrize[] }> = {
  quiz: {
    title: 'কুইজ খেলুন, ডিসকাউন্ট জিতুন',
    subtitle: '৩টি সহজ প্রশ্নের উত্তর দিন আর আপনার প্রথম কোর্স বা বইয়ে ছাড় পান।',
    prizes: DEFAULT_PRIZES,
  },
  founder: {
    title: '৬০ সেকেন্ডে নিজের স্টার্টআপ চালান',
    subtitle: '৫টি বড় সিদ্ধান্ত নিন, কোম্পানি বড় করুন, নিজের ফাউন্ডার টাইপ জানুন আর ডিসকাউন্ট জিতুন।',
    prizes: DEFAULT_PRIZES,
  },
  dokan: {
    title: 'আমার দোকান: ঈদ সেল চালান',
    subtitle: 'ঈদের আগের ৫ দিন আপনার ফেসবুক পেজের দোকান চালান। ভালো সিদ্ধান্ত নিন, লাভ বাড়ান, পুরস্কার জিতুন।',
    prizes: DEFAULT_PRIZES,
  },
  mela: {
    title: 'বৈশাখী মেলায় চা-ফুচকার স্টল চালান',
    subtitle: 'সকাল থেকে সন্ধ্যা পর্যন্ত স্টল চালান, বুদ্ধি করে বিক্রি করুন আর ডিসকাউন্ট জিতুন।',
    prizes: DEFAULT_PRIZES,
  },
  wheel: {
    title: 'ভাগ্যের চাকা ঘোরান',
    subtitle: 'মাত্র একবার ট্যাপ করুন। প্রতিটি ঘোরানোতেই নিশ্চিত ডিসকাউন্ট।',
    prizes: DEFAULT_WHEEL_PRIZES,
  },
};

async function readGame(db: Db, kind: GameKind) {
  const d = DEFAULTS[kind];
  // Insert-if-missing instead of upsert: parallel first reads on a fresh
  // database would otherwise race into a unique constraint error (P2002).
  await db.promoGame.createMany({
    data: [{
      id: ROW_ID(kind),
      title: d.title,
      subtitle: d.subtitle,
      questions: (kind === 'quiz' ? DEFAULT_QUESTIONS : []) as unknown as Prisma.InputJsonValue,
      prizes: d.prizes as unknown as Prisma.InputJsonValue,
    }],
    skipDuplicates: true,
  });
  return db.promoGame.findUniqueOrThrow({ where: { id: ROW_ID(kind) } });
}

/** Highest score: quiz = number of questions, stories = stars, wheel = none. */
const maxScore = (kind: GameKind, questions: PromoQuestion[]) =>
  kind === 'quiz' ? questions.length : kind === 'wheel' ? 0 : MAX_STARS;

type GameRow = { isEnabled: boolean; startsAt: Date | null; endsAt: Date | null };

const inSchedule = (game: GameRow, now: Date) =>
  (!game.startsAt || game.startsAt <= now) && (!game.endsAt || game.endsAt > now);

const isLive = (kind: GameKind, game: GameRow, questions: PromoQuestion[], prizes: PromoPrize[], now = new Date()) =>
  game.isEnabled &&
  inSchedule(game, now) &&
  (kind !== 'quiz' || questions.length > 0) &&
  checkPrizeSetup(prizes, maxScore(kind, questions)) === null;

/** Stored JSON is re-validated on read, so a bad row can never reach players. */
const parseContent = (row: { questions: Prisma.JsonValue; prizes: Prisma.JsonValue }) => {
  const questions = PromoQuestionSchema.array().safeParse(row.questions);
  const prizes = PromoPrizeSchema.array().safeParse(row.prizes);
  return {
    questions: (questions.success ? questions.data : []) as PromoQuestion[],
    prizes: (prizes.success ? prizes.data : []) as PromoPrize[],
  };
};

const prizeView = (p: PromoPrize) => ({ id: p.id, label: p.label, description: describePrize(p), minCorrect: p.minCorrect });

const gameContent = (kind: GameKind, questions: PromoQuestion[]) =>
  kind === 'quiz' ? { questions: publicQuestions(questions) } : isStory(kind) ? { story: publicStory(kind) } : {};

const asAppError = (error: unknown): never => {
  if (error instanceof PromoRuleError) {throw new AppError(error.message, error.statusCode);}
  throw error;
};

const publicView = (kind: GameKind, game: Awaited<ReturnType<typeof readGame>>, questions: PromoQuestion[], prizes: PromoPrize[]) => ({
  enabled: true as const,
  game: kind,
  round: game.round,
  title: game.title,
  subtitle: game.subtitle,
  validHours: game.validHours,
  firstPurchaseOnly: game.firstPurchaseOnly,
  endsAt: game.endsAt,
  ...gameContent(kind, questions),
  prizes: prizes.filter(p => p.weight > 0).map(prizeView),
});

/** Public: one game, if it is live. No answers, no odds weights. */
async function publicGame(kind: GameKind) {
  return executeDbOperation(async prisma => {
    const game = await readGame(prisma, kind);
    const { questions, prizes } = parseContent(game);
    if (!isLive(kind, game, questions, prizes)) {return { enabled: false as const };}
    return publicView(kind, game, questions, prizes);
  });
}

/** Public: the game the homepage shows now, the live one with the highest priority. */
async function activeGame() {
  return executeDbOperation(async prisma => {
    const rows = await prisma.promoGame.findMany({ where: { id: { in: GAME_KINDS.map(ROW_ID) }, isEnabled: true } });
    const now = new Date();
    const live = rows
      .map(row => ({ row, kind: GAME_KINDS.find(k => ROW_ID(k) === row.id) as GameKind, ...parseContent(row) }))
      .filter(g => isLive(g.kind, g.row, g.questions, g.prizes, now))
      .sort((a, b) => b.row.priority - a.row.priority || GAME_KINDS.indexOf(a.kind) - GAME_KINDS.indexOf(b.kind));
    const top = live[0];
    return top ? publicView(top.kind, top.row, top.questions, top.prizes) : { enabled: false as const };
  });
}

const playView = (
  row: {
    correct: number;
    total: number;
    prizeId: string;
    prizeLabel: string;
    createdAt: Date;
    summary: Prisma.JsonValue;
    coupon: {
      code: string;
      discountType: 'PERCENT' | 'FIXED';
      discountValue: Prisma.Decimal;
      maxDiscount: Prisma.Decimal | null;
      minOrderAmount: Prisma.Decimal | null;
      scope: 'ALL' | 'COURSES' | 'BOOKS' | 'PRODUCTS';
      endsAt: Date | null;
      deletedAt: Date | null;
      firstPurchaseOnly: boolean;
      redemptions: { orderId: string }[];
    } | null;
  },
  now = new Date()
) => {
  const c = row.coupon;
  return {
    correct: row.correct,
    total: row.total,
    prizeId: row.prizeId,
    prize: row.prizeLabel,
    playedAt: row.createdAt,
    summary: row.summary,
    coupon: c && {
      code: c.code,
      description: describePrize({
        discountType: c.discountType,
        discountValue: Number(c.discountValue),
        maxDiscount: c.maxDiscount === null ? null : Number(c.maxDiscount),
        minOrderAmount: c.minOrderAmount === null ? null : Number(c.minOrderAmount),
        scope: c.scope,
      }),
      scope: c.scope,
      endsAt: c.endsAt,
      firstPurchaseOnly: c.firstPurchaseOnly,
      status: c.deletedAt
        ? ('cancelled' as const)
        : c.redemptions.length
          ? ('used' as const)
          : c.endsAt && c.endsAt <= now
            ? ('expired' as const)
            : ('active' as const),
    },
  };
};

const playSelect = {
  correct: true,
  total: true,
  prizeId: true,
  prizeLabel: true,
  createdAt: true,
  summary: true,
  coupon: {
    select: {
      code: true,
      discountType: true,
      discountValue: true,
      maxDiscount: true,
      minOrderAmount: true,
      scope: true,
      endsAt: true,
      deletedAt: true,
      firstPurchaseOnly: true,
      redemptions: { where: { order: { status: COUNTED } }, select: { orderId: true } },
    },
  },
} satisfies Prisma.PromoGamePlaySelect;

/** Can this account play, and what did it win this round? */
async function myPlay(kind: GameKind, req: Request) {
  return executeDbOperation(async prisma => {
    const user = await currentUser(prisma, req as Actor);
    const game = await readGame(prisma, kind);
    const done = await prisma.promoGamePlay.findUnique({
      where: { userId_game_round: { userId: user.id, game: kind, round: game.round } },
      select: playSelect,
    });
    if (done) {return { canPlay: false, reason: 'played' as const, result: playView(done) };}
    if (game.firstPurchaseOnly && (await hasEarlierPurchase(prisma, user.id))) {
      return { canPlay: false, reason: 'not_first_purchase' as const, result: null };
    }
    return { canPlay: true, reason: null, result: null };
  });
}

/** One student's plays run one at a time, so a prize can't be claimed twice. */
const lockUser = (tx: Db, userId: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`promo-game:${userId}`}, 0))::text`;

/** Scores a submission. Throws PromoRuleError for an incomplete or stale one. */
function score(kind: GameKind, questions: PromoQuestion[], body: unknown) {
  if (kind === 'quiz') {
    const { answers } = PlaySchema.parse(body ?? {});
    return { ...grade(questions, answers), summary: null };
  }
  if (kind === 'wheel') {return { correct: 0, total: 0, summary: null };}
  const { choices } = StoryPlaySchema.parse(body ?? {});
  const run = playStory(kind, choices);
  return {
    correct: run.stars,
    total: MAX_STARS,
    summary: { meters: run.meters, score: run.score, type: run.type, title: run.title, blurb: run.blurb },
  };
}

async function play(kind: GameKind, req: Request) {
  // Shape check before opening a transaction; the full check runs below.
  if (kind !== 'wheel') {(kind === 'quiz' ? PlaySchema : StoryPlaySchema).parse(req.body ?? {});}
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const actor = await currentUser(tx, req as Actor);
      await lockUser(tx, actor.id);
      const user = await tx.user.findUnique({ where: { id: actor.id }, select: { isEmailVerified: true } });
      if (!user?.isEmailVerified) {throw new AppError('পুরস্কার পেতে আগে আপনার ইমেইল ভেরিফাই করুন।', 403);}

      const game = await readGame(tx, kind);
      const { questions, prizes } = parseContent(game);
      if (!isLive(kind, game, questions, prizes)) {
        throw new AppError('এই খেলাটি এখন চালু নেই।', 409);
      }

      // A second submit (double click, retry after a timeout) returns the first result.
      const existing = await tx.promoGamePlay.findUnique({
        where: { userId_game_round: { userId: actor.id, game: kind, round: game.round } },
        select: playSelect,
      });
      if (existing) {return { alreadyPlayed: true, ...playView(existing) };}

      if (game.firstPurchaseOnly && (await hasEarlierPurchase(tx, actor.id))) {
        throw new AppError('এই খেলাটি শুধু নতুন ক্রেতাদের জন্য। Aloskill-এর সাথে থাকার জন্য ধন্যবাদ!', 403);
      }

      let result: ReturnType<typeof score>;
      let prize: PromoPrize;
      try {
        result = score(kind, questions, req.body);
        prize = drawPrize(prizes, result.correct, max => randomInt(max));
      } catch (error) {
        return asAppError(error);
      }

      let code = rewardCode(randomBytes(8), 'WIN');
      for (let i = 0; i < 5 && (await tx.coupon.findUnique({ where: { code }, select: { id: true } })); i++) {
        code = rewardCode(randomBytes(8), 'WIN');
      }
      const coupon = await tx.coupon.create({
        data: {
          code,
          description: `Homepage ${kind} prize: ${prize.label}`,
          discountType: prize.discountType,
          discountValue: prize.discountValue,
          maxDiscount: prize.discountType === 'PERCENT' ? prize.maxDiscount : null,
          minOrderAmount: prize.minOrderAmount,
          scope: prize.scope,
          endsAt: new Date(Date.now() + game.validHours * 3_600_000),
          usageLimit: 1,
          perUserLimit: 1,
          firstPurchaseOnly: game.firstPurchaseOnly,
          ownerUserId: actor.id,
          createdById: actor.id,
        },
      });
      const created = await tx.promoGamePlay.create({
        data: {
          userId: actor.id,
          game: kind,
          round: game.round,
          correct: result.correct,
          total: result.total,
          summary: (result.summary ?? undefined) as Prisma.InputJsonValue | undefined,
          prizeId: prize.id,
          prizeLabel: prize.label,
          couponId: coupon.id,
        },
        select: playSelect,
      });
      return { alreadyPlayed: false, ...playView(created) };
    })
  );
}

// ── Admin ────────────────────────────────────────────────────────────────

async function adminActor(db: Db, req: Request) {
  const user = await currentUser(db, req as Actor);
  if (!user.assignedRole.some(r => r.role === 'ADMIN')) {throw new AppError('Admin access required.', 403);}
  return user;
}

const adminView = (kind: GameKind, game: Awaited<ReturnType<typeof readGame>>) => {
  const { questions, prizes } = parseContent(game);
  const top = maxScore(kind, questions);
  return {
    game: kind,
    /** Prizes' minCorrect is measured in correct answers (quiz) or stars (stories), up to this. */
    maxScore: top,
    isEnabled: game.isEnabled,
    startsAt: game.startsAt,
    endsAt: game.endsAt,
    priority: game.priority,
    live: isLive(kind, game, questions, prizes),
    title: game.title,
    subtitle: game.subtitle,
    round: game.round,
    validHours: game.validHours,
    firstPurchaseOnly: game.firstPurchaseOnly,
    questions,
    prizes,
    /** Chance of each prize for a player with no correct answers and with all correct. */
    odds: { lowest: prizeOdds(prizes, 0), highest: prizeOdds(prizes, top) },
    setupProblem: checkPrizeSetup(prizes, top),
    story: isStory(kind) ? { types: STORIES[kind].types, stars: STORIES[kind].stars } : undefined,
    updatedAt: game.updatedAt,
  };
};

/** Settings plus funnel numbers: plays, coupons used, discount given, per prize. */
async function adminGame(kind: GameKind) {
  return executeDbOperation(async prisma => {
    const game = await readGame(prisma, kind);
    const [plays, playsThisRound, byPrize, used] = await Promise.all([
      prisma.promoGamePlay.count({ where: { game: kind } }),
      prisma.promoGamePlay.count({ where: { game: kind, round: game.round } }),
      prisma.promoGamePlay.groupBy({
        by: ['prizeId', 'prizeLabel'],
        where: { game: kind, round: game.round },
        _count: { _all: true },
      }),
      prisma.couponRedemption.findMany({
        where: { coupon: { promoPlay: { is: { game: kind } } }, order: { status: COUNTED } },
        select: { discountAmount: true, coupon: { select: { promoPlay: { select: { round: true, prizeId: true } } } } },
      }),
    ]);
    const usedThisRound = used.filter(u => u.coupon.promoPlay?.round === game.round);
    return {
      ...adminView(kind, game),
      stats: {
        plays,
        playsThisRound,
        couponsUsed: used.length,
        couponsUsedThisRound: usedThisRound.length,
        discountGiven: used.reduce((sum, u) => sum + Number(u.discountAmount), 0),
        byPrize: byPrize.map(p => ({
          prizeId: p.prizeId,
          label: p.prizeLabel,
          won: p._count._all,
          used: usedThisRound.filter(u => u.coupon.promoPlay?.prizeId === p.prizeId).length,
        })),
      },
    };
  });
}

async function adminUpdateGame(kind: GameKind, req: Request) {
  const body = UpdatePromoGameSchema.parse(req.body ?? {});
  if (kind !== 'quiz' && body.questions) {
    throw new AppError('Only the quiz has editable questions; the other games have built-in content.', 400);
  }
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const admin = await adminActor(tx, req);
      const current = await readGame(tx, kind);
      const content = parseContent(current);
      const questions = body.questions ?? content.questions;
      const prizes: PromoPrize[] = body.prizes ?? content.prizes;
      const isEnabled = body.isEnabled ?? current.isEnabled;
      const startsAt = body.startsAt === undefined ? current.startsAt : body.startsAt;
      const endsAt = body.endsAt === undefined ? current.endsAt : body.endsAt;
      if (startsAt && endsAt && endsAt <= startsAt) {throw new AppError('The end date must be after the start date.', 400);}
      const problem = checkPrizeSetup(prizes, maxScore(kind, questions));
      if (problem && isEnabled) {throw new AppError(problem, 400);}

      const row = await tx.promoGame.update({
        where: { id: ROW_ID(kind) },
        data: {
          isEnabled,
          title: body.title,
          subtitle: body.subtitle,
          validHours: body.validHours,
          firstPurchaseOnly: body.firstPurchaseOnly,
          startsAt: body.startsAt,
          endsAt: body.endsAt,
          priority: body.priority,
          questions: body.questions as unknown as Prisma.InputJsonValue | undefined,
          prizes: body.prizes as unknown as Prisma.InputJsonValue | undefined,
          updatedById: admin.id,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'PROMO_GAME_UPDATED',
          entityType: 'PROMO_GAME',
          entityId: ROW_ID(kind),
          changesBefore: adminView(kind, current) as unknown as Prisma.InputJsonValue,
          changesAfter: adminView(kind, row) as unknown as Prisma.InputJsonValue,
        },
      });
      return adminView(kind, row);
    })
  );
}

/** Lets everyone play again. Coupons already won stay valid until they expire. */
async function adminNewRound(kind: GameKind, req: Request) {
  return executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const admin = await adminActor(tx, req);
      const current = await readGame(tx, kind);
      const row = await tx.promoGame.update({
        where: { id: ROW_ID(kind) },
        data: { round: { increment: 1 }, updatedById: admin.id },
      });
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'PROMO_GAME_NEW_ROUND',
          entityType: 'PROMO_GAME',
          entityId: ROW_ID(kind),
          changesBefore: { round: current.round },
          changesAfter: { round: row.round },
        },
      });
      return adminView(kind, row);
    })
  );
}

/** Admin: every game with its schedule and headline numbers, for the games list. */
async function adminGames() {
  return executeDbOperation(async prisma => {
    const games = [];
    for (const kind of GAME_KINDS) {games.push({ kind, row: await readGame(prisma, kind) });}
    const plays = await prisma.promoGamePlay.groupBy({ by: ['game'], _count: { _all: true } });
    const used = await prisma.couponRedemption.findMany({
      where: { coupon: { promoPlay: { isNot: null } }, order: { status: COUNTED } },
      select: { coupon: { select: { promoPlay: { select: { game: true } } } } },
    });
    const now = new Date();
    const view = games.map(({ kind, row }) => {
      const { questions, prizes } = parseContent(row);
      return {
        game: kind,
        title: row.title,
        isEnabled: row.isEnabled,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        priority: row.priority,
        round: row.round,
        live: isLive(kind, row, questions, prizes, now),
        setupProblem: checkPrizeSetup(prizes, maxScore(kind, questions)),
        plays: plays.find(p => p.game === kind)?._count._all ?? 0,
        couponsUsed: used.filter(u => u.coupon.promoPlay?.game === kind).length,
      };
    });
    const showing = [...view]
      .filter(v => v.live)
      .sort((a, b) => b.priority - a.priority || GAME_KINDS.indexOf(a.game) - GAME_KINDS.indexOf(b.game))[0];
    return { games: view, onHomepage: showing?.game ?? null };
  });
}

/** Parses a :game route parameter. */
export const parseGameKind = (raw: unknown): GameKind => GameKindSchema.parse(raw);

/** Request handlers for one game, for the router. */
export const promoGameShared = { activeGame, adminGames };

export const promoGameHandlers = (kind: GameKind) => ({
  publicGame: () => publicGame(kind),
  myPlay: (req: Request) => myPlay(kind, req),
  play: (req: Request) => play(kind, req),
  adminGame: () => adminGame(kind),
  adminUpdateGame: (req: Request) => adminUpdateGame(kind, req),
  adminNewRound: (req: Request) => adminNewRound(kind, req),
});
