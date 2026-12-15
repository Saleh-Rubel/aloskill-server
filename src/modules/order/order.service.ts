/* eslint-disable @typescript-eslint/no-shadow */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable require-await */
/* eslint-disable @typescript-eslint/require-await */
/* eslint-disable @typescript-eslint/no-unnecessary-condition */
/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { type Request } from 'express';
import { createHmac } from 'node:crypto';
import { executeDbOperation } from '../../config/database.js';
import { config } from '../../config/env.js';
import { AppError } from '../../middleware/errorHandler.js';
import { identity } from '../course/video.service.js';
import { money, scaled } from '../finance/finance.math.js';
import { settleVerifiedOrder } from '../finance/finance.service.js';
import { completeNoPaymentOrder } from './checkout.fulfillment.js';
import {
  assertCheckoutTotal,
  buildCheckoutQuote,
  checkoutFingerprint,
} from './checkout.pricing.js';

import {
  ApplicationStatus,
  BookFormat,
  Courier,
  EnrollmentStatus,
  OrderItemStatus,
  OrderStatus,
  PaymentMethod,
  PaymentProviders,
  PurchaseFormat,
  TransactionStatus,
  TransactionType,
  type Prisma,
} from '../../generated/client.js';
import { calculateShippingCost, getDeliveryArea } from '../../services/shipping.service.js';
import { COURIERS, type CourierProgress, courierAdapter } from '../../services/couriers/courierRegistry.js';
import { assertCourierAvailable, chooseCourier } from './courier.settings.js';
import { decryptPhoneNumber, encryptPhoneNumber } from '../../utils/phoneNumber.js';
import { notificationService } from '../notification/notification.service.js';
import type { EPSPayload, UddoktapayPayload } from './order.validation.js';
import { AdminOrderStatusSchema, AdminOrdersQuerySchema } from './order.admin.validation.js';
import { PLATFORM_SETTINGS_ID } from '../settings/settings.service.js';
import {
  isAwaitingConfirmation,
  isReadyToShip,
  restocksOn,
  STATUS_HEADLINE,
  transitionError,
} from './order.fulfilment.logic.js';

const notifyOrder = async (
  orderId: string,
  type: 'PAYMENT_SUCCESS' | 'ORDER_UPDATE',
  title: string,
  message: string
) => {
  const order = await executeDbOperation(
    prisma => prisma.order.findUnique({ where: { id: orderId }, select: { userId: true } }),
    'Resolve order notification recipient'
  );
  if (!order) {
    return;
  }
  await notificationService.create({
    userId: order.userId,
    type,
    title,
    message,
    entityType: 'ORDER',
    entityId: orderId,
    actionUrl: `/dashboard/student/purchase/${orderId}`,
  });
};

/**
 * Prevent an instructor from purchasing any course they teach.
 *
 * A course belongs to the instructor for purchase-protection purposes when:
 * - Course.createdById is their InstructorProfile id, or
 * - they are listed in CourseInstructor as PRIMARY/CO_INSTRUCTOR.
 *
 * This guard lives in the order service so direct payment API requests cannot
 * bypass the frontend/checkout restriction.
 */
const assertInstructorCanPurchaseCourses = async (
  tx: Prisma.TransactionClient,
  userId: string,
  courseIds: string[]
) => {
  const uniqueCourseIds = [...new Set(courseIds.filter(Boolean))];

  if (uniqueCourseIds.length === 0) {
    return;
  }

  const instructorProfile = await tx.instructorProfile.findFirst({
    where: {
      userId,
      deletedAt: null,
    },
    select: {
      id: true,
    },
  });

  if (!instructorProfile) {
    return;
  }

  const ownedOrAssignedCourses = await tx.course.findMany({
    where: {
      id: { in: uniqueCourseIds },
      deletedAt: null,
      OR: [
        { createdById: instructorProfile.id },
        {
          courseInstructors: {
            some: {
              instructorId: instructorProfile.id,
            },
          },
        },
      ],
    },
    select: {
      id: true,
      title: true,
    },
  });

  if (ownedOrAssignedCourses.length > 0) {
    const courseTitles = ownedOrAssignedCourses.map(course => course.title).join(', ');

    throw new Error(
      ownedOrAssignedCourses.length === 1
        ? `You cannot purchase your own course: ${courseTitles}.`
        : `You cannot purchase courses that you teach: ${courseTitles}.`
    );
  }
};

const progressToOrderStatus: Partial<Record<CourierProgress, OrderStatus>> = {
  processing: OrderStatus.PROCESSING,
  shipped: OrderStatus.SHIPPED,
  out_for_delivery: OrderStatus.OUT_FOR_DELIVERY,
  delivered: OrderStatus.DELIVERED,
  cancelled: OrderStatus.CANCELLED,
};

type EPSInitializeResponse = {
  TransactionId?: string;
  RedirectURL?: string;
  ErrorMessage?: string;
  ErrorCode?: string | null;
};

type EPSVerifyResponse = {
  MerchantTransactionId?: string;
  merchantTransactionId?: string;
  EpsTransactionId?: string;
  EPSTransactionId?: string;
  TransactionId?: string;
  Status?: string;
  status?: string;
  TransactionStatus?: string;
  transactionStatus?: string;
  TotalAmount?: string | number;
  totalAmount?: string | number;
  ErrorMessage?: string;
  errorMessage?: string;
  ErrorCode?: string | null;
  errorCode?: string | null;
};

const epsApiBaseUrl = () =>
  config.EPS_SANDBOX ? 'https://sandboxpgapi.eps.com.bd/v1' : 'https://pgapi.eps.com.bd/v1';

const generateEPSHash = (value: string) =>
  createHmac('sha512', Buffer.from(config.EPS_HASH_KEY, 'utf8'))
    .update(value, 'utf8')
    .digest('base64');

const generateEPSTransactionId = () => {
  const now = new Date();
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
    String(now.getMilliseconds()).padStart(3, '0'),
  ].join('');
};

const readEPSResponse = async <T>(response: Response): Promise<T> => {
  const raw = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    throw new Error(`EPS returned a non-JSON response (${response.status}).`);
  }
  if (!response.ok) {
    const message = body.ErrorMessage ?? body.errorMessage ?? body.message;
    throw new Error(
      typeof message === 'string' ? message : `EPS request failed with HTTP ${response.status}.`
    );
  }
  return body as T;
};

const getEPSToken = async () => {
  const response = await fetch(`${epsApiBaseUrl()}/Auth/GetToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-hash': generateEPSHash(config.EPS_USERNAME) },
    body: JSON.stringify({ userName: config.EPS_USERNAME, password: config.EPS_PASSWORD }),
    signal: AbortSignal.timeout(45_000),
  });
  const result = await readEPSResponse<{
    token?: string;
    errorMessage?: string;
    errorCode?: string;
  }>(response);
  if (!result.token) {
    throw new Error(
      result.errorMessage ?? `EPS authentication failed (${result.errorCode ?? 'no code'}).`
    );
  }
  return result.token;
};

const initializeEPSPayment = async (payload: Record<string, unknown>) => {
  const token = await getEPSToken();
  const merchantTransactionId = String(payload.merchantTransactionId);
  const response = await fetch(`${epsApiBaseUrl()}/EPSEngine/InitializeEPS`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'x-hash': generateEPSHash(merchantTransactionId),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
  });
  return readEPSResponse<EPSInitializeResponse>(response);
};

const checkEPSTransaction = async (merchantTransactionId: string) => {
  const token = await getEPSToken();
  const query = new URLSearchParams({ merchantTransactionId });
  const response = await fetch(
    `${epsApiBaseUrl()}/EPSEngine/CheckMerchantTransactionStatus?${query.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        'x-hash': generateEPSHash(merchantTransactionId),
      },
      signal: AbortSignal.timeout(45_000),
    }
  );
  return readEPSResponse<EPSVerifyResponse>(response);
};

const createCourierConsignmentForOrder = async (orderId: string, adminId?: string) => {
  const order = await executeDbOperation(prisma =>
    prisma.order.findUnique({
      where: { id: orderId },
      include: {
        shippingAddress: true,
        orderItems: {
          where: { format: PurchaseFormat.PHYSICAL },
          include: { book: { select: { title: true } }, product: { select: { title: true } } },
        },
      },
    })
  );

  if (!order || order.orderItems.length === 0 || !order.shippingAddress) {
    return null;
  }
  if (order.courierTrackingCode) {
    return order.courierTrackingCode;
  }
  if (!isReadyToShip(order)) {
    return null;
  }

  // Buyer's courier if it is taking parcels, else the next available one.
  const chosen = await executeDbOperation(prisma => chooseCourier(prisma, order.preferredCourier));
  if (!chosen) {
    await executeDbOperation(prisma =>
      prisma.order.updateMany({
        where: { id: order.id, courierTrackingCode: null, NOT: { courierStatus: 'creating' } },
        data: {
          courierStatus: 'awaiting_courier',
          courierLastError: 'No courier is taking parcels right now. Turn one on in Admin → Orders → Couriers, then send it again.',
        },
      })
    );
    return null;
  }
  const adapter = COURIERS[chosen];

  const claim = await executeDbOperation(prisma =>
    prisma.order.updateMany({
      where: {
        id: order.id,
        courierTrackingCode: null,
        OR: [{ courierStatus: null }, { courierStatus: { not: 'creating' } }],
      },
      data: { courierStatus: 'creating', courierLastError: null },
    })
  );
  if (claim.count !== 1) {
    return null;
  }

  try {
    const itemDescription = order.orderItems
      .map(item => `${item.book?.title ?? item.product?.title ?? 'Product'} x${item.quantity}`)
      .join(', ');
    const address = order.shippingAddress;
    const consignment = await adapter.createConsignment({
      invoice: order.id,
      recipientName: address.fullName,
      recipientPhone: address.phone,
      recipientAddress: `${address.addressLine}, ${address.city} ${address.postalCode}`,
      codAmount:
        order.paymentMethod === PaymentMethod.CASH_ON_DELIVERY ? Number(order.totalAmount) : 0,
      note: `Aloskill order ${order.id}`,
      itemDescription,
      totalLot: order.orderItems.reduce((sum, item) => sum + item.quantity, 0),
    });

    await executeDbOperation(prisma =>
      prisma.$transaction([
        prisma.order.update({
          where: { id: order.id },
          data: {
            courierName: chosen as Courier,
            courierConsignmentId: consignment.consignmentId,
            courierTrackingCode: consignment.trackingCode,
            courierStatus: consignment.status,
            courierStatusUpdatedAt: new Date(),
            courierLastError: null,
            status: progressToOrderStatus[adapter.progress(consignment.status)] ?? OrderStatus.PROCESSING,
          },
        }),
        prisma.orderItem.updateMany({
          where: { orderId: order.id, format: PurchaseFormat.PHYSICAL },
          data: {
            courierName: chosen as Courier,
            trackingNumber: consignment.trackingCode,
            status: OrderItemStatus.SHIPPED,
            shippedAt: new Date(),
          },
        }),
        prisma.orderStatusEvent.create({
          data: {
            orderId: order.id,
            status: progressToOrderStatus[adapter.progress(consignment.status)] ?? OrderStatus.PROCESSING,
            courierName: adapter.label,
            trackingNumber: consignment.trackingCode,
            note: `Booked with ${adapter.label}.`,
            createdById: adminId ?? null,
          },
        }),
      ])
    );
    return consignment.trackingCode;
  } catch (error) {
    const message = error instanceof Error ? `${adapter.label}: ${error.message}` : `Unknown ${adapter.label} error`;
    await executeDbOperation(prisma =>
      prisma.order.update({
        where: { id: order.id },
        data: { courierStatus: 'creation_failed', courierLastError: message },
      })
    );
    return null;
  }
};

/**
 * Checkout and payment call this. Physical orders now wait for an admin to
 * confirm and ship them; they go straight to a courier API only when
 * "Send new orders to the courier automatically" is on.
 */
const autoSendToCourierIfEnabled = async (orderId: string) => {
  const settings = await executeDbOperation(
    prisma =>
      prisma.platformSettings.findUnique({
        where: { id: PLATFORM_SETTINGS_ID },
        select: { autoSendToCourier: true },
      }),
    'Read courier auto-send setting'
  );
  return settings?.autoSendToCourier ? createCourierConsignmentForOrder(orderId) : null;
};

const releasePhysicalStockForFailedOrder = async (
  orderId: string,
  finalStatus: OrderStatus = OrderStatus.FAILED
) => {
  await executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: { orderItems: { where: { format: PurchaseFormat.PHYSICAL } } },
      });
      if (!order || order.status !== OrderStatus.PENDING) {
        return;
      }
      const claimed = await tx.order.updateMany({
        where: { id: order.id, status: OrderStatus.PENDING },
        data: { status: finalStatus, stockReservationExpiresAt: null },
      });
      if (claimed.count !== 1) {
        return;
      }
      for (const item of order.orderItems) {
        if (item.productId) {
          await tx.product.update({
            where: { id: item.productId },
            data: { stock: { increment: item.quantity } },
          });
        }
        if (item.bookId) {
          await tx.book.update({
            where: { id: item.bookId },
            data: { stock: { increment: item.quantity } },
          });
        }
      }
    })
  );
};

const createPayment = async (req: Request) => {
  const { courseIds, paymentMethod, user } = req.body;

  if (!user) {
    throw new Error('Unauthorized');
  }
  if (!courseIds || !Array.isArray(courseIds) || courseIds.length === 0) {
    throw new Error('No order IDs provided');
  }

  const createOrder = await executeDbOperation(async prisma => {
    return await prisma.$transaction(async tx => {
      const userData = await tx.user.findUnique({
        where: {
          id: user,
          deletedAt: null,
        },
        select: {
          id: true,
          email: true,
          studentProfile: {
            select: {
              encryptedPhone: true,
            },
          },
          instructorProfile: {
            where: {
              deletedAt: null,
              status: ApplicationStatus.APPROVED,
            },
            select: {
              encryptedPhone: true,
              city: true,
              address: true,
            },
          },
        },
      });

      if (!userData) {
        throw new Error('User not found');
      }
      if (!userData.studentProfile && !userData.instructorProfile) {
        throw new Error('User profile not found');
      }

      await assertInstructorCanPurchaseCourses(tx, userData.id, courseIds);

      const encryptedStudentPhone = userData.studentProfile
        ? userData.studentProfile.encryptedPhone
        : '';
      const encryptedInstructorPhone = userData.instructorProfile
        ? userData.instructorProfile.encryptedPhone
        : '';

      const encryptedPhone = encryptedStudentPhone || encryptedInstructorPhone;
      if (!encryptedPhone) {
        throw new AppError('Add a phone number to your profile before paying online.', 400);
      }
      const phoneNumber = decryptPhoneNumber(encryptedPhone);

      const courses = await tx.course.findMany({
        where: { id: { in: courseIds }, deletedAt: null },
        select: { id: true, originalPrice: true, discountPrice: true, isDiscountActive: true },
      });

      if (courses.length !== courseIds.length) {
        throw new Error('One or more courses not found');
      }

      let total = 0;
      const orderItemsData = courses.map(course => {
        const price =
          course.isDiscountActive && course.discountPrice
            ? course.discountPrice
            : course.originalPrice;
        total += Number(price);
        return {
          courseId: course.id,
          price,
        };
      });

      return {
        ...userData,
        phoneNumber,
        orderData: await tx.order.create({
          data: {
            userId: userData.id,
            totalAmount: total,
            status: OrderStatus.PENDING,
            provider: PaymentProviders.SSLCommerce,
            orderItems: {
              create: orderItemsData,
            },
          },
          select: {
            id: true,
            totalAmount: true,
            orderItems: {
              select: {
                course: {
                  select: {
                    title: true,
                  },
                },
              },
            },
          },
        }),
      };
    });
  });
  if (!createOrder.id) {
    throw new Error('Failed to create order');
  }
  if (!createOrder.id) {
    throw new Error('Failed to create order');
  }
  const orderId = createOrder.orderData.id;
  const amount = createOrder.orderData.totalAmount.toString();
  const userPhone = createOrder.phoneNumber;
  const userEmail = createOrder.email;

  try {
    const url = 'https://sandbox.sslcommerz.com/gwprocess/v4/api.php';
    const payload = new URLSearchParams({
      store_id: config.SSLCOMMERCE_STORE_ID,
      store_passwd: config.SSLCOMMERCE_STORE_PASSWORD,
      total_amount: amount,
      currency: 'BDT',
      tran_id: orderId,
      success_url: `${config.FRONTEND_URL}/`,
      fail_url: `${config.FRONTEND_URL}/payment/fail`,
      cancel_url: `${config.FRONTEND_URL}/payment/cancel`,
      ipn_url: `${config.IPN_VALIDATION_URL}`,
      // ipn_url: `https://aloskill-backend-production.up.railway.app/api/v1/order/validate-ipn`,
      // ipn_url: `https://fortunate-kindness-production.up.railway.app/api/v1/order/validate-ipn`,
      ...(paymentMethod ? { multi_card_name: paymentMethod } : {}),
      cus_email: userEmail,
      cus_phone: userPhone,
      cus_add1: createOrder.instructorProfile ? createOrder.instructorProfile.address : 'N/A',
      cus_city: createOrder.instructorProfile ? createOrder.instructorProfile.city : 'Dhaka',
      cus_country: 'Bangladesh',

      shipping_method: 'NO',

      product_name: createOrder.orderData.orderItems.map(item => item.course?.title).join(', '),
      product_category: 'Online Course',
      product_profile: 'non-physical-goods',
    });

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: payload.toString(),
    });
    if (!response.ok) {
      throw new Error('Failed to create payment');
    }
    const data = (await response.json()) as { GatewayPageURL: string };
    return {
      gatewayPageURL: data.GatewayPageURL,
      orderId,
    };
  } catch (_error: unknown) {
    throw new Error('Failed to create payment');
  }
};

const validateIPN = async (req: Request) => {
  // const { tran_id, val_id } = await req.body;
  const bodyData = req.body as {
    val_id: string;
    status: string;
  };

  if (!bodyData.val_id) {
    throw new Error('Invalid IPN data');
  }

  if (bodyData.status !== 'VALID') {
    await executeDbOperation(async prisma => {
      return await prisma.$transaction(async tx => {
        const updatedOrder = await tx.order.update({
          where: { id: bodyData.val_id },
          data: {
            status: bodyData.status === 'FAILED' ? OrderStatus.FAILED : OrderStatus.CANCELLED,
          },
        });

        await tx.paymentTransaction.create({
          data: {
            userId: updatedOrder.userId,
            orderId: updatedOrder.id,
            amount: updatedOrder.totalAmount,
            provider: PaymentProviders.SSLCommerce,
            providerPaymentId: bodyData.val_id,
            status: TransactionStatus.FAILED,
            type: TransactionType.PURCHASE,
            // Optional: you could add a 'notes' field to your schema to store the failure reason
          },
        });
      });
    });
    return;
  }

  const verifyTxn = await fetch(
    `https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php?val_id=${bodyData.val_id}&store_id=${config.SSLCOMMERCE_STORE_ID}&store_passwd=${config.SSLCOMMERCE_STORE_PASSWORD}&format=json`
  );

  if (!verifyTxn.ok) {
    throw new Error('Failed to verify transaction');
  }
  const verifyData = await verifyTxn.json();

  const { status, tran_id, val_id, amount, store_amount } = verifyData as {
    status: string;
    tran_id: string;
    val_id: string;
    amount: number;
    store_amount: number;
  };

  await executeDbOperation(async prisma => {
    return await prisma.$transaction(async tx => {
      if (status === 'VALID' || status === 'VALIDATED') {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${tran_id} FOR UPDATE`;
        const order = await tx.order.findUnique({
          where: { id: tran_id },
          include: { orderItems: true, user: true },
        });
        if (!order) {
          throw new Error('Order not found');
        }
        if (order.status === 'PAID') {
          return;
        }

        if (scaled(order.totalAmount.toFixed(2)) !== scaled(String(amount))) {
          throw new Error('Verified payment amount mismatch.');
        }
        await tx.order.update({
          where: { id: tran_id },
          data: {
            status: OrderStatus.PAID,
            providerOrderId: val_id,
          },
        });
        // need to update payment method in schema
        // payment method update properly
        // payment method transction id update properly
        const verifiedPayment = await tx.paymentTransaction.create({
          data: {
            userId: order.userId,
            orderId: order.id,
            amount: order.totalAmount,
            provider: PaymentProviders.SSLCommerce,
            providerPaymentId: val_id,
            providerFee: amount - store_amount,
            status: TransactionStatus.SUCCEEDED,
            type: TransactionType.PURCHASE,
          },
        });

        await settleVerifiedOrder(tx, order.id, verifiedPayment.id);
        // need to update originalPriceAtTime properly
        // need to update discount at time properly
        for (const item of order.orderItems) {
          await tx.enrollment.create({
            data: {
              userId: order.userId,
              courseId: item.courseId as string,
              pricePaid: amount,
              originalPriceAtTime: item.price,
              status: EnrollmentStatus.ACTIVE,
            },
          });

          const course = await tx.course.update({
            where: { id: item.courseId as string },
            data: {
              enrollmentCount: { increment: 1 },
              totalRevenueAmount: { increment: store_amount },
            },
          });
          if (course.createdById) {
            await tx.instructorProfile.update({
              where: { id: course.createdById },
              data: {
                totalStudents: { increment: 1 },
                totalRevenueAmount: { increment: store_amount },
              },
            });
          }

          await tx.wishlist.deleteMany({
            where: { userId: order.userId, courseId: item.courseId },
          });
        }
      }
    });
  });

  if (status === 'VALID' || status === 'VALIDATED') {
    await notifyOrder(
      tran_id,
      'PAYMENT_SUCCESS',
      'Payment confirmed',
      `Your payment for order #${tran_id.slice(0, 8)} was successful.`
    );
  }
};

// for uddoktapay payment gateway Start

const createOrderWithUDDOKTAPAY = async (req: Request) => {
  const data = req.body as UddoktapayPayload['body'];
  const user = req.user;
  const shippingDetails = data.shippingDetails;
  const isCashOnDelivery = data.paymentMethod === 'CASH_ON_DELIVERY';

  if (!user.email) {
    throw new Error('Unauthorized');
  }

  if (!data.orderSummary) {
    throw new Error('Invalid order summary');
  }

  const createOrder = await executeDbOperation(async prisma => {
    return await prisma.$transaction(async tx => {
      // 1. Verify User
      const userData = await tx.user.findUnique({
        where: {
          email: user.email,
          status: 'ACTIVE',
          deletedAt: null,
        },
        select: {
          id: true,
          email: true,
          studentProfile: {
            select: {
              displayName: true,
            },
          },
          instructorProfile: {
            where: {
              deletedAt: null,
              status: 'APPROVED',
            },
            select: {
              displayName: true,
            },
          },
        },
      });

      if (!userData) {
        throw new Error('User not found');
      }

      // Safe fallbacks for items and quantities arrays
      const sessionCourses = data.orderSummary.items.courses;
      const sessionBooks = data.orderSummary.items.books;
      const bookQuantities = data.orderSummary.quantities.books;

      await assertInstructorCanPurchaseCourses(
        tx,
        userData.id,
        sessionCourses.map(course => course.id)
      );

      // 2. Fetch courses and books from Database
      const dbCourses = await tx.course.findMany({
        where: {
          id: { in: sessionCourses.map(c => c.id) },
          deletedAt: null,
          status: 'PUBLISHED',
        },
        select: { id: true, originalPrice: true, discountPrice: true, isDiscountActive: true },
      });

      const requestedBookIds = [...new Set(sessionBooks.map(book => book.id))];
      const dbBooks = await tx.book.findMany({
        where: {
          id: { in: requestedBookIds },
          deletedAt: null,
          status: 'APPROVED',
        },
        select: {
          id: true,
          physicalRegularPrice: true,
          physicalSalePrice: true,
          digitalRegularPrice: true,
          digitalSalePrice: true,
          weight: true,
          stock: true,
          formats: true,
        },
      });

      if (dbCourses.length !== sessionCourses.length) {
        throw new Error('One or more courses not found');
      }
      if (dbBooks.length !== requestedBookIds.length) {
        throw new Error('One or more books not found');
      }

      let subtotal = 0;
      let totalWeight = 0;
      const orderItemsData = [];

      // 3. Process Course Prices
      for (const course of dbCourses) {
        const price =
          course.isDiscountActive && course.discountPrice
            ? course.discountPrice
            : course.originalPrice;

        subtotal += Number(price);
        orderItemsData.push({
          courseId: course.id,
          format: PurchaseFormat.DIGITAL,
          price,
          quantity: 1,
        });
      }

      // 4. Create one order item per requested book format. A physical book
      // can therefore have a second, zero-price DIGITAL item for its free e-book.
      let hasPhysicalItems = false;

      for (const quantityMeta of bookQuantities) {
        const bookItem = sessionBooks.find(book => book.id === quantityMeta.bookId);
        const dbBook = dbBooks.find(book => book.id === quantityMeta.bookId);
        if (!dbBook) {
          throw new Error('System mismatch fetching book data');
        }
        if (!bookItem) {
          throw new Error(`Book ${quantityMeta.bookId} is missing from the order summary`);
        }

        const isPhysical = quantityMeta.format === 'PHYSICAL';
        const quantity = quantityMeta.quantity;
        if (!Number.isInteger(quantity) || quantity < 1) {
          throw new Error(`Invalid quantity for book: ${bookItem.id}`);
        }

        if (isPhysical && !dbBook.formats.includes(BookFormat.HARDCOVER)) {
          throw new Error(`${bookItem.title} is not available as a physical book`);
        }
        if (!isPhysical && !dbBook.formats.includes(BookFormat.E_BOOK)) {
          throw new Error(`${bookItem.title} is not available as an e-book`);
        }
        if (isPhysical) {
          hasPhysicalItems = true;
          // Atomic stock checkpoint. The transaction rolls back every earlier
          // decrement if any physical book cannot satisfy its requested quantity.
          const stockUpdate = await tx.book.updateMany({
            where: { id: dbBook.id, stock: { gte: quantity } },
            data: { stock: { decrement: quantity } },
          });
          if (stockUpdate.count !== 1) {
            throw new Error(
              `Insufficient stock for ${bookItem.title}. Requested ${quantity}, available ${dbBook.stock}.`
            );
          }
        }

        // The UI sends PHYSICAL + EBOOK for a complimentary e-book bundle.
        const complimentaryEbook =
          !isPhysical &&
          bookQuantities.some(item => item.bookId === dbBook.id && item.format === 'PHYSICAL');

        let unitPrice = 0;
        if (isPhysical) {
          const decimalPrice = dbBook.physicalSalePrice ?? dbBook.physicalRegularPrice ?? 0;
          unitPrice = Number(decimalPrice);
        } else if (!complimentaryEbook) {
          const decimalPrice = dbBook.digitalSalePrice ?? dbBook.digitalRegularPrice ?? 0;
          unitPrice = Number(decimalPrice);
        }

        const lineTotal = unitPrice * quantity;
        subtotal += lineTotal;
        if (isPhysical) {
          totalWeight += Number(dbBook.weight) * quantity;
        }
        orderItemsData.push({
          bookId: dbBook.id,
          format: isPhysical ? PurchaseFormat.PHYSICAL : PurchaseFormat.DIGITAL,
          price: lineTotal,
          quantity,
        });
      }

      if (hasPhysicalItems && !shippingDetails) {
        throw new Error('Shipping details are required for physical books');
      }
      if (isCashOnDelivery && !hasPhysicalItems) {
        throw new Error('Cash on Delivery is available only for physical books');
      }

      const deliveryArea = shippingDetails
        ? getDeliveryArea({
            districtId: shippingDetails.district.id,
            upazilaId: shippingDetails.upazila.id,
          })
        : null;
      const shippingCost =
        hasPhysicalItems && deliveryArea ? calculateShippingCost(deliveryArea, totalWeight) : 0;
      const total = subtotal + shippingCost;

      // 5. Build dynamic shipping address relation
      let shippingAddressId: string | null = null;

      if (shippingDetails && hasPhysicalItems) {
        const address = await tx.shippingAddress.create({
          data: {
            fullName: shippingDetails.fullName,
            addressLine: shippingDetails.addressLine,
            city: `${shippingDetails.upazila.name}, ${shippingDetails.district.name}, ${shippingDetails.division.name}`,
            postalCode: shippingDetails.postalCode,
            phone: shippingDetails.phoneNumber,
            country: 'Bangladesh',
            deliveryArea,
          },
          select: { id: true },
        });
        shippingAddressId = address.id;
      }

      const orderPayload: any = {
        userId: userData.id,
        totalAmount: total,
        status: 'PENDING',
        provider: 'UDDOKTAPAY',
        paymentMethod: isCashOnDelivery
          ? PaymentMethod.CASH_ON_DELIVERY
          : PaymentMethod.ONLINE_PAYMENT,
        shippingCost,
        totalWeight,
        stockReservationExpiresAt: isCashOnDelivery ? null : new Date(Date.now() + 15 * 60 * 1000),
        orderItems: {
          create: orderItemsData,
        },
      };

      if (isCashOnDelivery) {
        orderPayload.provider = PaymentProviders.CASH_ON_DELIVERY;
      }

      if (shippingAddressId) {
        orderPayload.shippingAddressId = shippingAddressId;
      }

      // 6. Generate final order record
      return {
        ...userData,
        orderData: await tx.order.create({
          data: orderPayload,
          select: {
            id: true,
            totalAmount: true,
            orderItems: {
              select: {
                format: true,
                price: true,
                course: { select: { title: true } },
                book: { select: { title: true } },
                product: { select: { title: true } },
              },
            },
            shippingAddress: true,
          },
        }),
      };
    });
  });

  if (!createOrder.orderData.id) {
    throw new Error('Order Creation Failed');
  }

  if (isCashOnDelivery) {
    const trackingCode = await autoSendToCourierIfEnabled(createOrder.orderData.id);
    return {
      orderId: createOrder.orderData.id,
      paymentType: 'CASH_ON_DELIVERY' as const,
      courierSubmitted: Boolean(trackingCode),
      trackingCode,
    };
  }

  let payWithUddoktaPay: Response;
  try {
    payWithUddoktaPay = await fetch(`${config.UDDOKTAPAY_URL}/checkout-v2`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'RT-UDDOKTAPAY-API-KEY': config.UDDOKTPAY_CHECKOUT_API,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        full_name:
          createOrder.studentProfile?.displayName ??
          createOrder.instructorProfile?.displayName ??
          'N/A',
        email: createOrder.email,
        amount: String(createOrder.orderData.totalAmount),
        metadata: { user_id: createOrder.id, order_id: createOrder.orderData.id },
        return_type: 'GET',
        redirect_url: `${config.FRONTEND_URL}/success`,
        cancel_url: `${config.FRONTEND_URL}/cancel`,
        ...(config.UDDOKTAPAY_WEBHOOK_URL ? { webhook_url: config.UDDOKTAPAY_WEBHOOK_URL } : {}),
      }),
    });
  } catch (error) {
    await releasePhysicalStockForFailedOrder(createOrder.orderData.id);
    throw error;
  }

  const uddoktaPayData = (await payWithUddoktaPay.json()) as {
    status?: boolean | string;
    message?: string;
    payment_url?: string;
    errors?: Record<string, string[]>;
  };

  if (!payWithUddoktaPay.ok || !uddoktaPayData.payment_url) {
    console.error('UddoktaPay Error Log:', {
      httpStatus: payWithUddoktaPay.status,
      message: uddoktaPayData.message ?? 'No payment URL returned',
      validationErrors: uddoktaPayData.errors ?? null,
      fullResponse: uddoktaPayData,
    });

    await releasePhysicalStockForFailedOrder(createOrder.orderData.id);
    throw new Error(uddoktaPayData.message ?? 'Failed to initiate payment with UddoktaPay');
  }

  return {
    gatewayUrl: uddoktaPayData.payment_url,
    orderId: createOrder.orderData.id,
    paymentType: 'ONLINE_PAYMENT' as const,
  };
};

const verifyPayment = async (req: Request) => {
  const invoice_id = String(req.query.invoice_id ?? req.body?.invoice_id ?? '');

  if (!invoice_id) {
    throw new Error('Invalid request data');
  }

  const verifyPaymentWithUddoktapay = await fetch(config.UDDOKTAPAY_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'RT-UDDOKTAPAY-API-KEY': config.UDDOKTPAY_VERIFY_API,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ invoice_id }),
  });

  const uddoktaPayData = (await verifyPaymentWithUddoktapay.json()) as {
    status: 'COMPLETED' | 'PENDING' | 'FAILED';
    metadata?: { order_id?: string };
    transaction_id?: string;
  };

  const orderId = uddoktaPayData.metadata?.order_id;
  if (uddoktaPayData.status === 'COMPLETED' && orderId) {
    const changed = await executeDbOperation(prisma =>
      prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
        const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
        if (
          order.financeSettledAt ||
          order.status === OrderStatus.REFUNDED ||
          order.status === OrderStatus.PAID
        ) {
          return { count: 0 };
        }
        if (!new Set<OrderStatus>([OrderStatus.PENDING, OrderStatus.CONFIRMED]).has(order.status)) {
          throw new Error('Order cannot be paid.');
        }
        const providerAmount = (uddoktaPayData as { amount?: string | number }).amount;
        if (
          providerAmount === undefined ||
          String(providerAmount) === '' ||
          scaled(String(providerAmount)) !== scaled(order.totalAmount.toFixed(2))
        ) {
          throw new Error('Verified payment amount mismatch or missing amount.');
        }
        await tx.order.update({
          where: { id: orderId },
          data: {
            status: OrderStatus.PAID,
            providerOrderId: uddoktaPayData.transaction_id ?? invoice_id,
            stockReservationExpiresAt: null,
          },
        });
        const payment = await tx.paymentTransaction.create({
          data: {
            userId: order.userId,
            orderId,
            amount: order.totalAmount,
            provider: PaymentProviders.UDDOKTAPAY,
            providerTransactionId: uddoktaPayData.transaction_id ?? invoice_id,
            type: TransactionType.PURCHASE,
            status: TransactionStatus.SUCCEEDED,
          },
        });
        await tx.orderItem.updateMany({
          where: { orderId, status: OrderItemStatus.PENDING },
          data: { status: OrderItemStatus.COMPLETED },
        });
        for (const item of await tx.orderItem.findMany({
          where: { orderId, courseId: { not: null } },
        })) {
          await tx.enrollment.createMany({
            data: [
              {
                userId: order.userId,
                courseId: item.courseId!,
                pricePaid: item.price,
                originalPriceAtTime: item.price,
                status: EnrollmentStatus.ACTIVE,
              },
            ],
            skipDuplicates: true,
          });
        }
        await settleVerifiedOrder(tx, orderId, payment.id);
        return { count: 1 };
      })
    );
    await autoSendToCourierIfEnabled(orderId);
    if (changed.count) {
      await notifyOrder(
        orderId,
        'PAYMENT_SUCCESS',
        'Payment confirmed',
        `Your payment for order #${orderId.slice(0, 8)} was successful.`
      );
    }
  }

  return { orderStatus: uddoktaPayData.status, orderId: orderId ?? null };
};

// for uddoktapay payment gateway End

// for EPS payment system Start

const getCheckoutQuote = async (req: Request) => {
  const userId = await identity(req);
  const data = req.body as EPSPayload['body'];
  return executeDbOperation(
    prisma =>
      prisma.$transaction(async tx => {
        await assertInstructorCanPurchaseCourses(
          tx,
          userId,
          data.orderSummary.items.courses.map(course => course.id)
        );
        const quote = await buildCheckoutQuote(tx, data, userId);
        // Tell checkout to ask for a mobile number only when online payment
        // needs one and we have none yet (no shipping phone, none on profile).
        const profile = await tx.user.findUnique({
          where: { id: userId },
          select: {
            studentProfile: { select: { encryptedPhone: true } },
            instructorProfile: { select: { encryptedPhone: true } },
          },
        });
        const needsContactPhone =
          quote.paymentRequired &&
          data.paymentMethod !== 'CASH_ON_DELIVERY' &&
          !data.shippingDetails?.phoneNumber &&
          !data.contactPhone &&
          !profile?.studentProfile?.encryptedPhone &&
          !profile?.instructorProfile?.encryptedPhone;
        return { ...quote, needsContactPhone };
      }),
    'Calculate checkout total'
  );
};

const createOrderWithEPS = async (req: Request) => {
  const data = req.body as EPSPayload['body'];
  const user = req.user;
  const shippingDetails = data.shippingDetails;
  const isCashOnDelivery = data.paymentMethod === 'CASH_ON_DELIVERY';

  if (!user.email) {
    throw new Error('Unauthorized');
  }

  if (!data.orderSummary) {
    throw new Error('Invalid order summary');
  }

  const createOrder = await executeDbOperation(async prisma => {
    return await prisma.$transaction(async tx => {
      // 1. Verify User
      const userData = await tx.user.findUnique({
        where: {
          email: user.email,
          status: 'ACTIVE',
          deletedAt: null,
        },
        select: {
          id: true,
          email: true,
          studentProfile: {
            select: {
              displayName: true,
              encryptedPhone: true,
            },
          },
          instructorProfile: {
            where: {
              deletedAt: null,
              status: 'APPROVED',
            },
            select: {
              displayName: true,
              encryptedPhone: true,
            },
          },
        },
      });

      if (!userData) {
        throw new Error('User not found');
      }

      // One transaction-scoped lock per buyer prevents simultaneous free enrollments
      // and makes repeated checkout request keys safe across API instances.
      // The lock returns PostgreSQL void; execute it without decoding a result row.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`checkout:${userData.id}`}, 0))`;
      const checkoutKey = data.checkoutRequestId
        ? `${userData.id}:${data.checkoutRequestId}`
        : null;
      const fingerprint = checkoutFingerprint(data);
      if (checkoutKey) {
        const existing = await tx.order.findUnique({
          where: { checkoutKey },
          include: {
            orderItems: {
              include: {
                course: { select: { title: true } },
                book: { select: { title: true } },
                product: { select: { title: true } },
              },
            },
            shippingAddress: true,
          },
        });
        if (existing) {
          if (existing.checkoutFingerprint !== fingerprint) {
            throw new AppError(
              'This checkout request has changed. Refresh checkout before confirming.',
              409
            );
          }
          return { ...userData, orderData: existing, replayed: true };
        }
      }
      const sessionCourses = data.orderSummary.items.courses;
      await assertInstructorCanPurchaseCourses(
        tx,
        userData.id,
        sessionCourses.map(course => course.id)
      );
      const quote = await buildCheckoutQuote(tx, data, userData.id, { lockCoupon: true });
      assertCheckoutTotal(quote, data.expectedTotal);
      const { total, shippingCost, totalWeight, hasPhysicalItems, deliveryArea } = quote;
      if (hasPhysicalItems && data.courier) {
        await assertCourierAvailable(tx, data.courier);
      }
      if (quote.needsShipping) {
        throw new AppError('Shipping details are required for physical items.', 400);
      }
      if (total > 0 && isCashOnDelivery && (!hasPhysicalItems || sessionCourses.length)) {
        throw new AppError(
          'Choose online payment for orders containing courses. Cash on Delivery is available for physical item orders.',
          400
        );
      }
      if (
        total > 0 &&
        !isCashOnDelivery &&
        !shippingDetails?.phoneNumber &&
        !data.contactPhone &&
        !userData.studentProfile?.encryptedPhone &&
        !userData.instructorProfile?.encryptedPhone
      ) {
        throw new AppError('Enter your mobile number to continue to online payment.', 400);
      }
      // Remember the first phone a student gives at checkout so we never ask again.
      const phoneToRemember = data.contactPhone ?? shippingDetails?.phoneNumber;
      if (phoneToRemember && userData.studentProfile && !userData.studentProfile.encryptedPhone) {
        await tx.studentProfile.update({
          where: { userId: userData.id },
          data: {
            encryptedPhone: encryptPhoneNumber(phoneToRemember),
            phoneLastFour: phoneToRemember.slice(-4),
          },
        });
      }
      for (const item of quote.items.filter(item => item.format === 'PHYSICAL')) {
        const result = item.productId
          ? await tx.product.updateMany({
              where: {
                id: item.productId,
                status: 'APPROVED',
                approvedPrice: money(scaled(item.price) / BigInt(item.quantity)),
                stock: { gte: item.quantity },
              },
              data: { stock: { decrement: item.quantity } },
            })
          : await tx.book.updateMany({
              where: { id: item.bookId!, stock: { gte: item.quantity } },
              data: { stock: { decrement: item.quantity } },
            });
        if (result.count !== 1) {
          throw new AppError(`Insufficient stock for ${item.title}. Refresh your cart.`, 409);
        }
      }
      const orderItemsData = quote.items.map(
        ({ productId, courseId, bookId, format, price, quantity, discountAmount, bundleId }) => ({
          productId,
          bundleId,
          courseId,
          bookId,
          format,
          price,
          discountAmount: discountAmount ?? '0.00',
          quantity,
        })
      );

      // 5. Build dynamic shipping address relation
      let shippingAddressId: string | null = null;

      if (shippingDetails && hasPhysicalItems) {
        const address = await tx.shippingAddress.create({
          data: {
            fullName: shippingDetails.fullName,
            addressLine: shippingDetails.addressLine,
            city: `${shippingDetails.upazila.name}, ${shippingDetails.district.name}, ${shippingDetails.division.name}`,
            postalCode: shippingDetails.postalCode,
            phone: shippingDetails.phoneNumber,
            country: 'Bangladesh',
            deliveryArea,
          },
          select: { id: true },
        });
        shippingAddressId = address.id;
      }

      const orderPayload: any = {
        userId: userData.id,
        checkoutKey,
        checkoutFingerprint: fingerprint,
        totalAmount: total,
        status: 'PENDING',
        provider: 'EPS',
        paymentMethod: isCashOnDelivery
          ? PaymentMethod.CASH_ON_DELIVERY
          : PaymentMethod.ONLINE_PAYMENT,
        shippingCost,
        totalWeight,
        ...(hasPhysicalItems && data.courier ? { preferredCourier: data.courier } : {}),
        ...(quote.coupon
          ? { couponId: quote.coupon.id, couponCode: quote.coupon.code, discountAmount: quote.discount }
          : {}),
        stockReservationExpiresAt:
          total === 0 || isCashOnDelivery ? null : new Date(Date.now() + 15 * 60 * 1000),
        orderItems: {
          create: orderItemsData,
        },
      };

      if (isCashOnDelivery) {
        orderPayload.provider = PaymentProviders.CASH_ON_DELIVERY;
      }

      if (shippingAddressId) {
        orderPayload.shippingAddressId = shippingAddressId;
      }

      // 6. Generate final order record
      const orderData = await tx.order.create({
        data: orderPayload,
        select: {
          id: true,
          totalAmount: true,
          status: true,
          checkoutResult: true,
          provider: true,
          stockReservationExpiresAt: true,
          orderItems: {
            select: {
              format: true,
              price: true,
              course: { select: { title: true } },
              book: { select: { title: true } },
              product: { select: { title: true } },
            },
          },
          shippingAddress: true,
        },
      });
      if (quote.coupon) {
        await tx.couponRedemption.create({
          data: {
            couponId: quote.coupon.id,
            userId: userData.id,
            orderId: orderData.id,
            discountAmount: quote.discount,
          },
        });
      }
      if (total === 0) {
        await completeNoPaymentOrder(tx, orderData.id);
      }
      if (isCashOnDelivery && total > 0) {
        await tx.order.update({
          where: { id: orderData.id },
          data: {
            checkoutResult: {
              orderId: orderData.id,
              paymentType: 'CASH_ON_DELIVERY',
              confirmationUrl: `/checkout/complete/${orderData.id}`,
            },
          },
        });
      }
      return { ...userData, orderData, replayed: false };
    });
  });

  if (!createOrder.orderData.id) {
    throw new Error('Order Creation Failed');
  }

  if (createOrder.replayed) {
    if (['FAILED', 'CANCELLED', 'REFUNDED'].includes(createOrder.orderData.status)) {
      throw new AppError(
        'This checkout attempt is no longer active. Return to your cart to start a new checkout.',
        409
      );
    }
    if (createOrder.orderData.status === 'PAID') {
      return {
        orderId: createOrder.orderData.id,
        paymentType:
          createOrder.orderData.provider === 'NO_PAYMENT_REQUIRED'
            ? ('NO_PAYMENT_REQUIRED' as const)
            : ('ORDER_COMPLETED' as const),
        confirmationUrl: `/checkout/complete/${createOrder.orderData.id}`,
      };
    }
    if (
      createOrder.orderData.stockReservationExpiresAt &&
      createOrder.orderData.stockReservationExpiresAt < new Date()
    ) {
      throw new AppError(
        'This payment attempt expired. Return to your cart and start a new checkout.',
        409
      );
    }
    if (createOrder.orderData.checkoutResult) {
      return createOrder.orderData.checkoutResult as unknown as {
        orderId: string;
        paymentType: 'ONLINE_PAYMENT' | 'CASH_ON_DELIVERY';
        gatewayUrl?: string;
        confirmationUrl?: string;
      };
    }
    return {
      orderId: createOrder.orderData.id,
      paymentType: 'PROCESSING' as const,
      message:
        'Your order already exists and payment is being prepared. Check its status before starting another checkout.',
    };
  }
  if (Number(createOrder.orderData.totalAmount) === 0) {
    // No EPS auth, phone requirement, payment record, revenue, or gateway call.
    await autoSendToCourierIfEnabled(createOrder.orderData.id).catch(error =>
      console.error('Free order courier follow-up failed', error)
    );
    await notifyOrder(
      createOrder.orderData.id,
      'ORDER_UPDATE',
      'Order confirmed',
      'Your order is complete. No payment was required.'
    ).catch(error => console.error('Order notification failed', error));
    return {
      orderId: createOrder.orderData.id,
      paymentType: 'NO_PAYMENT_REQUIRED' as const,
      paymentRequired: false,
      confirmationUrl: `/checkout/complete/${createOrder.orderData.id}`,
    };
  }

  if (isCashOnDelivery) {
    const trackingCode = await autoSendToCourierIfEnabled(createOrder.orderData.id);
    return {
      orderId: createOrder.orderData.id,
      paymentType: 'CASH_ON_DELIVERY' as const,
      confirmationUrl: `/checkout/complete/${createOrder.orderData.id}`,
      courierSubmitted: Boolean(trackingCode),
      trackingCode,
    };
  }

  const merchantTransactionId = generateEPSTransactionId();
  const callbackQuery = new URLSearchParams({
    orderId: createOrder.orderData.id,
    merchantTransactionId,
  }).toString();
  const profilePhone = createOrder.studentProfile?.encryptedPhone
    ? decryptPhoneNumber(createOrder.studentProfile.encryptedPhone)
    : createOrder.instructorProfile?.encryptedPhone
      ? decryptPhoneNumber(createOrder.instructorProfile.encryptedPhone)
      : null;
  const customerPhone = shippingDetails?.phoneNumber ?? data.contactPhone ?? profilePhone;
  if (!customerPhone) {
    throw new Error('A customer phone number is required for EPS payment.');
  }

  try {
    // Persist the merchant reference before contacting EPS. If EPS accepts a
    // request whose response is lost, reconciliation can still find it and a
    // retry with the same checkout key will not initialize a second session.
    await executeDbOperation(prisma =>
      prisma.$transaction([
        prisma.order.update({
          where: { id: createOrder.orderData.id },
          data: { providerOrderId: merchantTransactionId },
        }),
        prisma.paymentTransaction.create({
          data: {
            userId: createOrder.id,
            orderId: createOrder.orderData.id,
            amount: createOrder.orderData.totalAmount,
            currency: 'BDT',
            provider: PaymentProviders.EPS,
            paymentMethod: PaymentMethod.ONLINE_PAYMENT,
            providerTransactionId: merchantTransactionId,
            status: TransactionStatus.PENDING,
            type: TransactionType.PURCHASE,
          },
        }),
      ])
    );
    const payment = await initializeEPSPayment({
      merchantId: config.EPS_MERCHANT_ID,
      storeId: config.EPS_STORE_ID,
      CustomerOrderId: createOrder.orderData.id,
      merchantTransactionId,
      transactionTypeId: 1,
      financialEntityId: 0,
      transitionStatusId: 0,
      totalAmount: Number(createOrder.orderData.totalAmount),
      ipAddress: req.ip ?? '0.0.0.0',
      version: '1',
      successUrl: `${config.FRONTEND_URL}/payment/success?${callbackQuery}`,
      failUrl: `${config.FRONTEND_URL}/payment/fail?${callbackQuery}`,
      cancelUrl: `${config.FRONTEND_URL}/payment/cancel?${callbackQuery}`,
      customerName:
        createOrder.studentProfile?.displayName ??
        createOrder.instructorProfile?.displayName ??
        'AloSkill Customer',
      customerEmail: createOrder.email,
      CustomerPhone: customerPhone,
      CustomerAddress: createOrder.orderData.shippingAddress?.addressLine ?? 'Dhaka',
      CustomerAddress2: '',
      CustomerCity: createOrder.orderData.shippingAddress?.city ?? 'Dhaka',
      CustomerState: createOrder.orderData.shippingAddress?.city ?? 'Dhaka',
      CustomerPostcode: createOrder.orderData.shippingAddress?.postalCode ?? '1200',
      CustomerCountry: 'BD',
      ShippingMethod: createOrder.orderData.shippingAddress ? 'YES' : 'NO',
      NoOfItem: String(createOrder.orderData.orderItems.length),
      ProductName:
        createOrder.orderData.orderItems
          .map(item => item.course?.title ?? item.book?.title ?? item.product?.title)
          .filter(Boolean)
          .join(', ')
          .slice(0, 250) ?? 'AloSkill order',
      ProductProfile: 'general',
      ProductCategory: 'Education',
      ProductList: [],
      ValueA: createOrder.orderData.id,
    });

    if (!payment.TransactionId || !payment.RedirectURL) {
      throw new Error(
        payment.ErrorMessage ?? `EPS initialization failed (${payment.ErrorCode ?? 'no code'}).`
      );
    }

    await executeDbOperation(prisma =>
      prisma.$transaction([
        prisma.order.update({
          where: { id: createOrder.orderData.id },
          data: {
            providerOrderId: merchantTransactionId,
            checkoutResult: {
              gatewayUrl: payment.RedirectURL,
              orderId: createOrder.orderData.id,
              merchantTransactionId,
              paymentType: 'ONLINE_PAYMENT',
            },
          },
        }),
        prisma.paymentTransaction.update({
          where: { providerTransactionId: merchantTransactionId },
          data: { providerPaymentId: payment.TransactionId },
        }),
      ])
    );

    return {
      gatewayUrl: payment.RedirectURL,
      orderId: createOrder.orderData.id,
      merchantTransactionId,
      paymentType: 'ONLINE_PAYMENT' as const,
    };
  } catch (error) {
    console.error('EPS initialization failed:', {
      orderId: createOrder.orderData.id,
      merchantTransactionId,
      message: error instanceof Error ? error.message : String(error),
      cause: error instanceof Error ? error.cause : undefined,
    });
    // A timeout can happen after EPS accepts the payment. Keep the order
    // pending; the existing stock-expiry task safely releases it after 15 min.
    throw new Error(
      `Could not initialize EPS payment. Order ${createOrder.orderData.id} remains pending. ${
        error instanceof Error ? error.message : ''
      }`
    );
  }
};

const normalizeEPSStatus = (result: EPSVerifyResponse) =>
  String(
    result.Status ??
      result.status ??
      result.TransactionStatus ??
      result.transactionStatus ??
      'PENDING'
  ).toUpperCase();

const verifyEPSPaymentByTransactionId = async (
  merchantTransactionId: string,
  expectedOutcome = 'success',
  userEmail?: string
) => {
  if (!/^\d{17}$/.test(merchantTransactionId)) {
    throw new Error('Invalid EPS merchant transaction ID.');
  }

  const localPayment = await executeDbOperation(prisma =>
    prisma.paymentTransaction.findUnique({
      where: { providerTransactionId: merchantTransactionId },
      include: {
        order: {
          include: {
            user: { select: { email: true } },
            orderItems: true,
          },
        },
      },
    })
  );
  if (!localPayment || localPayment.provider !== PaymentProviders.EPS || !localPayment.order) {
    throw new Error('EPS payment record not found.');
  }
  if (userEmail && localPayment.order.user.email !== userEmail) {
    throw new Error('You cannot verify another user’s order.');
  }
  if (localPayment.order.financeSettledAt || localPayment.status === TransactionStatus.REFUNDED) {
    if (localPayment.status !== TransactionStatus.REFUNDED) {
      await autoSendToCourierIfEnabled(localPayment.order.id);
    }
    return {
      paymentStatus:
        localPayment.status === TransactionStatus.REFUNDED
          ? ('REFUNDED' as const)
          : ('PAID' as const),
      orderId: localPayment.order.id,
      orderStatus: localPayment.order.status,
      amount: Number(localPayment.order.totalAmount),
      currency: localPayment.order.currency,
    };
  }
  if (localPayment.order.status === OrderStatus.PAID) {
    // Also repairs orders paid by an older version that completed only
    // DIGITAL items and left PHYSICAL items pending.
    await executeDbOperation(prisma =>
      prisma.orderItem.updateMany({
        where: {
          orderId: localPayment.order?.id,
          status: OrderItemStatus.PENDING,
        },
        data: { status: OrderItemStatus.COMPLETED },
      })
    );
    await autoSendToCourierIfEnabled(localPayment.order.id);
    return {
      paymentStatus: 'PAID' as const,
      orderId: localPayment.order.id,
      orderStatus: localPayment.order.status,
      amount: Number(localPayment.order.totalAmount),
      currency: localPayment.order.currency,
    };
  }

  const epsResult = await checkEPSTransaction(merchantTransactionId);
  const epsStatus = normalizeEPSStatus(epsResult);
  const responseMerchantId = epsResult.MerchantTransactionId ?? epsResult.merchantTransactionId;
  if (responseMerchantId && responseMerchantId !== merchantTransactionId) {
    throw new Error('EPS returned a different merchant transaction ID.');
  }
  const epsAmountValue = epsResult.TotalAmount ?? epsResult.totalAmount;
  if (epsAmountValue !== undefined) {
    if (scaled(String(epsAmountValue)) !== scaled(localPayment.amount.toFixed(2))) {
      throw new Error('EPS transaction amount does not match the order amount.');
    }
  }

  const successStatuses = new Set(['SUCCESS', 'SUCCEEDED', 'COMPLETED', 'PAID']);
  const failedStatuses = new Set(['FAILED', 'FAILURE', 'DECLINED']);
  const cancelledStatuses = new Set(['CANCEL', 'CANCELLED', 'CANCELED']);

  if (successStatuses.has(epsStatus)) {
    const epsTransactionId =
      epsResult.EpsTransactionId ??
      epsResult.EPSTransactionId ??
      epsResult.TransactionId ??
      localPayment.providerPaymentId;

    const completedOrder = await executeDbOperation(prisma =>
      prisma.$transaction(async tx => {
        const claim = await tx.order.updateMany({
          where: {
            id: localPayment.order?.id,
            status: { in: [OrderStatus.PENDING, OrderStatus.CONFIRMED] },
          },
          data: {
            status: OrderStatus.PAID,
            providerOrderId: epsTransactionId ?? merchantTransactionId,
            stockReservationExpiresAt: null,
          },
        });

        if (claim.count === 0) {
          const existing = await tx.order.findUnique({ where: { id: localPayment.order?.id } });
          if (existing?.status !== OrderStatus.PAID) {
            throw new Error(`Order cannot be paid from status ${existing?.status ?? 'UNKNOWN'}.`);
          }
          return existing;
        }

        await tx.paymentTransaction.update({
          where: { providerTransactionId: merchantTransactionId },
          data: {
            status: TransactionStatus.SUCCEEDED,
            providerPaymentId: epsTransactionId ?? localPayment.providerPaymentId,
          },
        });
        // COMPLETED means payment completed. Physical items later move to
        // SHIPPED and DELIVERED when courier tracking advances.
        await tx.orderItem.updateMany({
          where: { orderId: localPayment.order?.id },
          data: { status: OrderItemStatus.COMPLETED },
        });

        for (const item of localPayment.order?.orderItems ?? []) {
          if (item.courseId) {
            const enrollment = await tx.enrollment.createMany({
              data: [
                {
                  userId: localPayment.userId,
                  courseId: item.courseId,
                  pricePaid: item.price.minus(item.discountAmount),
                  originalPriceAtTime: item.price,
                  status: EnrollmentStatus.ACTIVE,
                },
              ],
              skipDuplicates: true,
            });
            const course = await tx.course.update({
              where: { id: item.courseId },
              data: {
                totalRevenueAmount: { increment: item.price.minus(item.discountAmount) },
                ...(enrollment.count ? { enrollmentCount: { increment: 1 } } : {}),
              },
              select: { createdById: true },
            });
            if (course.createdById) {
              await tx.instructorProfile.update({
                where: { id: course.createdById },
                data: {
                  totalRevenueAmount: { increment: item.price.minus(item.discountAmount) },
                  ...(enrollment.count ? { totalStudents: { increment: 1 } } : {}),
                },
              });
            }
            await tx.wishlist.deleteMany({
              where: { userId: localPayment.userId, courseId: item.courseId },
            });
          }
          if (item.bookId) {
            await tx.book.update({
              where: { id: item.bookId },
              data: { totalEarning: { increment: item.price.minus(item.discountAmount) } },
            });
            await tx.wishlist.deleteMany({
              where: { userId: localPayment.userId, bookId: item.bookId },
            });
          }
        }

        await settleVerifiedOrder(tx, localPayment.order!.id, localPayment.id);
        return tx.order.findUniqueOrThrow({ where: { id: localPayment.order?.id } });
      })
    );

    await autoSendToCourierIfEnabled(localPayment.order.id);
    await notifyOrder(
      localPayment.order.id,
      'PAYMENT_SUCCESS',
      'Payment confirmed',
      `Your EPS payment for order #${localPayment.order.id.slice(0, 8)} was successful.`
    );
    return {
      paymentStatus: 'PAID' as const,
      orderId: completedOrder.id,
      orderStatus: completedOrder.status,
      amount: Number(completedOrder.totalAmount),
      currency: completedOrder.currency,
    };
  }

  if (failedStatuses.has(epsStatus) || cancelledStatuses.has(epsStatus)) {
    const finalStatus = cancelledStatuses.has(epsStatus)
      ? OrderStatus.CANCELLED
      : OrderStatus.FAILED;
    await releasePhysicalStockForFailedOrder(localPayment.order.id, finalStatus);
    await executeDbOperation(prisma =>
      prisma.paymentTransaction.updateMany({
        where: {
          providerTransactionId: merchantTransactionId,
          status: TransactionStatus.PENDING,
        },
        data: { status: TransactionStatus.FAILED },
      })
    );
    return {
      paymentStatus: finalStatus,
      orderId: localPayment.order.id,
      orderStatus: finalStatus,
      amount: Number(localPayment.order.totalAmount),
      currency: localPayment.order.currency,
    };
  }

  return {
    paymentStatus: 'PENDING' as const,
    orderId: localPayment.order.id,
    orderStatus: localPayment.order.status,
    amount: Number(localPayment.order.totalAmount),
    currency: localPayment.order.currency,
    message:
      expectedOutcome === 'success'
        ? 'EPS has not confirmed the payment yet. Please check again shortly.'
        : 'EPS still reports this transaction as pending.',
  };
};

const verifyEPSPayment = async (req: Request) => {
  const userEmail = req.user?.email;
  if (!userEmail) {
    throw new Error('Unauthorized');
  }
  return verifyEPSPaymentByTransactionId(
    String(req.body?.merchantTransactionId ?? '').trim(),
    String(req.body?.expectedOutcome ?? 'success').toLowerCase(),
    userEmail
  );
};

const reconcilePendingEPSPayments = async () => {
  const pending = await executeDbOperation(prisma =>
    prisma.paymentTransaction.findMany({
      where: {
        provider: PaymentProviders.EPS,
        status: TransactionStatus.PENDING,
        providerTransactionId: { not: null },
        order: { status: OrderStatus.PENDING },
        createdAt: { lte: new Date(Date.now() - 30_000) },
      },
      select: { providerTransactionId: true },
      orderBy: { createdAt: 'asc' },
      take: 20,
    })
  );
  for (const payment of pending) {
    if (!payment.providerTransactionId) {
      continue;
    }
    try {
      await verifyEPSPaymentByTransactionId(payment.providerTransactionId);
    } catch (error) {
      console.error('EPS reconciliation failed:', {
        merchantTransactionId: payment.providerTransactionId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return pending.length;
};

// for EPS payment system End

const refreshOrderTracking = async (orderId: string, where: Prisma.OrderWhereInput) => {
  const order = await executeDbOperation(prisma =>
    prisma.order.findFirst({
      where: { id: orderId, ...where },
      select: { id: true, courierTrackingCode: true, courierStatus: true, courierName: true },
    })
  );
  if (!order) {
    throw new Error('Order not found');
  }
  const adapter = courierAdapter(order.courierName);
  if (!order.courierTrackingCode) {
    return { trackingAvailable: false, courierStatus: null };
  }

  const courierStatus = await adapter.getStatus(order.courierTrackingCode);
  const progress = adapter.progress(courierStatus);
  const mappedOrderStatus = progressToOrderStatus[progress];
  const delivered = progress === 'delivered';
  const cancelled = progress === 'cancelled';

  await executeDbOperation(prisma =>
    prisma.$transaction([
      prisma.order.update({
        where: { id: order.id },
        data: {
          courierStatus,
          courierStatusUpdatedAt: new Date(),
          courierLastError: null,
          ...(mappedOrderStatus ? { status: mappedOrderStatus } : {}),
        },
      }),
      prisma.orderItem.updateMany({
        where: { orderId: order.id, format: PurchaseFormat.PHYSICAL },
        data: {
          ...(delivered
            ? { status: OrderItemStatus.DELIVERED, deliveredAt: new Date() }
            : cancelled
              ? { status: OrderItemStatus.PENDING }
              : { status: OrderItemStatus.SHIPPED }),
        },
      }),
    ])
  );

  if (order.courierStatus !== courierStatus) {
    await notifyOrder(
      order.id,
      'ORDER_UPDATE',
      'Delivery status updated',
      `Order #${order.id.slice(0, 8)} is now ${courierStatus.replaceAll('_', ' ')}.`
    );
  }

  return { trackingAvailable: true, courierStatus };
};

const refreshMyOrderTracking = async (req: Request) => {
  const userEmail = req.user?.email;
  if (!userEmail) {
    throw new Error('Unauthorized');
  }
  return refreshOrderTracking(req.params.orderId as string, { user: { email: userEmail } });
};

const getShippingQuote = async (req: Request) => {
  const districtId = typeof req.query.districtId === 'string' ? req.query.districtId : '';
  const upazilaId = typeof req.query.upazilaId === 'string' ? req.query.upazilaId : '';
  const weight = Number(req.query.weight ?? 0);
  if (!districtId || !upazilaId || !Number.isFinite(weight) || weight < 0) {
    throw new Error('A valid district, upazila and weight are required');
  }
  const deliveryArea = getDeliveryArea({ districtId, upazilaId });
  return {
    deliveryArea,
    shippingCost: calculateShippingCost(deliveryArea, weight),
    weight,
  };
};

const retrySteadfastConsignment = async (req: Request) => {
  const orderId = req.params.orderId as string;
  const trackingCode = await createCourierConsignmentForOrder(orderId);
  return { courierSubmitted: Boolean(trackingCode), trackingCode };
};

const getMyOrders = async (req: Request) => {
  const userEmail = req.user?.email;
  if (!userEmail) {
    throw new Error('Unauthorized');
  }

  const orders = await executeDbOperation(prisma =>
    prisma.order.findMany({
      where: { user: { email: userEmail }, orderItems: { some: {} } },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        totalAmount: true,
        shippingCost: true,
        totalWeight: true,
        currency: true,
        status: true,
        provider: true,
        paymentMethod: true,
        providerOrderId: true,
        courierName: true,
        courierConsignmentId: true,
        courierTrackingCode: true,
        courierStatus: true,
        courierStatusUpdatedAt: true,
        courierLastError: true,
        deliveryCourierName: true,
        deliveryTrackingNumber: true,
        couponCode: true,
        discountAmount: true,
        createdAt: true,
        updatedAt: true,
        shippingAddress: true,
        orderItems: {
          select: {
            id: true,
            quantity: true,
            format: true,
            price: true,
            status: true,
            courierName: true,
            trackingNumber: true,
            shippedAt: true,
            deliveredAt: true,
            book: { select: { id: true, title: true, author: true, coverImage: true } },
            product: { select: { id: true, title: true, imageUrls: true } },
            course: { select: { id: true, title: true, thumbnailUrl: true } },
          },
        },
      },
    })
  );

  return orders.map(order => ({
    ...order,
    totalAmount: Number(order.totalAmount),
    shippingCost: Number(order.shippingCost),
    discountAmount: Number(order.discountAmount),
    totalWeight: Number(order.totalWeight),
    orderItems: order.orderItems.map(item => ({ ...item, price: Number(item.price) })),
  }));
};

const getMyOrderById = async (req: Request) => {
  const userEmail = req.user?.email;
  const orderId = req.params.orderId as string;
  if (!userEmail) {
    throw new Error('Unauthorized');
  }

  const order = await executeDbOperation(prisma =>
    prisma.order.findFirst({
      where: { id: orderId, user: { email: userEmail } },
      select: {
        id: true,
        totalAmount: true,
        shippingCost: true,
        totalWeight: true,
        currency: true,
        status: true,
        provider: true,
        paymentMethod: true,
        providerOrderId: true,
        courierName: true,
        courierConsignmentId: true,
        courierTrackingCode: true,
        courierStatus: true,
        courierStatusUpdatedAt: true,
        courierLastError: true,
        deliveryCourierName: true,
        deliveryTrackingNumber: true,
        couponCode: true,
        discountAmount: true,
        createdAt: true,
        updatedAt: true,
        shippingAddress: true,
        orderItems: {
          select: {
            id: true,
            quantity: true,
            format: true,
            price: true,
            status: true,
            courierName: true,
            trackingNumber: true,
            shippedAt: true,
            deliveredAt: true,
            book: { select: { id: true, title: true, author: true, coverImage: true } },
            product: { select: { id: true, title: true, imageUrls: true } },
            course: { select: { id: true, title: true, thumbnailUrl: true } },
          },
        },
        statusEvents: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            status: true,
            note: true,
            noteVisibleToBuyer: true,
            courierName: true,
            trackingNumber: true,
            createdAt: true,
          },
        },
      },
    })
  );

  if (!order) {
    throw new Error('Order not found');
  }

  return {
    ...order,
    // Admin-only notes stay on the server; the buyer still sees the step.
    statusEvents: order.statusEvents.map(({ noteVisibleToBuyer, note, ...event }) => ({
      ...event,
      note: noteVisibleToBuyer ? note : null,
    })),
    totalAmount: Number(order.totalAmount),
    shippingCost: Number(order.shippingCost),
    discountAmount: Number(order.discountAmount),
    totalWeight: Number(order.totalWeight),
    orderItems: order.orderItems.map(item => ({ ...item, price: Number(item.price) })),
  };
};

// ─── Admin order management ──────────────────────────────────────────────

const assertAdmin = async (email: string | undefined) => {
  if (!email) {
    throw new AppError('Admin access required.', 403);
  }
  const admin = await executeDbOperation(prisma =>
    prisma.user.findUnique({
      where: { email, deletedAt: null, status: 'ACTIVE' },
      select: { id: true, assignedRole: { select: { role: true } } },
    })
  );
  if (!admin?.assignedRole.some(r => ['ADMIN', 'SUPERADMIN'].includes(String(r.role)))) {
    throw new AppError('Admin access required.', 403);
  }
  return admin;
};

const adminOrderSelect = {
  id: true,
  totalAmount: true,
  shippingCost: true,
  totalWeight: true,
  currency: true,
  status: true,
  provider: true,
  paymentMethod: true,
  providerOrderId: true,
  preferredCourier: true,
  courierName: true,
  courierConsignmentId: true,
  courierTrackingCode: true,
  courierStatus: true,
  courierStatusUpdatedAt: true,
  courierLastError: true,
  deliveryCourierName: true,
  deliveryTrackingNumber: true,
  couponCode: true,
  discountAmount: true,
  createdAt: true,
  updatedAt: true,
  shippingAddress: true,
  user: {
    select: {
      id: true,
      email: true,
      studentProfile: { select: { displayName: true } },
      instructorProfile: { select: { displayName: true } },
    },
  },
  orderItems: {
    select: {
      id: true,
      quantity: true,
      format: true,
      price: true,
      status: true,
      courierName: true,
      trackingNumber: true,
      shippedAt: true,
      deliveredAt: true,
      book: { select: { id: true, title: true, author: true, coverImage: true } },
      product: { select: { id: true, title: true, imageUrls: true } },
      course: { select: { id: true, title: true, thumbnailUrl: true } },
    },
  },
} satisfies Prisma.OrderSelect;

type AdminOrderRow = Prisma.OrderGetPayload<{ select: typeof adminOrderSelect }>;

const formatAdminOrder = (order: AdminOrderRow) => {
  const physical = order.orderItems.some(item => item.format === PurchaseFormat.PHYSICAL);
  const fulfilment = {
    status: order.status,
    paymentMethod: order.paymentMethod,
    totalIsZero: order.totalAmount.isZero(),
    hasPhysicalItems: physical,
  };
  return {
    ...order,
    totalAmount: Number(order.totalAmount),
    shippingCost: Number(order.shippingCost),
    discountAmount: Number(order.discountAmount),
    totalWeight: Number(order.totalWeight),
    user: {
      id: order.user.id,
      email: order.user.email,
      name: order.user.studentProfile?.displayName ?? order.user.instructorProfile?.displayName ?? order.user.email,
    },
    orderItems: order.orderItems.map(item => ({ ...item, price: Number(item.price) })),
    isPhysical: physical,
    awaitingConfirmation: isAwaitingConfirmation(fulfilment),
    /** Steps the admin may pick now, with the reason when one is blocked. */
    allowedStatuses: (['CONFIRMED', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'RETURNED'] as const)
      .filter(next => next !== order.status && transitionError(fulfilment, next) === null),
    canUpdateDelivery: transitionError(fulfilment, 'CONFIRMED') === null || order.status === OrderStatus.DELIVERED,
    canSendToCourier:
      physical &&
      !order.courierTrackingCode &&
      order.courierStatus !== 'creating' &&
      isReadyToShip(order) &&
      Boolean(order.shippingAddress),
  };
};

const physicalOrderItem = { some: { format: PurchaseFormat.PHYSICAL } } as const;

/** New physical orders nobody has confirmed yet (mirrors isAwaitingConfirmation). */
const toConfirmWhere: Prisma.OrderWhereInput = {
  orderItems: physicalOrderItem,
  OR: [
    { status: OrderStatus.PAID },
    { status: OrderStatus.PENDING, paymentMethod: PaymentMethod.CASH_ON_DELIVERY },
  ],
};

/** Confirmed physical orders on their way to the buyer. */
const inDeliveryWhere: Prisma.OrderWhereInput = {
  orderItems: physicalOrderItem,
  status: { in: [OrderStatus.CONFIRMED, OrderStatus.PROCESSING, OrderStatus.SHIPPED, OrderStatus.OUT_FOR_DELIVERY] },
};

const dayBoundary = (value: string, end: boolean) =>
  new Date(`${value}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);

const listAdminOrders = async (req: Request) => {
  await assertAdmin(req.user?.email);
  const q = AdminOrdersQuerySchema.parse(req.query);
  const physicalItem = { some: { format: PurchaseFormat.PHYSICAL } } as const;
  const and: Prisma.OrderWhereInput[] = [{ orderItems: { some: {} } }];
  if (q.status !== 'ALL') {and.push({ status: q.status as OrderStatus });}
  if (q.kind === 'physical') {and.push({ orderItems: physicalItem });}
  if (q.kind === 'digital') {and.push({ orderItems: { none: { format: PurchaseFormat.PHYSICAL } } });}
  if (q.courier === 'needs_dispatch') {
    and.push({
      orderItems: physicalItem,
      courierTrackingCode: null,
      OR: [{ status: OrderStatus.PAID }, { paymentMethod: PaymentMethod.CASH_ON_DELIVERY, status: { notIn: [OrderStatus.PENDING, OrderStatus.FAILED, OrderStatus.CANCELLED, OrderStatus.REFUNDED] } }],
    });
  }
  if (q.courier === 'failed') {and.push({ courierLastError: { not: null }, courierTrackingCode: null });}
  if (q.queue === 'to_confirm') {and.push(toConfirmWhere);}
  if (q.queue === 'in_delivery') {and.push(inDeliveryWhere);}
  if (q.courier === 'dispatched') {and.push({ courierTrackingCode: { not: null } });}
  if (q.from || q.to) {
    and.push({
      createdAt: {
        ...(q.from ? { gte: dayBoundary(q.from, false) } : {}),
        ...(q.to ? { lte: dayBoundary(q.to, true) } : {}),
      },
    });
  }
  if (q.search) {
    and.push({
      OR: [
        ...(/^[0-9a-f-]{8,36}$/i.test(q.search) ? [{ id: { startsWith: q.search.toLowerCase() } }] : []),
        { user: { email: { contains: q.search, mode: 'insensitive' } } },
        { shippingAddress: { is: { phone: { contains: q.search } } } },
        { shippingAddress: { is: { fullName: { contains: q.search, mode: 'insensitive' } } } },
        { courierTrackingCode: q.search },
        { deliveryTrackingNumber: q.search },
      ],
    });
  }
  const where: Prisma.OrderWhereInput = { AND: and };

  const [orders, total, toConfirm, inDelivery, courierFailed] = await executeDbOperation(prisma =>
    Promise.all([
      prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        select: adminOrderSelect,
      }),
      prisma.order.count({ where }),
      prisma.order.count({ where: toConfirmWhere }),
      prisma.order.count({ where: inDeliveryWhere }),
      prisma.order.count({
        where: {
          courierLastError: { not: null },
          courierTrackingCode: null,
          status: { notIn: [OrderStatus.CANCELLED, OrderStatus.REFUNDED, OrderStatus.RETURNED, OrderStatus.FAILED] },
        },
      }),
    ])
  );

  return {
    items: orders.map(formatAdminOrder),
    summary: { toConfirm, inDelivery, courierFailed },
    pagination: { page: q.page, limit: q.limit, total, hasMore: q.page * q.limit < total },
  };
};

const getAdminOrder = async (req: Request) => {
  await assertAdmin(req.user?.email);
  const order = await executeDbOperation(prisma =>
    prisma.order.findUnique({
      where: { id: String(req.params.orderId) },
      select: {
        ...adminOrderSelect,
        paymentTransactions: {
          orderBy: { createdAt: 'desc' },
          select: { id: true, provider: true, status: true, amount: true, providerTransactionId: true, createdAt: true },
        },
        statusEvents: { orderBy: { createdAt: 'asc' } },
      },
    })
  );
  if (!order) {
    throw new AppError('Order not found', 404);
  }
  const adminIds = [...new Set(order.statusEvents.flatMap(e => (e.createdById ? [e.createdById] : [])))];
  const admins = adminIds.length
    ? await executeDbOperation(prisma =>
        prisma.user.findMany({ where: { id: { in: adminIds } }, select: { id: true, email: true } })
      )
    : [];
  return {
    ...formatAdminOrder(order),
    paymentTransactions: order.paymentTransactions.map(t => ({ ...t, amount: Number(t.amount) })),
    statusEvents: order.statusEvents.map(e => ({
      ...e,
      createdBy: e.createdById ? (admins.find(a => a.id === e.createdById)?.email ?? 'Admin') : 'System',
    })),
  };
};

const adminRefreshOrderTracking = async (req: Request) => {
  await assertAdmin(req.user?.email);
  return refreshOrderTracking(String(req.params.orderId), {});
};

const adminSendToCourier = async (req: Request) => {
  const admin = await assertAdmin(req.user?.email);
  const orderId = String(req.params.orderId);
  const trackingCode = await createCourierConsignmentForOrder(orderId, admin.id);
  const order = await executeDbOperation(prisma =>
    prisma.order.findUnique({ where: { id: orderId }, select: { courierLastError: true } })
  );
  await executeDbOperation(prisma =>
    prisma.auditLog.create({
      data: {
        userId: admin.id,
        action: 'ADMIN_ORDER_SENT_TO_COURIER',
        entityType: 'ORDER',
        entityId: orderId,
        changesAfter: { trackingCode: trackingCode ?? null, error: order?.courierLastError ?? null },
      },
    })
  );
  return {
    courierSubmitted: Boolean(trackingCode),
    trackingCode,
    error: trackingCode ? null : (order?.courierLastError ?? 'The order is not ready for the courier (unpaid, no physical items, no address, already shipped, or already sending).'),
  };
};

const adminUpdateOrderStatus = async (req: Request) => {
  const admin = await assertAdmin(req.user?.email);
  const orderId = String(req.params.orderId);
  const input = AdminOrderStatusSchema.parse(req.body ?? {});
  const next = input.status;
  const updated = await executeDbOperation(prisma =>
    prisma.$transaction(async tx => {
      // Lock the row so two admins clicking at once cannot both restock.
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: {
          id: true,
          status: true,
          paymentMethod: true,
          totalAmount: true,
          userId: true,
          financeSettledAt: true,
          deliveryCourierName: true,
          deliveryTrackingNumber: true,
          orderItems: {
            where: { format: PurchaseFormat.PHYSICAL },
            select: { id: true, bookId: true, productId: true, quantity: true },
          },
        },
      });
      if (!order) {
        throw new AppError('Order not found', 404);
      }
      const problem = transitionError(
        {
          status: order.status,
          paymentMethod: order.paymentMethod,
          totalIsZero: order.totalAmount.isZero(),
          hasPhysicalItems: order.orderItems.length > 0,
        },
        next
      );
      if (problem) {
        throw new AppError(problem, 409);
      }

      const courierName = input.courierName === undefined ? order.deliveryCourierName : input.courierName;
      const trackingNumber = input.trackingNumber === undefined ? order.deliveryTrackingNumber : input.trackingNumber;
      const statusChanged = order.status !== next;
      const trackingChanged =
        courierName !== order.deliveryCourierName || trackingNumber !== order.deliveryTrackingNumber;
      if (!statusChanged && !trackingChanged && !input.note) {
        throw new AppError('Nothing to save. Pick a new status, change the tracking details, or add a note.', 400);
      }

      const now = new Date();
      const saved = await tx.order.update({
        where: { id: orderId },
        data: {
          status: next as OrderStatus,
          deliveryCourierName: courierName,
          deliveryTrackingNumber: trackingNumber,
        },
        select: { id: true, status: true, deliveryCourierName: true, deliveryTrackingNumber: true },
      });

      if (statusChanged) {
        const physical = { orderId, format: PurchaseFormat.PHYSICAL } as const;
        if (next === 'SHIPPED' || next === 'OUT_FOR_DELIVERY') {
          await tx.orderItem.updateMany({
            where: { ...physical, status: { in: [OrderItemStatus.PENDING, OrderItemStatus.COMPLETED] } },
            data: { status: OrderItemStatus.SHIPPED, shippedAt: now },
          });
        } else if (next === 'DELIVERED') {
          await tx.orderItem.updateMany({
            where: { ...physical, status: { not: OrderItemStatus.REFUNDED } },
            data: { status: OrderItemStatus.DELIVERED, deliveredAt: now },
          });
          // Cash on delivery: the cash is collected now, so record the payment
          // and credit instructors and sellers (holding period starts today).
          // Online orders were settled when the payment was verified.
          if (
            order.paymentMethod === PaymentMethod.CASH_ON_DELIVERY &&
            !order.financeSettledAt &&
            !order.totalAmount.isZero()
          ) {
            const payment = await tx.paymentTransaction.create({
              data: {
                userId: order.userId,
                orderId,
                amount: order.totalAmount,
                currency: 'BDT',
                provider: PaymentProviders.CASH_ON_DELIVERY,
                paymentMethod: PaymentMethod.CASH_ON_DELIVERY,
                status: 'SUCCEEDED',
                type: 'PURCHASE',
              },
            });
            await settleVerifiedOrder(tx, orderId, payment.id, now);
          }
        } else if (next === 'CONFIRMED' || next === 'PROCESSING') {
          // Stepping back from Shipped to fix a wrong click.
          await tx.orderItem.updateMany({
            where: { ...physical, status: OrderItemStatus.SHIPPED },
            data: {
              status:
                order.paymentMethod === PaymentMethod.CASH_ON_DELIVERY ? OrderItemStatus.PENDING : OrderItemStatus.COMPLETED,
              shippedAt: null,
            },
          });
        }
        if (restocksOn(next)) {
          for (const item of order.orderItems) {
            if (item.productId) {
              await tx.product.update({ where: { id: item.productId }, data: { stock: { increment: item.quantity } } });
            }
            if (item.bookId) {
              await tx.book.update({ where: { id: item.bookId }, data: { stock: { increment: item.quantity } } });
            }
          }
        }
      }

      await tx.orderStatusEvent.create({
        data: {
          orderId,
          status: next as OrderStatus,
          note: input.note ?? null,
          noteVisibleToBuyer: input.noteVisibleToBuyer,
          courierName,
          trackingNumber,
          createdById: admin.id,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'ADMIN_ORDER_STATUS_CHANGED',
          entityType: 'ORDER',
          entityId: orderId,
          changesBefore: {
            status: order.status,
            courierName: order.deliveryCourierName,
            trackingNumber: order.deliveryTrackingNumber,
          },
          changesAfter: { status: next, courierName, trackingNumber, note: input.note ?? null },
        },
      });
      return { statusChanged, trackingChanged, saved };
    })
  );

  const visibleNote = input.note && input.noteVisibleToBuyer ? input.note : null;
  if (updated.statusChanged || updated.trackingChanged || visibleNote) {
    const { deliveryCourierName: courier, deliveryTrackingNumber: tracking } = updated.saved;
    const parts = [
      updated.statusChanged
        ? `Order #${orderId.slice(0, 8)} is now ${next.toLowerCase().replaceAll('_', ' ')}.`
        : `Order #${orderId.slice(0, 8)} has a delivery update.`,
      courier || tracking ? `Courier: ${[courier, tracking ? `tracking ${tracking}` : null].filter(Boolean).join(', ')}.` : null,
      visibleNote,
    ];
    await notifyOrder(
      orderId,
      'ORDER_UPDATE',
      updated.statusChanged ? STATUS_HEADLINE[next] : 'Delivery update',
      parts.filter(Boolean).join(' ')
    ).catch(error => console.error('Order notification failed', error));
  }
  return updated.saved;
};

export const orderService = {
  listAdminOrders,
  getAdminOrder,
  adminRefreshOrderTracking,
  adminSendToCourier,
  adminUpdateOrderStatus,
  getCheckoutQuote,
  createPayment,
  validateIPN,
  createOrderWithUDDOKTAPAY,
  verifyPayment,
  getMyOrders,
  getMyOrderById,
  refreshMyOrderTracking,
  getShippingQuote,
  retrySteadfastConsignment,
  createOrderWithEPS,
  verifyEPSPayment,
  reconcilePendingEPSPayments,
};
