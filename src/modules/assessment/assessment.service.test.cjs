const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babelRoot = path.dirname(require.resolve('next/dist/compiled/babel/core.js', { paths: [
  path.resolve(__dirname, '../../../../frontend'), // Installed application dependencies.
  path.resolve(__dirname, '../../../../../../implementation/verification'), // Optional isolated workspace harness.
] }));
const babel = require(path.join(babelRoot, 'core.js'));

class AppError extends Error { constructor(message, statusCode) { super(message); this.statusCode = statusCode; } }
function load(name, overrides) {
  const source = fs.readFileSync(path.join(__dirname, name + '.ts'), 'utf8');
  const js = babel.transformSync(source, { filename: name + '.ts', configFile: false, babelrc: false,
    presets: [path.join(babelRoot, 'preset-typescript.js')], plugins: [path.join(babelRoot, 'plugin-transform-modules-commonjs.js')] }).code;
  const exports = {};
  vm.runInNewContext(`(function(require,exports){${js}\n})`, { Date, console, Buffer })(specifier => {
    if (specifier.startsWith('node:')) return require(specifier);
    if (specifier.endsWith('/env.js')) return { config: {} };
    if (specifier.endsWith('/database.js')) return { getDatabaseClient: () => overrides.db };
    if (specifier.endsWith('/errorHandler.js')) return { AppError };
    if (specifier.endsWith('/video.service.js')) return { identity: async req => req.user.id, assertCourseEditor: async req => { if (!req.editor) throw new AppError('Editing is not permitted.', 403); } };
    if (specifier === './assessment.logic.js') return load('assessment.logic', overrides);
    if (specifier === './assessment.service.js') return load('assessment.service', overrides);
    throw new Error('Unexpected module ' + specifier);
  }, exports);
  return exports;
}
function harness() {
  const attempts = [], submissions = [], events = [];
  const quiz = { id: 'quiz', isActive: true, title: 'Quiz', duration: 5, passingScore: 60, attemptsAllowed: 1,
    questions: [{ id: 'q', text: 'Question', type: 'SINGLE_CHOICE', points: 1, options: [{ id: 'yes', text: 'Yes', isCorrect: true }, { id: 'no', text: 'No', isCorrect: false }] }] };
  const lesson = { id: 'lesson', type: 'VIDEO', quiz, module: { courseId: 'course', course: {} }, assignment: { submissionTypes: ['TEXT', 'LINK', 'FILE'], maxAttempts: 3 } };
  let enrolled = true, sequence = 0, tail = Promise.resolve();
  const db = { lesson: { findFirst: async () => lesson }, enrollment: { findFirst: async () => enrolled ? {} : null },
    $queryRaw: async () => { events.push('lock'); return []; },
    quiz: { findUniqueOrThrow: async () => ({ ...quiz, lesson }) },
    quizResult: {
      findMany: async ({ where }) => { events.push('read'); return attempts.filter(a => a.userId === where.userId && a.quizId === where.quizId); },
      findFirst: async ({ where }) => { const row = attempts.find(a => a.id === where.id && a.userId === where.userId); return row ? { ...row, quiz: { lessonId: lesson.id } } : null; },
      findFirstOrThrow: async ({ where }) => attempts.find(a => a.id === where.id && a.userId === where.userId),
      create: async ({ data }) => { events.push('create'); const row = { id: String(++sequence), submittedAt: null, scoreAchieved: 0, isPassed: false, ...data }; attempts.push(row); return row; },
      update: async ({ where, data }) => { const row = attempts.find(a => a.id === where.id); Object.assign(row, data); return row; },
    },
    assignmentFile: { findMany: async () => [] },
    assignmentSubmission: {
      findMany: async () => [...submissions].reverse(),
      findFirst: async () => submissions.at(-1),
      findUnique: async ({ where }) => { const row = submissions.find(s => s.id === where.id); return row ? { ...row, lesson } : null; },
      create: async ({ data }) => { const row = { id: String(++sequence), createdAt: new Date(), ...data }; submissions.push(row); return row; },
      update: async ({ where, data }) => { const row = submissions.find(s => s.id === where.id); Object.assign(row, data); return row; },
    }, lessonProgress: { upsert: async () => ({}) },
    // Serialize mock transaction execution to model the transaction-scoped lock's contract.
    $transaction: fn => { const current = tail.then(() => fn(db)); tail = current.catch(() => {}); return current; },
  };
  const service = load('assessment.service', { db });
  const req = { user: { id: 'student' }, params: { lessonId: 'lesson' } };
  return { service, req, quiz, lesson, attempts, submissions, events, setEnrolled: value => { enrolled = value; } };
}

test('parallel starts lock before reading and create one resumable active attempt', async () => {
  const h = harness();
  const [first, second] = await Promise.all([h.service.start(h.req), h.service.start(h.req)]);
  assert.equal(first.id, second.id); assert.equal(h.attempts.length, 1);
  assert.deepEqual(h.events, ['lock', 'read', 'create', 'lock', 'read']);
});
test('submitted and active attempts consume the attempt allowance', async () => {
  const h = harness(); const first = await h.service.start(h.req);
  await h.service.writeAttempt({ ...h.req, params: { attemptId: first.id } }, true, { q: ['yes'] });
  await assert.rejects(h.service.start(h.req), /used all quiz attempts/);
});
test('expired attempt submits saved answers and ignores a late answer payload', async () => {
  const h = harness(); const first = await h.service.start(h.req);
  h.attempts[0].submissionData.deadlineAt = new Date(Date.now() - 1).toISOString();
  const result = await h.service.writeAttempt({ ...h.req, params: { attemptId: first.id } }, true, { q: ['yes'] });
  assert.equal(result.scoreAchieved, 0); assert.ok(result.submittedAt);
});
test('student cannot read or modify another student attempt', async () => {
  const h = harness(); const first = await h.service.start(h.req);
  await assert.rejects(h.service.writeAttempt({ user: { id: 'other' }, params: { attemptId: first.id } }, false, {}), /Attempt not found/);
});
test('enrollment is required even with authenticated identity', async () => {
  const h = harness(); h.setEnrolled(false);
  await assert.rejects(h.service.start(h.req), /Enroll in this course/);
});
test('inactive quizzes cannot start new attempts', async () => {
  const h = harness(); h.quiz.isActive = false;
  await assert.rejects(h.service.start(h.req), /No published quiz/);
});
test('submissions require instructor revision request before resubmission', async () => {
  const h = harness(); const input = { text: 'My response', fileIds: [] };
  await h.service.submitAssignment(h.req, input);
  await assert.rejects(h.service.submitAssignment(h.req, input), /already submitted/);
  h.submissions[0].status = 'RESUBMISSION_REQUESTED';
  await h.service.submitAssignment(h.req, input); assert.equal(h.submissions.length, 2);
});
test('only a course editor can grade and only the latest revision can be graded', async () => {
  const h = harness(); await h.service.submitAssignment(h.req, { text: 'Response', fileIds: [] });
  const req = { ...h.req, params: { submissionId: h.submissions[0].id } };
  await assert.rejects(h.service.gradeAssignment(req, { status: 'GRADED', score: 100, feedback: '' }), /not permitted/);
  const graded = await h.service.gradeAssignment({ ...req, editor: true }, { status: 'GRADED', score: 80, feedback: 'Good' });
  assert.equal(graded.score, 80);
  h.submissions[0].status = 'RESUBMISSION_REQUESTED'; await h.service.submitAssignment(h.req, { text: 'Revision', fileIds: [] });
  await assert.rejects(h.service.gradeAssignment({ ...req, editor: true }, { status: 'GRADED', score: 100, feedback: '' }), /latest revision/);
});

test('assignment files reject executable formats, mismatched signatures, HTML text, and oversize uploads', () => {
  const files = load('assessment.files', {});
  assert.throws(() => files.validateFile('payload.svg', Buffer.from('<svg/>')), /Upload a PDF/);
  assert.throws(() => files.validateFile('fake.pdf', Buffer.from('not a PDF')), /contents do not match/);
  assert.throws(() => files.validateFile('fake.txt', Buffer.from('<html><script>alert(1)</script>')), /contents do not match/);
  assert.throws(() => files.validateFile('huge.txt', Buffer.alloc(10 * 1024 * 1024 + 1)), /up to 10 MB/);
  assert.equal(files.validateFile('report.pdf', Buffer.from('%PDF-1.7 data')).mimeType, 'application/pdf');
  assert.equal(files.validateFile('notes.txt', Buffer.from('My project response')).mimeType, 'text/plain');
});
