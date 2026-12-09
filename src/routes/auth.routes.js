const express = require('express');
const { body } = require('express-validator');
const router = express.Router();
const authController = require('../controllers/auth.controller');
const { authenticate } = require('../middleware/auth');
const { createDbRateLimiter } = require('../middleware/rateLimit');
const { validate } = require('../middleware/validate');

const registerLimiter = createDbRateLimiter({ action: 'register', maxRequests: 5, windowMs: 15 * 60 * 1000 });
const loginLimiter = createDbRateLimiter({ action: 'login', maxRequests: 10, windowMs: 15 * 60 * 1000 });
const googleLoginLimiter = createDbRateLimiter({ action: 'google_login', maxRequests: 15, windowMs: 15 * 60 * 1000 });
const verifyOtpLimiter = createDbRateLimiter({ action: 'verify_otp', maxRequests: 10, windowMs: 15 * 60 * 1000 });
const resendOtpLimiter = createDbRateLimiter({ action: 'resend_otp', maxRequests: 5, windowMs: 15 * 60 * 1000 });
const demoLoginLimiter = createDbRateLimiter({ action: 'demo_login', maxRequests: 30, windowMs: 15 * 60 * 1000 });

// Public Auth Endpoints
router.post(
  '/register',
  registerLimiter,
  [
    body('email').isEmail().withMessage('Email tidak valid').normalizeEmail(),
    body('username').isString().trim().isLength({ min: 3, max: 32 }).withMessage('Username minimal 3 karakter'),
    body('password').isString().isLength({ min: 6, max: 128 }).withMessage('Password minimal 6 karakter'),
    body('display_name').optional().isString().trim().isLength({ max: 64 }),
  ],
  validate,
  authController.register
);
router.post(
  '/verify-otp',
  verifyOtpLimiter,
  [
    body('email').isEmail().withMessage('Email tidak valid'),
    body('otp_code').isString().trim().isLength({ min: 6, max: 6 }).withMessage('Kode OTP harus 6 digit'),
  ],
  validate,
  authController.verifyOtp
);
router.post(
  '/resend-otp',
  resendOtpLimiter,
  [body('email').isEmail().withMessage('Email tidak valid')],
  validate,
  authController.resendOtp
);
router.post(
  '/login',
  loginLimiter,
  [
    body('password').isString().notEmpty().withMessage('Password wajib diisi'),
    body().custom((val) => {
      if (!val.identifier && !val.email && !val.username) {
        throw new Error('Email atau username wajib diisi');
      }
      return true;
    }),
  ],
  validate,
  authController.login
);
router.post(
  '/google',
  googleLoginLimiter,
  [body('id_token').isString().notEmpty().withMessage('id_token wajib diisi')],
  validate,
  authController.loginGoogle
);
router.post(
  '/demo-login',
  demoLoginLimiter,
  [body('role').isIn(['owner', 'trusted']).withMessage('Role harus owner atau trusted')],
  validate,
  authController.loginDemo
);

// Protected Auth Endpoints
router.get('/me', authenticate, authController.getMe);
router.post('/logout', authenticate, authController.logout);

module.exports = router;
