/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/**
 * Story games for the homepage: the player makes 5 decisions and each choice
 * moves three meters: money (৳), people (customers/orders) and mood (team
 * morale, customer happiness or reputation, 0-100). The end score earns
 * 0-3 stars, which work like correct answers in the quiz (prizes need a
 * minimum number of stars). The most-picked style names a player type.
 *
 * Three stories share this engine: Founder Mode (a startup), Amar Dokan (a
 * Facebook page shop before Eid) and the Boishakhi mela stall. Text is
 * simple Bangla for a Bangladeshi audience. The browser shows the meters
 * live, but the server replays the choices and decides the score.
 * No database or env imports, so it can be unit tested directly.
 */
import { PromoRuleError } from './promoGame.logic.js';

export const STORY_KINDS = ['founder', 'dokan', 'mela'] as const;
export type StoryKind = (typeof STORY_KINDS)[number];

/** careful = guards money, bold = chases growth, caring = looks after people. */
export type Style = 'careful' | 'bold' | 'caring';
export type Meters = { money: number; people: number; mood: number };
export type Choice = { id: string; label: string; style: Style; effects: Meters };
export type Scenario = { id: string; title: string; story: string; choices: Choice[] };
export type MeterLabel = { label: string; prefix?: string; suffix?: string };
export type PlayerType = { title: string; blurb: string };

export type Story = {
  /** How the three meters are named and shown. */
  meters: Record<keyof Meters, MeterLabel>;
  start: Meters;
  /** Score = (money + people × peopleValue) × a mood factor. */
  peopleValue: number;
  /** Score needed for 1, 2 and 3 stars. */
  stars: [number, number, number];
  scenarios: Scenario[];
  types: Record<Style | 'balanced' | 'broke', PlayerType>;
};

const c = (id: string, label: string, style: Style, money: number, people: number, mood: number): Choice => ({
  id,
  label,
  style,
  effects: { money, people, mood },
});

const BROKE: PlayerType = {
  title: 'সাহসী স্বপ্নবাজ',
  blurb: 'এবার টাকা শেষ হয়ে গেছে। সফল সবারই এমন একটা গল্প থাকে। আবার চেষ্টা করুন!',
};

export const STORIES: Record<StoryKind, Story> = {
  founder: {
    meters: {
      money: { label: 'ক্যাশ', prefix: '৳', suffix: ' লাখ' },
      people: { label: 'কাস্টমার', suffix: ' জন' },
      mood: { label: 'টিমের মনোবল', suffix: '%' },
    },
    start: { money: 20, people: 0, mood: 70 },
    peopleValue: 0.2,
    stars: [40, 65, 85],
    scenarios: [
      {
        id: 'launch',
        title: 'প্রথম দিন: হাতে ৳২০ লাখ',
        story: 'আপনার একটা আইডিয়া আছে, একটা ল্যাপটপ আর জমানো টাকা। প্রথম টাকাটা কোথায় খরচ করবেন?',
        choices: [
          c('mvp', 'নিজেই সহজ একটা প্রথম ভার্সন বানান', 'careful', -3, 20, -5),
          c('ads', 'বড় করে ফেসবুক বিজ্ঞাপন দিয়ে শুরু করুন', 'bold', -10, 60, 0),
          c('cofounders', 'দুজন দক্ষ পার্টনার সাথে নিন', 'caring', -8, 15, 20),
        ],
      },
      {
        id: 'pricing',
        title: 'দাম ঠিক করার দিন',
        story: 'মানুষ আগ্রহী। আপনার সার্ভিসের দাম কত রাখবেন?',
        choices: [
          c('premium', 'বেশি দাম, কম কিন্তু সিরিয়াস ক্রেতা', 'careful', 8, 10, 0),
          c('free', '৩ মাস ফ্রি, আগে কাস্টমার বাড়ান', 'bold', -4, 80, -5),
          c('ask', 'প্রথম কাস্টমারদের জিজ্ঞেস করুন কত দিতে চান', 'caring', 3, 30, 5),
        ],
      },
      {
        id: 'competitor',
        title: 'একজন আপনাকে নকল করছে',
        story: 'একটা বড় কোম্পানি প্রায় একই জিনিস কম দামে বাজারে এনেছে।',
        choices: [
          c('cut', 'খরচ কমিয়ে টিকে থাকুন', 'careful', 5, -10, -15),
          c('pricewar', 'আরও কম দাম দিয়ে পাল্লা দিন', 'bold', -8, 40, -5),
          c('service', 'সেরা কাস্টমার সার্ভিস দিয়ে জিতুন', 'caring', -3, 25, 10),
        ],
      },
      {
        id: 'burnout',
        title: 'টিম খুব ক্লান্ত',
        story: 'বড় ডেডলাইন সামনে, সবাই রাত জেগে কাজ করছে।',
        choices: [
          c('push', 'যেভাবেই হোক ডেডলাইন ধরুন', 'careful', 4, 15, -25),
          c('freelancers', 'ফ্রিল্যান্সার নিয়ে কাজ দ্রুত করুন', 'bold', -6, 30, -5),
          c('rest', 'সবাইকে এক সপ্তাহ ছুটি দিন', 'caring', -4, 0, 25),
        ],
      },
      {
        id: 'investor',
        title: 'একজন বিনিয়োগকারী ফোন দিলেন',
        story: 'তিনি ৳৫০ লাখ দিতে চান, বদলে কোম্পানির ৪০% চান।',
        choices: [
          c('decline', 'না বলুন, স্বাধীন থাকুন', 'careful', 0, 10, 5),
          c('accept', 'রাজি হন, ৩টি শহরে ছড়িয়ে পড়ুন', 'bold', 30, 100, -15),
          c('mentor', 'অভিজ্ঞ একজনের কাছ থেকে ছোট বিনিয়োগ নিন', 'caring', 15, 40, 10),
        ],
      },
    ],
    types: {
      careful: { title: 'হিসেবি ফাউন্ডার', blurb: 'আপনি প্রতিটি টাকা বুঝে খরচ করেন, তাই ব্যবসা টেকে।' },
      bold: { title: 'গ্রোথ হ্যাকার', blurb: 'আপনি দ্রুত বড় হতে চান, ঝুঁকি নিতে ভয় পান না।' },
      caring: { title: 'টিম বিল্ডার', blurb: 'আপনি টিম আর কাস্টমারের যত্ন নিয়ে জেতেন।' },
      balanced: { title: 'স্ট্র্যাটেজিস্ট', blurb: 'আপনি পরিস্থিতি বুঝে ঠিক সিদ্ধান্ত নেন।' },
      broke: BROKE,
    },
  },

  dokan: {
    meters: {
      money: { label: 'হাতে টাকা', prefix: '৳' },
      people: { label: 'অর্ডার', suffix: 'টি' },
      mood: { label: 'কাস্টমার খুশি', suffix: '%' },
    },
    start: { money: 5000, people: 0, mood: 70 },
    peopleValue: 100,
    stars: [15000, 20000, 25000],
    scenarios: [
      {
        id: 'stock',
        title: 'ঈদের আর ৫ দিন বাকি',
        story: 'আপনার ফেসবুক পেজে পাঞ্জাবি আর থ্রি-পিস বিক্রি করেন। হাতে ৳৫,০০০। স্টক কীভাবে কিনবেন?',
        choices: [
          c('small', 'অল্প স্টক, আগে দেখি কোনটা চলে', 'careful', -2000, 10, 0),
          c('big', 'বড় স্টক কিনে পোস্ট বুস্ট করুন', 'bold', -6000, 40, -5),
          c('regulars', 'পুরনো কাস্টমারদের আগে অফার পাঠান', 'caring', -3000, 20, 15),
        ],
      },
      {
        id: 'price',
        title: 'দাম কত রাখবেন?',
        story: 'পাশের পেজগুলোও একই জিনিস বিক্রি করছে।',
        choices: [
          c('quality', 'ভালো মানের জন্য একটু বেশি দাম', 'careful', 6000, 10, 0),
          c('cheapest', 'সবচেয়ে কম দাম, বেশি বিক্রি', 'bold', -2000, 60, -5),
          c('freedelivery', 'ঢাকার ভিতরে ফ্রি ডেলিভারি', 'caring', 2000, 30, 10),
        ],
      },
      {
        id: 'courier',
        title: 'কুরিয়ার দেরি করছে!',
        story: '১৫ জন কাস্টমার মেসেজ দিয়ে জানতে চাইছেন পণ্য কবে পাবেন।',
        choices: [
          c('wait', 'কিছু না বলে অপেক্ষা করুন', 'careful', 1000, -10, -20),
          c('express', 'বেশি টাকা দিয়ে এক্সপ্রেস কুরিয়ারে পাঠান', 'bold', -3000, 20, 5),
          c('honest', 'সবাইকে সত্যি কথা বলে দুঃখ প্রকাশ করুন', 'caring', 0, 10, 15),
        ],
      },
      {
        id: 'payment',
        title: 'পেমেন্ট কীভাবে নেবেন?',
        story: 'কেউ কেউ পণ্য হাতে পেয়ে টাকা দিতে চান, কেউ বিকাশে আগে দিতে রাজি।',
        choices: [
          c('advance', 'শুধু বিকাশ বা নগদে আগে পেমেন্ট', 'careful', 4000, -5, -5),
          c('cod', 'সবার জন্য ক্যাশ অন ডেলিভারি', 'bold', -2000, 35, 0),
          c('both', 'দুটোই রাখুন, আগে দিলে ৫% ছাড়', 'caring', 1000, 20, 10),
        ],
      },
      {
        id: 'chandraat',
        title: 'চাঁদরাত: শেষ সুযোগ!',
        story: 'কাল ঈদ। হাতে কিছু স্টক এখনো বাকি।',
        choices: [
          c('discount', 'ছাড় দিয়ে বাকি স্টক শেষ করুন', 'careful', 3000, 15, 0),
          c('live', 'ফেসবুক লাইভে ফ্ল্যাশ সেল করুন', 'bold', 6000, 50, -10),
          c('gift', 'কাস্টমারদের ঈদ শুভেচ্ছা আর ছোট উপহার দিন', 'caring', -1000, 20, 20),
        ],
      },
    ],
    types: {
      careful: { title: 'হিসেবি দোকানদার', blurb: 'আপনি লাভ-ক্ষতি বুঝে চলেন, তাই দোকান টেকে।' },
      bold: { title: 'বিক্রির রাজা', blurb: 'আপনি বড় করে ভাবেন আর বিক্রি বাড়াতে জানেন।' },
      caring: { title: 'কাস্টমারের প্রিয়', blurb: 'কাস্টমার আপনাকে বিশ্বাস করে, তাই বারবার ফিরে আসে।' },
      balanced: { title: 'স্মার্ট সেলার', blurb: 'আপনি লাভ, বিক্রি আর কাস্টমার তিনটাই সামলাতে পারেন।' },
      broke: BROKE,
    },
  },

  mela: {
    meters: {
      money: { label: 'হাতে টাকা', prefix: '৳' },
      people: { label: 'কাস্টমার', suffix: ' জন' },
      mood: { label: 'সুনাম', suffix: '%' },
    },
    start: { money: 2000, people: 0, mood: 70 },
    peopleValue: 10,
    stars: [4600, 5700, 6900],
    scenarios: [
      {
        id: 'setup',
        title: 'সকাল ৯টা: পহেলা বৈশাখ',
        story: 'মেলায় আপনার চা-ফুচকার স্টল। হাতে ৳২,০০০। স্টল কীভাবে সাজাবেন?',
        choices: [
          c('simple', 'সাধারণ টেবিল, কম খরচ', 'careful', -300, 20, 0),
          c('banner', 'রঙিন ব্যানার আর মাইক লাগান', 'bold', -1200, 60, 0),
          c('clean', 'পরিষ্কার পানি আর বসার জায়গা রাখুন', 'caring', -600, 30, 15),
        ],
      },
      {
        id: 'price',
        title: 'ফুচকার দাম কত?',
        story: 'পাশের স্টলে প্লেট ৳৫০।',
        choices: [
          c('high', 'প্লেট ৳৬০, ভালো মানের', 'careful', 1500, 15, 0),
          c('low', 'প্লেট ৳৩০, ভিড় টানুন', 'bold', 300, 60, -5),
          c('extra', 'প্লেট ৳৪০, সাথে ফ্রি টক', 'caring', 800, 35, 10),
        ],
      },
      {
        id: 'rain',
        title: 'হঠাৎ বৃষ্টি!',
        story: 'সবাই ছাউনির নিচে দৌড়াচ্ছে। এখন কী করবেন?',
        choices: [
          c('cover', 'স্টল ঢেকে বৃষ্টি থামার অপেক্ষা', 'careful', 0, -10, 0),
          c('teaprice', 'গরম চায়ের দাম ৳৫ বাড়িয়ে দিন', 'bold', 900, 10, -15),
          c('shelter', 'মানুষকে ছাউনিতে বসতে দিন, চা বিক্রি করুন', 'caring', 400, 30, 15),
        ],
      },
      {
        id: 'rush',
        title: 'দুপুরে বিশাল ভিড়',
        story: 'লম্বা লাইন, মানুষ অধৈর্য হয়ে যাচ্ছে।',
        choices: [
          c('slow', 'যেভাবে চলছে চলুক', 'careful', 500, 10, -10),
          c('help', 'ভাই-বোনকে ডেকে আনুন সাহায্যের জন্য', 'bold', 1200, 50, -5),
          c('water', 'লাইনে দাঁড়ানোদের পানি দিন', 'caring', 300, 30, 15),
        ],
      },
      {
        id: 'evening',
        title: 'সন্ধ্যা: মেলা শেষের পথে',
        story: 'কিছু খাবার এখনো বাকি।',
        choices: [
          c('keep', 'পরের দিনের জন্য রেখে দিন', 'careful', 0, 0, 0),
          c('half', 'সব অর্ধেক দামে বিক্রি করুন', 'bold', 800, 40, -5),
          c('kids', 'আশেপাশের শিশুদের বিনামূল্যে দিন', 'caring', -200, 15, 20),
        ],
      },
    ],
    types: {
      careful: { title: 'হিসেবি দোকানি', blurb: 'আপনি খরচ কম রেখে ভালো লাভ করেন।' },
      bold: { title: 'মেলার রাজা', blurb: 'ভিড় টানতে আর বেশি বিক্রি করতে আপনি ওস্তাদ।' },
      caring: { title: 'সবার প্রিয় দোকানি', blurb: 'মানুষ আপনার স্টলে আসে আপনার ব্যবহারের জন্য।' },
      balanced: { title: 'চৌকস দোকানি', blurb: 'আপনি পরিস্থিতি বুঝে ঠিক সিদ্ধান্ত নেন।' },
      broke: BROKE,
    },
  },
};

export const MAX_STARS = 3;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Applies one choice. Mood stays within 0-100; people never go below 0. */
export const step = (m: Meters, e: Meters): Meters => ({
  money: m.money + e.money,
  people: Math.max(0, m.people + e.people),
  mood: clamp(m.mood + e.mood, 0, 100),
});

/**
 * End score: money plus each person's value, scaled by mood (under 40 is
 * worth less, 80+ more). Money below zero means the business went broke: 0.
 */
export function storyScore(story: Story, m: Meters) {
  if (m.money < 0) {return 0;}
  const factor = m.mood < 40 ? 0.6 : m.mood >= 80 ? 1.25 : 1;
  return Math.round((m.money + m.people * story.peopleValue) * factor);
}

export const starsFor = (story: Story, score: number) => story.stars.filter(t => score >= t).length;

/** Replays a full run. Every scenario needs exactly one known choice. */
export function playStory(kind: StoryKind, choices: Record<string, string>) {
  const story = STORIES[kind];
  if (Object.keys(choices).length !== story.scenarios.length || story.scenarios.some(s => !(s.id in choices))) {
    throw new PromoRuleError('প্রতিটি ধাপে একটি সিদ্ধান্ত নিন।', 400);
  }
  let meters = story.start;
  const counts: Record<Style, number> = { careful: 0, bold: 0, caring: 0 };
  for (const s of story.scenarios) {
    const choice = s.choices.find(ch => ch.id === choices[s.id]);
    if (!choice) {throw new PromoRuleError('খেলাটি বদলে গেছে। পেজটি রিলোড করে আবার খেলুন।', 409);}
    meters = step(meters, choice.effects);
    counts[choice.style]++;
  }
  const score = storyScore(story, meters);
  const top = Math.max(...Object.values(counts));
  const leaders = (Object.keys(counts) as Style[]).filter(k => counts[k] === top);
  const type = meters.money < 0 ? 'broke' : leaders.length === 1 ? leaders[0] : 'balanced';
  return { meters, score, stars: starsFor(story, score), type, ...story.types[type] };
}

/** What the browser needs to run a story: meters, scenarios with effects, star thresholds. */
export const publicStory = (kind: StoryKind) => {
  const story = STORIES[kind];
  return {
    meters: story.meters,
    start: story.start,
    peopleValue: story.peopleValue,
    starThresholds: story.stars,
    scenarios: story.scenarios.map(s => ({
      id: s.id,
      title: s.title,
      story: s.story,
      choices: s.choices.map(ch => ({ id: ch.id, label: ch.label, effects: ch.effects })),
    })),
  };
};
