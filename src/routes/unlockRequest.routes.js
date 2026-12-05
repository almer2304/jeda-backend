const express = require('express');
const { body, param, query } = require('express-validator');
const router = express.Router();
const unlockRequestController = require('../controllers/unlockRequest.controller');
const { authenticate } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { policy } = require('../config/policy');

router.post(
  '/',
  authenticate,
  [
    body('kind')
      .isIn(['temp_pass', 'loosen_rule'])
      .withMessage('kind harus temp_pass atau loosen_rule'),
    body('app_label')
      .isString()
      .trim()
      .notEmpty()
      .isLength({ max: 120 })
      .withMessage('app_label wajib diisi (maks 120 karakter)'),
    body('requested_minutes').optional().isInt({ min: 0, max: 60 }),
    body('change_summary').optional({ nullable: true }).isString().trim().isLength({ max: 300 }),
    body('reason')
      .isString()
      .trim()
      .isLength({ min: policy.REASON_MIN_CHARS, max: policy.REASON_MAX_CHARS })
      .withMessage(`reason harus ${policy.REASON_MIN_CHARS}–${policy.REASON_MAX_CHARS} karakter`),
  ],
  validate,
  unlockRequestController.create
);

router.get(
  '/incoming',
  authenticate,
  [
    query('status')
      .optional()
      .isIn(['pending', 'approved', 'denied', 'expired', 'cancelled', 'consumed']),
  ],
  validate,
  unlockRequestController.incoming
);

router.get(
  '/mine',
  authenticate,
  [query('limit').optional().isInt({ min: 1, max: 50 })],
  validate,
  unlockRequestController.mine
);

router.get(
  '/:id',
  authenticate,
  [param('id').isString().trim().notEmpty()],
  validate,
  unlockRequestController.getById
);

router.post(
  '/:id/decision',
  authenticate,
  [
    param('id').isString().trim().notEmpty(),
    body('action')
      .isIn(['approve', 'deny'])
      .withMessage('action harus approve atau deny'),
  ],
  validate,
  unlockRequestController.decision
);

router.post(
  '/:id/cancel',
  authenticate,
  [param('id').isString().trim().notEmpty()],
  validate,
  unlockRequestController.cancel
);

router.post(
  '/:id/consume',
  authenticate,
  [
    param('id').isString().trim().notEmpty(),
    body('idempotency_key')
      .isString()
      .trim()
      .notEmpty()
      .isLength({ max: 128 })
      .withMessage('idempotency_key wajib diisi'),
  ],
  validate,
  unlockRequestController.consume
);

module.exports = router;
