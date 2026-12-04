export interface SnapshotOption { id: string; text: string; isCorrect: boolean }
export interface SnapshotQuestion { id: string; text: string; type: string; points: number; options: SnapshotOption[] }
export interface QuizSnapshot { title: string; passingScore: number; questions: SnapshotQuestion[] }
export type Answers = Record<string, string[]>;
export interface AttemptData { version: 1; snapshot: QuizSnapshot; answers: Answers; deadlineAt: string | null }

/** Grade only against the immutable server snapshot. Multiple choice requires the exact answer set. */
export function grade(snapshot: QuizSnapshot, answers: Answers) {
  let earnedPoints = 0;
  const totalPoints = snapshot.questions.reduce((sum, q) => sum + q.points, 0);
  for (const q of snapshot.questions) {
    const selected = [...new Set(answers[q.id] ?? [])].sort();
    const correct = q.options.filter(o => o.isCorrect).map(o => o.id).sort();
    if (correct.length && selected.length === correct.length && selected.every((id, i) => id === correct[i])) earnedPoints += q.points;
  }
  const scoreAchieved = totalPoints ? Math.round(earnedPoints / totalPoints * 10000) / 100 : 0;
  return { earnedPoints, totalPoints, scoreAchieved, isPassed: scoreAchieved >= snapshot.passingScore };
}

export function validateAnswers(snapshot: QuizSnapshot, answers: Answers): void {
  for (const [questionId, selected] of Object.entries(answers)) {
    const q = snapshot.questions.find(item => item.id === questionId);
    if (!q || !Array.isArray(selected) || selected.some(id => typeof id !== 'string' || !q.options.some(o => o.id === id))) throw new Error('Answer contains an unknown question or option.');
    if (new Set(selected).size !== selected.length) throw new Error('Duplicate answer options are not allowed.');
    if (q.type !== 'MULTIPLE_CHOICE' && selected.length > 1) throw new Error('Choose one answer for this question.');
  }
}

export function publicQuestions(snapshot: QuizSnapshot) {
  return snapshot.questions.map(q => ({ id: q.id, text: q.text, type: q.type, points: q.points, options: q.options.map(o => ({ id: o.id, text: o.text })) }));
}

export function deadline(startedAt: Date, durationMinutes: number | null): string | null {
  return durationMinutes && durationMinutes > 0 ? new Date(startedAt.getTime() + durationMinutes * 60_000).toISOString() : null;
}

/**
 * Network allowance after the deadline. The client submits when its timer reaches zero,
 * so the final request normally arrives a moment late. Answers sent inside this window
 * still count; after it the attempt is finalized with the last saved answers.
 */
export const SUBMIT_GRACE_MS = 15_000;

export function expired(data: AttemptData, now = new Date(), graceMs = 0): boolean {
  return data.deadlineAt !== null && now.getTime() >= new Date(data.deadlineAt).getTime() + graceMs;
}

export interface QuizResultRow {
  id: string; quizId: string; userId: string; scoreAchieved: unknown; isPassed: boolean;
  startedAt: Date; submittedAt: Date | null;
}

export interface QuizStudentSummary {
  quizId: string; userId: string; attemptsUsed: number; inProgress: boolean; bestScore: number | null; passed: boolean;
  lastSubmittedAt: Date | null;
  attempts: { id: string; scoreAchieved: number; isPassed: boolean; startedAt: Date; submittedAt: Date }[];
}

/** One row per quiz and student for the instructor view. Best score and pass status span all submitted attempts. */
export function summarizeQuizResults(rows: QuizResultRow[]): QuizStudentSummary[] {
  const groups = new Map<string, { quizId: string; userId: string; rows: QuizResultRow[] }>();
  for (const row of rows) {
    const key = `${row.quizId}:${row.userId}`;
    const group = groups.get(key) ?? { quizId: row.quizId, userId: row.userId, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ quizId, userId, rows: attempts }) => {
    const submitted = attempts
      .flatMap(a => (a.submittedAt ? [{ ...a, submittedAt: a.submittedAt }] : []))
      .sort((a, b) => b.submittedAt.getTime() - a.submittedAt.getTime());
    const scores = submitted.map(a => Number(a.scoreAchieved));
    return {
      quizId,
      userId,
      attemptsUsed: attempts.length,
      inProgress: attempts.some(a => !a.submittedAt),
      bestScore: scores.length ? Math.max(...scores) : null,
      passed: submitted.some(a => a.isPassed),
      lastSubmittedAt: submitted[0]?.submittedAt ?? null,
      attempts: submitted.map(a => ({ id: a.id, scoreAchieved: Number(a.scoreAchieved), isPassed: a.isPassed, startedAt: a.startedAt, submittedAt: a.submittedAt })),
    };
  });
}
