// Run with Node 22.18+: node --test backend/src/modules/assessment/assessment.logic.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
// @ts-ignore Node's native TypeScript test runner loads the source directly.
import { SUBMIT_GRACE_MS, deadline, expired, grade, publicQuestions, summarizeQuizResults, validateAnswers, type QuizSnapshot } from './assessment.logic.ts';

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
test('answers sent within the grace window after the deadline are still accepted', () => {
  const started = new Date('2026-10-26T10:00:00.000Z');
  const data = { version: 1 as const, snapshot, answers: {}, deadlineAt: deadline(started, 5) };
  const atDeadline = new Date('2026-10-26T10:05:00.000Z');
  assert.equal(expired(data, atDeadline, SUBMIT_GRACE_MS), false);
  assert.equal(expired(data, new Date(atDeadline.getTime() + SUBMIT_GRACE_MS - 1), SUBMIT_GRACE_MS), false);
  assert.equal(expired(data, new Date(atDeadline.getTime() + SUBMIT_GRACE_MS), SUBMIT_GRACE_MS), true);
});
test('instructor summary groups attempts per quiz and student with best score and pass status', () => {
  const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 10, m));
  const rows = [
    { id: '1', quizId: 'q1', userId: 'u1', scoreAchieved: '40.00', isPassed: false, startedAt: at(0), submittedAt: at(5) },
    { id: '2', quizId: 'q1', userId: 'u1', scoreAchieved: '80.00', isPassed: true, startedAt: at(10), submittedAt: at(15) },
    { id: '3', quizId: 'q1', userId: 'u1', scoreAchieved: '0', isPassed: false, startedAt: at(20), submittedAt: null },
    { id: '4', quizId: 'q1', userId: 'u2', scoreAchieved: '0', isPassed: false, startedAt: at(0), submittedAt: null },
  ];
  const [u1, u2] = summarizeQuizResults(rows);
  assert.equal(u1!.attemptsUsed, 3);
  assert.equal(u1!.bestScore, 80);
  assert.equal(u1!.passed, true);
  assert.equal(u1!.inProgress, true);
  assert.deepEqual(u1!.attempts.map(a => a.id), ['2', '1']);
  assert.equal(u2!.bestScore, null);
  assert.equal(u2!.passed, false);
  assert.equal(u2!.attempts.length, 0);
});
