const express = require('express');
const { body } = require('express-validator');
const router = express.Router();
const challengeController = require('../controllers/challenge.controller');
const { authenticate, optionalAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');

router.post(
  '/',
  authenticate,
  [
    body('title').isString().trim().isLength({ min: 2, max: 120 }).withMessage('Judul tantangan wajib diisi'),
    body('package_name').isString().trim().notEmpty().isLength({ max: 200 }).withMessage('package_name wajib diisi'),
    body('duration_hours').isInt({ min: 1, max: 720 }).withMessage('duration_hours harus antara 1–720'),
    body('challenge_type').optional().isIn(['private', 'global']).withMessage('challenge_type harus private atau global'),
    body('invite_user_ids').optional().isArray({ max: 20 }),
  ],
  validate,
  challengeController.createChallenge
);
router.get('/global', optionalAuth, challengeController.getGlobalChallenges);

router.get('/my', authenticate, challengeController.getMyChallenges);
router.get('/:id', authenticate, challengeController.getChallengeDetail);
router.post('/:id/join', authenticate, challengeController.joinChallenge);
router.post(
  '/:id/respond',
  authenticate,
  [body('action').isIn(['accept', 'decline']).withMessage('action harus accept atau decline')],
  validate,
  challengeController.respondInvite
);
router.post('/:id/surrender', authenticate, challengeController.surrender);
router.post('/:id/attempt', authenticate, challengeController.recordAttempt);

module.exports = router;
