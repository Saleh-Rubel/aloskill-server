import assert from 'node:assert/strict';
import test from 'node:test';
import { permissionForPath } from './adminPermissions.logic.js';

void test('every admin can open the dashboard and their own access', () => {
  assert.equal(permissionForPath('/admin/dashboard'), 'any');
  assert.equal(permissionForPath('/admin/nav-counts'), 'any');
  assert.equal(permissionForPath('/admin/me/access'), 'any');
  assert.equal(permissionForPath('/admin/me/password'), 'any');
});

void test('resetting another admin\'s password needs full access', () => {
  assert.equal(permissionForPath('/admin/team/abc/reset-password'), 'full');
});

void test('admin paths map to their permission', () => {
  assert.equal(permissionForPath('/order/admin/orders/abc'), 'orders');
  assert.equal(permissionForPath('/order/admin/couriers'), 'orders');
  assert.equal(permissionForPath('/finance/admin/payouts/1'), 'finance');
  assert.equal(permissionForPath('/book/admin/authors'), 'books');
  assert.equal(permissionForPath('/product/admin'), 'books');
  assert.equal(permissionForPath('/admin/users/x/revoke-sessions'), 'security');
  assert.equal(permissionForPath('/user/admin/users'), 'users');
  assert.equal(permissionForPath('/appearance'), 'settings');
  assert.equal(permissionForPath('/appearance/options'), 'settings');
  assert.equal(permissionForPath('/course/video/admin/connect'), 'settings');
  assert.equal(permissionForPath('/course/admin/student-view'), 'courses');
  assert.equal(permissionForPath('/platform/admin/analytics'), 'analytics');
  assert.equal(permissionForPath('/gamification/admin/settings'), 'gamification');
});

void test('unmapped admin paths and the team page need full access', () => {
  assert.equal(permissionForPath('/admin/team'), 'full');
  assert.equal(permissionForPath('/admin/team/abc'), 'full');
  assert.equal(permissionForPath('/something/admin/new'), 'full');
  // look-alike prefixes do not leak access
  assert.equal(permissionForPath('/appearances'), 'full');
});

void test('course categories are managed with the courses permission', () => {
  assert.equal(permissionForPath('/admin/course-categories'), 'courses');
  assert.equal(permissionForPath('/admin/course-categories/abc'), 'courses');
});
