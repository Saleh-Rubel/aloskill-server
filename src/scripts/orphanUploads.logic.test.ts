import assert from 'node:assert/strict';
import test from 'node:test';
import { extractStoragePaths, findOrphans, type StoredFile } from './orphanUploads.logic.js';

const options = { storageZone: 'aloskill', pullZoneHosts: ['cdn.aloskill.com'] };

void test('extracts pull-zone, b-cdn and storage URLs from any text', () => {
  const text = JSON.stringify({
    logo: 'https://cdn.aloskill.com/settings/logo.webp',
    html: '<img src="https://aloskill-pull-zone-7.b-cdn.net/books/covers/My%20Cover.webp">',
    legacy: 'https://sg.storage.bunnycdn.com/aloskill/u1/notes.pdf',
    otherZone: 'https://sg.storage.bunnycdn.com/someone-else/x.png',
    unrelated: 'https://example.com/a.png',
  });
  assert.deepEqual(extractStoragePaths(text, options).sort(), [
    'books/covers/My Cover.webp',
    'settings/logo.webp',
    'u1/notes.pdf',
  ]);
});

void test('ignores malformed URLs and bare hosts', () => {
  assert.deepEqual(extractStoragePaths('https://cdn.aloskill.com/ and https://%zz', options), []);
});

void test('orphans are unreferenced files older than the minimum age', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  const day = 24 * 60 * 60 * 1000;
  const files: StoredFile[] = [
    { path: 'used.webp', bytes: 1, lastChanged: new Date(now.getTime() - 30 * day) },
    { path: 'old-orphan.webp', bytes: 1, lastChanged: new Date(now.getTime() - 30 * day) },
    { path: 'new-orphan.webp', bytes: 1, lastChanged: new Date(now.getTime() - day) },
  ];
  const orphans = findOrphans(files, new Set(['used.webp']), now, 7 * day);
  assert.deepEqual(
    orphans.map(file => file.path),
    ['old-orphan.webp']
  );
});
