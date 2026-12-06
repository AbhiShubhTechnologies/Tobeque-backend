const jwt = require('jsonwebtoken');
const { EventManager } = require('../models');

/**
 * Protect route for authenticated Event Managers only.
 * Strictly rejects customer tokens, regular admin tokens, deactivated managers,
 * and tokens issued before a password reset or logout (tokenVersion mismatch).
 */
const protectEventManager = async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith('Bearer ')
  ) {
    token = req.headers.authorization.split(' ')[1];
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Please log in as an Event Manager.'
    });
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || 'supersecretjwtsecretkeyshouldbecomplex39284'
    );

    if (decoded.type !== 'event_manager' || !decoded.id) {
      return res.status(403).json({
        success: false,
        error: 'Access denied. Event Manager authorization is required.'
      });
    }

    const manager = await EventManager.findById(decoded.id).select('-password');

    if (!manager) {
      return res.status(401).json({
        success: false,
        error: 'Session invalid. Event Manager account not found.'
      });
    }

    if (!manager.status) {
      return res.status(403).json({
        success: false,
        error: 'Your Event Manager account has been deactivated.'
      });
    }

    if (typeof decoded.tokenVersion !== 'number' || decoded.tokenVersion !== manager.tokenVersion) {
      return res.status(401).json({
        success: false,
        error: 'Session expired or revoked. Please log in again.'
      });
    }

    req.eventManager = manager;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'Session expired or invalid. Please log in again.'
    });
  }
};

module.exports = { protectEventManager };
