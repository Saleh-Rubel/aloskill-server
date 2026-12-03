import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { adminService } from './admin.service.js';

const allApprovals = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Pending approvals retrieved', await adminService.allApprovals(req));
});
const approvalDetail = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Approval details retrieved', await adminService.approvalDetail(req));
});
const decideApproval = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Approval decision saved', await adminService.decideApproval(req));
});
const adminDashboard = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Admin dashboard retrieved', await adminService.adminDashboard(req));
});
const adminCourses = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Admin courses retrieved', await adminService.adminCourses(req));
});
const adminCourseAction = catchAsync(async (req, res): Promise<void> => {
  ResponseHandler.ok(res, 'Course action completed', await adminService.adminCourseAction(req));
});
const navCounts = catchAsync(async (req, res): Promise<void> => {
  res.set('Cache-Control', 'no-store');
  ResponseHandler.ok(res, 'Admin nav counts retrieved', await adminService.navCounts(req));
});
export const adminController = {
  navCounts,
  allApprovals,
  approvalDetail,
  decideApproval,
  adminDashboard,
  adminCourses,
  adminCourseAction,
};
