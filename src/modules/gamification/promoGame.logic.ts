/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/**
 * Pure rules for the homepage "Play & win" quiz: grading, the weighted prize
 * draw and the default content. No database or env imports, so it can be unit
 * tested directly.
 */

export type PromoQuestion = { id: string; prompt: string; options: string[]; answer: number };

export type PromoPrize = {
  id: string;
  label: string;
  discountType: 'PERCENT' | 'FIXED';
  /** Percent (1-100) or a fixed BDT amount. */
  discountValue: number;
  /** Upper limit for percent prizes, in BDT. */
  maxDiscount: number | null;
  minOrderAmount: number | null;
  scope: 'ALL' | 'COURSES' | 'BOOKS' | 'PRODUCTS';
  /** Relative chance among the prizes the player qualifies for. 0 = never. */
  weight: number;
  /** Correct answers needed to be in the draw for this prize. */
  minCorrect: number;
};

/** Questions as the public sees them: no answer key. */
export const publicQuestions = (questions: PromoQuestion[]) =>
  questions.map(q => ({ id: q.id, prompt: q.prompt, options: q.options }));

export class PromoRuleError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400
  ) {
    super(message);
    this.name = 'PromoRuleError';
  }
}

/**
 * Counts correct answers. Every current question must be answered, and no
 * unknown question may be sent (the quiz may have changed since the page loaded).
 */
export function grade(questions: PromoQuestion[], answers: Record<string, number>) {
  const ids = Object.keys(answers);
  if (ids.length !== questions.length || questions.some(q => !(q.id in answers))) {
    throw new PromoRuleError('কুইজটি বদলে গেছে। পেজটি রিলোড করে আবার খেলুন।', 409);
  }
  let correct = 0;
  for (const q of questions) {
    const pick = answers[q.id];
    if (!Number.isInteger(pick) || pick < 0 || pick >= q.options.length) {
      throw new PromoRuleError('সব প্রশ্নের উত্তর দিন।', 400);
    }
    if (pick === q.answer) {correct++;}
  }
  return { correct, total: questions.length };
}

/** Prizes a score qualifies for (positive weight and enough correct answers). */
export const eligiblePrizes = (prizes: PromoPrize[], correct: number) =>
  prizes.filter(p => p.weight > 0 && p.minCorrect <= correct);

/**
 * Weighted draw. `randomInt(max)` must return an integer in [0, max); the
 * service passes crypto.randomInt so the result can't be predicted.
 */
export function drawPrize(prizes: PromoPrize[], correct: number, randomInt: (max: number) => number): PromoPrize {
  const pool = eligiblePrizes(prizes, correct);
  if (pool.length === 0) {throw new PromoRuleError('এই স্কোরের জন্য কোনো পুরস্কার সেট করা নেই। পরে আবার চেষ্টা করুন।', 409);}
  const total = pool.reduce((sum, p) => sum + p.weight, 0);
  let roll = randomInt(total);
  for (const p of pool) {
    if (roll < p.weight) {return p;}
    roll -= p.weight;
  }
  return pool[pool.length - 1];
}

/** Each prize's chance for a given score, in percent with one decimal. */
export const prizeOdds = (prizes: PromoPrize[], correct: number) => {
  const pool = eligiblePrizes(prizes, correct);
  const total = pool.reduce((sum, p) => sum + p.weight, 0);
  return prizes.map(p => ({
    id: p.id,
    chance: total && pool.includes(p) ? Math.round((p.weight / total) * 1000) / 10 : 0,
  }));
};

/** The prize setup must give every player something, whatever their score. */
export function checkPrizeSetup(prizes: PromoPrize[], questionCount: number): string | null {
  if (prizes.length === 0) {return 'Add at least one prize.';}
  if (eligiblePrizes(prizes, 0).length === 0) {
    return 'At least one prize needs "correct answers needed" of 0 and a chance above 0, so every player wins something.';
  }
  const unreachable = prizes.find(p => p.minCorrect > questionCount);
  if (unreachable) {return `"${unreachable.label}" needs more correct answers than there are questions.`;}
  return null;
}

const SCOPE_TEXT: Record<PromoPrize['scope'], string> = {
  ALL: 'যেকোনো অর্ডারে',
  COURSES: 'কোর্সে',
  BOOKS: 'বইয়ে',
  PRODUCTS: 'প্রোডাক্টে',
};

/** Buyer-facing Bangla text, e.g. "কোর্সে 15% ছাড় (সর্বোচ্চ ৳500)". */
export function describePrize(p: Omit<PromoPrize, 'id' | 'label' | 'weight' | 'minCorrect'>) {
  const amount = p.discountType === 'PERCENT' ? `${p.discountValue}%` : `৳${p.discountValue}`;
  const cap = p.discountType === 'PERCENT' && p.maxDiscount ? ` (সর্বোচ্চ ৳${p.maxDiscount})` : '';
  const min = p.minOrderAmount ? `, কমপক্ষে ৳${p.minOrderAmount} কেনাকাটায়` : '';
  return `${SCOPE_TEXT[p.scope]} ${amount} ছাড়${cap}${min}`;
}

/**
 * Starting content. The admin turns the game on after checking it, so no
 * coupons are given away before someone has looked at the prizes.
 */
export const DEFAULT_QUESTIONS: PromoQuestion[] = [
  {
    id: 'q1',
    prompt: 'ব্যবসায় লাভ বের করতে কোনটি করতে হয়?',
    options: ['বিক্রি + খরচ', 'বিক্রি − খরচ', 'খরচ − বিক্রি', 'বিক্রি × ২'],
    answer: 1,
  },
  {
    id: 'q2',
    prompt: 'বাংলাদেশের রাজধানীর নাম কী?',
    options: ['চট্টগ্রাম', 'সিলেট', 'ঢাকা', 'খুলনা'],
    answer: 2,
  },
  {
    id: 'q3',
    prompt: 'ওয়েবসাইট সাজাতে (রং, ফন্ট, লেআউট) কোন ভাষা ব্যবহার হয়?',
    options: ['HTML', 'CSS', 'SQL', 'Python'],
    answer: 1,
  },
];

const prize = (
  id: string,
  label: string,
  type: 'PERCENT' | 'FIXED',
  value: number,
  scope: PromoPrize['scope'],
  weight: number,
  minCorrect: number,
  maxDiscount: number | null = null,
  minOrderAmount: number | null = null
): PromoPrize => ({ id, label, discountType: type, discountValue: value, maxDiscount, minOrderAmount, scope, weight, minCorrect });

/** Quiz and story games: minCorrect is correct answers (quiz) or stars (stories, 0-3). */
export const DEFAULT_PRIZES: PromoPrize[] = [
  prize('course10', 'কোর্সে ১০% ছাড়', 'PERCENT', 10, 'COURSES', 50, 0, 500),
  prize('book15', 'বইয়ে ১৫% ছাড়', 'PERCENT', 15, 'BOOKS', 25, 0, 300),
  prize('course20', 'কোর্সে ২০% ছাড়', 'PERCENT', 20, 'COURSES', 20, 2, 1000),
  prize('any300', 'প্রথম অর্ডারে ৳৩০০ ছাড়', 'FIXED', 300, 'ALL', 5, 3, null, 1000),
];

/** Lucky wheel: no score, every segment can come up. */
export const DEFAULT_WHEEL_PRIZES: PromoPrize[] = [
  prize('course10', 'কোর্সে ১০% ছাড়', 'PERCENT', 10, 'COURSES', 30, 0, 500),
  prize('book10', 'বইয়ে ১০% ছাড়', 'PERCENT', 10, 'BOOKS', 25, 0, 300),
  prize('any100', '৳১০০ ছাড়', 'FIXED', 100, 'ALL', 20, 0, null, 500),
  prize('book15', 'বইয়ে ১৫% ছাড়', 'PERCENT', 15, 'BOOKS', 12, 0, 300),
  prize('course20', 'কোর্সে ২০% ছাড়', 'PERCENT', 20, 'COURSES', 10, 0, 1000),
  prize('any300', '৳৩০০ ছাড়', 'FIXED', 300, 'ALL', 3, 0, null, 1000),
];
