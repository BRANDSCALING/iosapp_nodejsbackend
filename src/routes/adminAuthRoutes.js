/**
 * Admin Authentication Routes
 * Public and protected routes for admin authentication
 */

const express = require('express');
const router = express.Router();
const adminAuthController = require('../controllers/adminAuthController');
const { adminAuth } = require('../middleware/adminAuth');

// ============================================
// Public routes (no authentication required)
// ============================================

// Admin login
router.post('/login', adminAuthController.login);

// The emailed set-password link (30 Nov 2026): who it is for, then the new password
const adminManage = require('../controllers/adminManageController');
router.get('/invite/:token', adminManage.inviteInfo);
router.post('/set-password', adminManage.setPassword);
router.post('/forgot', adminManage.forgotPassword); // public: emails a single-use reset link (30 Dec 2026)

// ============================================
// Protected routes (authentication required)
// ============================================

// Get current admin info
router.get('/me', adminAuth, adminAuthController.me);
router.put('/me', adminAuth, adminAuthController.updateMe);

// Refresh token
router.post('/refresh', adminAuth, adminAuthController.refreshToken);

// Change password
router.post('/change-password', adminAuth, adminAuthController.changePassword);

// Logout
router.post('/logout', adminAuth, adminAuthController.logout);

module.exports = router;


