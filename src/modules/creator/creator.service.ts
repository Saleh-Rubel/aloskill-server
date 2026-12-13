/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
/* eslint-disable require-await */
import crypto from 'crypto';
import { type Request } from 'express';
import { DatabaseQueryError, executeDbOperation } from '../../config/database.js';
import { ApplicationStatus, type Prisma, UserRole, UserStatus } from '../../generated/client.js';
import { AppError } from '../../middleware/errorHandler.js';
import { hash } from '../../utils/hashing.js';
import { encryptPhoneNumber } from '../../utils/phoneNumber.js';
import {
  AddSpecialtySchema,
  baseSlugFor,
  canChangeSlug,
  type CreatorApplication,
  CreatorApplicationSchema,
  type CreatorSpecialtyName,
  instructorColumns,
  PUBLIC_PAGE_SIZE,
  type PublicTab,
  slugCandidates,
  slugProblem,
  SLUG_PROBLEM_MESSAGES,
  specialtyAnswers,
  toSummary,
  UpdateCreatorProfileSchema,
} from './creator.logic.js';

type Tx = Prisma.TransactionClient;

const transaction = <T>(name: string, work: (tx: Tx) => Promise<T>) =>
  executeDbOperation(db => db.$transaction(work, { timeout: 20000 }), name).catch(
    (error: unknown) => {
      if (error instanceof DatabaseQueryError && error.cause instanceof AppError) {
        throw error.cause;
      }
      throw error;
    }
  );

const queryText = (value: unknown): string => (typeof value === 'string' ? value : '');

const asJson = (value: unknown) =>
  value === null || value === undefined
    ? undefined
    : (JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue);

// ---------------------------------------------------------------------------
// Slugs

const slugTaken = async (tx: Tx, slug: string, exceptProfileId?: string) =>
  Boolean(
    await tx.instructorProfile.findFirst({
      where: {
        OR: [{ slug }, { previousSlugs: { has: slug } }],
        ...(exceptProfileId ? { id: { not: exceptProfileId } } : {}),
      },
      select: { id: true },
    })
  );

const freeSlugFor = async (
  tx: Tx,
  displayName: string,
  seedId: string,
  exceptProfileId?: string
) => {
  for (const candidate of slugCandidates(baseSlugFor(displayName, seedId))) {
    if (!(await slugTaken(tx, candidate, exceptProfileId))) {
      return candidate;
    }
  }
  return `creator-${crypto.randomBytes(5).toString('hex')}`;
};

const resolveSlug = async (
  tx: Tx,
  requested: string | null | undefined,
  displayName: string,
  seedId: string,
  exceptProfileId?: string
) => {
  if (requested) {
    if (await slugTaken(tx, requested, exceptProfileId)) {
      throw new AppError('That profile URL is already taken. Please choose another.', 409);
    }
    return requested;
  }
  return freeSlugFor(tx, displayName, seedId, exceptProfileId);
};

const slugAvailable = async (req: Request) => {
  const slug = queryText(req.query.slug).trim().toLowerCase();
  const problem = slugProblem(slug);
  if (problem) {
    return { slug, available: false, reason: SLUG_PROBLEM_MESSAGES[problem] };
  }
  const ownProfileId = req.user?.email
    ? (
        await executeDbOperation(
          db =>
            db.instructorProfile.findFirst({
              where: { user: { email: req.user.email } },
              select: { id: true },
            }),
          'Creator slug owner'
        )
      )?.id
    : undefined;
  const taken = await executeDbOperation(
    db =>
      db.instructorProfile.findFirst({
        where: {
          OR: [{ slug }, { previousSlugs: { has: slug } }],
          ...(ownProfileId ? { id: { not: ownProfileId } } : {}),
        },
        select: { id: true },
      }),
    'Creator slug check'
  );
  return {
    slug,
    available: !taken,
    reason: taken ? 'That profile URL is already taken.' : null,
  };
};

// ---------------------------------------------------------------------------
// Application

const LOGIN_USER_SELECT = {
  id: true,
  email: true,
  status: true,
  avatarUrl: true,
  assignedRole: { select: { role: true } },
  studentProfile: { select: { displayName: true } },
  instructorProfile: { select: { displayName: true } },
  emailVerificationTokenHash: true,
  passwordResetTokenHash: true,
} satisfies Prisma.UserSelect;

type LoginUser = Prisma.UserGetPayload<{ select: typeof LOGIN_USER_SELECT }>;

const buildUserProfile = (user: LoginUser) => ({
  id: user.id,
  email: user.email,
  status: user.status,
  role: user.assignedRole.map(data => data.role),
  displayName: user.studentProfile?.displayName ?? user.instructorProfile?.displayName,
  profilePicture: user.avatarUrl,
  emailVerificationToken: user.emailVerificationTokenHash,
  passwordResetToken: user.passwordResetTokenHash,
});

const profileColumns = (data: CreatorApplication) => ({
  displayName: data.displayName,
  DOB: data.DOB,
  gender: data.gender,
  nationality: data.nationality ?? null,
  encryptedPhone: encryptPhoneNumber(data.phoneNumber),
  phoneLastFour: data.phoneNumber.slice(-4),
  address: data.address,
  city: data.city,
  qualifications: data.qualifications,
  experience: data.experience,
  expertise: data.expertise ?? null,
  currentOrg: data.currentOrg ?? null,
  bio: data.bio,
  headline: data.headline ?? null,
  website: data.website ?? null,
  ...instructorColumns(data),
});

const childRows = (data: CreatorApplication) => ({
  skills: [...new Set(data.skills.map(skill => skill.trim()))].map(skill => ({ skill })),
  socialAccount: data.socialAccount.map(social => ({ platform: social.platform, url: social.url })),
  specialties: data.specialties.map(specialty => ({
    specialty,
    status: ApplicationStatus.PENDING,
    answers: asJson(specialtyAnswers(data, specialty)),
  })),
});

/**
 * One application for instructors, authors and makers. A new email creates the account; an
 * existing account must be signed in as itself (anyone could otherwise attach an application to
 * someone else's account). A rejected applicant may apply again.
 */
const registerCreator = async (req: Request) => {
  const data = CreatorApplicationSchema.shape.body.parse(req.body);
  const email = data.email.trim();

  return transaction('Creator application', async tx => {
    const existing = await tx.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
      select: {
        id: true,
        email: true,
        status: true,
        deletedAt: true,
        instructorProfile: { select: { id: true, status: true, deletedAt: true } },
      },
    });

    if (!existing) {
      if (!data.password) {
        throw new AppError('Please choose a password for your new account.', 400);
      }
      const seedId = crypto.randomUUID();
      const slug = await resolveSlug(tx, data.slug, data.displayName, seedId);
      const rows = childRows(data);
      const columns = profileColumns(data);
      const user = await tx.user.create({
        data: {
          email,
          password: await hash(data.password),
          avatarUrl: data.profileImage,
          emailVerificationTokenHash: crypto.randomBytes(64).toString('hex'),
          emailVerificationExpires: new Date(Date.now() + 6 * 60 * 60 * 1000),
          studentProfile: {
            create: {
              displayName: data.displayName,
              encryptedPhone: columns.encryptedPhone,
              phoneLastFour: columns.phoneLastFour,
              gender: data.gender,
              bio: data.bio,
            },
          },
          assignedRole: { create: { role: UserRole.STUDENT } },
          instructorProfile: {
            create: {
              ...columns,
              slug,
              skills: { createMany: { data: rows.skills, skipDuplicates: true } },
              socialAccount: { createMany: { data: rows.socialAccount } },
              specialties: { createMany: { data: rows.specialties } },
            },
          },
        },
        select: LOGIN_USER_SELECT,
      });
      return buildUserProfile(user);
    }

    const requester = req.user?.email?.toLowerCase();
    if (!requester || requester !== existing.email.toLowerCase()) {
      throw new AppError(
        'This email already has an Aloskill account. Please sign in with it first, then apply.',
        401
      );
    }
    if (
      existing.deletedAt ||
      existing.status === UserStatus.INACTIVE ||
      existing.status === UserStatus.SUSPENDED
    ) {
      throw new AppError('Your account has been deactivated or suspended.', 403);
    }

    const profile = existing.instructorProfile;
    if (profile && profile.status !== ApplicationStatus.REJECTED && !profile.deletedAt) {
      throw new AppError(
        profile.status === ApplicationStatus.PENDING
          ? 'Your application is already under review.'
          : 'You already have a creator profile. Add a specialty from your settings instead.',
        409
      );
    }

    const slug = await resolveSlug(tx, data.slug, data.displayName, existing.id, profile?.id);
    const rows = childRows(data);
    const columns = profileColumns(data);

    if (profile) {
      // Re-application after a rejection (or a profile an admin removed): start fresh.
      await tx.instructorSkill.deleteMany({ where: { instructorId: profile.id } });
      await tx.socialLink.deleteMany({ where: { userId: profile.id } });
      await tx.creatorSpecialty.deleteMany({ where: { profileId: profile.id } });
      await tx.instructorProfile.update({
        where: { id: profile.id },
        data: {
          ...columns,
          slug,
          status: ApplicationStatus.PENDING,
          adminNote: null,
          deletedAt: null,
          deletionReason: null,
          skills: { createMany: { data: rows.skills, skipDuplicates: true } },
          socialAccount: { createMany: { data: rows.socialAccount } },
          specialties: { createMany: { data: rows.specialties } },
        },
      });
    } else {
      await tx.instructorProfile.create({
        data: {
          ...columns,
          slug,
          user: { connect: { id: existing.id } },
          skills: { createMany: { data: rows.skills, skipDuplicates: true } },
          socialAccount: { createMany: { data: rows.socialAccount } },
          specialties: { createMany: { data: rows.specialties } },
        },
      });
    }

    const user = await tx.user.update({
      where: { id: existing.id },
      data: { avatarUrl: data.profileImage },
      select: LOGIN_USER_SELECT,
    });
    return buildUserProfile(user);
  });
};

// ---------------------------------------------------------------------------
// Public creator page

const LIVE_PROFILE_WHERE = {
  deletedAt: null,
  status: ApplicationStatus.APPROVED,
  user: { deletedAt: null, status: { notIn: [UserStatus.INACTIVE, UserStatus.SUSPENDED] } },
} satisfies Prisma.InstructorProfileWhereInput;

const courseWhere = (profileId: string): Prisma.CourseWhereInput => ({
  createdById: profileId,
  status: 'PUBLISHED',
  deletedAt: null,
});

/** Books the creator wrote (linked author entry) or sells (owner). */
const bookWhere = (profileId: string, userId: string): Prisma.BookWhereInput => ({
  status: 'APPROVED',
  deletedAt: null,
  OR: [
    { ownerId: userId },
    { authorProfile: { instructorProfileId: profileId } },
    { coAuthors: { some: { author: { instructorProfileId: profileId } } } },
  ],
});

/** Products the creator sells, or made and an admin listed for them. */
const productWhere = (profileId: string, userId: string): Prisma.ProductWhereInput => ({
  status: 'APPROVED',
  OR: [{ ownerId: userId }, { makerProfileId: profileId }],
});

const reviewWhere = (profileId: string, userId: string): Prisma.ReviewWhereInput => ({
  deletedAt: null,
  flagged: false,
  OR: [{ course: courseWhere(profileId) }, { book: bookWhere(profileId, userId) }],
});

const COURSE_CARD = {
  id: true,
  title: true,
  slug: true,
  thumbnailUrl: true,
  originalPrice: true,
  discountPrice: true,
  isDiscountActive: true,
  discountEndDate: true,
  ratingAverage: true,
  ratingCount: true,
  enrollmentCount: true,
  level: true,
  language: true,
  moduleCount: true,
  description: true,
  category: { select: { name: true } },
} satisfies Prisma.CourseSelect;

const BOOK_CARD = {
  id: true,
  title: true,
  author: true,
  coverImage: true,
  physicalRegularPrice: true,
  physicalSalePrice: true,
  digitalRegularPrice: true,
  digitalSalePrice: true,
  formats: true,
  stock: true,
  ratings: true,
  publisher: true,
  pages: true,
  description: true,
  ownerId: true,
  category: { select: { name: true } },
  authorProfile: { select: { instructorProfileId: true, slug: true } },
  coAuthors: { select: { author: { select: { instructorProfileId: true } } } },
} satisfies Prisma.BookSelect;

const PRODUCT_CARD = {
  id: true,
  title: true,
  category: true,
  imageUrls: true,
  approvedPrice: true,
  stock: true,
} satisfies Prisma.ProductSelect;

const REVIEW_CARD = {
  id: true,
  rating: true,
  title: true,
  body: true,
  createdAt: true,
  user: {
    select: {
      avatarUrl: true,
      studentProfile: { select: { displayName: true } },
      instructorProfile: { select: { displayName: true } },
    },
  },
  course: { select: { id: true, title: true, slug: true } },
  book: { select: { id: true, title: true } },
} satisfies Prisma.ReviewSelect;

const toNumber = (value: Prisma.Decimal | number | null | undefined) =>
  value === null || value === undefined ? null : Number(value);

const courseCard = ({
  description,
  ...course
}: Prisma.CourseGetPayload<{ select: typeof COURSE_CARD }>) => ({
  ...course,
  summary: toSummary(description),
  originalPrice: toNumber(course.originalPrice),
  discountPrice: toNumber(course.discountPrice),
  ratingAverage: toNumber(course.ratingAverage),
  category: course.category?.name ?? null,
});

const bookCard = (
  book: Prisma.BookGetPayload<{ select: typeof BOOK_CARD }>,
  profileId: string
) => ({
  id: book.id,
  title: book.title,
  author: book.author,
  coverImage: book.coverImage,
  physicalRegularPrice: toNumber(book.physicalRegularPrice),
  physicalSalePrice: toNumber(book.physicalSalePrice),
  digitalRegularPrice: toNumber(book.digitalRegularPrice),
  digitalSalePrice: toNumber(book.digitalSalePrice),
  formats: book.formats,
  stock: book.stock,
  rating: toNumber(book.ratings),
  publisher: book.publisher,
  pages: book.pages,
  summary: toSummary(book.description),
  category: book.category?.name ?? null,
  // The creator wrote it, or sells another author's book.
  role:
    book.authorProfile?.instructorProfileId === profileId ||
    book.coAuthors.some(entry => entry.author.instructorProfileId === profileId)
      ? 'AUTHOR'
      : 'PUBLISHER',
});

const productCard = (product: Prisma.ProductGetPayload<{ select: typeof PRODUCT_CARD }>) => ({
  id: product.id,
  title: product.title,
  category: product.category,
  imageUrl: product.imageUrls[0] ?? null,
  price: toNumber(product.approvedPrice),
  inStock: product.stock > 0,
});

const reviewCard = (review: Prisma.ReviewGetPayload<{ select: typeof REVIEW_CARD }>) => ({
  id: review.id,
  rating: review.rating,
  title: review.title,
  body: review.body,
  createdAt: review.createdAt,
  reviewer:
    review.user.studentProfile?.displayName ??
    review.user.instructorProfile?.displayName ??
    'Aloskill learner',
  reviewerAvatarUrl: review.user.avatarUrl,
  item: review.course
    ? {
        type: 'COURSE' as const,
        id: review.course.id,
        title: review.course.title,
        slug: review.course.slug,
      }
    : review.book
      ? { type: 'BOOK' as const, id: review.book.id, title: review.book.title, slug: null }
      : null,
});

const findLiveProfile = (tx: Tx, slug: string) =>
  tx.instructorProfile.findFirst({
    where: { ...LIVE_PROFILE_WHERE, slug },
    select: { id: true, userId: true },
  });

const getPublicProfile = async (req: Request) => {
  const slug = String(req.params.slug ?? '').toLowerCase();
  return transaction('Public creator profile', async tx => {
    const profile = await tx.instructorProfile.findFirst({
      where: { ...LIVE_PROFILE_WHERE, slug },
      select: {
        id: true,
        userId: true,
        slug: true,
        displayName: true,
        headline: true,
        coverImageUrl: true,
        bio: true,
        expertise: true,
        qualifications: true,
        experience: true,
        currentOrg: true,
        website: true,
        createdAt: true,
        updatedAt: true,
        user: { select: { avatarUrl: true } },
        skills: { select: { skill: true }, orderBy: { skill: 'asc' } },
        socialAccount: { select: { platform: true, url: true } },
        specialties: {
          where: { status: ApplicationStatus.APPROVED },
          select: { specialty: true },
          orderBy: { createdAt: 'asc' },
        },
        badge: { select: { computedTier: true, manualTier: true } },
        authorProfile: { select: { slug: true, isActive: true, deletedAt: true } },
      },
    });
    if (!profile) {
      throw new AppError('Creator not found.', 404);
    }

    const [courseCount, bookCount, productCount, reviewStats, students, courses, books, products] =
      await Promise.all([
        tx.course.count({ where: courseWhere(profile.id) }),
        tx.book.count({ where: bookWhere(profile.id, profile.userId) }),
        tx.product.count({ where: productWhere(profile.id, profile.userId) }),
        tx.review.aggregate({
          where: reviewWhere(profile.id, profile.userId),
          _avg: { rating: true },
          _count: { _all: true },
        }),
        tx.course.aggregate({ where: courseWhere(profile.id), _sum: { enrollmentCount: true } }),
        tx.course.findMany({
          where: courseWhere(profile.id),
          select: COURSE_CARD,
          orderBy: [{ enrollmentCount: 'desc' }, { createdAt: 'desc' }],
          take: 3,
        }),
        tx.book.findMany({
          where: bookWhere(profile.id, profile.userId),
          select: BOOK_CARD,
          orderBy: { createdAt: 'desc' },
          take: 3,
        }),
        tx.product.findMany({
          where: productWhere(profile.id, profile.userId),
          select: PRODUCT_CARD,
          orderBy: { createdAt: 'desc' },
          take: 3,
        }),
      ]);

    // Legacy profiles approved before specialties existed count as instructors.
    const specialties: CreatorSpecialtyName[] = profile.specialties.length
      ? profile.specialties.map(item => item.specialty)
      : ['INSTRUCTOR'];
    const reviewCount = reviewStats._count._all;

    return {
      id: profile.id,
      userId: profile.userId,
      slug: profile.slug,
      displayName: profile.displayName,
      headline: profile.headline,
      coverImageUrl: profile.coverImageUrl,
      avatarUrl: profile.user.avatarUrl,
      bio: profile.bio,
      expertise: profile.expertise,
      qualifications: profile.qualifications,
      experience: profile.experience,
      currentOrg: profile.currentOrg,
      website: profile.website,
      memberSince: profile.createdAt,
      updatedAt: profile.updatedAt,
      skills: profile.skills.map(item => item.skill),
      socialAccounts: profile.socialAccount,
      specialties,
      tier: profile.badge?.manualTier ?? profile.badge?.computedTier ?? null,
      authorSlug:
        profile.authorProfile?.isActive && !profile.authorProfile.deletedAt
          ? profile.authorProfile.slug
          : null,
      stats: {
        courses: courseCount,
        books: bookCount,
        products: productCount,
        reviews: reviewCount,
        rating: reviewCount ? Math.round(Number(reviewStats._avg.rating ?? 0) * 10) / 10 : null,
        students: students._sum.enrollmentCount ?? 0,
      },
      highlights: {
        courses: courses.map(courseCard),
        books: books.map(book => bookCard(book, profile.id)),
        products: products.map(productCard),
      },
    };
  });
};

const COURSE_SORTS: Record<string, Prisma.CourseOrderByWithRelationInput[]> = {
  popular: [{ enrollmentCount: 'desc' }, { createdAt: 'desc' }],
  newest: [{ createdAt: 'desc' }],
  rating: [{ ratingAverage: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
};

const getPublicTab = async (req: Request) => {
  const slug = String(req.params.slug ?? '').toLowerCase();
  const tab = req.params.tab as PublicTab;
  const page = Math.max(
    1,
    Math.min(500, Number.parseInt(queryText(req.query.page) || '1', 10) || 1)
  );
  const skip = (page - 1) * PUBLIC_PAGE_SIZE;
  const take = PUBLIC_PAGE_SIZE;

  return transaction('Public creator tab', async tx => {
    const profile = await findLiveProfile(tx, slug);
    if (!profile) {
      throw new AppError('Creator not found.', 404);
    }
    const wrap = <T>(items: T[], total: number) => ({
      items,
      page,
      pageSize: PUBLIC_PAGE_SIZE,
      total,
      totalPages: Math.max(1, Math.ceil(total / PUBLIC_PAGE_SIZE)),
    });

    if (tab === 'courses') {
      const where = courseWhere(profile.id);
      const orderBy = COURSE_SORTS[queryText(req.query.sort)] ?? COURSE_SORTS.popular;
      const [items, total] = await Promise.all([
        tx.course.findMany({ where, select: COURSE_CARD, orderBy, skip, take }),
        tx.course.count({ where }),
      ]);
      return wrap(items.map(courseCard), total);
    }
    if (tab === 'books') {
      const where = bookWhere(profile.id, profile.userId);
      const [items, total] = await Promise.all([
        tx.book.findMany({ where, select: BOOK_CARD, orderBy: { createdAt: 'desc' }, skip, take }),
        tx.book.count({ where }),
      ]);
      return wrap(
        items.map(book => bookCard(book, profile.id)),
        total
      );
    }
    if (tab === 'products') {
      const where = productWhere(profile.id, profile.userId);
      const [items, total] = await Promise.all([
        tx.product.findMany({
          where,
          select: PRODUCT_CARD,
          orderBy: { createdAt: 'desc' },
          skip,
          take,
        }),
        tx.product.count({ where }),
      ]);
      return wrap(items.map(productCard), total);
    }
    const type = queryText(req.query.type).toUpperCase();
    const base = reviewWhere(profile.id, profile.userId);
    const where: Prisma.ReviewWhereInput =
      type === 'COURSE'
        ? { ...base, OR: undefined, course: courseWhere(profile.id) }
        : type === 'BOOK'
          ? { ...base, OR: undefined, book: bookWhere(profile.id, profile.userId) }
          : base;
    const [items, total] = await Promise.all([
      tx.review.findMany({
        where,
        select: REVIEW_CARD,
        orderBy: { createdAt: 'desc' },
        skip,
        take,
      }),
      tx.review.count({ where }),
    ]);
    return wrap(items.map(reviewCard), total);
  });
};

/** Maps an old /instructors/<userId> or /authors/<slug> link to the creator page, if there is one. */
/**
 * Why a handle has no public page, so the site can say "under review" instead of a bare 404.
 * Reveals no more than /slug-available already does (whether a handle is taken).
 */
const slugState = async (req: Request) => {
  const slug = String(req.params.slug ?? '').toLowerCase();
  return transaction('Creator page state', async tx => {
    const profile = await tx.instructorProfile.findFirst({
      where: { slug },
      select: {
        status: true,
        deletedAt: true,
        user: { select: { status: true, deletedAt: true } },
        specialties: { select: { status: true } },
      },
    });
    if (!profile) {
      return { state: 'NOT_FOUND' as const };
    }
    const hidden =
      profile.deletedAt !== null ||
      profile.user.deletedAt !== null ||
      profile.user.status === UserStatus.INACTIVE ||
      profile.user.status === UserStatus.SUSPENDED;
    if (hidden) {
      return { state: 'UNAVAILABLE' as const };
    }
    if (profile.status === ApplicationStatus.APPROVED) {
      return { state: 'LIVE' as const };
    }
    const pending =
      profile.status === ApplicationStatus.PENDING ||
      profile.specialties.some(item => item.status === ApplicationStatus.PENDING);
    return { state: pending ? ('UNDER_REVIEW' as const) : ('UNAVAILABLE' as const) };
  });
};

const resolveCreator = async (req: Request) => {
  const userId = queryText(req.query.userId) || undefined;
  const authorSlug = queryText(req.query.authorSlug) || undefined;
  const oldSlug = queryText(req.query.oldSlug).toLowerCase() || undefined;
  if (!userId && !authorSlug && !oldSlug) {
    throw new AppError('Pass userId, authorSlug or oldSlug.', 400);
  }
  const match: Prisma.InstructorProfileWhereInput = userId
    ? { userId }
    : authorSlug
      ? { authorProfile: { slug: authorSlug } }
      : { previousSlugs: { has: oldSlug } };
  const profile = await executeDbOperation(
    db =>
      db.instructorProfile.findFirst({
        where: {
          ...LIVE_PROFILE_WHERE,
          slug: { not: null },
          ...match,
        },
        select: { slug: true },
      }),
    'Resolve creator'
  );
  return { slug: profile?.slug ?? null };
};

const sitemapEntries = async () =>
  executeDbOperation(
    db =>
      db.instructorProfile.findMany({
        where: { ...LIVE_PROFILE_WHERE, slug: { not: null } },
        select: { slug: true, updatedAt: true },
        orderBy: { updatedAt: 'desc' },
        take: 5000,
      }),
    'Creator sitemap'
  );

// ---------------------------------------------------------------------------
// The creator's own settings

const requireOwnProfile = async (tx: Tx, email: string | undefined) => {
  if (!email) {
    throw new AppError('Please sign in.', 401);
  }
  const profile = await tx.instructorProfile.findFirst({
    where: { user: { email, deletedAt: null }, deletedAt: null },
    select: {
      id: true,
      userId: true,
      status: true,
      slug: true,
      slugChangedAt: true,
      headline: true,
      coverImageUrl: true,
      displayName: true,
      specialties: {
        select: { specialty: true, status: true, reviewNote: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
  if (!profile) {
    throw new AppError('You have not applied as a creator yet.', 404);
  }
  return profile;
};

const ownSettings = (profile: Awaited<ReturnType<typeof requireOwnProfile>>) => ({
  id: profile.id,
  status: profile.status,
  slug: profile.slug,
  headline: profile.headline,
  coverImageUrl: profile.coverImageUrl,
  displayName: profile.displayName,
  canChangeSlug: canChangeSlug(profile.slugChangedAt),
  specialties: profile.specialties,
});

const getMyCreatorProfile = async (req: Request) =>
  transaction('My creator profile', async tx =>
    ownSettings(await requireOwnProfile(tx, req.user?.email))
  );

const updateMyCreatorProfile = async (req: Request) => {
  const body = UpdateCreatorProfileSchema.shape.body.parse(req.body);
  return transaction('Update creator profile', async tx => {
    const profile = await requireOwnProfile(tx, req.user?.email);
    const data: Prisma.InstructorProfileUpdateInput = {};
    if (body.headline !== undefined) {
      data.headline = body.headline;
    }
    if (body.coverImageUrl !== undefined) {
      data.coverImageUrl = body.coverImageUrl;
    }
    if (body.slug && body.slug !== profile.slug) {
      if (!canChangeSlug(profile.slugChangedAt)) {
        throw new AppError('You can change your profile URL once every 30 days.', 429);
      }
      if (await slugTaken(tx, body.slug, profile.id)) {
        throw new AppError('That profile URL is already taken. Please choose another.', 409);
      }
      data.slug = body.slug;
      data.slugChangedAt = new Date();
      if (profile.slug) {
        data.previousSlugs = { push: profile.slug };
      }
    }
    await tx.instructorProfile.update({ where: { id: profile.id }, data });
    return ownSettings(await requireOwnProfile(tx, req.user?.email));
  });
};

/** An approved (or waiting) creator asks to add another specialty; admin reviews it. */
const addMySpecialty = async (req: Request) => {
  const body = AddSpecialtySchema.shape.body.parse(req.body);
  return transaction('Add creator specialty', async tx => {
    const profile = await requireOwnProfile(tx, req.user?.email);
    if (profile.status === ApplicationStatus.REJECTED) {
      throw new AppError('Your application was not approved. Please apply again.', 409);
    }
    const current = profile.specialties.find(item => item.specialty === body.specialty);
    if (current && current.status !== ApplicationStatus.REJECTED) {
      throw new AppError(
        current.status === ApplicationStatus.PENDING
          ? 'This request is already under review.'
          : 'You already have this specialty.',
        409
      );
    }
    const answers =
      body.specialty === 'AUTHOR'
        ? body.author
        : body.specialty === 'MAKER'
          ? body.maker
          : body.demoVideo
            ? { demoVideo: body.demoVideo }
            : null;
    await tx.creatorSpecialty.upsert({
      where: { profileId_specialty: { profileId: profile.id, specialty: body.specialty } },
      create: {
        profileId: profile.id,
        specialty: body.specialty,
        answers: asJson(answers),
      },
      update: {
        status: ApplicationStatus.PENDING,
        answers: asJson(answers),
        reviewNote: null,
        reviewedAt: null,
        reviewedById: null,
      },
    });
    if (body.specialty === 'INSTRUCTOR') {
      await tx.instructorProfile.update({
        where: { id: profile.id },
        data: {
          proposedCourseCategory: body.proposedCourseCategory,
          courseLevel: body.courseLevel,
          courseType: body.courseType,
          prevTeachingApproach: body.prevTeachingApproach,
          language: body.language,
          demoVideo: body.demoVideo ?? null,
        },
      });
    }
    return ownSettings(await requireOwnProfile(tx, req.user?.email));
  });
};

// ---------------------------------------------------------------------------
// Admin: decide one specialty

const reviewSpecialty = async (req: Request) => {
  const profileId = String(req.params.profileId);
  const specialty = String(req.params.specialty) as CreatorSpecialtyName;
  const { action, note } = req.body as { action: 'APPROVE' | 'REJECT'; note?: string };

  return transaction('Review creator specialty', async tx => {
    const admin = await tx.user.findFirst({
      where: { email: req.user?.email, deletedAt: null, status: UserStatus.ACTIVE },
      select: { id: true, assignedRole: { select: { role: true } } },
    });
    if (!admin?.assignedRole.some(role => role.role === UserRole.ADMIN)) {
      throw new AppError('Only admins can review creators.', 403);
    }
    const profile = await tx.instructorProfile.findFirst({
      where: { id: profileId, deletedAt: null },
      select: {
        id: true,
        userId: true,
        status: true,
        specialties: { select: { specialty: true, status: true } },
      },
    });
    if (!profile) {
      throw new AppError('Creator profile not found.', 404);
    }
    const row = profile.specialties.find(item => item.specialty === specialty);
    if (!row) {
      throw new AppError('This creator did not ask for that specialty.', 404);
    }
    if (row.status !== ApplicationStatus.PENDING) {
      throw new AppError('Only pending requests can be approved or rejected.', 409);
    }
    const status = action === 'APPROVE' ? ApplicationStatus.APPROVED : ApplicationStatus.REJECTED;
    await tx.creatorSpecialty.update({
      where: { profileId_specialty: { profileId: profile.id, specialty } },
      data: { status, reviewNote: note ?? null, reviewedById: admin.id, reviewedAt: new Date() },
    });

    const after = profile.specialties.map(item =>
      item.specialty === specialty ? { ...item, status } : item
    );
    const anyApproved = after.some(item => item.status === ApplicationStatus.APPROVED);
    const anyPending = after.some(item => item.status === ApplicationStatus.PENDING);

    if (
      profile.status === ApplicationStatus.PENDING ||
      profile.status === ApplicationStatus.REJECTED
    ) {
      // The first approved specialty opens the creator account, as whole-profile approval does.
      if (anyApproved) {
        await tx.instructorProfile.update({
          where: { id: profile.id },
          data: { status: ApplicationStatus.APPROVED, adminNote: note ?? null },
        });
        await tx.userRoleAssignment.createMany({
          data: [{ userId: profile.userId, role: UserRole.INSTRUCTOR, grantedById: admin.id }],
          skipDuplicates: true,
        });
      } else if (!anyPending) {
        await tx.instructorProfile.update({
          where: { id: profile.id },
          data: { status: ApplicationStatus.REJECTED, adminNote: note ?? null },
        });
      }
    }

    await tx.auditLog.create({
      data: {
        userId: admin.id,
        entityId: profile.id,
        entityType: 'INSTRUCTOR_PROFILE',
        action: `CREATOR_SPECIALTY_${action}`,
        changesAfter: { specialty, status, note: note ?? null },
      },
    });

    return { profileId: profile.id, specialty, status };
  });
};

export const creatorService = {
  registerCreator,
  slugAvailable,
  getPublicProfile,
  getPublicTab,
  resolveCreator,
  slugState,
  sitemapEntries,
  getMyCreatorProfile,
  updateMyCreatorProfile,
  addMySpecialty,
  reviewSpecialty,
};
