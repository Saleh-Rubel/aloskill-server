import express from "express";
import { authenticate, requireAdmin, requireInstructor } from "../../middleware/auth.js";
import { generalLimiter } from "../../middleware/security.js";
import { financeController as c } from "./finance.controller.js";
const router = express.Router({ caseSensitive: true });
router.use(generalLimiter);
/** Instructors and sellers: both earn from sales and are paid out the same way. */
const requireEarner = authenticate({ roles: ["INSTRUCTOR", "SELLER", "ADMIN"], strategy: "any" });
router.get("/instructor/catalog", requireInstructor, c.catalog);
router.get("/instructor/overview", requireEarner, c.myOverview);
router.get("/instructor/transactions", requireEarner, c.myTransactions);
router.get("/instructor/payouts", requireEarner, c.myPayouts);
router.post("/instructor/payouts", requireEarner, c.requestPayout);
router.get("/instructor/payouts/:id", requireEarner, c.myPayoutDetail);
router.patch("/instructor/payouts/:id", requireEarner, c.cancelPayout);
router.get("/instructor/accounts", requireEarner, c.methods);
router.post("/instructor/accounts", requireEarner, c.saveMethod);
router.get("/admin/overview", requireAdmin, c.overview);
router.get("/admin/transactions", requireAdmin, c.transactions);
router.get("/admin/payouts", requireAdmin, c.payouts);
router.get("/admin/payouts/:id", requireAdmin, c.payoutDetail);
router.patch("/admin/payouts/:id", requireAdmin, c.updatePayout);
router.get("/admin/settings", requireAdmin, c.settings);
router.patch("/admin/settings", requireAdmin, c.updateSettings);
router.get("/admin/instructors", requireAdmin, c.instructors);
router.patch(
  "/admin/instructors/:id/commission",
  requireAdmin,
  c.updateOverride,
);
router.get(
  "/admin/products/:type/:id/commission",
  requireAdmin,
  c.commissionSuggestion,
);
router.patch(
  "/admin/products/:type/:id/commission",
  requireAdmin,
  c.updateProductCommission,
);
router.post("/admin/order-items/:id/refund", requireAdmin, c.refund);
export const FinanceRoutes = router;
