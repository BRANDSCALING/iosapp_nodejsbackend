/**
 * Admin Routes
 * GET /lms/programs and related UCWS read routes use isAdminOrUcws; all other routes use adminAuth (admin only).
 */

const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');
const adminWorkbookController = require('../controllers/adminWorkbookController');
const lmsController = require('../controllers/lmsController');
const zoomController = require('../controllers/zoomController');
const { adminAuth, isAdminOrUcws } = require('../middleware/adminAuth');
const adminInsights = require('../controllers/adminInsightsController');
const adminManage = require('../controllers/adminManageController');

// ============================================
// Members, as the website and iOS app record them today (30 Nov 2026)
// ============================================
router.get('/insights/stats', adminAuth, adminInsights.stats);
router.get('/insights/users', adminAuth, adminInsights.users);
router.get('/insights/users/:id', adminAuth, adminInsights.user);
router.get('/insights/users/:id/workbooks/:instanceId', adminAuth, adminInsights.workbookView);
router.get('/insights/users/:id/edna-report', adminAuth, adminInsights.ednaReport);
router.post('/insights/users/:id/reset-old', adminAuth, adminInsights.resetOld);
router.post('/insights/users/bulk-delete', adminAuth, adminInsights.bulkDelete);
router.post('/insights/users/schedule-delete', adminAuth, adminInsights.scheduleDelete);
router.post('/insights/users/cancel-delete', adminAuth, adminInsights.cancelDelete);
router.get('/audit', adminAuth, adminManage.superOnly, adminInsights.audit);

// ============================================
// Admins: super admins only (30 Nov 2026)
// ============================================
router.get('/admins', adminAuth, adminManage.superOnly, adminManage.listAdmins);
router.post('/admins', adminAuth, adminManage.superOnly, adminManage.addAdmin);
router.post('/admins/:id/invite', adminAuth, adminManage.superOnly, adminManage.resendInvite);
router.put('/admins/:id', adminAuth, adminManage.superOnly, adminManage.updateAdmin);

// ============================================
// Dashboard
// ============================================

router.get('/stats', adminAuth, adminController.getStats);

// ============================================
// User Management
// ============================================

router.get('/users', adminAuth, adminController.getUsers);
router.get('/users/:id', adminAuth, adminController.getUserDetails);
router.delete('/users/:id', adminAuth, adminController.deleteUser);
router.get('/users/:id/edna', adminAuth, adminController.getUserEdnaProfile);
router.get('/users/:id/workbooks', adminAuth, adminController.getUserWorkbooks);
router.get('/users/:id/quiz-results', adminAuth, adminController.getUserQuizResults);
router.put('/users/:id/tier', adminAuth, adminController.updateUserTier);

// ============================================
// Workbook Management
// ============================================

router.get('/workbooks', adminAuth, adminController.getWorkbooks);
router.post('/workbooks/upload', adminAuth, adminController.uploadWorkbook);
// The current workbooks: the 27 JSON files, replaced by name (30 Nov 2026)
router.post('/workbooks/current', adminAuth, express.json({ limit: '5mb' }), require('../controllers/adminWorkbookUploadController').uploadCurrent);
router.post('/workbooks/bulk-delete', adminAuth, require('../controllers/adminWorkbookUploadController').bulkDelete);
router.post('/workbooks/schedule-delete', adminAuth, require('../controllers/adminWorkbookUploadController').scheduleDelete);
router.post('/workbooks/cancel-delete', adminAuth, require('../controllers/adminWorkbookUploadController').cancelDelete);
router.get('/workbooks/:id/file', adminAuth, require('../controllers/adminWorkbookUploadController').file);
router.get('/workbooks/:id/members', adminAuth, adminInsights.workbookMembers);
router.put('/workbooks/:id', adminAuth, adminController.updateWorkbook);
router.delete('/workbooks/:id', adminAuth, adminController.deleteWorkbook);

// ============================================
// Workbook Progress Monitoring (Admin)
// ============================================

router.get('/workbooks/progress', adminAuth, adminWorkbookController.getAllUsersProgress);
router.get('/users/:userId/workbooks/progress', adminAuth, adminWorkbookController.getUserWorkbooksProgress);
router.get('/workbooks/instances/:instanceId', adminAuth, adminWorkbookController.getWorkbookInstanceDetails);
router.get('/users/:userId/workbooks/:workbookId/full', adminAuth, adminWorkbookController.getFullWorkbookWithUserData);

// ============================================
// UCWS Content Management
// ============================================

router.get('/lms/programs', isAdminOrUcws, adminController.getPrograms);
router.post('/lms/programs', adminAuth, adminController.createProgram);

router.get('/lms/programs/:programId/modules', isAdminOrUcws, adminController.getModules);
router.get('/lms/modules', adminAuth, adminController.getModules);
router.post('/lms/modules', adminAuth, adminController.createModule);

router.get('/lms/modules/:moduleId/lessons', isAdminOrUcws, adminController.getLessons);
router.get('/lms/lessons', adminAuth, adminController.getLessons);
router.post('/lms/lessons', adminAuth, adminController.createLesson);

router.get('/lms/lessons/:lessonId/content-items', isAdminOrUcws, adminController.getContentItems);
router.get('/lms/content-items', adminAuth, adminController.getContentItems);
router.post('/lms/content-items', adminAuth, adminController.createContentItem);

router.post('/lms/lessons/:lessonId/complete', isAdminOrUcws, lmsController.markLessonComplete);

router.post('/lms/users/ucws', adminAuth, adminController.createUcwsUser);

// ============================================
// Zoom Recordings Management (Deal Clinic / Mastermind Days)
// POSTs dispatch on body.action = create | update | delete (UCWS convention)
// ============================================

router.get('/zoom/folders', adminAuth, zoomController.adminListFolders);
router.post('/zoom/folders', adminAuth, zoomController.adminSaveFolder);

router.get('/zoom/recordings', adminAuth, zoomController.adminListRecordings);
router.post('/zoom/recordings', adminAuth, zoomController.adminSaveRecording);

router.get('/zoom/recordings/:id/items', adminAuth, zoomController.adminListItems);
router.post('/zoom/recording-items', adminAuth, zoomController.adminSaveItem);
router.post('/zoom/sync-vimeo', adminAuth, zoomController.adminSyncVimeo);

// ============================================
// Property Masters: books, masterclass videos, QR links (30 Dec 2026, Fariza's ruling —
// only the team controls the videos; the portal is where that control lives)
// ============================================
const adminPm = require('../controllers/adminPmController');
router.get('/pm/books', adminAuth, adminPm.listBooks);
router.post('/pm/books', adminAuth, adminPm.saveBook);
router.delete('/pm/books/:code', adminAuth, adminPm.deleteBook);
router.get('/pm/videos', adminAuth, adminPm.listVideos);
router.post('/pm/upload-slot', adminAuth, adminPm.uploadSlot);
router.post('/pm/upload-complete', adminAuth, adminPm.uploadComplete);

module.exports = router;
