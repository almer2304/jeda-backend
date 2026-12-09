const express = require('express');
const { body } = require('express-validator');
const router = express.Router();
const deviceController = require('../controllers/device.controller');
const { authenticate } = require('../middleware/auth');
const { validate } = require('../middleware/validate');

router.post(
  '/register',
  authenticate,
  [
    body('device_id')
      .isString()
      .trim()
      .notEmpty()
      .isLength({ max: 128 })
      .withMessage('device_id wajib diisi'),
    body('fcm_token')
      .optional({ nullable: true })
      .isString()
      .isLength({ max: 512 }),
    body('app_version')
      .optional({ nullable: true })
      .isString()
      .trim()
      .isLength({ max: 40 }),
    body('platform')
      .optional()
      .isIn(['android', 'ios', 'web']),
  ],
  validate,
  deviceController.register
);

router.post(
  '/heartbeat',
  [
    body('device_id')
      .isString()
      .trim()
      .notEmpty()
      .isLength({ max: 128 })
      .withMessage('device_id wajib diisi'),
    body('device_secret')
      .isString()
      .trim()
      .isLength({ min: 16, max: 128 })
      .withMessage('device_secret wajib diisi'),
  ],
  validate,
  deviceController.heartbeat
);

router.post('/check-heartbeats', deviceController.checkHeartbeats);

module.exports = router;
