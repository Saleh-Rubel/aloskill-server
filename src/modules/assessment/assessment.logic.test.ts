// Run with Node 22.18+: node --test backend/src/modules/assessment/assessment.logic.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-ignore Node's native TypeScript test runner loads the source directly.
import { deadline, expired, grade, publicQuestions, validateAnswers, type QuizSnapshot } from './assessment.logic.ts';

const snapshot: QuizSnapshot = { title: 'Test', passingScore: 60, questions: [
  { id: 'single', text: 'One correct', type: 'SINGLE_CHOICE', points: 2, options: [{ id: 'a', text: 'A', isCorrect: true }, { id: 'b', text: 'B', isCorrect: false }] },
  { id: 'multiple', text: 'Two correct', type: 'MULTIPLE_CHOICE', points: 3, options: [{ id: 'c', text: 'C', isCorrect: true }, { id: 'd', text: 'D', isCorrect: true }, { id: 'e', text: 'E', isCorrect: false }] },
] };

test('weighted grading requires exactly all correct options and no distractors', () => {
  assert.deepEqual(grade(snapshot, { single: ['a'], multiple: ['d', 'c'] }), { earnedPoints: 5, totalPoints: 5, scoreAchieved: 100, isPassed: true });
  assert.equal(grade(snapshot, { single: ['a'], multiple: ['c'] }).scoreAchieved, 40);
  assert.equal(grade(snapshot, { multiple: ['c', 'd', 'e'] }).scoreAchieved, 0);
  assert.equal(grade(snapshot, { multiple: ['c', 'd'] }).isPassed, true);
});
test('unanswered questions count as incorrect', () => { assert.equal(grade(snapshot, {}).scoreAchieved, 0); });
test('answer validation rejects injected options, unknown questions, duplicate options, and multiple single answers', () => {
  assert.throws(() => validateAnswers(snapshot, { single: ['c'] }));
  assert.throws(() => validateAnswers(snapshot, { other: ['a'] }));
  assert.throws(() => validateAnswers(snapshot, { multiple: ['c', 'c'] }));
  assert.throws(() => validateAnswers(snapshot, { single: ['a', 'b'] }));
  assert.doesNotThrow(() => validateAnswers(snapshot, { single: [], multiple: ['d', 'c'] }));
});
test('student questions never expose correctness or answer key fields', () => {
  const visible = publicQuestions(snapshot);
  assert.equal(JSON.stringify(visible).includes('isCorrect'), false);
  assert.deepEqual(visible[0]!.options[0], { id: 'a', text: 'A' });
});
test('quiz duration uses minutes and expires exactly at deadline', () => {
  const started = new Date('2026-10-26T10:00:00.000Z');
  assert.equal(deadline(started, 5), '2026-10-26T10:05:00.000Z');
  assert.equal(deadline(started, null), null);
  const data = { version: 1 as const, snapshot, answers: {}, deadlineAt: deadline(started, 5) };
  assert.equal(expired(data, new Date('2026-10-26T10:04:59.999Z')), false);
  assert.equal(expired(data, new Date('2026-10-26T10:05:00.000Z')), true);
  assert.equal(expired({ ...data, deadlineAt: null }, new Date('2030-01-01')), false);
});
test('a snapshot remains gradeable when the author changes the source quiz', () => {
  const saved = structuredClone(snapshot);
  const edited = structuredClone(snapshot);
  edited.questions[0]!.options[0]!.isCorrect = false;
  assert.equal(grade(saved, { single: ['a'] }).earnedPoints, 2);
  assert.equal(grade(edited, { single: ['a'] }).earnedPoints, 0);
});
