/**
 * Allowlisted font keys. The frontend maps each key to a font loaded with
 * next/font (aloSkill-Frontend: src/styles/fonts.ts). Keep the two lists in sync.
 * Only keys are stored, so no arbitrary CSS or font URL can reach the database.
 */
export const BODY_FONTS = [
  'inter',
  'poppins',
  'roboto',
  'open-sans',
  'lato',
  'nunito',
  'montserrat',
  'hind-siliguri',
  'noto-sans-bengali',
] as const;

export const HEADING_FONTS = ['playfair-display', 'merriweather', 'lora', ...BODY_FONTS] as const;

export const APPEARANCE_ID = 'default';

export const APPEARANCE_DEFAULTS = {
  bodyFont: 'inter',
  headingFont: 'playfair-display',
  baseFontSize: 16,
  primaryColor: '#da7c36',
  primaryLight: '#fc9759',
  primaryDark: '#d15100',
  navyColor: '#0d1f3c',
  navyDeep: '#070f1e',
} as const;
