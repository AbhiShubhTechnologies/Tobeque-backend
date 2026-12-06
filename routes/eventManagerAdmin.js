const express = require('express');
const router = express.Router();
const {
  getEventManagers,
  createEventManager,
  updateEventManager,
  resetEventManagerPassword,
  toggleEventManagerStatus
} = require('../controllers/eventManagerAuth.controller');
const { protectSuperadminOrKrishAdmin } = require('../middlewares/krishAdminAuth');

router.use(protectSuperadminOrKrishAdmin);

router.get('/', getEventManagers);
router.post('/', createEventManager);
router.put('/:id', updateEventManager);
router.put('/:id/password', resetEventManagerPassword);
router.put('/:id/status', toggleEventManagerStatus);

module.exports = router;
