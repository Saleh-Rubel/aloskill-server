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
    throw new PromoRuleError('The quiz has changed since you opened it. Please reload the page and play again.', 409);
  }
  let correct = 0;
  for (const q of questions) {
    const pick = answers[q.id];
    if (!Number.isInteger(pick) || pick < 0 || pick >= q.options.length) {
      throw new PromoRuleError('Please answer every question.', 400);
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
  if (pool.length === 0) {throw new PromoRuleError('No prize is set up for this score. Please try again later.', 409);}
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
  ALL: 'your order',
  COURSES: 'courses',
  BOOKS: 'books',
  PRODUCTS: 'products',
};

/** Buyer-facing text, e.g. "15% off courses (up to ৳500)". */
export function describePrize(p: Omit<PromoPrize, 'id' | 'label' | 'weight' | 'minCorrect'>) {
  const amount = p.discountType === 'PERCENT' ? `${p.discountValue}% off` : `৳${p.discountValue} off`;
  const cap = p.discountType === 'PERCENT' && p.maxDiscount ? ` (up to ৳${p.maxDiscount})` : '';
  const min = p.minOrderAmount ? `, minimum ৳${p.minOrderAmount}` : '';
  return `${amount} ${SCOPE_TEXT[p.scope]}${cap}${min}`;
}

/**
 * Starting content. The admin turns the game on after checking it, so no
 * coupons are given away before someone has looked at the prizes.
 */
export const DEFAULT_QUESTIONS: PromoQuestion[] = [
  {
    id: 'q1',
    prompt: 'Which language gives a web page its styling (colours, fonts, layout)?',
    options: ['HTML', 'CSS', 'SQL', 'Python'],
    answer: 1,
  },
  {
    id: 'q2',
    prompt: 'What is the capital of Bangladesh?',
    options: ['Chattogram', 'Sylhet', 'Dhaka', 'Khulna'],
    answer: 2,
  },
  {
    id: 'q3',
    prompt: 'What does "AI" stand for in technology?',
    options: ['Automatic Internet', 'Artificial Intelligence', 'Advanced Interface', 'Applied Information'],
    answer: 1,
  },
];

export const DEFAULT_PRIZES: PromoPrize[] = [
  { id: 'course10', label: '10% off a course', discountType: 'PERCENT', discountValue: 10, maxDiscount: 500, minOrderAmount: null, scope: 'COURSES', weight: 50, minCorrect: 0 },
  { id: 'book15', label: '15% off books', discountType: 'PERCENT', discountValue: 15, maxDiscount: 300, minOrderAmount: null, scope: 'BOOKS', weight: 25, minCorrect: 0 },
  { id: 'course20', label: '20% off a course', discountType: 'PERCENT', discountValue: 20, maxDiscount: 1000, minOrderAmount: null, scope: 'COURSES', weight: 20, minCorrect: 2 },
  { id: 'any300', label: '৳300 off your first order', discountType: 'FIXED', discountValue: 300, maxDiscount: null, minOrderAmount: 1000, scope: 'ALL', weight: 5, minCorrect: 3 },
];
