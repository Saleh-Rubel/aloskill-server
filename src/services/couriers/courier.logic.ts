/* eslint-disable @typescript-eslint/explicit-function-return-type */
/**
 * Pure courier choice, kept free of database and env imports for tests.
 */
export const COURIER_ORDER = ['STEADFAST', 'PATHAO', 'REDX'] as const;
export type CourierCode = (typeof COURIER_ORDER)[number];

export type CourierState = {
  courier: CourierCode;
  /** Code for this courier exists in the app. */
  integrated: boolean;
  /** API credentials are set in the environment. */
  configured: boolean;
  isEnabled: boolean;
  isPaused: boolean;
};

export const isAvailable = (s: CourierState) => s.integrated && s.configured && s.isEnabled && !s.isPaused;

/**
 * The courier a parcel goes to: the buyer's choice when it is taking parcels,
 * otherwise the first available courier in COURIER_ORDER, or null if none is.
 */
export function pickCourier(states: CourierState[], preferred?: CourierCode | null): CourierCode | null {
  const available = COURIER_ORDER.filter(code => states.some(s => s.courier === code && isAvailable(s)));
  if (preferred && available.includes(preferred)) {return preferred;}
  return available[0] ?? null;
}
