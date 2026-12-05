const express = require('express');
const { body, param } = require('express-validator');
const router = express.Router();
const trustedController = require('../controllers/trusted.controller');
const { authenticate } = require('../middleware/auth');
const { validate } = require('../middleware/validate');

router.post(
  '/invite',
  authenticate,
  [
    body('trusted_user_id')
      .isString()
      .trim()
      .notEmpty()
      .isLength({ max: 100 })
      .withMessage('trusted_user_id wajib diisi'),
  ],
  validate,
  trustedController.invite
);

router.get('/me', authenticate, trustedController.getMe);

router.post(
  '/:id/respond',
  authenticate,
  [
    param('id').isString().trim().notEmpty(),
    body('action')
      .isIn(['accept', 'decline'])
      .withMessage('action harus accept atau decline'),
  ],
  validate,
  trustedController.respond
);

router.post(
  '/:id/cancel-invite',
  authenticate,
  [param('id').isString().trim().notEmpty()],
  validate,
  trustedController.cancelInvite
);

router.post(
  '/:id/remove',
  authenticate,
  [param('id').isString().trim().notEmpty()],
  validate,
  trustedController.remove
);

router.post(
  '/:id/cancel-removal',
  authenticate,
  [param('id').isString().trim().notEmpty()],
  validate,
  trustedController.cancelRemoval
);

module.exports = router;
