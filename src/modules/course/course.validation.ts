import { z } from 'zod';

const quizQuestionSchema = z
  .object({
    text: z
      .string()
      .trim()
      .min(10, 'Question text must be at least 10 characters long')
      .max(200, 'Question text cannot exceed 200 characters')
      .regex(/^[^<>]*$/, 'Question title must not contain any opening or closing HTML tags'),
    position: z.number('Position must be an integer').int().positive(),
    type: z.enum(['MULTIPLE_CHOICE', 'TRUE_FALSE', 'SINGLE_CHOICE'], 'Question type is required'),
    points: z
      .number('Points must be a number')
      .int()
      .positive()
      .min(1)
      .max(10, 'Points cannot exceed 10'),
    options: z
      .array(
        z.object({
          text: z
            .string()
            .trim()
            .min(1, 'Option text must be at least 1 characters long')
            .max(50, 'Option text cannot exceed 50 characters')
            .regex(/^[^<>]*$/, 'Option Text must not contain any opening or closing HTML tags'),
          position: z.number('Position must be an integer').int().positive(),
          isCorrect: z.boolean('isCorrect must be a boolean'),
        })
      )
      .min(2, 'At least two options are required')
      .max(4, 'No more than 4 options are allowed')
      .refine(options => {
        const texts = options.map((option: any) => option.text.toLowerCase());
        return texts.length === new Set(texts).size;
      }, 'Option texts must be unique'),
  })
  .superRefine((data, ctx) => {
    const correctOptions = data.options.filter(opt => opt.isCorrect);
    if (correctOptions.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At least one option must be marked as correct.',
        path: ['options'],
      });
    }
    if (['SINGLE_CHOICE', 'TRUE_FALSE'].includes(data.type) && correctOptions.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Single-choice and true/false questions require exactly one correct answer.',
        path: ['options'],
      });
    }
    if (data.type === 'MULTIPLE_CHOICE' && correctOptions.length > 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Less than 3 or equal to 3 can be marked as correct for MULTIPLE_CHOICE questions.',
        path: ['options'],
      });
    }
    if (data.type === 'TRUE_FALSE' && data.options.length !== 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'TRUE_FALSE questions must have exactly 2 options.',
        path: ['options'],
      });
    }
  });

const courseQuizSchema = z.object({
  title: z
    .string()
    .min(20, 'Quiz title must be at least 20 characters long')
    .max(500, 'Quiz title cannot exceed 500 characters')
    .regex(/^[^<>]*$/, 'Quiz title must not contain any opening or closing HTML tags'),
  description: z
    .string()
    .min(20, 'Quiz description must be at least 20 characters long')
    .regex(/^[^<>]*$/, 'Quiz description must not contain any opening or closing HTML tags.'),
  duration: z
    .number('Duration must be a number and must be positive')
    .int()
    .positive()
    .min(1)
    .max(60)
    .nullable()
    .optional(),
  passingScore: z.number('Passing score must be a number').int().positive().min(1).max(100),
  attemptsAllowed: z.number('attemptsAllowed must be a number').int().positive().min(1).max(10),
  questions: z.array(quizQuestionSchema).nonempty('At least one question is required'),
});

const assignmentSchema = z.object({
  title: z.string().trim().min(5).max(200),
  instructions: z.string().trim().min(20).max(10000),
  submissionTypes: z.array(z.enum(['TEXT', 'LINK', 'FILE'])).min(1).max(3)
    .refine(values => new Set(values).size === values.length, 'Choose unique submission types.'),
  maxScore: z.literal(100).default(100),
  passingScore: z.number().int().min(0).max(100).default(50),
  dueAt: z.string().datetime({ offset: true }).nullable().optional(),
  allowLate: z.boolean().default(false),
  maxAttempts: z.number().int().min(1).max(10).default(3),
});

const courseLessonSchema = z.object({
  id: z.string().uuid().optional(),
  hostingType: z.enum(['FREE', 'PREMIUM']).optional(),
  videoUploadJobId: z.string().uuid().nullable().optional(),
  freeHostingAcknowledged: z.boolean().optional(),
  title: z
    .string()
    .trim()
    .min(5, 'LessonTitle must be at least 5 characters long')
    .max(150, 'LessonTitle cannot exceed 150 characters')
    .regex(/^[^<>]*$/, 'LessonTitle must not contain any opening or closing HTML tags.'),
  position: z.number('Position must be an integer').int().positive(),
  notes: z.preprocess(
    val => (val === '' ? undefined : val),
    z
      .string()
      .trim()
      .min(20, 'Notes must be at least 20 characters long')
      .max(1000, 'Notes cannot exceed 1000 characters')
      .regex(/^[^<>]*$/, 'Notes must not contain any opening or closing HTML tags.')
      .optional()
  ),
  description: z.preprocess(
    val => (val === '' ? undefined : val),
    z
      .string()
      .trim()
      .min(20, 'Description must be at least 20 characters long')
      .regex(/^[^<>]*$/, 'Description must not contain any opening or closing HTML tags.')
      .optional()
  ),
  type: z.enum(['VIDEO', 'ARTICLE', 'QUIZ'], 'Type is required'),
  contentUrl: z
    .object({
      name: z.string().optional(),
      url: z.preprocess(
        val => (typeof val === 'string' && val.trim() === '' ? undefined : val),
        z.string().url('Content url must be a valid URL (http:// or https://)').optional()
      ),
    })
    .optional()
    .nullable(),
  files: z
    .array(
      z.object({
        name: z.string(),
        url: z.url(
          'Content url Must be a valid URL format (e.g., starting with http:// or https://)'
        ),
      })
    )
    .optional(),
  duration: z
    .number('Lesson Duration must be a number and must be positive')
    .int()
    .positive()
    .min(1)
    .nullable()
    .optional(),
  quiz: courseQuizSchema.optional(),
  assignment: assignmentSchema.nullable().optional(),
}).superRefine((lesson, ctx) => {
  if (lesson.type === 'QUIZ' && !lesson.quiz) {
    ctx.addIssue({ code: 'custom', path: ['quiz'], message: 'A quiz lesson needs at least one question.' });
  }
});

const courseModuleSchema = z.object({
  id: z.string().uuid().optional(),
  title: z
    .string()
    .trim()
    .min(5, 'Title must be at least 5 characters long')
    .max(150, 'Title cannot exceed 150 characters')
    .regex(/^[^<>]*$/, 'Title must not contain any opening or closing HTML tags.'),
  position: z.number('Position must be an integer').int().positive(),
  lessons: z.array(courseLessonSchema).nonempty('At least one lesson is required'),
});

export const CreateCourseSchema = z.object({
  body: z
    .object({
      id: z.uuid().nullable().optional(),
      defaultHosting: z.enum(['FREE', 'PREMIUM']).optional(),
      title: z
        .string()
        .trim()
        .min(1, 'Title is Required For the course')
        .min(5, 'Title must be at least 5 characters long')
        .max(100, 'Title cannot exceed 100 characters')
        .regex(
          /^[^<>]*$/,
          'Title contains invalid characters. Title must not contain any opening or closing HTML tags'
        ),
      slug: z
        .string()
        .trim()
        .min(1, 'Slug is Required For the course')
        .min(3, 'Slug must be at least 3 characters long')
        .max(50, 'Slug cannot exceed 50 characters')
        .regex(
          /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
          'Slug use only lowercase letters and hyphens instead of spaces, and contain no special characters.'
        ),
      tags: z
        .array(z.string('Tag is required'), 'Tag is required For this Course')
        .min(1, 'At least one tag is required')
        .refine(
          items => {
            const lowercaseItems = items.map(item => item.toLowerCase());
            return lowercaseItems.length === new Set(lowercaseItems).size;
          },
          { message: 'Tags must be unique' }
        ),
      category: z.string('Category is required').min(3, 'Category is required'),
      subCategory: z.string('SubCategory is required').min(3, 'SubCategory is required').optional(),
      language: z.enum(['ENGLISH', 'BANGLA'], 'Language is required'),
      level: z.enum(['BEGINNER', 'INTERMEDIATE', 'ADVANCED', 'EXPERT'], 'Level is required'),
      description: z
        .string()
        .trim()
        .min(10, 'Description must be at least 10 characters long')
        .regex(/^[^<>]*$/, 'Description must not contain any opening or closing HTML tags'),
      welcomeMessage: z
        .string()
        .max(1000, 'Welcome Message cannot exceed 1000 characters')
        .optional()
        .refine(val => {
          if (val === undefined || val === '') {
            return true;
          }
          return /^[^<>]*$/.test(val);
        }, 'Welcome Message must not contain any opening or closing HTML tags'),
      congratulationsMessage: z
        .string()
        .max(1000, 'Congratulations Message cannot exceed 1000 characters')
        .optional()
        .refine(val => {
          if (val === undefined || val === '') {
            return true;
          }
          return /^[^<>]*$/.test(val);
        }, 'Congratulations Message must not contain any opening or closing HTML tags.'),
      originalPrice: z.coerce.number().min(0).max(9999.99).optional(),
      discountPrice: z.coerce.number().min(0).max(9999.99).optional(),
      discountEndDate: z.coerce.date().optional().nullable(),
      courseInstructors: z
        .array(
          z.object({
            instructorId: z.string(),
            displayName: z.string(),
            role: z.enum(['PRIMARY', 'CO_INSTRUCTOR']),
          })
        )
        .optional(),
      thumbnailUrl: z
        .string()
        .max(500)
        .refine(
          value => {
            try {
              const url = new URL(value);
              return url.protocol === 'https:';
            } catch {
              return false;
            }
          },
          {
            message: 'Thumbnail URL must be a valid HTTPS Bunny CDN URL.',
          }
        )
        .optional()
        .nullable(),
      trailerUrl: z
        .string()
        .max(500)
        .refine(
          value => {
            try {
              const url = new URL(value);
              return url.protocol === 'https:';
            } catch {
              return false;
            }
          },
          {
            message: 'Trailer URL must be a valid HTTPS Bunny CDN URL.',
          }
        )
        .optional()
        .nullable(),
      status: z.enum(['DRAFT', 'PUBLISHED'], 'Status is required'),
      modules: z.array(courseModuleSchema).min(1, 'At least one module is required'),
    })
    .superRefine(({ discountPrice, originalPrice, discountEndDate }, ctx) => {
      if ((discountEndDate === undefined) !== (discountPrice === undefined)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Both "discountEndDate" and "discountPrice" should either be provided together or neither should be provided.',
          path: ['discountEndDate', 'discountPrice'],
        });
      }
      if (discountPrice && originalPrice && discountPrice >= originalPrice) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Discount price must be strictly less than the original price.',
          path: ['discountPrice'],
        });
      }
    }),
});

export const GetAndDeleteVideoSchema = z.object({
  body: z.object({
    videoUrl: z.string(),
  }),
});

export const GetAndDeleteFileSchema = z.object({
  body: z.object({
    fileUrl: z.string(),
  }),
});

export const GetSecureVideoToken = z.object({
  body: z.object({
    filePath: z.string(),
    duration: z.number().min(1).max(86400),
  }),
});

export type CreateCoursePayload = z.infer<typeof CreateCourseSchema>;

export const CreateCourseReviewSchema = z.object({
  params: z.object({
    courseId: z.uuid(),
  }),
  body: z.object({
    rating: z.coerce
      .number()
      .int()
      .min(1, 'Rating must be at least 1')
      .max(5, 'Rating cannot exceed 5'),
    title: z
      .string()
      .trim()
      .max(120, 'Review title cannot exceed 120 characters')
      .regex(/^[^<>]*$/, 'Review title cannot contain HTML tags')
      .optional()
      .or(z.literal('')),
    body: z
      .string()
      .trim()
      .min(5, 'Review must be at least 5 characters')
      .max(2000, 'Review cannot exceed 2000 characters')
      .regex(/^[^<>]*$/, 'Review cannot contain HTML tags'),
  }),
});
