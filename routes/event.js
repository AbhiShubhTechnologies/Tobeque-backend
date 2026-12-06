const express = require('express');
const router = express.Router();
const {
  getEvents,
  createEvent,
  updateEvent,
  updateEventStatus,
  deleteEvent,
  getEventParticipants
} = require('../controllers/event.controller');
const { protect, authorize } = require('../middlewares/auth');

router.use(protect, authorize('superadmin', 'manager'));

router.get('/', getEvents);
router.get('/participants', getEventParticipants);
router.post('/', createEvent);
router.put('/:id', updateEvent);
router.put('/:id/status', updateEventStatus);
router.delete('/:id', deleteEvent);

module.exports = router;
