import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { studentService } from './student.service.js';
import { userService } from './user.service.js';

const getUserByEmail = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getSingleUser(req);
  ResponseHandler.ok(res, 'Login Successful', {
    result,
  });
});

const getAllInstructors = catchAsync(async (_req, res): Promise<void> => {
  const result = await userService.getAllInstructors();

  ResponseHandler.ok(res, 'All Instructors Fetched Successfully', result);
});

const getSingleInstructor = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getSingleInstructor(req);

  ResponseHandler.ok(res, 'Instructors Fetched Successfully', result);
});

const getStudentDashboard = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getStudentDashboard(req);
  ResponseHandler.ok(res, 'Student dashboard retrieved successfully', result);
});

const getStudentPurchasedCourseInstructors = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getStudentPurchasedCourseInstructors(req);
  ResponseHandler.ok(res, 'Student instructors retrieved successfully', result);
});

// Admin Controllers

const getAllStudentsForAdmin = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getAllStudentsForAdmin();
  ResponseHandler.ok(res, 'Students Fetched Successfully for admin', result);
});

const getAdminUsers = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getAdminUsers(req);
  ResponseHandler.ok(res, 'Users retrieved successfully', result);
});

const getAdminUserDetails = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getAdminUserDetails(req);
  ResponseHandler.ok(res, 'User details retrieved successfully', result);
});

const createAdminUser = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.createAdminUser(req);
  ResponseHandler.created(res, 'User created successfully', result);
});

const updateAdminUser = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.updateAdminUser(req);
  ResponseHandler.ok(res, 'User updated successfully', result);
});

const getAdminInstructors = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getAdminInstructors(req);
  ResponseHandler.ok(res, 'Admin instructors retrieved successfully', result);
});

const getAdminInstructorDetails = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getAdminInstructorDetails(req);
  ResponseHandler.ok(res, 'Instructor details retrieved successfully', result);
});

const updateAdminInstructor = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.updateAdminInstructor(req);
  ResponseHandler.ok(res, 'Instructor updated successfully', result);
});

const getInstructorSettings = catchAsync(async (req, res): Promise<void> => {
  const result = await userService.getInstructorSettings(req);
  ResponseHandler.ok(res, 'Instructor settings fetched successfully', result);
});

const updateInstructorSettings = catchAsync(async (req, res): Promise<void> => {
  await userService.updateInstructorSettings(req);
  const result = await userService.getInstructorSettings(req);
  ResponseHandler.ok(res, 'Instructor profile updated successfully', result);
});

const getMyWishlist = catchAsync(async (req, res): Promise<void> => {
  const result = await studentService.getMyWishlist(req);
  ResponseHandler.ok(res, 'Wishlist retrieved successfully', result);
});

const toggleWishlist = catchAsync(async (req, res): Promise<void> => {
  const result = await studentService.toggleWishlist(req);
  ResponseHandler.ok(
    res,
    result.wishlisted ? 'Added to wishlist' : 'Removed from wishlist',
    result
  );
});

const removeWishlistItem = catchAsync(async (req, res): Promise<void> => {
  const result = await studentService.removeWishlistItem(req);
  ResponseHandler.ok(res, 'Removed from wishlist', result);
});

const getStudentSettings = catchAsync(async (req, res): Promise<void> => {
  const result = await studentService.getStudentSettings(req);
  ResponseHandler.ok(res, 'Student settings retrieved successfully', result);
});

const updateStudentSettings = catchAsync(async (req, res): Promise<void> => {
  const result = await studentService.updateStudentSettings(req);
  ResponseHandler.ok(res, 'Student settings updated successfully', result);
});

const changePassword = catchAsync(async (req, res): Promise<void> => {
  const result = await studentService.changePassword(req);
  ResponseHandler.ok(res, 'Password changed successfully', result);
});

export const userController = {
  getMyWishlist,
  toggleWishlist,
  removeWishlistItem,
  getStudentSettings,
  updateStudentSettings,
  changePassword,
  getUserByEmail,
  getAllInstructors,
  getSingleInstructor,
  getStudentDashboard,
  getStudentPurchasedCourseInstructors,
  getAllStudentsForAdmin,
  getAdminInstructors,
  getAdminInstructorDetails,
  updateAdminInstructor,
  getAdminUsers,
  getAdminUserDetails,
  createAdminUser,
  updateAdminUser,
  getInstructorSettings,
  updateInstructorSettings,
};
