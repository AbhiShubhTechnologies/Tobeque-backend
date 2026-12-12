const express = require('express');
const router = express.Router();
const {
  getEventManagers,
  createEventManager,
  updateEventManager,
  resetEventManagerPassword,
  toggleEventManagerStatus
} = require('../controllers/eventManagerAuth.controller');
const { protectSuperadminOrKrishAdmin, protectAdminOrKrishAdmin } = require('../middlewares/krishAdminAuth');

router.get('/', protectAdminOrKrishAdmin, getEventManagers);
router.post('/', protectSuperadminOrKrishAdmin, createEventManager);
router.put('/:id', protectSuperadminOrKrishAdmin, updateEventManager);
router.put('/:id/password', protectSuperadminOrKrishAdmin, resetEventManagerPassword);
router.put('/:id/status', protectSuperadminOrKrishAdmin, toggleEventManagerStatus);

module.exports = router;
