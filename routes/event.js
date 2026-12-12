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
const { protectAdminOrKrishAdmin } = require('../middlewares/krishAdminAuth');

router.use(protectAdminOrKrishAdmin);

router.get('/', getEvents);
router.get('/participants', getEventParticipants);
router.post('/', createEvent);
router.put('/:id', updateEvent);
router.put('/:id/status', updateEventStatus);
router.delete('/:id', deleteEvent);

module.exports = router;
