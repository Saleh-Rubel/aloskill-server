import { ProductRoutes } from "../modules/product/product.routes.js";
import { CreatorRoutes } from '../modules/creator/creator.routes.js';
import { SellerRoutes } from '../modules/seller/seller.routes.js';
import express from 'express';
import { AssessmentRoutes } from '../modules/assessment/assessment.routes.js';
import { FinanceRoutes } from '../modules/finance/finance.routes.js';
import { AdminRoutes } from '../modules/admin/admin.routes.js';
import { AppearanceRoutes } from '../modules/appearance/appearance.routes.js';
import { AuthRoutes } from '../modules/auth/auth.routes.js';
import { BookRoutes } from '../modules/book/book.routes.js';
import { CartRoutes } from '../modules/cart/cart.routes.js';
import { ChatRoutes } from '../modules/chat/chat.routes.js';
import { ContactRoutes } from '../modules/contact/contact.routes.js';
import { CouponRoutes } from '../modules/coupon/coupon.routes.js';
import { BundleRoutes } from '../modules/bundle/bundle.routes.js';
import { LearningRoutes } from '../modules/learning/learning.routes.js';
import { PlatformRoutes } from '../modules/platform/platform.routes.js';
import { GamificationRoutes } from '../modules/gamification/gamification.routes.js';
import { VideoRoutes } from '../modules/course/video.routes.js';
import { CourseRoutes } from '../modules/course/course.routes.js';
import { NotificationRoutes } from '../modules/notification/notification.routes.js';
import { OrderRoutes } from '../modules/order/order.routes.js';
import { SettingsRoutes } from '../modules/settings/settings.routes.js';
import { UserRoutes } from '../modules/user/user.routes.js';

const router = express.Router({ caseSensitive: true });

const moduleRoutes = [
  { path: '/product', route: ProductRoutes },
  { path: '/creator', route: CreatorRoutes },
  { path: '/seller', route: SellerRoutes },
  { path: '/assessments', route: AssessmentRoutes },
  { path: '/finance', route: FinanceRoutes },
  { path: '/auth', route: AuthRoutes },
  { path: '/user', route: UserRoutes },
  { path: '/course/video', route: VideoRoutes },
  { path: '/course', route: CourseRoutes },
  { path: '/order', route: OrderRoutes },
  { path: '/book', route: BookRoutes },
  { path: '/admin', route: AdminRoutes },
  { path: '/appearance', route: AppearanceRoutes },
  { path: '/settings', route: SettingsRoutes },
  { path: '/cart', route: CartRoutes },
  { path: '/chat', route: ChatRoutes },
  { path: '/notifications', route: NotificationRoutes },
  { path: '/contact', route: ContactRoutes },
  { path: '/coupon', route: CouponRoutes },
  { path: '/bundle', route: BundleRoutes },
  { path: '/learning', route: LearningRoutes },
  { path: '/platform', route: PlatformRoutes },
  { path: '/gamification', route: GamificationRoutes },
];

moduleRoutes.forEach(route => router.use(route.path, route.route));

export default router;
