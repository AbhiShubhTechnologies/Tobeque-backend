const express = require('express');
const router = express.Router();
const { loginKrishAdmin, getKrishAdminSession } = require('../controllers/krishAdmin.controller');
const { protectKrishAdmin } = require('../middlewares/krishAdminAuth');
const { createRateLimiter } = require('../middlewares/rateLimiter');
const {
  getEvents,
  createEvent,
  updateEvent,
  updateEventStatus,
  deleteEvent,
  getEventParticipants,
  deleteEventParticipant
} = require('../controllers/event.controller');
const { getEventManagers } = require('../controllers/eventManagerAuth.controller');
const {
  getCoupons,
  getEventEligibleCoupons,
  createCoupon,
  updateCoupon
} = require('../controllers/coupon.controller');

const krishLoginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyPrefix: 'krish_admin_login',
  message: 'Too many failed password attempts. Please try again after 15 minutes.'
});

// Public login endpoint (rate-limited)
router.post('/login', krishLoginLimiter, loginKrishAdmin);

// Protected Krish Admin routes
router.use(protectKrishAdmin);

router.get('/me', getKrishAdminSession);

// Event Management & Participant Reporting
router.get('/events', getEvents);
router.get('/events/participants', getEventParticipants);
router.delete('/events/participants/:id', deleteEventParticipant);
router.post('/events', createEvent);
router.put('/events/:id', updateEvent);
router.put('/events/:id/status', updateEventStatus);
router.delete('/events/:id', deleteEvent);

// Event Managers (read-only list for event assignment & participant filters; managed via Admin Settings)
router.get('/event-managers', getEventManagers);

// Promo Codes for Event Management
router.get('/coupons', getCoupons);
router.get('/coupons/event-eligible', getEventEligibleCoupons);
router.post('/coupons', createCoupon);
router.put('/coupons/:id', updateCoupon);

module.exports = router;
