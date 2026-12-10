import { queueLearnerSync } from '../gamification/gamification.service.js';
import { effectiveCoursePrice } from '../order/checkout.pricing.js';
/* eslint-disable require-await */
import { AppError } from '../../middleware/errorHandler.js';
import { financeService } from '../finance/finance.service.js';
import {
  assertCourseEditor,
  bindAssets,
  identity,
  playback,
  validateVideoLessons,
  videoFields,
} from './video.service.js';
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import crypto from 'crypto';
import { type Request } from 'express';
import { executeDbOperation } from '../../config/database.js';
import { config } from '../../config/env.js';
import {
  ApplicationStatus,
  CourseStatus,
  EnrollmentStatus,
  OrderItemStatus,
  OrderStatus,
  PaymentMethod,
  QuestionType,
  TransactionStatus,
  TransactionType,
  UserStatus,
  Prisma,
} from '../../generated/client.js';
import type { CreateCoursePayload } from './course.validation.js';
import { syncEnrollmentProgress } from '../learning/learning.progress.js';
import { guardUploadedImage } from '../../utils/imageOptimizer.js';

/**
 * Access tokens created by older auth code contain email + role but no user id.
 * Resolve the user id by email as a backwards-compatible fallback so existing
 * NextAuth sessions can use instructor APIs without forcing a logout/login.
 */
const getAuthenticatedUserId = async (req: Request): Promise<string> => {
  const authUser = (req as any).user as { id?: string; email?: string } | undefined;

  if (authUser?.id) {
    return authUser.id;
  }

  if (!authUser?.email) {
    throw new Error('Unauthorized: Instructor user not found');
  }

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: { email: authUser.email },
      select: { id: true },
    });
  }, 'Resolve Authenticated User ID');

  if (!user?.id) {
    throw new Error('Unauthorized: Instructor user not found');
  }

  return user.id;
};

const getCategories = async () => {
  const categories = await executeDbOperation(async prisma => {
    return await prisma.category.findMany({
      select: {
        id: true,
        name: true,
        parentId: true,
        children: {
          select: {
            id: true,
            name: true,
          },
          orderBy: { name: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
    });
  });

  return categories;
};

const isCourseSlugAvailable = async (slug: string, excludeCourseId?: string) => {
  const slugify = (text: string) =>
    text
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/[\s_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
  const course = await executeDbOperation(async prisma => {
    return await prisma.course.findUnique({
      where: {
        slug: slugify(slug),
      },
      select: {
        id: true,
      },
    });
  });

  return !course || course.id === excludeCourseId;
};

const getCourseInstructors = async (req: Request) => {
  const query = req.query.instructor;
  if (!query || typeof query !== 'string') {
    throw new Error('Invalid Instructor Query Parameter');
  }

  if (query.length < 2) {
    return [];
  }
  const instructors = await executeDbOperation(async prisma => {
    return await prisma.instructorProfile.findMany({
      where: {
        displayName: { contains: query },
        status: ApplicationStatus.APPROVED,
        deletedAt: null,
      },
      select: {
        id: true,
        displayName: true,
        user: {
          select: {
            avatarUrl: true,
          },
        },
      },
      take: 5,
      orderBy: { displayName: 'asc' },
    });
  });

  return instructors;
};

const getCourseTags = async (req: Request) => {
  const query = req.query.tag;
  if (!query || typeof query !== 'string') {
    throw new Error('Invalid Instructor Tags Parameter');
  }

  if (query.length < 2) {
    return [];
  }

  const tags = await executeDbOperation(async prisma => {
    return await prisma.tag.findMany({
      where: {
        name: { contains: query },
      },
      select: {
        id: true,
        name: true,
        _count: {
          select: {
            courses: true,
          },
        },
      },
      orderBy: {
        courses: {
          _count: 'asc',
        },
      },
    });
  });

  return tags;
};

const createCourse = async (req: Request) => {
  const data = req.body as CreateCoursePayload['body'];
  if (data.id) {
    throw new AppError('This course is already saved. Use the course update endpoint to save changes.', 400);
  }
  if (!(await isCourseSlugAvailable(data.slug))) {
    throw new AppError('This course URL slug is already in use. Change it in Basics, or open the existing course to edit it.', 409);
  }
  const videoAssets = await validateVideoLessons(
    req,
    data.modules.flatMap(m => m.lessons),
    data.originalPrice ?? 0,
    data.id ?? undefined
  );
  const instructorEmail = req.user.email;

  if (data.modules.length === 0) {
    throw new Error('Invalid course data provided');
  }
  if (data.modules[0]?.lessons.length === 0) {
    throw new Error('Lessons not provided');
  }
  if (!instructorEmail) {
    throw new Error('No instructor found in request');
  }

  const instructorExists = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        email: instructorEmail,
        status: UserStatus.ACTIVE,
        instructorProfile: { status: ApplicationStatus.APPROVED },
      },
      select: { instructorProfile: { select: { id: true } } },
    });
  });

  if (!instructorExists?.instructorProfile) {
    throw new Error(`Instructor profile not found or not approvedAt`);
  }

  const primaryInstructorId = instructorExists.instructorProfile.id;

  const { id: _id, modules, courseInstructors, ...restData } = data;
  const { category, subCategory, tags, ...courseData } = restData;

  const categoryData = await executeDbOperation(async prisma => {
    const categoryRecord = await prisma.category.findFirst({
      where: { name: category },
      select: { id: true },
    });
    if (!categoryRecord) {
      throw new Error(`Category '${data.category}' does not exist`);
    }

    if (data.subCategory) {
      const subCategoryRecord = await prisma.category.findFirst({
        where: { name: subCategory, parentId: categoryRecord.id },
        select: { id: true },
      });
      if (!subCategoryRecord) {
        throw new Error(
          `SubCategory '${data.subCategory}' does not exist under '${data.category}'`
        );
      }
      return subCategoryRecord;
    }
    return categoryRecord;
  });

  const slugify = (text: string) =>
    text
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/[\s_-]+/g, '-')
      .replace(/^-+|-+$/g, '');

  const originalPrice = data.originalPrice ?? 0;
  const discountPrice = data.discountPrice ?? 0;

  let discountPercent = 0;
  if (originalPrice > 0 && discountPrice > 0) {
    discountPercent = Math.round(((originalPrice - discountPrice) / originalPrice) * 100);
  }

  const isDiscountActive = data.discountEndDate
    ? new Date(data.discountEndDate) > new Date()
    : false;

  const course = await executeDbOperation(async prisma => {
    return await prisma.$transaction(async tx => {
      const created = await tx.course.create({
        data: {
          ...courseData,
          originalPrice,
          discountPrice,
          discountPercent,
          isDiscountActive,
          moduleCount: modules.length,
          slug: slugify(data.slug),
          categoryId: categoryData.id,
          status: data.status === 'DRAFT' ? CourseStatus.DRAFT : CourseStatus.PENDING,
          createdById: primaryInstructorId,

          courseInstructors: {
            createMany: {
              data: [
                { instructorId: primaryInstructorId, role: 'PRIMARY' },
                ...(courseInstructors
                  ?.filter(inst => inst.instructorId !== primaryInstructorId)
                  .map(inst => ({
                    instructorId: inst.instructorId,
                    role: 'CO_INSTRUCTOR' as const,
                  })) ?? []),
              ],
            },
          },

          tags: {
            create: tags.map((tagName: string) => ({
              tag: {
                connectOrCreate: {
                  where: { name: tagName.trim() },
                  create: { name: tagName.trim(), slug: slugify(tagName) },
                },
              },
            })),
          },

          modules: {
            create: modules.map(moduleData => ({
              title: moduleData.title,
              position: moduleData.position,
              lessons: {
                create: moduleData.lessons.map(lesson => {
                  const lessonCreateInput: any = {
                    ...videoFields(lesson, videoAssets),
                    title: lesson.title,
                    position: lesson.position,
                    type: lesson.type,
                    description: lesson.description,
                    contentUrl: lesson.contentUrl?.url,
                    contentName: lesson.contentUrl?.name,
                    notes: lesson.notes,
                    duration: lesson.type === 'QUIZ' ? (lesson.quiz?.duration ? lesson.quiz.duration * 60 : null) : lesson.duration,
                    assignment: lesson.assignment ?? Prisma.DbNull,
                    files: {
                      create: lesson.files?.map(file => ({ url: file.url, name: file.name })),
                    },
                  };

                  if (lesson.quiz) {
                    lessonCreateInput.quiz = {
                      create: {
                        title: lesson.quiz.title,
                        description: lesson.quiz.description,
                        passingScore: lesson.quiz.passingScore,
                        attemptsAllowed: lesson.quiz.attemptsAllowed,
                        duration: lesson.quiz.duration ?? null,
                        isActive: true,
                        questions: {
                          create: lesson.quiz.questions.map((q: any) => ({
                            text: q.text,
                            position: q.position,
                            points: q.points,
                            type:
                              q.type === 'TRUE_FALSE'
                                ? QuestionType.TRUE_FALSE
                                : q.type === 'SINGLE_CHOICE'
                                  ? QuestionType.SINGLE_CHOICE
                                  : 'MULTIPLE_CHOICE',
                            options: {
                              create: q.options.map((opt: any) => ({
                                text: opt.text,
                                isCorrect: opt.isCorrect,
                                position: opt.position,
                              })),
                            },
                          })),
                        },
                      },
                    };
                  }
                  return lessonCreateInput;
                }),
              },
            })),
          },
        },
        select: {
          id: true,
        },
      });
      await bindAssets(tx, created.id, videoAssets);
      return created;
    });
  });

  return course;
};

const updateCourse = async (req: Request) => {
  const data = req.body as CreateCoursePayload['body'];
  if (data.id) {
    await assertCourseEditor(req, data.id);
    if (!(await isCourseSlugAvailable(data.slug, data.id))) {
      throw new AppError('This course URL slug is already in use. Choose another slug in Basics.', 409);
    }
  }
  const videoAssets = await validateVideoLessons(
    req,
    data.modules.flatMap(m => m.lessons),
    data.originalPrice ?? 0,
    data.id ?? undefined
  );
  const instructorEmail = req.user.email;

  if (!data.id) {
    throw new Error('Course ID Not found');
  }
  if (data.modules.length === 0) {
    throw new Error('Invalid course data provided');
  }
  if (data.modules[0]?.lessons.length === 0) {
    throw new Error('Lessons not provided');
  }

  const instructorExists = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        email: instructorEmail,
        status: UserStatus.ACTIVE,
        instructorProfile: { status: ApplicationStatus.APPROVED },
      },
      select: { instructorProfile: { select: { id: true } } },
    });
  });

  if (!instructorExists?.instructorProfile) {
    throw new Error(`Instructor profile not found for Editing the course`);
  }

  const primaryInstructorId = instructorExists.instructorProfile.id;

  const { id, modules, courseInstructors, ...restData } = data;
  const { category, subCategory, tags, ...courseData } = restData;

  const categoryData = await executeDbOperation(async prisma => {
    const categoryRecord = await prisma.category.findFirst({
      where: { name: category },
      select: { id: true },
    });
    if (!categoryRecord) {
      throw new Error(`Category '${data.category}' does not exist`);
    }

    if (data.subCategory) {
      const subCategoryRecord = await prisma.category.findFirst({
        where: { name: subCategory, parentId: categoryRecord.id },
        select: { id: true },
      });
      if (!subCategoryRecord) {
        throw new Error(
          `SubCategory '${data.subCategory}' does not exist under '${data.category}'`
        );
      }
      return subCategoryRecord;
    }
    return categoryRecord;
  });

  const slugify = (text: string) =>
    text
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/[\s_-]+/g, '-')
      .replace(/^-+|-+$/g, '');

  const originalPrice = data.originalPrice ?? 0;
  const discountPrice = data.discountPrice ?? 0;

  let discountPercent = 0;
  if (originalPrice > 0 && discountPrice > 0) {
    discountPercent = Math.round(((originalPrice - discountPrice) / originalPrice) * 100);
  }

  const isDiscountActive = data.discountEndDate
    ? new Date(data.discountEndDate) > new Date()
    : false;

  const updatedCourseValue = await executeDbOperation(async prisma => {
    const existingCourse = await prisma.course.findUnique({
      where: { id: data.id as string },
    });

    if (!existingCourse) {
      throw new Error('Course not found');
    }

    return await prisma.$transaction(async tx => {
      const updatedCourse = await tx.course.update({
        where: { id },
        data: {
          ...courseData,
          title: data.title,
          slug: slugify(data.slug),
          description: data.description,
          status: data.status === 'DRAFT' ? CourseStatus.DRAFT : CourseStatus.PENDING,
          welcomeMessage: data.welcomeMessage,
          congratulationsMessage: data.congratulationsMessage,
          originalPrice: data.originalPrice,
          discountPrice: data.discountPrice,
          discountEndDate: data.discountEndDate ? new Date(data.discountEndDate) : null,
          discountPercent,
          isDiscountActive,
          language: data.language,
          level: data.level,
          thumbnailUrl: data.thumbnailUrl,
          trailerUrl: data.trailerUrl,
          categoryId: categoryData.id,

          tags: {
            deleteMany: {},
            create: tags.map((tagName: string) => ({
              tag: {
                connectOrCreate: {
                  where: { name: tagName.trim() },
                  create: { name: tagName.trim(), slug: slugify(tagName) },
                },
              },
            })),
          },

          courseInstructors: {
            deleteMany: {},
            createMany: {
              data: [
                { instructorId: primaryInstructorId, role: 'PRIMARY' },
                ...(courseInstructors
                  ?.filter(inst => inst.instructorId !== primaryInstructorId)
                  .map(inst => ({
                    instructorId: inst.instructorId,
                    role: 'CO_INSTRUCTOR' as const,
                  })) ?? []),
              ],
            },
          },
        },
        select: {
          id: true,
        },
      });

      const oldModules = await tx.module.findMany({
        where: { courseId: id },
        include: { lessons: true },
      });
      const retainedModules: string[] = [];
      const retainedLessons: string[] = [];
      for (const module of modules) {
        const oldModule = module.id ? oldModules.find(m => m.id === module.id) : undefined;
        if (module.id && !oldModule) {
          throw new AppError('Module does not belong to this course.', 403);
        }
        const savedModule = oldModule
          ? await tx.module.update({
              where: { id: oldModule.id },
              data: { title: module.title, position: module.position, deletedAt: null },
            })
          : await tx.module.create({
              data: { courseId: id, title: module.title, position: module.position },
            });
        retainedModules.push(savedModule.id);
        for (const lesson of module.lessons) {
          const oldLesson = lesson.id
            ? oldModules.flatMap(m => m.lessons).find(l => l.id === lesson.id)
            : undefined;
          if (lesson.id && !oldLesson) {
            throw new AppError('Lesson does not belong to this course.', 403);
          }
          const asset = videoFields(lesson, videoAssets);
          const clearAsset = !lesson.contentUrl?.url
            ? {
                videoUploadJobId: null,
                externalVideoId: null,
                providerVideoStatus: null,
                hostingType: 'PREMIUM' as const,
                videoProvider: 'BUNNY' as const,
              }
            : {};
          const lessonData = {
            ...asset,
            ...clearAsset,
            moduleId: savedModule.id,
            title: lesson.title,
            position: lesson.position,
            type: lesson.type,
            description: lesson.description,
            notes: lesson.notes,
            contentUrl: lesson.contentUrl?.url ?? null,
            contentName: lesson.contentUrl?.name ?? null,
            duration: lesson.type === 'QUIZ' ? (lesson.quiz?.duration ? lesson.quiz.duration * 60 : null) : lesson.duration,
                    assignment: lesson.assignment ?? Prisma.DbNull,
            deletedAt: null,
          };
          const saved = oldLesson
            ? await tx.lesson.update({ where: { id: oldLesson.id }, data: lessonData })
            : await tx.lesson.create({ data: lessonData });
          retainedLessons.push(saved.id);
          await tx.lessonFile.deleteMany({ where: { lessonId: saved.id } });
          if (lesson.files?.length) {
            await tx.lessonFile.createMany({
              data: lesson.files.map(file => ({ ...file, lessonId: saved.id })),
            });
          }
          if (lesson.quiz) {
            const q = lesson.quiz;
            const quizData = {
              title: q.title,
              description: q.description,
              passingScore: q.passingScore,
              attemptsAllowed: q.attemptsAllowed,
              duration: q.duration ?? null,
              isActive: true,
            };
            await tx.quiz.upsert({
              where: { lessonId: saved.id },
              create: {
                ...quizData,
                lessonId: saved.id,
                questions: {
                  create: q.questions.map(question => ({
                    ...question,
                    options: { create: question.options },
                  })),
                },
              },
              update: {
                ...quizData,
                questions: {
                  deleteMany: {},
                  create: q.questions.map(question => ({
                    ...question,
                    options: { create: question.options },
                  })),
                },
              },
            });
          } else {
            // Disable instead of deleting so existing attempts keep their history.
            await tx.quiz.updateMany({ where: { lessonId: saved.id }, data: { isActive: false } });
          }
        }
      }
      await tx.lesson.updateMany({
        where: { module: { courseId: id }, id: { notIn: retainedLessons } },
        data: { deletedAt: new Date() },
      });
      await tx.module.updateMany({
        where: { courseId: id, id: { notIn: retainedModules } },
        data: { deletedAt: new Date() },
      });
      await bindAssets(tx, id, videoAssets);

      return updatedCourse;
    });
  }, 'Update Course Strategy');

  return updatedCourseValue;
};

const getAllCoursesForInstructor = async (req: Request) => {
  const userId = req.query.userId as string;
  if (!userId) {
    throw new Error('User Not Provided');
  }

  const userExist = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: {
        id: userId,
        deletedAt: null,
        status: UserStatus.ACTIVE,
      },
      select: {
        instructorProfile: {
          select: {
            id: true,
            status: true,
            deletedAt: true,
          },
        },
      },
    });
  }, 'Find User in GetAllCourses');

  if (!userExist) {
    throw new Error('User Doesnt Exist');
  }
  if (userExist.instructorProfile === null) {
    throw new Error('User Is Not An Instructor');
  }
  if (userExist.instructorProfile.deletedAt !== null) {
    throw new Error('User Has Been Deleted');
  }
  if (userExist.instructorProfile.status !== ApplicationStatus.APPROVED) {
    throw new Error('User Is Not Approved Yet or rejected');
  }

  const getCourses = await executeDbOperation(async prisma => {
    return await prisma.course.findMany({
      where: {
        OR: [
          { createdById: userExist.instructorProfile?.id },
          {
            courseInstructors: {
              some: {
                instructorId: userExist.instructorProfile?.id,
              },
            },
          },
        ],
      },
      orderBy: [{ createdAt: 'desc' }],
      select: {
        id: true,
        title: true,
        thumbnailUrl: true,
        originalPrice: true,
        discountPrice: true,
        status: true,
        createdAt: true,
        createdBy: {
          select: {
            displayName: true,
            user: { select: { avatarUrl: true } },
          },
        },
        category: {
          select: {
            name: true,
          },
        },
        courseInstructors: {
          where: { instructorId: userExist.instructorProfile?.id },
          select: { role: true },
        },
        _count: {
          select: {
            enrollments: true,
            reviews: true,
          },
        },
        modules: {
          where: { deletedAt: null },
          select: {
            lessons: {
              where: { deletedAt: null },
              select: {
                duration: true,
              },
            },
            _count: {
              select: {
                lessons: true,
              },
            },
          },
        },
      },
    });
  }, 'Get All Associated Courses');

  if (getCourses.length === 0) {
    throw new Error('No Courses Found');
  }
  return getCourses;
};

const getAllCoursesForStudent = async (req: Request) => {
  const requestedUserId = req.query.userId as string | undefined;
  const authenticatedEmail = req.user?.email;

  if (!authenticatedEmail) {
    throw new Error('Unauthorized: User not authenticated.');
  }

  const user = await executeDbOperation(async prisma => {
    return await prisma.user.findFirst({
      where: {
        email: authenticatedEmail,
        ...(requestedUserId ? { id: requestedUserId } : {}),
        deletedAt: null,
        status: UserStatus.ACTIVE,
      },
      select: {
        id: true,
        studentProfile: {
          select: {
            id: true,
            deletedAt: true,
          },
        },
      },
    });
  }, 'Find student for enrolled courses');

  if (!user) {
    throw new Error('User does not exist.');
  }
  if (user.studentProfile?.deletedAt !== null) {
    throw new Error('Student profile not found.');
  }

  const courses = await executeDbOperation(async prisma => {
    return await prisma.course.findMany({
      where: {
        enrollments: {
          some: {
            userId: user.id,
            status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
          },
        },
        deletedAt: null,
      },
      orderBy: [{ updatedAt: 'desc' }],
      select: {
        id: true,
        title: true,
        thumbnailUrl: true,
        level: true,
        language: true,
        ratingAverage: true,
        originalPrice: true,
        discountPrice: true,
        status: true,
        createdAt: true,
        LessonProgress: {
          where: {
            userId: user.id,
          },
          select: {
            completed: true,
            progressValue: true,
            lastViewedAt: true,
            completedAt: true,
          },
        },
        createdBy: {
          select: {
            displayName: true,
            user: { select: { avatarUrl: true } },
          },
        },
        category: {
          select: {
            name: true,
          },
        },
        courseInstructors: {
          select: {
            role: true,
            instructor: {
              select: {
                displayName: true,
                user: { select: { avatarUrl: true } },
              },
            },
          },
        },
        _count: {
          select: {
            enrollments: true,
            reviews: true,
            LessonProgress: {
              where: {
                userId: user.id,
              },
            },
            courseInstructors: true,
          },
        },
        modules: {
          where: { deletedAt: null },
          orderBy: { position: 'asc' },
          select: {
            lessons: {
              where: { deletedAt: null },
              orderBy: { position: 'asc' },
              select: {
                duration: true,
              },
            },
            _count: {
              select: {
                lessons: {
                  where: { deletedAt: null },
                },
              },
            },
          },
        },
      },
    });
  }, 'Get enrolled courses for student');

  return courses.map(course => ({
    id: course.id,
    title: course.title,
    thumbnailUrl: course.thumbnailUrl,
    level: course.level,
    language: course.language,
    ratingAverage: Number(course.ratingAverage ?? 0),
    originalPrice: Number(course.originalPrice),
    discountPrice: course.discountPrice === null ? null : Number(course.discountPrice),
    status: course.status,
    createdAt: course.createdAt,
    createdBy: {
      displayName: course.createdBy?.displayName ?? 'AloSkill Instructor',
      avatarUrl: course.createdBy?.user.avatarUrl ?? null,
    },
    category: course.category,
    courseInstructors: course.courseInstructors.map(item => ({
      role: item.role,
      displayName: item.instructor.displayName,
      avatarUrl: item.instructor.user.avatarUrl,
    })),
    modules: course.modules,
    _count: course._count,
    lessonProgress: course.LessonProgress,
    enrollments: [{ userId: user.id }],
  }));
};

const getAllCoursesForPublic = async (req: Request) => {
  const { isHome } = req.query;
  // Signed-in visitors see only their own enrollment (for the "Enrolled" badge);
  // anonymous visitors see none, so the public list never exposes other users' ids.
  const viewerId = typeof req.user?.id === 'string' ? req.user.id : null;
  const getCourses = await executeDbOperation(async prisma => {
    return await prisma.course.findMany({
      where: {
        status: CourseStatus.PUBLISHED,
        deletedAt: null,
        ...(isHome && { ratingAverage: { gte: 2 } }),
      },
      orderBy: [{ createdAt: 'desc' }],
      select: {
        id: true,
        title: true,
        thumbnailUrl: true,
        originalPrice: true,
        discountPrice: true,
        status: true,
        language: true,
        ratingAverage: true,
        level: true,
        createdAt: true,
        category: {
          select: {
            name: true,
          },
        },
        createdBy: {
          select: {
            displayName: true,
            user: { select: { avatarUrl: true } },
          },
        },
        _count: {
          select: {
            enrollments: true,
            reviews: true,
          },
        },
        modules: {
          where: { deletedAt: null },
          select: {
            lessons: {
              where: { deletedAt: null },
              select: {
                duration: true,
              },
            },
            _count: {
              select: {
                lessons: true,
              },
            },
          },
        },
        enrollments: {
          // `id: ''` matches nothing, so anonymous requests get an empty list.
          where: viewerId ? { userId: viewerId } : { id: '' },
          select: {
            userId: true,
          },
        },
      },
    });
  }, 'Get All Associated Courses for Public view');

  // An empty catalogue is a valid answer, not a server error.
  return getCourses;
};

const getAllCoursesForAdminDashboardStudentView = async (req: Request) => {
  const user = req.user;
  if (!user.email) {
    throw new Error('User email not found in request');
  }

  const userProfile = await executeDbOperation(async prisma => {
    return await prisma.user.findUnique({
      where: { email: user.email, deletedAt: null, status: UserStatus.ACTIVE },
      include: { assignedRole: true },
    });
  });
  if (!userProfile) {
    throw new Error('Unauthorized: User profile not found.');
  }
  const isAuthorized = userProfile.assignedRole.some(r => r.role === 'ADMIN');
  if (!isAuthorized) {
    throw new Error('Security Violation: Only Admins can see this status');
  }

  const courses = await executeDbOperation(async prisma => {
    return await prisma.course.findMany({
      where: {
        status: 'PUBLISHED',
      },
      select: {
        id: true,
        title: true,
        discountPrice: true,
        originalPrice: true,
        category: {
          select: {
            name: true,
          },
        },
        createdBy: {
          select: {
            displayName: true,
          },
        },
      },
    });
  });

  if (courses.length === 0) {
    throw new Error('No courses found');
  }
  return courses;
};

const getSingleCourseForPublicView = async (req: Request) => {
  const courseId = typeof req.params.courseId === 'string' ? req.params.courseId : undefined;

  if (!courseId) {
    throw new Error('Invalid Course ID');
  }

  const getCourseDetails = await executeDbOperation(async prisma => {
    return await prisma.course.findUnique({
      where: { id: courseId, deletedAt: null },
      select: {
        id: true,
        title: true,
        description: true,
        thumbnailUrl: true,
        trailerUrl: true,
        createdAt: true,
        updatedAt: true,
        level: true,
        language: true,
        originalPrice: true,
        discountPrice: true,
        discountPercent: true,
        isDiscountActive: true,
        discountEndDate: true,
        ratingAverage: true,
        ratingCount: true,
        enrollmentCount: true,
        moduleCount: true,

        courseInstructors: {
          select: {
            instructorId: true,
            instructor: {
              select: {
                userId: true,
                ratingAverage: true,
                displayName: true,
                bio: true,
                expertise: true,
                ownedCourses: {
                  select: {
                    enrollmentCount: true,
                  },
                },
                user: {
                  select: {
                    avatarUrl: true,
                  },
                },
              },
            },
          },
        },

        reviews: {
          where: { deletedAt: null, flagged: false },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            rating: true,
            title: true,
            body: true,
            createdAt: true,
            user: {
              select: {
                studentProfile: { select: { displayName: true } },
                instructorProfile: { select: { displayName: true } },
                avatarUrl: true,
              },
            },
          },
        },

        modules: {
          where: { deletedAt: null },
          select: {
            title: true,
            position: true,
            lessons: {
              where: { deletedAt: null },
              select: {
                position: true,
                contentUrl: true,
                title: true,
                type: true,
                duration: true,
                files: {
                  select: {
                    name: true,
                  },
                },
              },
            },
          },
        },

        category: {
          select: {
            name: true,
          },
        },
      },
    });
  }, 'Get Specific Course Data');

  if (!getCourseDetails) {
    throw new Error('Course Not Found');
  }

  const formatCourseData = (course: typeof getCourseDetails) => {
    let totalDuration = 0;
    let totalFiles = 0;
    let totalArticles = 0;

    course.modules.forEach(module => {
      module.lessons.forEach(lesson => {
        if (lesson.type === 'ARTICLE') {
          totalArticles++;
        }
        totalFiles += lesson.files.length;
        totalDuration += lesson.duration ?? 0;
      });
    });

    const distribution: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    course.reviews.forEach(r => {
      distribution[r.rating]++;
    });

    const totalReviews = course.reviews.length;
    const ratingStats = Object.keys(distribution).map(star => {
      const starNum = Number(star);
      return {
        star: starNum,
        count: distribution[starNum],
        percentage: `${(totalReviews > 0 ? (distribution[starNum] / totalReviews) * 100 : 0).toFixed(0)}%`,
      };
    });
    const hours = Math.floor(totalDuration / 3600);
    const minutes = Math.floor((totalDuration % 3600) / 60);
    const totalDurationInFormatted = `${hours}:${minutes.toString().padStart(2, '0')} mins`;
    return {
      id: course.id,
      title: course.title,
      description: course.description,
      thumbnailUrl: course.thumbnailUrl,
      trailerUrl: course.trailerUrl,
      originalPrice: course.originalPrice,
      discountPrice: course.discountPrice,
      discountPercent: course.discountPercent,
      discountEndDate: course.discountEndDate,
      isDiscountActive: course.isDiscountActive,
      language: course.language,
      level: course.level,
      ratingAverage:
        totalReviews > 0
          ? Math.round(
              (course.reviews.reduce((sum, review) => sum + review.rating, 0) / totalReviews) * 10
            ) / 10
          : 0,
      ratingCount: totalReviews,
      enrollmentCount: course.enrollmentCount,
      createdAt: course.createdAt,
      updatedAt: course.updatedAt,
      category: course.category?.name,
      courseInstructors: course.courseInstructors.map(i => ({
        instructorId: i.instructorId,
        userId: i.instructor.userId,
        bio:
          i.instructor.bio.length >= 150
            ? `${i.instructor.bio.substring(0, 150)}...`
            : i.instructor.bio,
        rating: i.instructor.ratingAverage,
        expertise: i.instructor.expertise,
        totalStudents: i.instructor.ownedCourses.reduce((a, b) => b.enrollmentCount + a, 0),
        totalCourses: i.instructor.ownedCourses.length,
        displayName: i.instructor.displayName,
        avatarUrl: i.instructor.user.avatarUrl,
      })),
      reviews: course.reviews.map(review => ({
        id: review.id,
        rating: review.rating,
        title: review.title,
        body: review.body,
        createdAt: review.createdAt,
        userDisplayName:
          review.user.studentProfile?.displayName ??
          review.user.instructorProfile?.displayName ??
          'AloSkill Learner',
        avatarUrl: review.user.avatarUrl,
        verifiedEnrollment: true,
      })),
      content: {
        totalModules: course.moduleCount,
        totalLessons: course.modules.reduce((a, b) => b.lessons.length + a, 0),
        totalDuration: totalDurationInFormatted,
        totalArticles,
        totalFiles,
      },
      modules: course.modules.map(m => {
        const totalSeconds = m.lessons.reduce((a, b) => (b.duration ?? 0) + a, 0);
        const totalDurationForModule = `${Math.floor(totalSeconds / 3600)}:${Math.floor(
          (totalSeconds % 3600) / 60
        )
          .toString()
          .padStart(2, '0')}`;
        return {
          title: m.title,
          duration: totalDurationForModule,
          lessons: m.lessons.map(l => {
            const totalLessonDuration = l.duration ?? 0;
            const totalDurationForLesson = `${Math.floor(totalLessonDuration / 3600)}:${Math.floor(
              (totalLessonDuration % 3600) / 60
            )
              .toString()
              .padStart(2, '0')}`;
            return {
              title: l.title,
              duration: totalDurationForLesson,
              type: l.type,
              contentUrl: m.position === 1 && l.position < 3 ? l.contentUrl : null,
            };
          }),
        };
      }),
      ratingBreakdown: ratingStats,
    };
  };
  return formatCourseData(getCourseDetails);
};

type CourseReviewRow = {
  id: string;
  rating: number;
  title: string | null;
  body: string | null;
  createdAt: Date;
  course?: { id: string; title: string } | null;
  user: {
    avatarUrl: string | null;
    studentProfile: { displayName: string } | null;
    instructorProfile: { displayName: string } | null;
  };
};

const formatCourseReview = (review: CourseReviewRow) => ({
  id: review.id,
  courseId: review.course?.id ?? null,
  courseTitle: review.course?.title ?? null,
  rating: review.rating,
  title: review.title,
  body: review.body,
  createdAt: review.createdAt,
  userDisplayName:
    review.user.studentProfile?.displayName ??
    review.user.instructorProfile?.displayName ??
    'AloSkill Learner',
  avatarUrl: review.user.avatarUrl,
  verifiedEnrollment: true,
});

export const refreshInstructorCourseRatings = async (
  tx: Prisma.TransactionClient,
  instructorIds: string[]
) => {
  for (const instructorId of [...new Set(instructorIds.filter(Boolean))]) {
    const aggregate = await tx.review.aggregate({
      where: {
        deletedAt: null,
        flagged: false,
        course: {
          is: {
            deletedAt: null,
            OR: [{ createdById: instructorId }, { courseInstructors: { some: { instructorId } } }],
          },
        },
      },
      _avg: { rating: true },
      _count: { _all: true },
    });

    const average = Number(aggregate._avg.rating ?? 0);
    await tx.instructorProfile.update({
      where: { id: instructorId },
      data: {
        ratingAverage: Math.round(average * 10) / 10,
        ratingCount: aggregate._count._all,
      },
    });
  }
};

const getCourseReviews = async (req: Request) => {
  const courseId = req.params.courseId as string;
  const requestedPage = Number(req.query.page ?? 1);
  const requestedLimit = Number(req.query.limit ?? 10);
  const page = Number.isFinite(requestedPage) && requestedPage > 0 ? Math.floor(requestedPage) : 1;
  const limit =
    Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), 30)
      : 10;

  if (!courseId) {
    throw new Error('Course ID is required.');
  }

  return await executeDbOperation(async prisma => {
    const course = await prisma.course.findFirst({
      where: { id: courseId, status: CourseStatus.PUBLISHED, deletedAt: null },
      select: { id: true },
    });

    if (!course) {
      throw new Error('Course not found or not published.');
    }

    const where: Prisma.ReviewWhereInput = {
      courseId,
      deletedAt: null,
      flagged: false,
    };

    const [reviews, aggregate] = await Promise.all([
      prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          rating: true,
          title: true,
          body: true,
          createdAt: true,
          course: { select: { id: true, title: true } },
          user: {
            select: {
              avatarUrl: true,
              studentProfile: { select: { displayName: true } },
              instructorProfile: { select: { displayName: true } },
            },
          },
        },
      }),
      prisma.review.aggregate({
        where,
        _avg: { rating: true },
        _count: { _all: true },
      }),
    ]);

    const average = Number(aggregate._avg.rating ?? 0);
    const total = aggregate._count._all;

    return {
      items: reviews.map(review => formatCourseReview(review)),
      summary: { average: Math.round(average * 10) / 10, count: total },
      pagination: { page, limit, total, hasMore: page * limit < total },
    };
  }, 'Get Course Reviews');
};

const getCourseReviewStatus = async (req: Request) => {
  const courseId = req.params.courseId as string;
  const userId = await getAuthenticatedUserId(req);

  return await executeDbOperation(async prisma => {
    const [user, course, enrollment, existingReview] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId, deletedAt: null, status: UserStatus.ACTIVE },
        select: { id: true, instructorProfile: { select: { id: true } } },
      }),
      prisma.course.findFirst({
        where: { id: courseId, status: CourseStatus.PUBLISHED, deletedAt: null },
        select: {
          id: true,
          createdById: true,
          courseInstructors: { select: { instructorId: true } },
        },
      }),
      prisma.enrollment.findFirst({
        where: {
          userId,
          courseId,
          deletedAt: null,
          status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
        },
        select: { id: true },
      }),
      prisma.review.findFirst({
        where: { userId, courseId, deletedAt: null },
        select: { id: true, rating: true, title: true, body: true, createdAt: true, flagged: true },
      }),
    ]);

    if (!user) {
      throw new Error('Unauthorized: User profile not found.');
    }
    if (!course) {
      throw new Error('Course not found or not published.');
    }

    const instructorId = user.instructorProfile?.id;
    const teachesCourse = Boolean(
      instructorId &&
      (course.createdById === instructorId ||
        course.courseInstructors.some(item => item.instructorId === instructorId))
    );

    return {
      canReview: Boolean(enrollment) && !teachesCourse,
      hasEnrollment: Boolean(enrollment),
      teachesCourse,
      existingReview,
      reason: teachesCourse
        ? 'Instructors cannot review a course they teach.'
        : !enrollment
          ? 'Only enrolled learners can review this course.'
          : null,
    };
  }, 'Get Course Review Status');
};

const submitCourseReview = async (req: Request) => {
  const courseId = req.params.courseId as string;
  const userId = await getAuthenticatedUserId(req);
  const { rating, title, body } = req.body as { rating: number; title?: string; body: string };

  return await executeDbOperation(async prisma => {
    return await prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({
        where: { id: userId, deletedAt: null, status: UserStatus.ACTIVE },
        select: { id: true, instructorProfile: { select: { id: true } } },
      });
      if (!user) {
        throw new Error('Unauthorized: User profile not found.');
      }

      const course = await tx.course.findFirst({
        where: { id: courseId, status: CourseStatus.PUBLISHED, deletedAt: null },
        select: {
          id: true,
          title: true,
          createdById: true,
          courseInstructors: { select: { instructorId: true } },
        },
      });
      if (!course) {
        throw new Error('Course not found or not published.');
      }

      const instructorId = user.instructorProfile?.id;
      const teachesCourse = Boolean(
        instructorId &&
        (course.createdById === instructorId ||
          course.courseInstructors.some(item => item.instructorId === instructorId))
      );
      if (teachesCourse) {
        throw new Error('Instructors cannot review a course they teach.');
      }

      const enrollment = await tx.enrollment.findFirst({
        where: {
          userId,
          courseId,
          deletedAt: null,
          status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
        },
        select: { id: true },
      });
      if (!enrollment) {
        throw new Error('Only enrolled learners can review this course.');
      }

      const existingReview = await tx.review.findFirst({
        where: { userId, courseId, deletedAt: null },
        select: { id: true },
      });

      const reviewSelect = {
        id: true,
        rating: true,
        title: true,
        body: true,
        createdAt: true,
        course: { select: { id: true, title: true } },
        user: {
          select: {
            avatarUrl: true,
            studentProfile: { select: { displayName: true } },
            instructorProfile: { select: { displayName: true } },
          },
        },
      } as const;

      const review = existingReview
        ? await tx.review.update({
            where: { id: existingReview.id },
            data: { rating, title: title?.trim() ?? null, body: body.trim() },
            select: reviewSelect,
          })
        : await tx.review.create({
            data: {
              userId,
              courseId,
              rating,
              title: title?.trim() ?? null,
              body: body.trim(),
            },
            select: reviewSelect,
          });

      if (!existingReview) {
        await tx.user.update({
          where: { id: userId },
          data: { reviewCount: { increment: 1 } },
        });
        queueLearnerSync(userId);
      }

      const aggregate = await tx.review.aggregate({
        where: { courseId, deletedAt: null, flagged: false },
        _avg: { rating: true },
        _count: { _all: true },
      });
      const average = Math.round(Number(aggregate._avg.rating ?? 0) * 10) / 10;

      await tx.course.update({
        where: { id: courseId },
        data: {
          ratingAverage: average,
          ratingCount: aggregate._count._all,
          reviewCount: aggregate._count._all,
        },
      });

      await refreshInstructorCourseRatings(tx, [
        course.createdById ?? '',
        ...course.courseInstructors.map(item => item.instructorId),
      ]);

      return {
        review: formatCourseReview(review),
        summary: { average, count: aggregate._count._all },
        updated: Boolean(existingReview),
      };
    });
  }, 'Submit Course Review');
};

const getCourseTestimonials = async (req: Request) => {
  const requestedLimit = Number(req.query.limit ?? 6);
  const limit =
    Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), 12)
      : 6;

  return await executeDbOperation(async prisma => {
    const reviews = await prisma.review.findMany({
      where: {
        courseId: { not: null },
        deletedAt: null,
        flagged: false,
        body: { not: null },
        course: { is: { status: CourseStatus.PUBLISHED, deletedAt: null } },
      },
      orderBy: [{ createdAt: 'desc' }],
      take: limit,
      select: {
        id: true,
        rating: true,
        title: true,
        body: true,
        createdAt: true,
        course: { select: { id: true, title: true } },
        user: {
          select: {
            avatarUrl: true,
            studentProfile: { select: { displayName: true } },
            instructorProfile: { select: { displayName: true } },
          },
        },
      },
    });

    return reviews.map(review => formatCourseReview(review));
  }, 'Get Course Testimonials');
};

const getSingleCourseForPaidView = async (req: Request) => {
  if (req.params.userId !== (await identity(req))) {
    throw new AppError('Access denied.', 403);
  }
  const { courseId, userId } = req.params;

  if (!courseId || !userId) {
    throw new Error('Required data not found for this request');
  }
  if (typeof courseId !== 'string') {
    throw new Error('A valid Course ID must be provided');
  }
  if (typeof userId !== 'string') {
    throw new Error('A valid User ID must be provided');
  }
  const getCourseDetails = await executeDbOperation(async prisma => {
    return await prisma.course.findFirst({
      where: {
        id: courseId,
        enrollments: {
          some: {
            userId,
            status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
            deletedAt: null,
          },
        },
        deletedAt: null,
      },
      select: {
        id: true,
        title: true,
        createdAt: true,
        updatedAt: true,

        modules: {
          where: { deletedAt: null },
          orderBy: { position: 'asc' },
          select: {
            title: true,
            position: true,
            lessons: {
              where: { deletedAt: null },
              orderBy: { position: 'asc' },
              select: {
                id: true,
                position: true,
                contentUrl: true,
                title: true,
                description: true,
                notes: true,
                type: true,
                duration: true,
                assignment: true,
                quiz: { select: { id: true, isActive: true, title: true, description: true, duration: true, passingScore: true, attemptsAllowed: true, _count: { select: { questions: true } } } },
                files: {
                  select: {
                    name: true,
                    url: true,
                  },
                },
                progressRecords: {
                  where: {
                    userId,
                  },
                  select: {
                    completed: true,
                    progressValue: true,
                    lastPosition: true,
                    lastViewedAt: true,
                    completedAt: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  }, 'Get Specific Course Data for paid view');

  if (!getCourseDetails) {
    throw new Error('Course not found or you are not enrolled.');
  }

  const totalDurationSeconds = getCourseDetails.modules.reduce((acc, mod) => {
    return acc + mod.lessons.reduce((lAcc, lesson) => lAcc + (lesson.duration ?? 0), 0);
  }, 0);

  const hours = Math.floor(totalDurationSeconds / 3600);
  const minutes = Math.floor((totalDurationSeconds % 3600) / 60);
  const formattedDuration = `${hours}h ${minutes.toString().padStart(2, '0')}m`;

  return {
    id: getCourseDetails.id,
    title: getCourseDetails.title,
    createdAt: getCourseDetails.createdAt,
    updatedAt: getCourseDetails.updatedAt,
    content: {
      totalLessons: getCourseDetails.modules.reduce((acc, m) => acc + m.lessons.length, 0),
      totalDuration: formattedDuration,
    },
    modules: getCourseDetails.modules.map(m => {
      const totalSeconds = m.lessons.reduce((acc, l) => acc + (l.duration ?? 0), 0);
      const totalDurationForModule = `${Math.floor(totalSeconds / 3600)}:${Math.floor(
        (totalSeconds % 3600) / 60
      )
        .toString()
        .padStart(2, '0')}`;
      return {
        isExpanded: false,
        position: m.position,
        title: m.title,
        moduleDuration: totalDurationForModule,
        lessons: m.lessons.map(l => {
          const totalLessonDuration = l.duration ?? 0;
          const totalDurationForLesson = `${Math.floor(totalLessonDuration / 3600)}:${Math.floor(
            (totalLessonDuration % 3600) / 60
          )
            .toString()
            .padStart(2, '0')}`;
          return {
            id: l.id,
            position: l.position,
            title: l.title,
            description: l.description,
            notes: l.notes,
            duration: totalDurationForLesson,
            type: l.type,
            assignment: l.assignment,
            quiz: l.quiz?.isActive ? { id: l.quiz.id, title: l.quiz.title, description: l.quiz.description, duration: l.quiz.duration, passingScore: l.quiz.passingScore, attemptsAllowed: l.quiz.attemptsAllowed, questionCount: l.quiz._count.questions } : null,
            contentUrl: l.contentUrl,
            files: l.files,
            lessonProgress: l.progressRecords,
          };
        }),
      };
    }),
  };
};

const getSingleCourseForInstructorView = async (req: Request) => {
  const { courseId } = req.params;

  if (typeof courseId !== 'string') {
    throw new Error('Valid Course ID must be provided as a string');
  }

  const oneWeekAgo = new Date();
  oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);

  const getCourseDetails = await executeDbOperation(async prisma => {
    return await prisma.course.findUnique({
      where: { id: courseId, deletedAt: null },
      select: {
        title: true,
        createdAt: true,
        updatedAt: true,
        description: true,
        level: true,
        language: true,
        views: true,
        thumbnailUrl: true,
        originalPrice: true,
        discountPrice: true,
        isDiscountActive: true,
        currency: true,
        ratingAverage: true,
        ratingCount: true,
        enrollmentCount: true,

        createdBy: {
          select: {
            displayName: true,
            user: { select: { avatarUrl: true } },
          },
        },
        courseInstructors: {
          select: {
            role: true,
            instructor: {
              select: {
                displayName: true,
                user: { select: { avatarUrl: true } },
              },
            },
          },
        },

        reviews: {
          select: {
            rating: true,
            body: true,
            createdAt: true,
            user: {
              select: {
                studentProfile: { select: { displayName: true } },
                avatarUrl: true,
              },
            },
          },
        },

        modules: {
          where: { deletedAt: null },
          select: {
            lessons: {
              where: { deletedAt: null },
              select: {
                type: true,
                duration: true,
                files: true,
                quiz: {
                  select: {
                    duration: true,
                  },
                },
              },
            },
          },
        },

        category: {
          select: {
            name: true,
          },
        },
        tags: {
          select: {
            tag: {
              select: {
                name: true,
              },
            },
          },
        },
        _count: {
          select: {
            wishlistedBy: true,
            enrollments: {
              where: {
                startedAt: {
                  gte: oneWeekAgo,
                },
              },
            },
          },
        },
      },
    });
  }, 'Get Specific Course Data');

  if (!getCourseDetails) {
    throw new Error('Course Not Found');
  }

  const formatCourseData = (course: typeof getCourseDetails) => {
    let totalVideoCount = 0;
    let totalDuration = 0;
    let totalFiles = 0;

    course.modules.forEach(module => {
      module.lessons.forEach(lesson => {
        if (lesson.type === 'VIDEO') {
          totalVideoCount++;
          totalDuration += lesson.duration ?? 0;
        }
        if (lesson.type === 'ARTICLE') {
          totalDuration += lesson.duration ?? 0;
        }
        if (lesson.type === 'QUIZ') {
          totalDuration += lesson.duration ?? 0;
        }
        totalFiles += lesson.files.length;
      });
    });

    const distribution: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    course.reviews.forEach(r => {
      distribution[r.rating]++;
    });

    const totalReviews = course.reviews.length;
    const ratingStats = Object.keys(distribution).map(star => {
      const starNum = Number(star);
      return {
        star: starNum,
        count: distribution[starNum],
        percentage: `${((distribution[starNum] / totalReviews) * 100).toFixed(0)}%`,
      };
    });
    const hours = Math.floor(totalDuration / 3600);
    const minutes = Math.floor((totalDuration % 3600) / 60);
    const totalDurationInFormatted = `${hours}:${minutes.toString().padStart(2, '0')} mins`;

    return {
      title: course.title,
      originalPrice: course.originalPrice,
      discountPrice: course.discountPrice,
      objective: course.description ? JSON.parse(course.description).objectives : [],
      isDiscountActive: course.isDiscountActive,
      currency: course.currency,
      enrollmentCount: course.enrollmentCount,
      enrolledLastWeek: course._count.enrollments,
      language: course.language,
      thumbnailUrl: course.thumbnailUrl,
      level: course.level,
      ratingAverage: course.ratingAverage,
      ratingCount: course.ratingCount,
      views: course.views,
      createdAt: course.createdAt,
      updatedAt: course.updatedAt,
      tags: course.tags.map(t => t.tag.name),
      category: course.category?.name,
      totalWishListed: course._count.wishlistedBy,
      createdBy: {
        displayName: course.createdBy?.displayName,
        avatarUrl: course.createdBy?.user.avatarUrl,
      },
      courseInstructors: course.courseInstructors.map(i => ({
        role: i.role,
        displayName: i.instructor.displayName,
        avatarUrl: i.instructor.user.avatarUrl,
      })),
      reviews: course.reviews.map(review => ({
        rating: review.rating,
        body: review.body,
        createdAt: review.createdAt,
        userDisplayName: review.user.studentProfile?.displayName,
        avatarUrl: review.user.avatarUrl,
      })),
      content: {
        totalVideos: totalVideoCount,
        totalDuration: totalDurationInFormatted,
        totalFiles,
      },
      ratingBreakdown: ratingStats,
    };
  };
  return formatCourseData(getCourseDetails);
};

const getSingleCourseForInstructorEdit = async (req: Request) => {
  await assertCourseEditor(req, String(req.params.courseId));
  const { courseId } = req.params;

  if (typeof courseId !== 'string') {
    throw new Error('Valid Course ID must be provided as a string');
  }

  const getCourseDetails = await executeDbOperation(async prisma => {
    return await prisma.course.findUnique({
      where: { id: courseId, deletedAt: null },
      select: {
        id: true,
        defaultHosting: true,
        title: true,
        slug: true,
        description: true,
        welcomeMessage: true,
        congratulationsMessage: true,
        originalPrice: true,
        discountPrice: true,
        discountEndDate: true,
        language: true,
        level: true,
        thumbnailUrl: true,
        trailerUrl: true,
        status: true,
        category: {
          select: {
            name: true,
          },
        },
        tags: {
          select: {
            tag: {
              select: {
                name: true,
              },
            },
          },
        },
        courseInstructors: {
          select: {
            instructor: {
              select: {
                displayName: true,
              },
            },
            role: true,
            instructorId: true,
          },
        },
        modules: {
          where: { deletedAt: null },
          select: {
            id: true,
            title: true,
            position: true,
            lessons: {
              where: { deletedAt: null },
              select: {
                id: true,
                hostingType: true,
                videoUploadJobId: true,
                title: true,
                position: true,
                type: true,
                notes: true,
                description: true,
                contentUrl: true,
                contentName: true,
                duration: true,
                assignment: true,
                files: {
                  select: {
                    url: true,
                    name: true,
                  },
                },
                quiz: {
                  select: {
                    isActive: true,
                    title: true,
                    description: true,
                    passingScore: true,
                    duration: true,
                    attemptsAllowed: true,
                    questions: {
                      select: {
                        text: true,
                        type: true,
                        position: true,
                        points: true,
                        options: {
                          select: {
                            position: true,
                            text: true,
                            isCorrect: true,
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }, 'Get Specific Course Data for Edit');

  if (!getCourseDetails) {
    throw new Error('Course Not Found');
  }

  const formatCourseData = (course: typeof getCourseDetails) => {
    return {
      ...course,
      welcomeMessage: course.welcomeMessage ?? undefined,
      congratulationsMessage: course.welcomeMessage ?? undefined,
      category: '',
      subCategory: course.category?.name,
      tags: course.tags.map(t => t.tag.name),
      courseInstructors: course.courseInstructors.map(ci => ({
        instructorId: ci.instructorId,
        displayName: ci.instructor.displayName,
        role: ci.role,
      })),
      modules: course.modules.map(m => ({
        id: m.id,
        title: m.title,
        position: m.position,
        lessons: m.lessons.map(l => ({
          id: l.id,
          hostingType: l.hostingType,
          videoUploadJobId: l.videoUploadJobId,
          freeHostingAcknowledged: l.hostingType === 'FREE',
          title: l.title,
          position: l.position,
          notes: l.notes ?? undefined,
          description: l.description ?? '',
          type: l.type,
          contentUrl: {
            name: l.contentName ?? '',
            url: l.contentUrl ?? '',
          },
          files: l.files.map(f => ({
            url: f.url,
            name: f.name,
          })),
          duration: l.duration,
          assignment: l.assignment ?? undefined,
          quiz: l.quiz?.isActive
            ? {
                title: l.quiz.title,
                description: l.quiz.description,
                duration: l.quiz.duration || undefined,
                passingScore: l.quiz.passingScore,
                attemptsAllowed: l.quiz.attemptsAllowed,
                questions: l.quiz.questions.map(q => ({
                  position: q.position,
                  text: q.text,
                  type: q.type,
                  points: q.points,
                  options: q.options.map(o => ({
                    position: o.position,
                    text: o.text,
                    isCorrect: o.isCorrect,
                  })),
                })),
              }
            : undefined,
        })),
      })),
    };
  };
  return formatCourseData(getCourseDetails);
};

const getSingleCourseForCheckout = async (req: Request) => {
  const courseId = req.params.courseId as string;

  if (!courseId) {
    throw new Error('Course ID is required.');
  }

  const userId = await getAuthenticatedUserId(req);

  const checkoutData = await executeDbOperation(async prisma => {
    const [course, instructorProfile] = await Promise.all([
      prisma.course.findUnique({
        where: { id: courseId, status: CourseStatus.PUBLISHED, deletedAt: null },
        select: {
          id: true,
          title: true,
          thumbnailUrl: true,
          createdById: true,
          category: {
            select: {
              name: true,
            },
          },
          discountPrice: true,
          isDiscountActive: true,
          discountEndDate: true,
          originalPrice: true,
          courseInstructors: {
            select: {
              instructorId: true,
            },
          },
        },
      }),
      prisma.instructorProfile.findFirst({
        where: {
          userId,
          deletedAt: null,
        },
        select: {
          id: true,
        },
      }),
    ]);

    return { course, instructorProfile };
  }, 'Get Single Course for Checkout');

  const { course, instructorProfile } = checkoutData;

  if (!course) {
    throw new Error('Course not found or not published.');
  }

  if (
    instructorProfile &&
    (course.createdById === instructorProfile.id ||
      course.courseInstructors.some(item => item.instructorId === instructorProfile.id))
  ) {
    throw new Error('You cannot purchase a course that you teach.');
  }

  return {
    id: course.id,
    title: course.title,
    thumbnailUrl: course.thumbnailUrl,
    category: course.category?.name,
    originalPrice: Number(course.originalPrice),
    discountPrice: Number(effectiveCoursePrice(course)) < Number(course.originalPrice) ? Number(effectiveCoursePrice(course)) : undefined,
  };
};

const getInstructorEarnings = (req: Request) => financeService.myOverview(req);

const getInstructorDashboardData = async (req: Request) => {
  const userId = await getAuthenticatedUserId(req);

  return await executeDbOperation(async prisma => {
    const instructor = await prisma.instructorProfile.findFirst({
      where: {
        userId,
        deletedAt: null,
      },
      select: {
        id: true,
        userId: true,
        displayName: true,
        user: { select: { avatarUrl: true } },
        authorProfile: { select: { id: true } },
      },
    });

    if (!instructor) {
      throw new Error('Instructor profile not found');
    }

    // Dashboard course counts mirror "My Courses": owned courses plus courses where this user is
    // explicitly assigned as a co-instructor.
    const associatedCourses = await prisma.course.findMany({
      where: {
        deletedAt: null,
        OR: [
          { createdById: instructor.id },
          { courseInstructors: { some: { instructorId: instructor.id } } },
        ],
      },
      select: {
        id: true,
        title: true,
        status: true,
        enrollmentCount: true,
        ratingAverage: true,
        ratingCount: true,
        views: true,
        thumbnailUrl: true,
        totalRevenueAmount: true,
        createdAt: true,
        createdById: true,
      },
      orderBy: [{ enrollmentCount: 'desc' }, { createdAt: 'desc' }],
    });

    const courseIds = associatedCourses.map(course => course.id);
    const ownedCourseIds = associatedCourses
      .filter(course => course.createdById === instructor.id)
      .map(course => course.id);

    const ownedBookFilter: Prisma.BookWhereInput = {
      deletedAt: null,
      OR: [
        { ownerId: instructor.userId },
        ...(instructor.authorProfile?.id ? [{ authorProfileId: instructor.authorProfile.id }] : []),
      ],
    };

    const paidSaleFilter: Prisma.OrderItemWhereInput = {
      status: { not: OrderItemStatus.REFUNDED },
      price: { gt: 0 },
      OR: [{ courseId: { in: ownedCourseIds } }, { book: { is: ownedBookFilter } }, { product: { ownerId: instructor.userId } }],
      order: {
        status: { not: OrderStatus.REFUNDED },
        OR: [
          { status: OrderStatus.PAID },
          { status: OrderStatus.DELIVERED },
          {
            AND: [
              { paymentMethod: { not: PaymentMethod.CASH_ON_DELIVERY } },
              {
                status: {
                  in: [OrderStatus.PROCESSING, OrderStatus.SHIPPED, OrderStatus.OUT_FOR_DELIVERY],
                },
              },
            ],
          },
          {
            paymentTransactions: {
              some: {
                status: TransactionStatus.SUCCEEDED,
                type: TransactionType.PURCHASE,
                deletedAt: null,
              },
            },
          },
        ],
      },
    };

    const [activeEnrollments, allStudents, latestEnrollments, reviews, latestReviews, paidItems] =
      await Promise.all([
        prisma.enrollment.count({
          where: {
            courseId: { in: courseIds },
            status: EnrollmentStatus.ACTIVE,
            deletedAt: null,
          },
        }),
        prisma.enrollment.findMany({
          where: {
            courseId: { in: courseIds },
            status: { in: [EnrollmentStatus.ACTIVE, EnrollmentStatus.COMPLETED] },
            deletedAt: null,
          },
          distinct: ['userId'],
          select: { userId: true },
        }),
        prisma.enrollment.findMany({
          where: {
            courseId: { in: courseIds },
            deletedAt: null,
          },
          select: {
            id: true,
            startedAt: true,
            course: { select: { id: true, title: true } },
            user: {
              select: {
                avatarUrl: true,
                studentProfile: { select: { displayName: true } },
              },
            },
          },
          orderBy: { startedAt: 'desc' },
          take: 8,
        }),
        prisma.review.findMany({
          where: {
            courseId: { in: courseIds },
            deletedAt: null,
          },
          select: { rating: true },
        }),
        prisma.review.findMany({
          where: {
            courseId: { in: courseIds },
            deletedAt: null,
          },
          select: {
            id: true,
            rating: true,
            title: true,
            body: true,
            createdAt: true,
            course: { select: { id: true, title: true } },
            user: {
              select: {
                avatarUrl: true,
                studentProfile: { select: { displayName: true } },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 6,
        }),
        prisma.orderItem.findMany({
          where: paidSaleFilter,
          select: {
            id: true,
            price: true,
            quantity: true,
            createdAt: true,
            course: { select: { id: true, title: true } },
            book: { select: { id: true, title: true } },
            product: { select: { id: true, title: true } },
            order: {
              select: {
                status: true,
                createdAt: true,
                updatedAt: true,
                paymentTransactions: {
                  where: {
                    status: TransactionStatus.SUCCEEDED,
                    type: TransactionType.PURCHASE,
                    deletedAt: null,
                  },
                  select: { createdAt: true },
                  orderBy: { createdAt: 'desc' },
                  take: 1,
                },
                user: {
                  select: {
                    avatarUrl: true,
                    studentProfile: { select: { displayName: true } },
                  },
                },
              },
            },
          },
          orderBy: { createdAt: 'desc' },
        }),
      ]);

    // OrderItem.price is stored as the line total in the current checkout flows.
    // quantity is still used for units sold, but must not be multiplied into revenue again.
    const amountForItem = (item: { price: unknown }) => Number(item.price);

    const paidAtForItem = (item: (typeof paidItems)[number]) =>
      item.order.paymentTransactions[0]?.createdAt ??
      (item.order.status === OrderStatus.DELIVERED ? item.order.updatedAt : item.order.createdAt);

    const totalRevenue = paidItems.reduce((sum, item) => sum + amountForItem(item), 0);
    const totalViews = associatedCourses.reduce((sum, course) => sum + course.views, 0);
    const totalBooksSold = paidItems.reduce(
      (sum, item) => sum + (item.book ? item.quantity : 0),
      0
    );

    const ratingCount = reviews.length;
    const ratingTotal = reviews.reduce((sum, review) => sum + review.rating, 0);
    const overallRating = ratingCount > 0 ? Number((ratingTotal / ratingCount).toFixed(1)) : 0;

    const ratingDistribution = [5, 4, 3, 2, 1].map(star => {
      const count = reviews.filter(review => review.rating === star).length;
      return {
        star,
        count,
        percentage: ratingCount > 0 ? Math.round((count / ratingCount) * 100) : 0,
      };
    });

    const courseRevenue = new Map<string, number>();
    for (const item of paidItems) {
      if (!item.course?.id) {
        continue;
      }
      courseRevenue.set(
        item.course.id,
        (courseRevenue.get(item.course.id) ?? 0) + amountForItem(item)
      );
    }

    const enrollmentActivities = latestEnrollments.map(enrollment => ({
      id: `enrollment-${enrollment.id}`,
      type: 'ENROLLMENT' as const,
      title: `${enrollment.user.studentProfile?.displayName ?? 'A student'} enrolled`,
      detail: enrollment.course.title,
      timestamp: enrollment.startedAt,
      avatarUrl: enrollment.user.avatarUrl,
    }));

    const reviewActivities = latestReviews.map(review => ({
      id: `review-${review.id}`,
      type: 'REVIEW' as const,
      title: `${review.user.studentProfile?.displayName ?? 'A student'} left a ${review.rating}-star review`,
      detail: review.course?.title ?? 'Course review',
      timestamp: review.createdAt,
      avatarUrl: review.user.avatarUrl,
    }));

    const purchaseActivities = [...paidItems]
      .sort((a, b) => paidAtForItem(b).getTime() - paidAtForItem(a).getTime())
      .slice(0, 8)
      .map(item => ({
        id: `purchase-${item.id}`,
        type: 'PURCHASE' as const,
        title: `${item.order.user.studentProfile?.displayName ?? 'A customer'} made a purchase`,
        detail: item.course?.title ?? item.book?.title ?? item.product?.title ?? 'AloSkill content',
        timestamp: paidAtForItem(item),
        avatarUrl: item.order.user.avatarUrl,
      }));

    const recentActivity = [...enrollmentActivities, ...reviewActivities, ...purchaseActivities]
      .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
      .slice(0, 10);

    return {
      profile: {
        name: instructor.displayName,
        avatarUrl: instructor.user.avatarUrl,
        overallRating,
        ratingCount,
      },
      counters: {
        totalCourses: associatedCourses.length,
        totalStudents: allStudents.length,
        totalEnrolled: activeEnrollments,
        totalRevenue,
        totalViews,
        totalBooksSold,
      },
      recentActivity,
      reviews: latestReviews.map(review => ({
        id: review.id,
        rating: review.rating,
        title: review.title,
        body: review.body,
        createdAt: review.createdAt,
        courseId: review.course?.id,
        courseTitle: review.course?.title,
        userDisplayName: review.user.studentProfile?.displayName ?? 'Student',
        avatarUrl: review.user.avatarUrl,
      })),
      ratingDistribution,
      courseOverview: associatedCourses.slice(0, 6).map(course => ({
        id: course.id,
        title: course.title,
        status: course.status,
        enrollmentCount: course.enrollmentCount,
        ratingAverage: Number(course.ratingAverage ?? 0),
        ratingCount: course.ratingCount,
        views: course.views,
        thumbnailUrl: course.thumbnailUrl,
        // For co-instructor courses no revenue split exists in the current schema, so we do not
        // invent an instructor share. Owned course revenue is calculated from actual paid items.
        revenue:
          course.createdById === instructor.id
            ? (courseRevenue.get(course.id) ?? Number(course.totalRevenueAmount ?? 0))
            : 0,
      })),
    };
  }, 'Fetch Instructor Dashboard Data');
};

const updateLessonProgress = async (req: Request) => {
  if (req.params.userId !== (await identity(req))) {
    throw new AppError('Access denied.', 403);
  }
  const access = await executeDbOperation(p =>
    p.lesson.findFirst({
      where: {
        id: String(req.body.lessonId),
        deletedAt: null,
        module: {
          courseId: String(req.body.courseId),
          deletedAt: null,
          course: {
            deletedAt: null,
            enrollments: { some: { userId: String(req.params.userId), status: { in: ['ACTIVE', 'COMPLETED'] } } },
          },
        },
      },
      select: { id: true, type: true },
    })
  );
  if (!access) {
    throw new AppError('Lesson access denied.', 403);
  }
  const userId = req.params.userId;
  const { courseId, lessonId, progressValue, lastPosition, isFinished } = req.body as {
    courseId: string;
    lessonId: string;
    progressValue: number;
    lastPosition: number;
    isFinished: boolean;
  };

  if (!userId) {
    throw new Error('User not found');
  }
  if (!courseId) {
    throw new Error('Course Id not found');
  }
  if (!lessonId) {
    throw new Error('Lesson Id not found');
  }

  if (
    !Number.isFinite(progressValue) ||
    progressValue < 0 ||
    progressValue > 100 ||
    !Number.isFinite(lastPosition) ||
    lastPosition < 0 ||
    typeof isFinished !== 'boolean'
  ) {
    throw new AppError('Invalid lesson progress.', 400);
  }
  if (access.type === 'QUIZ' && (isFinished || progressValue === 100)) {
    const passed = await executeDbOperation(p => p.quizResult.findFirst({
      where: { userId: String(userId), isPassed: true, submittedAt: { not: null }, quiz: { lessonId } },
      select: { id: true },
    }));
    if (!passed) throw new AppError('Pass this quiz before marking the lesson complete.', 409);
  }
  const updateData = await executeDbOperation(async prisma => {
    return await prisma.lessonProgress.upsert({
      where: {
        userId_lessonId: { userId, lessonId },
      },
      update: {
        progressValue,
        lastPosition,
        lastViewedAt: new Date(),
        completed: isFinished,
        completedAt: isFinished ? new Date() : undefined,
      },
      create: {
        userId,
        lessonId,
        courseId,
        progressValue,
        lastPosition,
        completed: isFinished,
        completedAt: isFinished ? new Date() : null,
        lastViewedAt: new Date(),
      },
    });
  });

  if (!updateData.id) {
    throw new Error('Failed to update lesson for lessonProgress');
  }
  // Keep the enrollment's course progress (and completion) in step.
  await executeDbOperation(prisma => syncEnrollmentProgress(prisma, userId, courseId)).catch(error =>
    console.error('Course progress sync failed', error)
  );
  if (isFinished) {queueLearnerSync(userId);}
  return lessonId;
};

const getBunnySignature = async (
  req: Request,
  upload?: { collectionName: string; fileName: string }
) => {
  // Express 5 reparses req.query through a getter. Internal callers must pass
  // upload metadata directly rather than assigning properties to req.query.
  const values = upload ?? req.query;
  const collectionName =
    typeof values.collectionName === 'string' ? values.collectionName.trim() : '';
  const fileName = typeof values.fileName === 'string' ? values.fileName.trim() : '';
  if (!collectionName || collectionName.length > 255) {
    throw new AppError('A valid upload collection name is required (1–255 characters).', 400);
  }
  if (!fileName) {
    throw new AppError('A video title is required.', 400);
  }
  const apiKey = config.BUNNY_STREAM_API_KEY;
  const videoLibraryId = config.BUNNY_STREAM_LIBRARY_ID;
  const expires = Math.floor(Date.now() / 1000) + 900;

  const createVideoBuffer = async (collectionId: string) => {
    const createResponse = await fetch(
      `https://video.bunnycdn.com/library/${videoLibraryId}/videos`,
      {
        method: 'POST',
        body: JSON.stringify({ title: fileName, collectionId }),
        headers: { AccessKey: apiKey, 'Content-Type': 'application/json' },
      }
    );
    if (!createResponse.ok) {
      const errorData = (await createResponse.json()) as { message?: string };
      throw new Error(`Bunny API Error: ${errorData.message ?? createResponse.statusText}`);
    }
    const createData = (await createResponse.json()) as { guid: string };

    const signature = crypto
      .createHash('sha256')
      .update(`${Number(videoLibraryId)}${apiKey}${expires}${createData.guid}`)
      .digest('hex');

    return {
      videoId: createData.guid,
      token: signature,
      expires,
      libraryId: videoLibraryId,
      collectionId,
    };
  };

  const checkCollectionAvailable = await fetch(
    `https://video.bunnycdn.com/library/${videoLibraryId}/collections`,
    { headers: { AccessKey: apiKey } }
  );
  if (!checkCollectionAvailable.ok) {
    const errorData = (await checkCollectionAvailable.json()) as { message?: string };
    throw new Error(`Bunny API Error: ${errorData.message ?? checkCollectionAvailable.statusText}`);
  }
  const listData = (await checkCollectionAvailable.json()) as {
    items: { name: string; guid: string }[];
  };
  const existing = listData.items.find(c => c.name === collectionName);
  if (existing) {
    return await createVideoBuffer(existing.guid);
  }
  const createCollectionResponse = await fetch(
    `https://video.bunnycdn.com/library/${videoLibraryId}/collections`,
    {
      method: 'POST',
      headers: {
        AccessKey: apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: collectionName }),
    }
  );

  if (!createCollectionResponse.ok) {
    const errorData = (await createCollectionResponse.json()) as { message?: string };
    throw new Error(`Bunny API Error: ${errorData.message ?? createCollectionResponse.statusText}`);
  }

  const data = (await createCollectionResponse.json()) as { guid: string };
  return await createVideoBuffer(data.guid);
};

/**
 * Uploads req.file to Bunny Storage and returns its public pull-zone URL.
 * `folderOverride` lets public routes (instructor sign-up) pick the folder
 * server-side instead of trusting the `folder` query parameter.
 */
const createFileToBunny = async (req: Request, folderOverride?: string) => {
  const folder = folderOverride ?? (req.query as { folder?: string }).folder;
  if (!folder) {
    return null;
  }
  if (folder.split('/').some(segment => segment === '..' || segment === '.')) {
    throw new AppError('Invalid upload folder.', 400);
  }
  const REGION = 'sg';
  const BASE_HOSTNAME = 'storage.bunnycdn.com';
  const HOSTNAME = `${REGION}.${BASE_HOSTNAME}`;

  const uniqueId = Math.random().toString(36).substring(2, 8);
  const timestamp = Date.now();
  // Keep the original name readable but strip anything that could alter the storage path.
  const originalName = (req.file?.originalname ?? 'file').replace(/[^\w.-]+/g, '-').slice(-100);
  const fileName = `${timestamp}-${uniqueId}-${originalName}`;
  const storageZone = config.BUNNY_STORAGE_ZONE_USERNAME;
  const accessKey = config.BUNNY_STORAGE_ZONE_PASSWORD;
  // Images are size-capped, checked and re-compressed before they reach storage.
  const body = req.file?.buffer ? await guardUploadedImage(req.file) : undefined;
  const safePath = encodeURI(folder.replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/'));

  const uploadfile = await fetch(`https://${HOSTNAME}/${storageZone}/${safePath}/${fileName}`, {
    method: 'PUT',
    headers: {
      AccessKey: accessKey,
      'Content-Type': 'application/octet-stream',
    },
    body: body ? new Uint8Array(body) : undefined,
  });
  if (!uploadfile.ok) {
    const errorText = await uploadfile.text();
    throw new Error(`Bunny Storage API Error: ${errorText}`);
  }
  // return `https://sg.storage.bunnycdn.com/${storageZone}/${safePath}/${fileName}`;
  // return `https://aloskill-pull-zone-7.b-cdn.net/${safePath}/${fileName}`;
  const pullZoneUrl = `https://${config.BUNNY_PULL_ZONE.replace(/\/+$/, '')}`;

  return `${pullZoneUrl}/${safePath}/${fileName}`;
};

// currently not used in anyother api
const authorizedBunnyUrl = async (req: Request, value: string) => {
  const url = new URL(value);
  const prefix = `/library/${config.BUNNY_STREAM_LIBRARY_ID}/videos/`;
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'video.bunnycdn.com' ||
    !url.pathname.startsWith(prefix) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new AppError('Invalid video URL.', 400);
  }
  const videoId = url.pathname.slice(prefix.length);
  if (!/^[\w-]+$/.test(videoId)) {
    throw new AppError('Invalid video ID.', 400);
  }
  const lesson = await executeDbOperation(p =>
    p.lesson.findFirst({
      where: { contentUrl: value },
      select: { module: { select: { courseId: true } } },
    })
  );
  const trailer = lesson
    ? null
    : await executeDbOperation(p =>
        p.course.findFirst({ where: { trailerUrl: value }, select: { id: true } })
      );
  const courseId = lesson?.module.courseId ?? trailer?.id;
  if (!courseId) {
    throw new AppError('Save or remove videos through the course editor.', 403);
  }
  await assertCourseEditor(req, courseId);
  return value;
};

const getVideo = async (req: Request) => {
  const { videoUrl } = req.body as { videoUrl: string };
  if (!videoUrl) {
    throw new Error('Video Url Not Provided');
  }
  const getVideoResponse = await fetch(await authorizedBunnyUrl(req, videoUrl), {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      AccessKey: config.BUNNY_STREAM_API_KEY,
    },
  });

  if (getVideoResponse.ok) {
    return true;
  }
  return false;
};

const getSecureVideoToken = async (req: Request) => {
  return playback(req, undefined, String(req.body.filePath ?? ''));
};

const deleteVideo = async (req: Request) => {
  const { videoUrl } = req.body as { videoUrl: string };
  if (!videoUrl) {
    throw new Error('Video Url Not Provided');
  }
  if (
    await executeDbOperation(p =>
      p.lesson.count({ where: { contentUrl: videoUrl, deletedAt: null } })
    )
  ) {
    throw new AppError(
      'Remove the video in the course draft and save before retiring the asset.',
      409
    );
  }
  const deleteVideoResponse = await fetch(await authorizedBunnyUrl(req, videoUrl), {
    method: 'DELETE',
    headers: {
      Accept: 'application/json',
      AccessKey: config.BUNNY_STREAM_API_KEY,
    },
  });

  if (deleteVideoResponse.ok) {
    return true;
  }
  return false;
};

const deleteFile = async (req: Request) => {
  const storageZone = config.BUNNY_STORAGE_ZONE_USERNAME;
  const { fileUrl } = req.body as { fileUrl: string };
  if (!fileUrl) {
    throw new Error('File path not provided');
  }
  const fileArray = fileUrl.split('/');
  fileArray.splice(0, 3);
  const response = await fetch(
    `https://sg.storage.bunnycdn.com/${storageZone}/${fileArray.join('/')}`,
    {
      method: 'DELETE',
      headers: {
        AccessKey: config.BUNNY_STORAGE_ZONE_PASSWORD,
        accept: 'application/json',
      },
    }
  );

  if (!response.ok) {
    return false;
  }

  return true;
};

export const courseService = {
  isCourseSlugAvailable,
  createCourse,
  updateCourse,
  getAllCoursesForInstructor,
  getAllCoursesForStudent,
  getAllCoursesForPublic,
  getAllCoursesForAdminDashboardStudentView,
  getCategories,
  getCourseInstructors,
  getInstructorDashboardData,
  getInstructorEarnings,
  getCourseTags,
  getBunnySignature,
  createFileToBunny,
  getSingleCourseForInstructorView,
  getSingleCourseForPublicView,
  getCourseReviews,
  getCourseReviewStatus,
  submitCourseReview,
  getCourseTestimonials,
  getSingleCourseForPaidView,
  getSingleCourseForInstructorEdit,
  updateLessonProgress,
  deleteVideo,
  getVideo,
  deleteFile,
  getSecureVideoToken,
  getSingleCourseForCheckout,
};
