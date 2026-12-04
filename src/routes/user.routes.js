const express = require('express');
const { body, query } = require('express-validator');
const router = express.Router();
const userController = require('../controllers/user.controller');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');

router.get(
  '/search',
  authenticate,
  [
    query('q')
      .isString()
      .trim()
      .isLength({ min: 2, max: 64 })
      .withMessage('Query pencarian (q) minimal 2 karakter'),
    query('limit').optional().isInt({ min: 1, max: 20 }).withMessage('limit harus antara 1–20'),
  ],
  validate,
  userController.searchUsers
);
router.get('/:id/profile', optionalAuth, userController.getProfile);
router.put(
  '/me',
  authenticate,
  [
    body('username').optional().isString().trim().isLength({ min: 3, max: 32 }),
    body('display_name').optional().isString().trim().isLength({ min: 1, max: 64 }),
    body('bio').optional().isString().trim().isLength({ max: 240 }),
    body('avatar_url').optional().isString().isLength({ max: 500 }),
  ],
  validate,
  userController.updateProfile
);
router.post(
  '/me/sync-locks',
  authenticate,
  [body('locks').isArray({ max: 100 }).withMessage('locks harus berupa array')],
  validate,
  userController.syncLocks
);
router.post(
  '/me/sync-streak',
  authenticate,
  [
    body('current_streak_days').isInt({ min: 0, max: 3650 }).withMessage('current_streak_days tidak valid'),
    body('longest_streak_days').isInt({ min: 0, max: 3650 }).withMessage('longest_streak_days tidak valid'),
    body('date_local').isString().matches(/^\d{4}-\d{2}-\d{2}$/).withMessage('date_local harus format YYYY-MM-DD'),
  ],
  validate,
  userController.syncStreak
);
router.post(
  '/me/report-forced-open',
  authenticate,
  [
    body('package_name').isString().trim().notEmpty().isLength({ max: 200 }).withMessage('package_name wajib diisi'),
    body('locked_app_id').optional().isString().isLength({ max: 100 }),
  ],
  validate,
  userController.reportForcedOpen
);

module.exports = router;
