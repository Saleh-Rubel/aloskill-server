import assert from 'node:assert/strict';
import test from 'node:test';
import {
  baseSlugFor,
  canChangeSlug,
  CreatorApplicationSchema,
  instructorColumns,
  slugCandidates,
  slugify,
  slugProblem,
  specialtyAnswers,
  toSummary,
} from './creator.logic.js';

const body = CreatorApplicationSchema.shape.body;

const base = {
  email: 'writer@example.com',
  password: 'Secret123',
  profileImage: 'https://cdn.example.com/me.jpg',
  displayName: 'Nusrat Jahan',
  DOB: '1990-05-01',
  gender: 'FEMALE',
  phoneNumber: '01712345678',
  address: 'House 1, Road 2, Dhanmondi',
  city: 'Dhaka',
  qualifications: 'MA English',
  experience: 5,
  bio: 'I write novels and short stories.',
  skills: ['Fiction'],
  socialAccount: [],
};

const author = { genres: ['Fiction'], publishedWorks: [{ title: 'Rain', year: 2020 }] };

void test('slugs are lowercase latin words joined by hyphens', () => {
  assert.equal(slugify('  Rahim Uddin  '), 'rahim-uddin');
  assert.equal(slugify('Dr. A.K.M. Hasan!'), 'dr-a-k-m-hasan');
  assert.equal(slugify('Zoë Café'), 'zoe-cafe');
  assert.equal(slugify('রহিম'), '');
});

void test('names without latin letters fall back to an id-based slug', () => {
  assert.equal(baseSlugFor('রহিম উদ্দিন', '1234abcd-0000-1111'), 'creator-1234abcd');
  assert.equal(baseSlugFor('Al', 'abcdef12-xx'), 'creator-abcdef12');
  assert.equal(baseSlugFor('Admin', 'abcdef12-xx'), 'creator-abcdef12');
});

void test('slug candidates stay within the length limit', () => {
  const long = 'a'.repeat(40);
  const list = slugCandidates(long, 12);
  assert.equal(list[0], long);
  assert.ok(list.every(item => item.length <= 40));
  assert.equal(list[11], `${'a'.repeat(37)}-12`);
});

void test('slug rules', () => {
  assert.equal(slugProblem('rahim-uddin'), null);
  assert.equal(slugProblem('ab'), 'length');
  assert.equal(slugProblem('Rahim'), 'format');
  assert.equal(slugProblem('rahim--uddin'), 'format');
  assert.equal(slugProblem('-rahim'), 'format');
  assert.equal(slugProblem('settings'), 'reserved');
});

void test('a slug can change once every 30 days', () => {
  const now = new Date('2026-12-31T00:00:00Z');
  assert.equal(canChangeSlug(null, now), true);
  assert.equal(canChangeSlug(new Date('2026-12-10T00:00:00Z'), now), false);
  assert.equal(canChangeSlug(new Date('2026-12-01T00:00:00Z'), now), true);
});

void test('an author applies without any course fields', () => {
  const parsed = body.parse({ ...base, specialties: ['AUTHOR'], author });
  assert.deepEqual(parsed.specialties, ['AUTHOR']);
  assert.equal(instructorColumns(parsed).courseLevel, null);
  assert.deepEqual(specialtyAnswers(parsed, 'AUTHOR'), {
    ...author,
    publishedWorks: [{ title: 'Rain', year: 2020 }],
  });
});

void test('authors and makers can sign up without book or product details', () => {
  const parsed = body.parse({ ...base, specialties: ['AUTHOR', 'MAKER'] });
  assert.deepEqual(parsed.specialties, ['AUTHOR', 'MAKER']);
  assert.equal(specialtyAnswers(parsed, 'AUTHOR'), null);
  assert.equal(specialtyAnswers(parsed, 'MAKER'), null);
});

void test('instructors still need their course answers', () => {
  assert.throws(
    () => body.parse({ ...base, specialties: ['INSTRUCTOR'] }),
    /Required for instructors/
  );
  assert.throws(
    () =>
      body.parse({
        ...base,
        specialties: ['MAKER'],
        maker: { whatYouMake: 'short', category: 'Kits', samplePhotos: [], source: 'OWN' },
      }),
    /10\+ characters|sample photo/
  );
});

void test('older clients without specialties apply as instructors', () => {
  const parsed = body.parse({
    ...base,
    proposedCourseCategory: 'Programming',
    courseLevel: 'BEGINNER',
    courseType: 'PRE_RECORDED',
    prevTeachingApproach: 'VIDEO',
    language: 'BANGLA',
    nationality: 'Bangladeshi',
  });
  assert.deepEqual(parsed.specialties, ['INSTRUCTOR']);
  assert.equal(instructorColumns(parsed).courseLevel, 'BEGINNER');
});

void test('course answers are dropped when the applicant does not teach', () => {
  const parsed = body.parse({ ...base, specialties: ['AUTHOR'], author, courseLevel: 'EXPERT' });
  assert.equal(instructorColumns(parsed).courseLevel, null);
});

void test('Bangla names are accepted and duplicate specialties collapse', () => {
  const parsed = body.parse({
    ...base,
    displayName: 'নুসরাত জাহান',
    specialties: ['AUTHOR', 'AUTHOR'],
    author,
  });
  assert.deepEqual(parsed.specialties, ['AUTHOR']);
  assert.throws(() =>
    body.parse({ ...base, displayName: '<script>', specialties: ['AUTHOR'], author })
  );
});

void test('a bad requested slug is rejected with a clear message', () => {
  assert.throws(
    () => body.parse({ ...base, specialties: ['AUTHOR'], author, slug: 'Admin' }),
    /reserved/
  );
});

void test('toSummary strips HTML, decodes entities and cuts on a word', () => {
  assert.equal(toSummary(null), null);
  assert.equal(toSummary('<p>  </p>'), null);
  assert.equal(
    toSummary('<p>Start &amp; grow<br/>your <b>business</b></p>'),
    'Start & grow your business'
  );
  assert.equal(toSummary('<script>alert(1)</script>Hi'), 'Hi');
  const long = toSummary('word '.repeat(60), 20);
  assert.ok(long && long.length <= 21 && long.endsWith('…') && !long.includes('wor…'));
});
