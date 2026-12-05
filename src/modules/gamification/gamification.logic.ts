/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/**
 * Pure rules for points, streaks, achievements and instructor tiers.
 * No database or env imports, so it can be unit tested directly.
 */

export const POINT_REASONS = [
  'LESSON_COMPLETED',
  'COURSE_COMPLETED',
  'QUIZ_PASSED',
  'REVIEW_POSTED',
  'ADJUSTMENT',
  'REDEEMED',
  'REDEEM_REFUNDED',
] as const;

/** Spending points lowers the balance but not what a student has earned, so ranks ignore it. */
export const SPEND_REASONS = ['REDEEMED', 'REDEEM_REFUNDED'];

/**
 * Checks a points-for-coupon request. `amount` is the coupon value in BDT.
 * Returns the points it costs, or a message saying why it can't be done.
 */
export function redemptionCost(
  amount: number,
  balance: number,
  rules: { enabled: boolean; pointsPerTaka: number; minPoints: number }
): { ok: true; cost: number } | { ok: false; message: string } {
  if (!rules.enabled) {return { ok: false, message: 'Redeeming points is turned off right now.' };}
  if (!Number.isInteger(amount) || amount < 1) {return { ok: false, message: 'Choose a whole taka amount.' };}
  const cost = amount * rules.pointsPerTaka;
  if (cost < rules.minPoints) {
    return { ok: false, message: `You can redeem from ${rules.minPoints} points (৳${Math.ceil(rules.minPoints / rules.pointsPerTaka)}).` };
  }
  if (cost > balance) {return { ok: false, message: `That needs ${cost} points; you have ${balance}.` };}
  return { ok: true, cost };
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I look-alikes

/** A reward coupon code such as PTS-7KQ2M9XA, from the given random bytes. */
export const rewardCode = (bytes: Uint8Array, prefix: 'PTS' | 'WIN' = 'PTS') =>
  `${prefix}-${Array.from(bytes.slice(0, 8), b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')}`;
export type PointReason = (typeof POINT_REASONS)[number];

export type LearnerStats = {
  lessons: number;
  courses: number;
  reviews: number;
  perfectQuiz: boolean;
  bestStreak: number;
};

export const ACHIEVEMENTS = [
  { code: 'FIRST_LESSON', title: 'First step', description: 'Complete your first lesson.', earned: (s: LearnerStats) => s.lessons >= 1 },
  { code: 'FIFTY_LESSONS', title: 'Steady learner', description: 'Complete 50 lessons.', earned: (s: LearnerStats) => s.lessons >= 50 },
  { code: 'FIRST_COURSE', title: 'Course finisher', description: 'Complete a whole course.', earned: (s: LearnerStats) => s.courses >= 1 },
  { code: 'FIVE_COURSES', title: 'Five courses', description: 'Complete five courses.', earned: (s: LearnerStats) => s.courses >= 5 },
  { code: 'PERFECT_QUIZ', title: 'Perfect score', description: 'Score 100% on a quiz.', earned: (s: LearnerStats) => s.perfectQuiz },
  { code: 'STREAK_7', title: 'One-week streak', description: 'Complete lessons on 7 days in a row.', earned: (s: LearnerStats) => s.bestStreak >= 7 },
  { code: 'STREAK_30', title: 'One-month streak', description: 'Complete lessons on 30 days in a row.', earned: (s: LearnerStats) => s.bestStreak >= 30 },
  { code: 'FIRST_REVIEW', title: 'First review', description: 'Review a course or book you took.', earned: (s: LearnerStats) => s.reviews >= 1 },
  { code: 'TEN_REVIEWS', title: 'Helpful reviewer', description: 'Write 10 reviews.', earned: (s: LearnerStats) => s.reviews >= 10 },
] as const;

export const earnedAchievementCodes = (stats: LearnerStats) => ACHIEVEMENTS.filter(a => a.earned(stats)).map(a => a.code);

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000; // Bangladesh has no daylight saving.

/** Day number (days since epoch) in Asia/Dhaka. */
export const dhakaDay = (date: Date) => Math.floor((date.getTime() + DHAKA_OFFSET_MS) / 86_400_000);

/** Start of the Dhaka day `daysAgo` days before `now`, as a UTC Date. */
export const dhakaDayStart = (now: Date, daysAgo = 0) =>
  new Date((dhakaDay(now) - daysAgo) * 86_400_000 - DHAKA_OFFSET_MS);

/**
 * Streaks from the days a learner was active. The current streak counts back
 * from today, or from yesterday when nothing has been done yet today.
 */
export function streaks(activeDays: Iterable<number>, today: number) {
  const days = [...new Set(activeDays)].sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  for (let i = 0; i < days.length; i++) {
    run = i > 0 && days[i] === days[i - 1] + 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  const set = new Set(days);
  let current = 0;
  let day = set.has(today) ? today : today - 1;
  while (set.has(day)) {
    current++;
    day--;
  }
  return { current, best };
}

export type TierThresholds = { minRating: number; minStudents: number; minRevenue: number; minCompletion: number };
export type InstructorMetrics = {
  rating: number | null;
  reviewCount: number;
  students: number;
  revenue: number;
  completionRate: number | null;
};

const meets = (m: InstructorMetrics, t: TierThresholds) =>
  m.rating !== null &&
  m.rating >= t.minRating &&
  m.students >= t.minStudents &&
  m.revenue >= t.minRevenue &&
  (m.completionRate ?? 0) >= t.minCompletion;

/** GOLD or PLATINUM from the rules. PREMIUM is only ever set by an admin. */
export function computeTier(m: InstructorMetrics, gold: TierThresholds, platinum: TierThresholds) {
  if (meets(m, platinum)) {return 'PLATINUM' as const;}
  if (meets(m, gold)) {return 'GOLD' as const;}
  return 'NONE' as const;
}

export const LEADERBOARD_PERIODS = ['week', 'month', 'all'] as const;
export type LeaderboardPeriod = (typeof LEADERBOARD_PERIODS)[number];

/** Start of a leaderboard period: last 7 or 30 Dhaka days including today. */
export const periodStart = (period: LeaderboardPeriod, now: Date) =>
  period === 'all' ? null : dhakaDayStart(now, period === 'week' ? 6 : 29);
