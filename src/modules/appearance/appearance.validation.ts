import { z } from 'zod';
import { BODY_FONTS, HEADING_FONTS } from './appearance.constants.js';

const hexColor = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Use a 6-digit hex color such as #da7c36.')
  .transform(value => value.toLowerCase());

/** Full replacement of the appearance settings. Unknown keys are rejected. */
export const UpdateAppearanceSchema = z
  .object({
    bodyFont: z.enum(BODY_FONTS),
    headingFont: z.enum(HEADING_FONTS),
    baseFontSize: z.coerce.number().int().min(14).max(18),
    primaryColor: hexColor,
    primaryLight: hexColor,
    primaryDark: hexColor,
    navyColor: hexColor,
    navyDeep: hexColor,
  })
  .strict();

export type AppearanceInput = z.infer<typeof UpdateAppearanceSchema>;
