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
const { protectKrishAdmin, protectAdminOrKrishAdmin } = require('../middlewares/krishAdminAuth');

router.get('/', protectAdminOrKrishAdmin, getEvents);
router.get('/participants', protectAdminOrKrishAdmin, getEventParticipants);
router.post('/', protectKrishAdmin, createEvent);
router.put('/:id', protectKrishAdmin, updateEvent);
router.put('/:id/status', protectKrishAdmin, updateEventStatus);
router.delete('/:id', protectKrishAdmin, deleteEvent);

module.exports = router;
