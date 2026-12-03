import assert from 'node:assert/strict';
import test from 'node:test';
import { type CourierState, pickCourier } from './courier.logic.js';

const state = (courier: CourierState['courier'], over: Partial<CourierState> = {}): CourierState => ({
  courier,
  integrated: true,
  configured: true,
  isEnabled: true,
  isPaused: false,
  ...over,
});

void test('uses the buyer choice when that courier is available', () => {
  assert.equal(pickCourier([state('STEADFAST'), state('PATHAO')], 'PATHAO'), 'PATHAO');
});

void test('falls back to the next courier when the choice is paused', () => {
  assert.equal(pickCourier([state('STEADFAST'), state('PATHAO', { isPaused: true })], 'PATHAO'), 'STEADFAST');
});

void test('skips couriers that are off, not integrated or missing credentials', () => {
  assert.equal(
    pickCourier([
      state('STEADFAST', { isEnabled: false }),
      state('PATHAO', { integrated: false }),
      state('REDX', { configured: false }),
    ]),
    null
  );
  assert.equal(pickCourier([state('STEADFAST', { isPaused: true }), state('REDX')]), 'REDX');
});
