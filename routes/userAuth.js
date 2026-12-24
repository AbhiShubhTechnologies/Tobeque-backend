const express = require('express');
const router = express.Router();
const {
  sendOtp,
  verifyOtp,
  validateCoupon,
  getUserProfile,
  getUserOrders,
  getUserAssignedCoupons,
  updateUserProfile,
  createOrder,
  uploadProfilePhoto,
  createRazorpayOrder,
  verifyRazorpayPayment,
  getRazorpayConfig,
  updateFcmToken,
  removeFcmToken
} = require('../controllers/userAuth.controller');
const { protectUser, optionalProtectUser } = require('../middlewares/userAuth');
const upload = require('../middlewares/upload');

// Public routes
router.post('/send-otp', sendOtp);
router.post('/verify-otp', verifyOtp);
router.post('/validate-coupon', optionalProtectUser, validateCoupon);
router.get('/razorpay/config', getRazorpayConfig);

// Protected user routes (orders use optionalProtectUser for guest checkout through Dec 31, 2026;
// uncomment protectUser routes below on Jan 1, 2027 if disabling guest checkout)
router.get('/profile', protectUser, getUserProfile);
router.put('/profile', protectUser, updateUserProfile);
router.get('/orders', protectUser, getUserOrders);
router.get('/assigned-coupons', protectUser, getUserAssignedCoupons);
// router.post('/orders', protectUser, createOrder);
router.post('/orders', optionalProtectUser, createOrder);
router.post('/profile/photo', protectUser, upload.single('photo'), uploadProfilePhoto);
// router.post('/razorpay/create-order', protectUser, createRazorpayOrder);
router.post('/razorpay/create-order', optionalProtectUser, createRazorpayOrder);
// router.post('/razorpay/verify', protectUser, verifyRazorpayPayment);
router.post('/razorpay/verify', optionalProtectUser, verifyRazorpayPayment);

// Push notification FCM token management
router.put('/fcm-token', protectUser, updateFcmToken);
router.delete('/fcm-token', protectUser, removeFcmToken);

module.exports = router;
