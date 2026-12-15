/** What an admin can be allowed to open. Keep in step with the admin sidebar. */
export const ADMIN_PERMISSIONS = {
  users: 'Users and instructors',
  courses: 'Courses',
  books: 'Books, authors and products',
  sellers: 'Educational tools sellers',
  approvals: 'Approvals',
  orders: 'Orders and couriers',
  finance: 'Finance and payouts',
  reviews: 'Reviews',
  coupons: 'Coupons',
  bundles: 'Bundles',
  certificates: 'Certificates',
  gamification: 'Gamification and badges',
  messages: 'Message search',
  cms: 'CMS pages',
  notifications: 'Notifications',
  analytics: 'Analytics',
  security: 'Security and sessions',
  settings: 'Settings and appearance',
} as const;
export type AdminPermission = keyof typeof ADMIN_PERMISSIONS;

/** Paths every admin may use, such as the dashboard and sidebar counts. */
const ANY_ADMIN = [/^\/admin\/(nav-counts|dashboard|me\/access|me\/password)$/];

/**
 * Admin API paths (after /api/v1) and the permission each needs. An admin
 * path not listed here needs full access, so new admin routes are closed to
 * restricted admins until someone maps them.
 */
const ROUTES: [RegExp, AdminPermission][] = [
  [/^\/admin\/(courses|course-categories)(\/|$)/, 'courses'],
  [/^\/course\/admin\//, 'courses'],
  [/^\/admin\/(all-approvals|approvals)(\/|$)/, 'approvals'],
  [/^\/admin\/(security|audit-logs|sessions)(\/|$)/, 'security'],
  [/^\/admin\/users\/[^/]+\/revoke-sessions$/, 'security'],
  [/^\/admin\/reviews(\/|$)/, 'reviews'],
  [/^\/user\/admin\//, 'users'],
  [/^\/(book|product)\/admin(\/|$)/, 'books'],
  [/^\/seller\/admin(\/|$)/, 'sellers'],
  [/^\/order\/admin\//, 'orders'],
  [/^\/finance\/admin\//, 'finance'],
  [/^\/coupon\/admin(\/|$)/, 'coupons'],
  [/^\/bundle\/admin(\/|$)/, 'bundles'],
  [/^\/learning\/admin\/certificates(\/|$)/, 'certificates'],
  [/^\/gamification\/admin(\/|$)/, 'gamification'],
  [/^\/chat\/admin\//, 'messages'],
  [/^\/platform\/admin\/pages(\/|$)/, 'cms'],
  [/^\/platform\/admin\/broadcasts(\/|$)/, 'notifications'],
  [/^\/platform\/admin\/analytics(\/|$)/, 'analytics'],
  [/^\/(settings\/admin|appearance|course\/video\/admin)(\/|$)/, 'settings'],
];

export const permissionForPath = (path: string): AdminPermission | 'any' | 'full' => {
  if (ANY_ADMIN.some(r => r.test(path))) {return 'any';}
  return ROUTES.find(([r]) => r.test(path))?.[1] ?? 'full';
};
