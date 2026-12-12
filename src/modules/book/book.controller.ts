import catchAsync from '../../utils/asyncHandler.js';
import ResponseHandler from '../../utils/response.js';
import { bookService } from './book.service.js';

const getBooksCategories = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getBooksCategories();
  ResponseHandler.ok(res, 'Books Categories Retrieved Successfully!', result);
});

const uploadBook = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.uploadBook(req);
  ResponseHandler.ok(res, 'Book Uploaded Successfully!', result);
});

const getSingleBookForCheckout = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getSingleBookForCheckout(req);
  ResponseHandler.ok(res, 'Book Data Retrieved Successfully!', result);
});

const bulkUploadBooks = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.bulkUploadBooks(req);
  ResponseHandler.ok(res, 'Book Import Completed!', result);
});

const updateBook = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.updateBook(req);
  ResponseHandler.ok(res, 'Book Updated Successfully!', result);
});

const getAllBooksDataforUser = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getAllBooksDataforUser(req);
  ResponseHandler.ok(res, 'Books Data Retrieved Successfully!', result);
});

const getPurchasedEbookFile = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getPurchasedEbookFile(req);
  ResponseHandler.ok(res, 'Purchased eBook file access granted.', result);
});

const getPublishedBooksByInstructor = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getPublishedBooksByInstructor(req);
  ResponseHandler.ok(res, 'Instructor books retrieved successfully!', result);
});

const getAllBooksForPublicView = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getAllBooksForPublicView();
  ResponseHandler.ok(res, 'All Books for public view Retrieved Successfully!', result);
});

const getBookDetailsForPublicView = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getBookDetailsForPublicView(req);
  ResponseHandler.ok(res, 'Book Details for public view Retrieved Successfully!', result);
});

const getBookReviews = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getBookReviews(req);
  ResponseHandler.ok(res, 'Book reviews retrieved successfully!', result);
});

const getBookReviewStatus = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getBookReviewStatus(req);
  ResponseHandler.ok(res, 'Book review status retrieved successfully!', result);
});

const submitBookReview = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.submitBookReview(req);
  ResponseHandler.ok(res, 'Book review saved successfully!', result);
});

const publishDraftBook = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.publishDraftBook(req);
  ResponseHandler.ok(res, 'Book published.', result);
});

const getAllBooksDataforAdmin = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getAllBooksDataforAdmin(req);
  ResponseHandler.ok(res, 'Books Data Retrieved Successfully!', result);
});

const getSingleBookDataForAdminEdit = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getSingleBookDataForAdminEdit(req);
  ResponseHandler.ok(res, 'Book Data Retrieved Successfully!', result);
});

const approvedBook = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.approveBook(req);
  ResponseHandler.ok(res, 'Book Approved Successfully!', result);
});

const updateBookSelling = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.updateBookSelling(req);
  ResponseHandler.ok(res, 'Book selling status updated successfully!', result);
});

const updateBookStock = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.updateBookStock(req);
  ResponseHandler.ok(res, 'Book stock updated successfully!', result);
});

const deleteBook = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.deleteBook(req);
  ResponseHandler.ok(res, 'Book deleted successfully!', result);
});

const createBookCategory = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.createBookCategory(req);
  ResponseHandler.ok(res, 'Book category created successfully!', result);
});

const getBookAuthors = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getBookAuthors(req);
  ResponseHandler.ok(res, 'Book authors retrieved successfully!', result);
});

const getAdminBookAuthors = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getAdminBookAuthors(req);
  ResponseHandler.ok(res, 'Admin authors retrieved successfully!', result);
});

const getAdminBookAuthorDetails = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getAdminBookAuthorDetails(req);
  ResponseHandler.ok(res, 'Author details retrieved successfully!', result);
});

const updateBookAuthor = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.updateBookAuthor(req);
  ResponseHandler.ok(res, 'Author profile updated successfully!', result);
});

const getAuthorCandidates = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getAuthorCandidates(req);
  ResponseHandler.ok(res, 'Instructor author candidates retrieved successfully!', result);
});

const getPublicAuthorProfile = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getPublicAuthorProfile(req);
  ResponseHandler.ok(res, 'Author profile retrieved successfully!', result);
});

const createBookAuthor = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.createBookAuthor(req);
  ResponseHandler.ok(res, 'Book author created successfully!', result);
});

const getAllBooksDataForInstructor = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getAllBooksDataForInstructor(req);
  ResponseHandler.ok(res, 'Instructor books retrieved successfully!', result);
});

const getSingleBookDataForInstructorEdit = catchAsync(async (req, res): Promise<void> => {
  const result = await bookService.getSingleBookDataForInstructorEdit(req);
  ResponseHandler.ok(res, 'Instructor book retrieved successfully!', result);
});

export const bookController = {
  getBooksCategories,
  getPublishedBooksByInstructor,
  uploadBook,
  bulkUploadBooks,
  updateBook,
  getAllBooksDataforAdmin,
  publishDraftBook,
  getSingleBookDataForAdminEdit,
  approvedBook,
  updateBookSelling,
  updateBookStock,
  deleteBook,
  createBookCategory,
  createBookAuthor,
  getBookAuthors,
  getAdminBookAuthors,
  getAdminBookAuthorDetails,
  updateBookAuthor,
  getAuthorCandidates,
  getPublicAuthorProfile,
  getAllBooksForPublicView,
  getBookDetailsForPublicView,
  getBookReviews,
  getBookReviewStatus,
  submitBookReview,
  getAllBooksDataforUser,
  getPurchasedEbookFile,
  getSingleBookForCheckout,
  getAllBooksDataForInstructor,
  getSingleBookDataForInstructorEdit,
};
