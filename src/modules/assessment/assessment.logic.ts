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

export function expired(data: AttemptData, now = new Date()): boolean {
  return data.deadlineAt !== null && now.getTime() >= new Date(data.deadlineAt).getTime();
}
