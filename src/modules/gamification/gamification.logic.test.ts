import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeTier,
  dhakaDay,
  dhakaDayStart,
  earnedAchievementCodes,
  periodStart,
  redemptionCost,
  rewardCode,
  streaks,
} from './gamification.logic.js';

void test('dhaka days roll over at midnight Bangladesh time', () => {
  // 17:59 UTC = 23:59 in Dhaka; 18:00 UTC = 00:00 next day in Dhaka.
  const before = dhakaDay(new Date('2026-12-03T17:59:00Z'));
  const after = dhakaDay(new Date('2026-12-03T18:00:00Z'));
  assert.equal(after - before, 1);
  assert.equal(dhakaDayStart(new Date('2026-12-04T03:00:00Z')).toISOString(), '2026-12-03T18:00:00.000Z');
});

void test('streaks count consecutive days and allow today to be pending', () => {
  assert.deepEqual(streaks([], 100), { current: 0, best: 0 });
  assert.deepEqual(streaks([97, 98, 99], 100), { current: 3, best: 3 });
  assert.deepEqual(streaks([97, 98, 99, 100], 100), { current: 4, best: 4 });
  assert.deepEqual(streaks([90, 91, 92, 93, 98], 100), { current: 0, best: 4 });
  assert.deepEqual(streaks([99, 99, 100], 100), { current: 2, best: 2 });
});

void test('achievements follow the stats', () => {
  assert.deepEqual(earnedAchievementCodes({ lessons: 0, courses: 0, reviews: 0, perfectQuiz: false, bestStreak: 0 }), []);
  assert.deepEqual(
    earnedAchievementCodes({ lessons: 3, courses: 1, reviews: 1, perfectQuiz: true, bestStreak: 7 }).sort(),
    ['FIRST_COURSE', 'FIRST_LESSON', 'FIRST_REVIEW', 'PERFECT_QUIZ', 'STREAK_7']
  );
});

void test('instructor tiers need every threshold', () => {
  const gold = { minRating: 4.5, minStudents: 100, minRevenue: 50000, minCompletion: 50 };
  const platinum = { minRating: 4.8, minStudents: 500, minRevenue: 200000, minCompletion: 70 };
  const base = { rating: 4.9, reviewCount: 40, students: 600, revenue: 250000, completionRate: 75 };
  assert.equal(computeTier(base, gold, platinum), 'PLATINUM');
  assert.equal(computeTier({ ...base, completionRate: 60 }, gold, platinum), 'GOLD');
  assert.equal(computeTier({ ...base, rating: null }, gold, platinum), 'NONE');
  assert.equal(computeTier({ ...base, students: 99 }, gold, platinum), 'NONE');
});

void test('leaderboard periods include today', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  assert.equal(periodStart('all', now), null);
  assert.equal(periodStart('week', now)?.toISOString(), '2026-12-03T18:00:00.000Z');
});

void test('redeeming points checks the switch, minimum and balance', () => {
  const rules = { enabled: true, pointsPerTaka: 10, minPoints: 500 };
  assert.deepEqual(redemptionCost(50, 800, rules), { ok: true, cost: 500 });
  assert.equal(redemptionCost(49, 800, rules).ok, false);
  assert.equal(redemptionCost(100, 800, rules).ok, false);
  assert.equal(redemptionCost(50.5, 800, rules).ok, false);
  assert.equal(redemptionCost(50, 800, { ...rules, enabled: false }).ok, false);
});

void test('reward codes use an unambiguous alphabet', () => {
  const code = rewardCode(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 255]));
  assert.match(code, /^PTS-[A-HJ-NP-Z2-9]{8}$/);
});
