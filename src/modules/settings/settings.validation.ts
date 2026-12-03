import { z } from 'zod';

const optionalText = (max: number): z.ZodOptional<z.ZodNullable<z.ZodPipe<z.ZodString, z.ZodTransform<string | null, string>>>> =>
  z
    .string()
    .trim()
    .max(max)
    .transform(value => (value === '' ? null : value))
    .nullable()
    .optional();

const optionalUrl = z
  .string()
  .trim()
  .max(2048)
  .refine(value => value === '' || /^https:\/\/[^\s]+$/i.test(value), 'Use a full https:// URL.')
  .transform(value => (value === '' ? null : value))
  .nullable()
  .optional();

/** WhatsApp numbers are stored as digits only, in international format (8 to 15 digits). */
const whatsappNumber = z
  .string()
  .trim()
  .max(24)
  .transform(value => value.replace(/[\s()+-]/g, ''))
  .refine(
    value => value === '' || /^\d{8,15}$/.test(value),
    'Use the full international number with country code, for example 8801712345678.'
  )
  .transform(value => (value === '' ? null : value))
  .nullable()
  .optional();

/**
 * Partial update of the site-wide settings. Finance fields (commission,
 * holding period, minimum payout) are not accepted here; they are edited in
 * Admin → Financial → Commission settings.
 */
export const UpdateSiteSettingsSchema = z
  .object({
    platformName: z.string().trim().min(2).max(60).optional(),
    logo: optionalUrl,
    favicon: optionalUrl,
    contactEmail: z
      .string()
      .trim()
      .max(254)
      .refine(value => value === '' || z.email().safeParse(value).success, 'Enter a valid email.')
      .transform(value => (value === '' ? null : value.toLowerCase()))
      .nullable()
      .optional(),
    supportPhone: optionalText(24),
    seoTitle: optionalText(70),
    seoDescription: optionalText(160),
    ogImage: optionalUrl,
    whatsappNumber,
    whatsappMessage: optionalText(300),
    maintenanceMode: z.boolean().optional(),
    maintenanceMessage: optionalText(300),
    registrationOpen: z.boolean().optional(),
  })
  .strict();

export type UpdateSiteSettingsInput = z.infer<typeof UpdateSiteSettingsSchema>;
