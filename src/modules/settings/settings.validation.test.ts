import assert from 'node:assert/strict';
import test from 'node:test';
import { UpdateSiteSettingsSchema } from './settings.validation.js';

void test('WhatsApp number keeps digits only and needs a country code length', () => {
  assert.equal(UpdateSiteSettingsSchema.parse({ whatsappNumber: '+880 1712-345678' }).whatsappNumber, '8801712345678');
  assert.equal(UpdateSiteSettingsSchema.parse({ whatsappNumber: '' }).whatsappNumber, null);
  assert.throws(() => UpdateSiteSettingsSchema.parse({ whatsappNumber: '12345' }));
  assert.throws(() => UpdateSiteSettingsSchema.parse({ whatsappNumber: '8801712abc' }));
});

void test('empty text clears a field and URLs must be https', () => {
  const parsed = UpdateSiteSettingsSchema.parse({ seoTitle: '  ', logo: '' });
  assert.equal(parsed.seoTitle, null);
  assert.equal(parsed.logo, null);
  assert.equal(UpdateSiteSettingsSchema.parse({ logo: 'https://cdn.example.com/logo.png' }).logo, 'https://cdn.example.com/logo.png');
  assert.throws(() => UpdateSiteSettingsSchema.parse({ logo: 'ftp://example.com/logo.png' }));
  assert.throws(() => UpdateSiteSettingsSchema.parse({ ogImage: 'http://insecure.example.com/x.png' }));
});

void test('finance fields and unknown keys are rejected', () => {
  assert.throws(() => UpdateSiteSettingsSchema.parse({ globalCourseCommission: 10 }));
  assert.throws(() => UpdateSiteSettingsSchema.parse({ smtpPassword: 'x' }));
});

void test('SEO limits match what search engines show', () => {
  assert.throws(() => UpdateSiteSettingsSchema.parse({ seoTitle: 'x'.repeat(71) }));
  assert.throws(() => UpdateSiteSettingsSchema.parse({ seoDescription: 'x'.repeat(161) }));
  assert.equal(UpdateSiteSettingsSchema.parse({ contactEmail: 'Help@AloSkill.com' }).contactEmail, 'help@aloskill.com');
});
