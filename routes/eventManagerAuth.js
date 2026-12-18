const express = require('express');
const router = express.Router();
const {
  loginEventManager,
  getEventManagerProfile,
  logoutEventManager
} = require('../controllers/eventManagerAuth.controller');
const {
  getManagerEvents,
  lookupRegisteredCustomerByPhone,
  sendRegisteredCustomerOtp,
  resendRegisteredCustomerOtp,
  verifyRegisteredCustomerOtp,
  submitEventRegistration,
  sendEventRegistrationOtp,
  resendEventRegistrationOtp,
  verifyEventRegistrationOtp,
  retryEventConfirmationSms
} = require('../controllers/eventPortal.controller');
const { protectEventManager } = require('../middlewares/eventManagerAuth');
const { createRateLimiter } = require('../middlewares/rateLimiter');

const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyPrefix: 'em_login',
  message: 'Too many login attempts from this IP. Please try again after 15 minutes.'
});

const otpSendLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyPrefix: 'em_otp_send',
  message: 'Too many OTP requests. Please slow down and try again shortly.'
});

const otpVerifyLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  keyPrefix: 'em_otp_verify',
  message: 'Too many OTP verification attempts. Please try again shortly.'
});

router.post('/login', loginLimiter, loginEventManager);
router.get('/me', protectEventManager, getEventManagerProfile);
router.post('/logout', protectEventManager, logoutEventManager);

// Event Registration Portal Operations (Event Manager only)
router.get('/events', protectEventManager, getManagerEvents);
router.post('/customers/lookup', protectEventManager, otpSendLimiter, lookupRegisteredCustomerByPhone);
router.post('/customers/send-otp', protectEventManager, otpSendLimiter, sendRegisteredCustomerOtp);
router.post('/customers/resend-otp', protectEventManager, otpSendLimiter, resendRegisteredCustomerOtp);
router.post('/customers/verify-otp', protectEventManager, otpVerifyLimiter, verifyRegisteredCustomerOtp);
router.post('/registrations', protectEventManager, otpSendLimiter, submitEventRegistration);
router.post('/registrations/send-otp', protectEventManager, otpSendLimiter, sendEventRegistrationOtp);
router.post('/registrations/:id/resend-otp', protectEventManager, otpSendLimiter, resendEventRegistrationOtp);
router.post('/registrations/:id/verify-otp', protectEventManager, otpVerifyLimiter, verifyEventRegistrationOtp);
router.post('/registrations/:id/retry-sms', protectEventManager, retryEventConfirmationSms);

module.exports = router;
