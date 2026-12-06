const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { AdminLog } = require('../models');

const KRISH_JWT_EXPIRE = process.env.KRISH_ADMIN_JWT_EXPIRE || '12h';

function timingSafePasswordMatch(inputPassword, expectedPassword) {
  const hashA = crypto.createHash('sha256').update(String(inputPassword || '')).digest();
  const hashB = crypto.createHash('sha256').update(String(expectedPassword || '')).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

// @desc    Authenticate to Krish Event Admin portal using password
// @route   POST /api/krish-admin/login
// @access  Public (rate-limited)
const loginKrishAdmin = async (req, res, next) => {
  try {
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({
        success: false,
        error: 'Password is required.'
      });
    }

    const configuredPassword = process.env.KRISH_ADMIN_PASSWORD || 'Krish@230405';
    const isValid = timingSafePasswordMatch(String(password), configuredPassword);

    if (!isValid) {
      return res.status(401).json({
        success: false,
        error: 'Incorrect password. Please try again.'
      });
    }

    const token = jwt.sign(
      { type: 'krish_admin' },
      process.env.JWT_SECRET || 'supersecretjwtsecretkeyshouldbecomplex39284',
      { expiresIn: KRISH_JWT_EXPIRE }
    );

    await AdminLog.create({
      adminId: null,
      actorType: 'krish_admin',
      action: 'Authenticated into Krish Event Management portal',
      entityType: 'auth',
      ipAddress: req.ip
    });

    res.json({
      success: true,
      token
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify Krish Admin session token
// @route   GET /api/krish-admin/me
// @access  Private (Krish Admin)
const getKrishAdminSession = (req, res) => {
  res.json({
    success: true,
    authorized: true
  });
};

module.exports = {
  loginKrishAdmin,
  getKrishAdminSession
};
