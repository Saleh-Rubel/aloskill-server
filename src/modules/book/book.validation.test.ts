import assert from 'node:assert/strict';
import test from 'node:test';
import { CreateBookSchema } from './book.validation.js';

const hardcoverBook = {
  title: 'A Book',
  author: 'An Author',
  publisher: 'A Publisher',
  publishYear: '2024',
  ratings: '4',
  description: 'A long enough description.',
  physicalRegularPrice: 500,
  pages: 120,
  language: 'Bangla',
  category: 'Fiction',
  formats: ['Hardcover'],
  coverImageUrl: 'https://example.b-cdn.net/books/covers/cover.webp',
};

void test('CreateBookSchema accepts a hardcover book with no files and defaults files to []', () => {
  const parsed = CreateBookSchema.parse({ body: hardcoverBook, query: {}, params: {} });
  assert.deepEqual(parsed.body.files, []);
});

void test('CreateBookSchema still rejects a file with an invalid URL', () => {
  const result = CreateBookSchema.safeParse({
    body: { ...hardcoverBook, files: [{ name: 'x.pdf', url: 'not a url', fileType: 'PREVIEW' }] },
    query: {},
    params: {},
  });
  assert.equal(result.success, false);
});
