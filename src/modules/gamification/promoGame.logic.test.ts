import assert from 'node:assert/strict';
import test from 'node:test';
import { rewardCode } from './gamification.logic.js';
import {
  checkPrizeSetup,
  DEFAULT_PRIZES,
  DEFAULT_QUESTIONS,
  DEFAULT_WHEEL_PRIZES,
  describePrize,
  drawPrize,
  eligiblePrizes,
  grade,
  prizeOdds,
  type PromoPrize,
  PromoRuleError,
  publicQuestions,
} from './promoGame.logic.js';
import { PromoPrizeSchema, PromoQuestionSchema, UpdatePromoGameSchema } from './promoGame.validation.js';

const allRight = Object.fromEntries(DEFAULT_QUESTIONS.map(q => [q.id, q.answer]));

void test('public questions never carry the answer', () => {
  for (const q of publicQuestions(DEFAULT_QUESTIONS)) {assert.equal('answer' in q, false);}
});

void test('grade counts correct answers', () => {
  assert.deepEqual(grade(DEFAULT_QUESTIONS, allRight), { correct: 3, total: 3 });
  assert.deepEqual(grade(DEFAULT_QUESTIONS, { ...allRight, q1: 0 }), { correct: 2, total: 3 });
});

void test('grade refuses missing, extra or out-of-range answers', () => {
  const missing = Object.fromEntries(Object.entries(allRight).filter(([id]) => id !== 'q1'));
  assert.throws(() => grade(DEFAULT_QUESTIONS, missing), (e: unknown) => e instanceof PromoRuleError && e.statusCode === 409);
  assert.throws(() => grade(DEFAULT_QUESTIONS, { ...missing, zz: 1 }), PromoRuleError);
  assert.throws(() => grade(DEFAULT_QUESTIONS, { ...allRight, q1: 7 }), PromoRuleError);
});

void test('better scores unlock more prizes', () => {
  assert.deepEqual(eligiblePrizes(DEFAULT_PRIZES, 0).map(p => p.id), ['course10', 'book15']);
  assert.deepEqual(eligiblePrizes(DEFAULT_PRIZES, 3).map(p => p.id), ['course10', 'book15', 'course20', 'any300']);
});

void test('drawPrize follows the weights', () => {
  // Pool for 0 correct: course10 (50) then book15 (25) -> rolls 0-49 and 50-74.
  assert.equal(drawPrize(DEFAULT_PRIZES, 0, () => 0).id, 'course10');
  assert.equal(drawPrize(DEFAULT_PRIZES, 0, () => 49).id, 'course10');
  assert.equal(drawPrize(DEFAULT_PRIZES, 0, () => 50).id, 'book15');
  assert.equal(drawPrize(DEFAULT_PRIZES, 3, max => max - 1).id, 'any300');
  let asked = 0;
  drawPrize(DEFAULT_PRIZES, 3, max => {
    asked = max;
    return 0;
  });
  assert.equal(asked, 100);
});

void test('drawPrize never picks a zero-weight prize', () => {
  const prizes: PromoPrize[] = DEFAULT_PRIZES.map(p => ({ ...p, weight: p.id === 'book15' ? 1 : 0 }));
  assert.equal(drawPrize(prizes, 3, () => 0).id, "book15");
});

void test('odds add up to 100% for each score', () => {
  for (const correct of [0, 3]) {
    const sum = prizeOdds(DEFAULT_PRIZES, correct).reduce((s, o) => s + o.chance, 0);
    assert.ok(Math.abs(sum - 100) < 0.2, `sum ${sum}`);
  }
});

void test('prize setup must let every player win', () => {
  assert.equal(checkPrizeSetup(DEFAULT_PRIZES, 3), null);
  assert.match(checkPrizeSetup(DEFAULT_PRIZES.filter(p => p.minCorrect > 0), 3) ?? '', /every player/);
  assert.match(checkPrizeSetup(DEFAULT_PRIZES, 2) ?? '', /more correct answers/);
  assert.match(checkPrizeSetup([], 3) ?? '', /at least one/i);
});

void test('describePrize gives short Bangla text', () => {
  assert.equal(describePrize(DEFAULT_PRIZES[0]), 'কোর্সে 10% ছাড় (সর্বোচ্চ ৳500)');
  assert.equal(describePrize(DEFAULT_PRIZES[3]), 'যেকোনো অর্ডারে ৳300 ছাড়, কমপক্ষে ৳1000 কেনাকাটায়');
});

void test('win codes use the WIN prefix', () => {
  assert.match(rewardCode(new Uint8Array(8), 'WIN'), /^WIN-[A-Z2-9]{8}$/);
  assert.match(rewardCode(new Uint8Array(8)), /^PTS-/);
});

void test('wheel prizes are a valid setup with no score', () => {
  assert.equal(checkPrizeSetup(DEFAULT_WHEEL_PRIZES, 0), null);
});

void test('validation accepts the defaults and rejects bad content', () => {
  assert.equal(UpdatePromoGameSchema.safeParse({ questions: DEFAULT_QUESTIONS, prizes: DEFAULT_PRIZES }).success, true);
  assert.equal(PromoQuestionSchema.safeParse({ ...DEFAULT_QUESTIONS[0], answer: 4 }).success, false);
  assert.equal(PromoQuestionSchema.safeParse({ ...DEFAULT_QUESTIONS[0], options: ['A', 'a'], answer: 0 }).success, false);
  assert.equal(PromoPrizeSchema.safeParse({ ...DEFAULT_PRIZES[0], discountValue: 150 }).success, false);
  assert.equal(
    UpdatePromoGameSchema.safeParse({ prizes: [DEFAULT_PRIZES[0], DEFAULT_PRIZES[0]] }).success,
    false
  );
});
