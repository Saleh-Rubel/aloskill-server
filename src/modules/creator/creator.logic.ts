/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { z } from 'zod';

/** Public creator page URL name: aloskill.com/creators/<slug>. */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SLUG_MIN = 3;
export const SLUG_MAX = 40;
/** A creator may rename their page once in this window; old links then redirect. */
export const SLUG_CHANGE_COOLDOWN_DAYS = 30;

export const CREATOR_SPECIALTIES = ['INSTRUCTOR', 'AUTHOR', 'MAKER'] as const;
export type CreatorSpecialtyName = (typeof CREATOR_SPECIALTIES)[number];

const RESERVED_SLUGS = new Set([
  'admin',
  'api',
  'apply',
  'creator',
  'creators',
  'dashboard',
  'edit',
  'help',
  'instructor',
  'instructors',
  'login',
  'me',
  'new',
  'settings',
  'signup',
  'support',
  'aloskill',
]);

export const slugify = (value: string): string =>
  value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX - 6)
    .replace(/-+$/g, '');

export type SlugProblem = 'format' | 'length' | 'reserved';

export const slugProblem = (slug: string): SlugProblem | null => {
  if (slug.length < SLUG_MIN || slug.length > SLUG_MAX) {
    return 'length';
  }
  if (!SLUG_PATTERN.test(slug)) {
    return 'format';
  }
  if (RESERVED_SLUGS.has(slug)) {
    return 'reserved';
  }
  return null;
};

export const SLUG_PROBLEM_MESSAGES: Record<SlugProblem, string> = {
  length: `Profile URL must be ${SLUG_MIN} to ${SLUG_MAX} characters.`,
  format: 'Use lowercase English letters, numbers and single hyphens only.',
  reserved: 'This profile URL is reserved. Please choose another.',
};

/** A starting slug for a display name; names with no Latin letters fall back to an id-based one. */
export const baseSlugFor = (displayName: string, id: string): string => {
  const base = slugify(displayName);
  if (base.length >= SLUG_MIN && !RESERVED_SLUGS.has(base)) {
    return base;
  }
  return `creator-${id.replace(/-/g, '').slice(0, 8)}`;
};

/** Candidate slugs tried in order until a free one is found. */
export const slugCandidates = (base: string, count = 20): string[] => {
  const list = [base];
  for (let n = 2; list.length < count; n += 1) {
    list.push(`${base.slice(0, SLUG_MAX - String(n).length - 1)}-${n}`);
  }
  return list;
};

export const canChangeSlug = (changedAt: Date | null, now = new Date()): boolean =>
  !changedAt || now.getTime() - changedAt.getTime() >= SLUG_CHANGE_COOLDOWN_DAYS * 864e5;

const noAngles = (label: string) =>
  z
    .string()
    .trim()
    .regex(/^[^<>]*$/, `${label} cannot contain angle brackets (< >).`);
const httpUrl = (label: string) =>
  z.url({
    protocol: /^https?$/,
    hostname: z.regexes.domain,
    error: `${label} must be a valid URL (including https protocol).`,
  });

export const authorAnswersSchema = z
  .object({
    penName: noAngles('Pen name').max(60).optional().nullable(),
    genres: z.array(noAngles('Genre').min(2).max(40)).min(1, 'Pick at least one genre.').max(8),
    publishedWorks: z
      .array(
        z
          .object({
            title: noAngles('Book title').min(1).max(150),
            publisher: noAngles('Publisher').max(100).optional().nullable(),
            year: z
              .number()
              .int()
              .min(1900)
              .max(new Date().getFullYear() + 1)
              .optional()
              .nullable(),
            link: httpUrl('Book link').optional().nullable(),
          })
          .strict()
      )
      .max(5, 'List up to 5 published works.')
      .default([]),
    writingSample: httpUrl('Writing sample').optional().nullable(),
  })
  .strict();

export const makerAnswersSchema = z
  .object({
    whatYouMake: noAngles('Description')
      .min(10, 'Tell us a little more (10+ characters).')
      .max(500),
    category: noAngles('Category').min(2).max(60),
    samplePhotos: z.array(httpUrl('Sample photo')).min(1, 'Add at least one sample photo.').max(3),
    source: z.enum(['OWN', 'RESELL']),
  })
  .strict();

export type AuthorAnswers = z.infer<typeof authorAnswersSchema>;
export type MakerAnswers = z.infer<typeof makerAnswersSchema>;

const INSTRUCTOR_FIELDS = [
  'proposedCourseCategory',
  'courseLevel',
  'courseType',
  'prevTeachingApproach',
  'language',
] as const;

const applicationBody = z
  .object({
    email: z.email('Invalid email address'),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
      .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
      .regex(/[0-9]/, 'Password must contain at least one number')
      .optional()
      .nullable(),
    profileImage: httpUrl('Profile image'),
    displayName: z
      .string()
      .trim()
      .min(3, 'Display name must be at least 3 characters long.')
      .max(40, 'Display name must be at most 40 characters.')
      .regex(
        /^[\p{L}\p{M}.'\s-]+$/u,
        'Only letters, spaces, dots and hyphens are allowed in the name.'
      ),
    DOB: z.coerce
      .date({ error: 'Date of Birth is required.' })
      .max(new Date(), 'DOB cannot be in the future.')
      .refine(date => {
        const eighteenYearsAgo = new Date();
        eighteenYearsAgo.setFullYear(eighteenYearsAgo.getFullYear() - 18);
        return date <= eighteenYearsAgo;
      }, 'Creators must be at least 18 years old.'),
    gender: z.enum(['MALE', 'FEMALE']),
    nationality: z
      .string()
      .trim()
      .max(20, 'Nationality must be less than 20 characters.')
      .regex(/^[\p{L}\s]*$/u, 'Only letters and spaces allowed for nationality.')
      .optional()
      .nullable()
      .transform(value => (value === '' ? null : (value ?? null))),
    phoneNumber: z
      .string()
      .min(11, 'Phone number must be at least 11 characters.')
      .max(14, 'Phone number must be at most 14 characters.')
      .regex(/^[0-9+]+$/, 'Only numbers and plus signs are allowed in the phone number.'),
    address: z.string().trim().min(10, 'Address must be more than 10 characters.').max(255),
    city: z.string().trim().min(3, 'City must be more than 3 characters.').max(20),
    qualifications: noAngles('Qualifications').min(1).max(100),
    experience: z
      .number({ error: 'Please enter your experience between 0 to 50' })
      .min(0)
      .max(50)
      .default(0),
    expertise: noAngles('Expertise').min(3).max(100).optional().nullable(),
    currentOrg: noAngles('Current organization').min(3).max(30).optional().nullable(),

    // Older clients send no specialties; they used the instructor-only form.
    specialties: z
      .array(z.enum(CREATOR_SPECIALTIES))
      .min(1, 'Pick at least one thing you will create.')
      .max(3)
      .default(['INSTRUCTOR'])
      .transform(list => [...new Set(list)]),

    // INSTRUCTOR answers
    proposedCourseCategory: noAngles('Proposed course category')
      .min(2)
      .max(60)
      .optional()
      .nullable(),
    courseLevel: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'EXPERT']).optional().nullable(),
    courseType: z.enum(['LIVE', 'PRE_RECORDED', 'HYBRID', 'SELF_STUDY']).optional().nullable(),
    teachingExperience: z.number().min(0).max(50).optional().default(0),
    prevTeachingApproach: z
      .enum(['INTERACTIVE', 'VIDEO', 'LIVE', 'PROJECT_BASED'])
      .optional()
      .nullable(),
    language: z.enum(['ENGLISH', 'BANGLA']).optional().nullable(),
    demoVideo: httpUrl('Demo video').optional().nullable(),

    author: authorAnswersSchema.optional().nullable(),
    maker: makerAnswersSchema.optional().nullable(),

    bio: z
      .string({ error: 'Bio must be more than 10 characters and less than 4000 characters' })
      .regex(
        /^[^<>]{10,4000}$/,
        'Bio must be 10 to 4000 characters, without angle brackets (< >).'
      ),
    headline: noAngles('Headline').max(120).optional().nullable(),
    slug: z.string().trim().toLowerCase().optional().nullable(),
    skills: z
      .array(noAngles('Skill').min(3, 'Each skill must have at least 3 characters').max(40))
      .max(20),
    website: httpUrl('Website').optional().nullable(),
    socialAccount: z
      .array(
        z.object({
          platform: z.enum(['FACEBOOK', 'TWITTER', 'INSTAGRAM', 'LINKEDIN', 'YOUTUBE']),
          url: httpUrl('Social URL'),
        })
      )
      .max(5),
  })
  .superRefine((data, ctx) => {
    if (data.specialties.includes('INSTRUCTOR')) {
      for (const field of INSTRUCTOR_FIELDS) {
        if (!data[field]) {
          ctx.addIssue({ code: 'custom', path: [field], message: 'Required for instructors.' });
        }
      }
    }
    // Books and tools need no details at sign-up: creators add them from the dashboard later.
    // `author` and `maker` are still accepted, and checked, when a client sends them.
    if (data.slug) {
      const problem = slugProblem(data.slug);
      if (problem) {
        ctx.addIssue({ code: 'custom', path: ['slug'], message: SLUG_PROBLEM_MESSAGES[problem] });
      }
    }
  });

export const CreatorApplicationSchema = z.object({ body: applicationBody });
export type CreatorApplication = z.infer<typeof applicationBody>;

/** Only the answers that belong to a picked specialty are stored. */
export const specialtyAnswers = (data: CreatorApplication, specialty: CreatorSpecialtyName) => {
  if (specialty === 'AUTHOR') {
    return data.author ?? null;
  }
  if (specialty === 'MAKER') {
    return data.maker ?? null;
  }
  return data.demoVideo ? { demoVideo: data.demoVideo } : null;
};

/** Course columns are kept only for applicants who teach. */
export const instructorColumns = (data: CreatorApplication) => {
  const teaches = data.specialties.includes('INSTRUCTOR');
  return {
    proposedCourseCategory: teaches ? (data.proposedCourseCategory ?? null) : null,
    courseLevel: teaches ? (data.courseLevel ?? null) : null,
    courseType: teaches ? (data.courseType ?? null) : null,
    prevTeachingApproach: teaches ? (data.prevTeachingApproach ?? null) : null,
    language: teaches ? (data.language ?? null) : null,
    teachingExperience: teaches ? (data.teachingExperience ?? 0) : 0,
    demoVideo: teaches ? (data.demoVideo ?? null) : null,
  };
};

export const AddSpecialtySchema = z.object({
  body: z
    .object({
      specialty: z.enum(CREATOR_SPECIALTIES),
      proposedCourseCategory: noAngles('Proposed course category').min(2).max(60).optional(),
      courseLevel: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'EXPERT']).optional(),
      courseType: z.enum(['LIVE', 'PRE_RECORDED', 'HYBRID', 'SELF_STUDY']).optional(),
      prevTeachingApproach: z.enum(['INTERACTIVE', 'VIDEO', 'LIVE', 'PROJECT_BASED']).optional(),
      language: z.enum(['ENGLISH', 'BANGLA']).optional(),
      demoVideo: httpUrl('Demo video').optional().nullable(),
      author: authorAnswersSchema.optional(),
      maker: makerAnswersSchema.optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (data.specialty === 'INSTRUCTOR') {
        for (const field of INSTRUCTOR_FIELDS) {
          if (!data[field]) {
            ctx.addIssue({ code: 'custom', path: [field], message: 'Required for instructors.' });
          }
        }
      }
      if (data.specialty === 'AUTHOR' && !data.author) {
        ctx.addIssue({ code: 'custom', path: ['author'], message: 'Tell us about your writing.' });
      }
      if (data.specialty === 'MAKER' && !data.maker) {
        ctx.addIssue({
          code: 'custom',
          path: ['maker'],
          message: 'Tell us about your tools and products.',
        });
      }
    }),
});

export const UpdateCreatorProfileSchema = z.object({
  body: z
    .object({
      headline: noAngles('Headline').max(120).nullable().optional(),
      coverImageUrl: httpUrl('Cover image').nullable().optional(),
      slug: z.string().trim().toLowerCase().optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      if (data.slug) {
        const problem = slugProblem(data.slug);
        if (problem) {
          ctx.addIssue({ code: 'custom', path: ['slug'], message: SLUG_PROBLEM_MESSAGES[problem] });
        }
      }
    }),
});

export const ReviewSpecialtySchema = z.object({
  params: z.object({
    profileId: z.string().min(1),
    specialty: z.enum(CREATOR_SPECIALTIES),
  }),
  body: z
    .object({
      action: z.enum(['APPROVE', 'REJECT']),
      note: z.string().trim().max(1000).optional(),
    })
    .strict(),
});

export const PUBLIC_TABS = ['courses', 'books', 'products', 'reviews'] as const;
export type PublicTab = (typeof PUBLIC_TABS)[number];
export const PUBLIC_PAGE_SIZE = 12;

/** A profile is live once at least one specialty is approved (or, for legacy rows, the profile is). */
export const profileIsLive = (profileStatus: string, specialties: { status: string }[]): boolean =>
  profileStatus === 'APPROVED' &&
  (specialties.length === 0 || specialties.some(item => item.status === 'APPROVED'));

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
  nbsp: ' ',
};

/**
 * A short plain-text teaser for a card, from a description that may be rich-text HTML.
 * Cuts on a word boundary and adds an ellipsis; returns null when there is nothing to show.
 */
export const toSummary = (text: string | null | undefined, max = 160): string | null => {
  if (!text) {
    return null;
  }
  const plain = text
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, name: string) => ENTITIES[name] ?? ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) {
    return null;
  }
  if (plain.length <= max) {
    return plain;
  }
  const cut = plain.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–-]+$/, '')}…`;
};
