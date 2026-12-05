import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPrizeSetup, DEFAULT_PRIZES, PromoRuleError } from './promoGame.logic.js';
import { MAX_STARS, playStory, publicStory, step, STORIES, STORY_KINDS, type StoryKind, storyScore } from './story.logic.js';

const pureRun = (kind: StoryKind, style: string) =>
  Object.fromEntries(STORIES[kind].scenarios.map(s => [s.id, s.choices.find(c => c.style === style)?.id ?? '']));

/** Every possible run of a story (3^5 = 243), to check its balance. */
function* everyRun(kind: StoryKind, i = 0, acc: Record<string, string> = {}): Generator<Record<string, string>> {
  const scenarios = STORIES[kind].scenarios;
  if (i === scenarios.length) {
    yield acc;
    return;
  }
  for (const c of scenarios[i].choices) {yield* everyRun(kind, i + 1, { ...acc, [scenarios[i].id]: c.id });}
}

void test('mood stays within 0-100 and people never go negative', () => {
  assert.deepEqual(step({ money: 0, people: 5, mood: 95 }, { money: 1, people: -10, mood: 20 }), {
    money: 1,
    people: 0,
    mood: 100,
  });
});

void test('score: broke is 0, mood scales the result', () => {
  const s = STORIES.founder;
  assert.equal(storyScore(s, { money: -1, people: 500, mood: 90 }), 0);
  assert.equal(storyScore(s, { money: 20, people: 100, mood: 50 }), 40);
  assert.equal(storyScore(s, { money: 20, people: 100, mood: 30 }), 24);
  assert.equal(storyScore(s, { money: 20, people: 100, mood: 80 }), 50);
});

for (const kind of STORY_KINDS) {
  void test(`${kind}: 5 scenarios, each with one choice per style and unique ids`, () => {
    const s = STORIES[kind];
    assert.equal(s.scenarios.length, 5);
    assert.equal(new Set(s.scenarios.map(x => x.id)).size, 5);
    for (const sc of s.scenarios) {
      assert.deepEqual(sc.choices.map(c => c.style).sort(), ['bold', 'careful', 'caring']);
      assert.equal(new Set(sc.choices.map(c => c.id)).size, 3);
    }
  });

  void test(`${kind}: every star level is reachable and 3 stars is rare`, () => {
    const stars = [...everyRun(kind)].map(r => playStory(kind, r).stars);
    assert.equal(stars.length, 243);
    for (let n = 0; n <= MAX_STARS; n++) {assert.ok(stars.includes(n), `${n} stars unreachable`);}
    const three = stars.filter(n => n === 3).length / stars.length;
    assert.ok(three > 0.02 && three < 0.2, `3 stars share ${three}`);
  });

  void test(`${kind}: a pure careful or caring run names that type`, () => {
    assert.equal(playStory(kind, pureRun(kind, 'careful')).title, STORIES[kind].types.careful.title);
    assert.equal(playStory(kind, pureRun(kind, 'caring')).title, STORIES[kind].types.caring.title);
  });

  void test(`${kind}: public story hides styles`, () => {
    const p = publicStory(kind);
    assert.equal(p.scenarios.length, 5);
    assert.equal('style' in p.scenarios[0].choices[0], false);
  });
}

void test('running out of money makes the player a dreamer with 0 stars', () => {
  const run = playStory('dokan', pureRun('dokan', 'bold'));
  assert.ok(run.meters.money < 0);
  assert.equal(run.type, 'broke');
  assert.equal(run.stars, 0);
});

void test('incomplete or unknown choices are refused', () => {
  const run = pureRun('mela', 'careful');
  const missing = Object.fromEntries(Object.entries(run).slice(1));
  assert.throws(() => playStory('mela', missing), PromoRuleError);
  assert.throws(() => playStory('mela', { ...run, setup: 'nope' }), (e: unknown) => e instanceof PromoRuleError && e.statusCode === 409);
});

void test('default prizes suit story games', () => {
  assert.equal(checkPrizeSetup(DEFAULT_PRIZES, MAX_STARS), null);
});
