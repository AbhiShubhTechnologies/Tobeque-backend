const jwt = require('jsonwebtoken');
const { Admin } = require('../models');

/**
 * Protects /api/krish-admin/* (and event management) routes.
 * Only accepts JWT tokens issued by POST /api/krish-admin/login with type: 'krish_admin'.
 */
const protectKrishAdmin = (req, res, next) => {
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
      error: 'Password authentication required to access Event Management.'
    });
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || 'supersecretjwtsecretkeyshouldbecomplex39284'
    );

    if (decoded.type !== 'krish_admin') {
      return res.status(403).json({
        success: false,
        error: 'Access denied. Dedicated Event Admin authentication required.'
      });
    }

    req.krishAdmin = { role: 'krish_admin' };
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'Session expired or invalid. Please re-enter the password.'
    });
  }
};

/**
 * Allows either an authenticated Superadmin (from Admin Panel Settings)
 * or an authenticated Krish Admin (from /krish-admin) to manage/read Event Managers.
 */
const protectSuperadminOrKrishAdmin = async (req, res, next) => {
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
      error: 'Not authorized, no token provided'
    });
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || 'supersecretjwtsecretkeyshouldbecomplex39284'
    );

    if (decoded.type === 'krish_admin') {
      req.krishAdmin = { role: 'krish_admin' };
      return next();
    }

    if (decoded.id && !decoded.type) {
      const admin = await Admin.findById(decoded.id).select('-password');
      if (!admin) {
        return res.status(401).json({ success: false, error: 'Not authorized, admin user not found' });
      }
      if (!admin.status) {
        return res.status(403).json({ success: false, error: 'Your account has been deactivated' });
      }
      if (admin.role !== 'superadmin') {
        return res.status(403).json({
          success: false,
          error: `Role '${admin.role}' is not authorized to manage Event Portal Access`
        });
      }
      req.admin = admin;
      return next();
    }

    return res.status(403).json({
      success: false,
      error: 'Access denied. Superadmin or Event Admin authorization required.'
    });
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'Not authorized, token failed or expired'
    });
  }
};

/**
 * Allows an authenticated Admin Panel user (superadmin/manager/editor)
 * or an authenticated Krish Admin to access Event Management routes.
 */
const protectAdminOrKrishAdmin = async (req, res, next) => {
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
      error: 'Not authorized, no token provided'
    });
  }

  try {
    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || 'supersecretjwtsecretkeyshouldbecomplex39284'
    );

    if (decoded.type === 'krish_admin') {
      req.krishAdmin = { role: 'krish_admin' };
      return next();
    }

    if (decoded.id && !decoded.type) {
      const admin = await Admin.findById(decoded.id).select('-password');
      if (!admin) {
        return res.status(401).json({ success: false, error: 'Not authorized, admin user not found' });
      }
      if (!admin.status) {
        return res.status(403).json({ success: false, error: 'Your account has been deactivated' });
      }
      req.admin = admin;
      return next();
    }

    return res.status(403).json({
      success: false,
      error: 'Access denied. Admin or Event Admin authorization required.'
    });
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: 'Not authorized, token failed or expired'
    });
  }
};

module.exports = { protectKrishAdmin, protectSuperadminOrKrishAdmin, protectAdminOrKrishAdmin };
