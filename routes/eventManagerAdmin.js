const express = require('express');
const router = express.Router();
const {
  getEventManagers,
  createEventManager,
  updateEventManager,
  resetEventManagerPassword,
  toggleEventManagerStatus
} = require('../controllers/eventManagerAuth.controller');
const { protect, authorize } = require('../middlewares/auth');

router.use(protect);

router.get('/', authorize('superadmin', 'manager'), getEventManagers);
router.post('/', authorize('superadmin'), createEventManager);
router.put('/:id', authorize('superadmin'), updateEventManager);
router.put('/:id/password', authorize('superadmin'), resetEventManagerPassword);
router.put('/:id/status', authorize('superadmin'), toggleEventManagerStatus);

module.exports = router;
