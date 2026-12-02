const express = require('express');
const router = express.Router();
const authController = require('../controllers/auth.controller');
const { authenticate } = require('../middleware/auth');
const { createDbRateLimiter } = require('../middleware/rateLimit');

const loginLimiter = createDbRateLimiter({ action: 'login', maxRequests: 10, windowMs: 15 * 60 * 1000 });
const verifyOtpLimiter = createDbRateLimiter({ action: 'verify_otp', maxRequests: 10, windowMs: 15 * 60 * 1000 });
const resendOtpLimiter = createDbRateLimiter({ action: 'resend_otp', maxRequests: 5, windowMs: 15 * 60 * 1000 });

// Public Auth Endpoints
router.post('/register', authController.register);
router.post('/verify-otp', verifyOtpLimiter, authController.verifyOtp);
router.post('/resend-otp', resendOtpLimiter, authController.resendOtp);
router.post('/login', loginLimiter, authController.login);
router.post('/google', authController.loginGoogle);

// Protected Auth Endpoints
router.get('/me', authenticate, authController.getMe);
router.post('/logout', authenticate, authController.logout);

module.exports = router;
