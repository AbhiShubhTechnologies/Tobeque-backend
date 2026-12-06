const crypto = require('crypto');
const mongoose = require('mongoose');
const {
  Event,
  Coupon,
  User,
  EventRegistration,
  CustomerPromoAssignment
} = require('../models');
const { sendOtpViaSMS, sendEventConfirmationSMS } = require('../utils/smsService');

const OTP_EXPIRY_MINUTES = 10;
const OTP_RESEND_COOLDOWN_SECONDS = 30;
const MAX_OTP_VERIFY_ATTEMPTS = 5;
const MAX_OTP_RESENDS = 5;

const normalizePhone = (p) => {
  if (!p) return '';
  const digits = String(p).replace(/\D/g, '');
  const last10 = digits.slice(-10);
  return last10.length === 10 ? `+91${last10}` : '';
};

const getPhoneSearchQuery = (p) => {
  const digits = String(p).replace(/\D/g, '');
  const last10 = digits.slice(-10);
  if (!last10) return { phone: String(p).trim() };
  return {
    $or: [
      { phone: `+91${last10}` },
      { phone: last10 },
      { phone: String(p).trim() }
    ]
  };
};

const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());

const hashRegistrationOtp = (registrationId, phone, otp) => {
  const secret = process.env.JWT_SECRET || 'supersecretjwtsecretkeyshouldbecomplex39284';
  return crypto
    .createHmac('sha256', secret)
    .update(`${registrationId}:${phone}:${String(otp).trim()}`)
    .digest('hex');
};

const verifyRegistrationOtpHash = (registrationId, phone, otp, storedHash) => {
  if (!storedHash || storedHash === 'VERIFIED_SINGLE_USE') return false;
  const candidate = hashRegistrationOtp(registrationId, phone, otp);
  const bufA = Buffer.from(candidate, 'hex');
  const bufB = Buffer.from(storedHash, 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const formatDiscountLabel = (coupon) => {
  if (!coupon) return '';
  return coupon.type === 'percentage'
    ? `${coupon.discountValue}% OFF`
    : `₹${coupon.discountValue} OFF`;
};

const splitFullName = (fullName) => {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] || '',
    lastName: parts.slice(1).join(' ')
  };
};

// Check event & coupon eligibility and return available slots if configured
async function validateEventAndCouponForManager(eventId, couponId, managerId) {
  if (!mongoose.Types.ObjectId.isValid(eventId) || !mongoose.Types.ObjectId.isValid(couponId)) {
    return { valid: false, status: 400, error: 'Invalid event or promotional code ID.' };
  }

  const event = await Event.findOne({
    _id: eventId,
    $or: [
      { allowAllManagers: { $ne: false } },
      { assignedManagers: managerId }
    ]
  });

  if (!event) {
    return {
      valid: false,
      status: 403,
      error: 'You are not authorized for this event or the event does not exist.'
    };
  }

  if (event.status !== 'active') {
    return {
      valid: false,
      status: 400,
      error: `This event is currently "${event.status}" and is not accepting registrations.`
    };
  }

  // Check overall event registration limit
  if (event.registrationLimit && event.registrationLimit > 0) {
    const verifiedCount = await EventRegistration.countDocuments({
      event: event._id,
      otpVerified: true
    });
    if (verifiedCount >= event.registrationLimit) {
      return {
        valid: false,
        status: 400,
        error: 'This event has reached its maximum registration limit.'
      };
    }
  }

  const belongsToEvent = (event.promoCodes || []).some((id) => String(id) === String(couponId));
  if (!belongsToEvent) {
    return {
      valid: false,
      status: 400,
      error: 'The selected promotional code is not configured for this event.'
    };
  }

  const now = new Date();
  const coupon = await Coupon.findById(couponId);
  if (!coupon || !coupon.status || !coupon.show_on_event_form) {
    return {
      valid: false,
      status: 400,
      error: 'The selected promotional code is inactive or not enabled for event registration.'
    };
  }

  if (coupon.expiryDate && new Date(coupon.expiryDate) < now) {
    return {
      valid: false,
      status: 400,
      error: `Promotional code ${coupon.code} has expired.`
    };
  }

  if (coupon.usedCount >= coupon.usageLimit) {
    return {
      valid: false,
      status: 400,
      error: `Promotional code ${coupon.code} has reached its overall campaign usage limit.`
    };
  }

  // Check event-specific promo assignment limit if configured
  const eventLimitEntry = (event.promoAssignmentLimits || []).find(
    (entry) => String(entry.couponId) === String(coupon._id)
  );
  if (eventLimitEntry && eventLimitEntry.limit > 0) {
    const assignedInEvent = await CustomerPromoAssignment.countDocuments({
      event: event._id,
      coupon: coupon._id
    });
    if (assignedInEvent >= eventLimitEntry.limit) {
      return {
        valid: false,
        status: 400,
        error: `Promotional code ${coupon.code} has reached its assignment limit for this event.`
      };
    }
  }

  return { valid: true, event, coupon };
}

// @desc    Get active events assigned to the authenticated Event Manager
// @route   GET /api/event-portal/events
// @access  Private (Event Manager)
const getManagerEvents = async (req, res, next) => {
  try {
    const now = new Date();
    const events = await Event.find({
      status: 'active',
      $or: [
        { allowAllManagers: { $ne: false } },
        { assignedManagers: req.eventManager._id }
      ]
    })
      .populate('promoCodes')
      .sort({ eventDate: 1, createdAt: -1 });

    const eventIds = events.map((e) => e._id);
    const [regCounts, promoCounts] = await Promise.all([
      EventRegistration.aggregate([
        { $match: { event: { $in: eventIds }, otpVerified: true } },
        { $group: { _id: '$event', count: { $sum: 1 } } }
      ]),
      CustomerPromoAssignment.aggregate([
        { $match: { event: { $in: eventIds } } },
        { $group: { _id: { event: '$event', coupon: '$coupon' }, count: { $sum: 1 } } }
      ])
    ]);

    const regCountMap = new Map(regCounts.map((r) => [String(r._id), r.count]));
    const promoCountMap = new Map(
      promoCounts.map((p) => [`${p._id.event}:${p._id.coupon}`, p.count])
    );

    const formatted = events.map((ev) => {
      const regCount = regCountMap.get(String(ev._id)) || 0;
      const limitMap = new Map(
        (ev.promoAssignmentLimits || []).map((l) => [String(l.couponId), l.limit])
      );

      const eligiblePromos = (ev.promoCodes || [])
        .filter(
          (c) =>
            c &&
            c.status &&
            c.show_on_event_form &&
            (!c.expiryDate || new Date(c.expiryDate) >= now) &&
            c.usedCount < c.usageLimit
        )
        .filter((c) => {
          const cap = limitMap.get(String(c._id));
          if (!cap) return true;
          const usedInEvent = promoCountMap.get(`${ev._id}:${c._id}`) || 0;
          return usedInEvent < cap;
        })
        .map((c) => {
          const cap = limitMap.get(String(c._id));
          const usedInEvent = promoCountMap.get(`${ev._id}:${c._id}`) || 0;
          return {
            id: c.id,
            code: c.code,
            type: c.type,
            discountValue: c.discountValue,
            minOrderAmount: c.minOrderAmount,
            maxDiscountAmount: c.maxDiscountAmount,
            expiryDate: c.expiryDate,
            freeShipping: c.freeShipping,
            discountLabel: formatDiscountLabel(c),
            availableSlots: cap ? Math.max(0, cap - usedInEvent) : null
          };
        });

      return {
        id: ev.id,
        name: ev.name,
        description: ev.description,
        eventDate: ev.eventDate,
        status: ev.status,
        registrationLimit: ev.registrationLimit,
        registrationCount: regCount,
        promoCodes: eligiblePromos
      };
    });

    res.json({
      success: true,
      events: formatted
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Validate registration details, create pending registration, and send OTP
// @route   POST /api/event-portal/registrations/send-otp
// @access  Private (Event Manager)
const sendEventRegistrationOtp = async (req, res, next) => {
  try {
    const { eventId, couponId, studentName, phone, email } = req.body;

    if (!studentName || String(studentName).trim().length < 2) {
      return res.status(400).json({ success: false, error: 'Student full name is required.' });
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid 10-digit mobile number.'
      });
    }

    if (!isValidEmail(email)) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid email address.'
      });
    }

    const check = await validateEventAndCouponForManager(eventId, couponId, req.eventManager._id);
    if (!check.valid) {
      return res.status(check.status).json({ success: false, error: check.error });
    }

    const { event, coupon } = check;

    // Check if an existing customer with this phone already received this promo code
    const existingCustomer = await User.findOne(getPhoneSearchQuery(normalizedPhone));
    if (existingCustomer) {
      if (existingCustomer.status === 'blocked') {
        return res.status(403).json({
          success: false,
          error: 'This customer account is blocked and cannot participate.'
        });
      }

      const existingAssignment = await CustomerPromoAssignment.findOne({
        customer: existingCustomer._id,
        coupon: coupon._id
      });

      if (existingAssignment) {
        return res.status(409).json({
          success: false,
          error: `Customer (${normalizedPhone}) already has promo code ${coupon.code} (${existingAssignment.status}). Duplicate assignments for the same promo code are not permitted.`
        });
      }
    }

    const registrationId = new mongoose.Types.ObjectId();
    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = hashRegistrationOtp(registrationId.toString(), normalizedPhone, otp);
    const otpExpiry = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    const registration = await EventRegistration.create({
      _id: registrationId,
      event: event._id,
      eventManager: req.eventManager._id,
      studentName: String(studentName).trim(),
      phone: normalizedPhone,
      email: String(email).trim().toLowerCase(),
      coupon: coupon._id,
      otpHash,
      otpExpiry,
      lastOtpSentAt: new Date(),
      status: 'pending_otp'
    });

    const smsSent = await sendOtpViaSMS(normalizedPhone, otp);
    if (!smsSent) {
      return res.status(502).json({
        success: false,
        error: 'Failed to dispatch OTP SMS. Please try again.'
      });
    }

    res.status(201).json({
      success: true,
      registrationId: registration.id,
      phone: normalizedPhone,
      message: `Verification OTP sent to ${normalizedPhone}.`,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Resend OTP for a pending registration (with cooldown & limit)
// @route   POST /api/event-portal/registrations/:id/resend-otp
// @access  Private (Event Manager)
const resendEventRegistrationOtp = async (req, res, next) => {
  try {
    const registration = await EventRegistration.findOne({
      _id: req.params.id,
      eventManager: req.eventManager._id
    });

    if (!registration) {
      return res.status(404).json({ success: false, error: 'Registration record not found.' });
    }

    if (registration.otpVerified || registration.status === 'completed') {
      return res.status(400).json({ success: false, error: 'This registration is already verified.' });
    }

    if (registration.otpResendCount >= MAX_OTP_RESENDS) {
      return res.status(429).json({
        success: false,
        error: 'Maximum OTP resend limit reached for this registration. Please start a new registration.'
      });
    }

    const secondsSinceLast = Math.floor((Date.now() - new Date(registration.lastOtpSentAt).getTime()) / 1000);
    if (secondsSinceLast < OTP_RESEND_COOLDOWN_SECONDS) {
      const waitSec = OTP_RESEND_COOLDOWN_SECONDS - secondsSinceLast;
      return res.status(429).json({
        success: false,
        error: `Please wait ${waitSec} second(s) before resending OTP.`
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    registration.otpHash = hashRegistrationOtp(registration.id, registration.phone, otp);
    registration.otpExpiry = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
    registration.otpAttempts = 0;
    registration.otpResendCount += 1;
    registration.lastOtpSentAt = new Date();
    await registration.save();

    const smsSent = await sendOtpViaSMS(registration.phone, otp);
    if (!smsSent) {
      return res.status(502).json({
        success: false,
        error: 'Failed to resend OTP SMS. Please try again.'
      });
    }

    res.json({
      success: true,
      message: `A new OTP has been sent to ${registration.phone}.`,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify OTP, identify/create customer, assign shared promo code, and send confirmation SMS
// @route   POST /api/event-portal/registrations/:id/verify-otp
// @access  Private (Event Manager)
const verifyEventRegistrationOtp = async (req, res, next) => {
  try {
    const { otp } = req.body;
    if (!otp || !String(otp).trim()) {
      return res.status(400).json({ success: false, error: 'OTP is required.' });
    }

    const registration = await EventRegistration.findOne({
      _id: req.params.id,
      eventManager: req.eventManager._id
    });

    if (!registration) {
      return res.status(404).json({ success: false, error: 'Pending registration not found.' });
    }

    if (registration.otpVerified || registration.status === 'completed') {
      return res.status(400).json({
        success: false,
        error: 'This registration has already been verified and completed.'
      });
    }

    if (registration.otpAttempts >= MAX_OTP_VERIFY_ATTEMPTS) {
      return res.status(429).json({
        success: false,
        error: 'Maximum OTP verification attempts exceeded. Please resend a new OTP.'
      });
    }

    if (!registration.otpExpiry || new Date() > new Date(registration.otpExpiry)) {
      return res.status(401).json({
        success: false,
        error: 'OTP has expired. Please resend a new OTP.'
      });
    }

    const isOtpValid = verifyRegistrationOtpHash(
      registration.id,
      registration.phone,
      otp,
      registration.otpHash
    );

    if (!isOtpValid) {
      registration.otpAttempts += 1;
      await registration.save();
      const remaining = Math.max(0, MAX_OTP_VERIFY_ATTEMPTS - registration.otpAttempts);
      return res.status(401).json({
        success: false,
        error: remaining > 0
          ? `Invalid OTP. ${remaining} attempt(s) remaining.`
          : 'Invalid OTP. Maximum attempts reached; please resend a new OTP.'
      });
    }

    // Re-validate event & coupon eligibility at the moment of verification
    const check = await validateEventAndCouponForManager(
      registration.event,
      registration.coupon,
      req.eventManager._id
    );
    if (!check.valid) {
      return res.status(check.status).json({ success: false, error: check.error });
    }
    const { event, coupon } = check;

    // Identify existing customer by verified mobile number or create a new customer
    let customer = await User.findOne(getPhoneSearchQuery(registration.phone));

    if (customer) {
      if (customer.status === 'blocked') {
        return res.status(403).json({
          success: false,
          error: 'This customer account is blocked and cannot receive rewards.'
        });
      }
      // Confirm mobile verification without overwriting existing profile details
      let dirty = false;
      if (!customer.phoneVerified) {
        customer.phoneVerified = true;
        dirty = true;
      }
      if (!customer.phone) {
        customer.phone = registration.phone;
        dirty = true;
      }
      if (dirty) await customer.save();
    } else {
      const { firstName, lastName } = splitFullName(registration.studentName);

      // Safely handle email conflicts: never merge on unverified email
      let safeEmail = registration.email;
      if (safeEmail) {
        const emailOwner = await User.findOne({ email: safeEmail }).select('_id');
        if (emailOwner) {
          safeEmail = undefined;
        }
      }

      customer = await User.create({
        firstName,
        lastName,
        phone: registration.phone,
        phoneVerified: true,
        ...(safeEmail ? { email: safeEmail } : {}),
        password: crypto.randomBytes(16).toString('hex'),
        status: 'active'
      });
    }

    // Enforce one-time assignment per customer per shared promo code
    const existingAssignment = await CustomerPromoAssignment.findOne({
      customer: customer._id,
      coupon: coupon._id
    });

    if (existingAssignment) {
      registration.status = 'cancelled';
      registration.otpHash = 'VERIFIED_SINGLE_USE';
      await registration.save();
      return res.status(409).json({
        success: false,
        error: `Customer (${registration.phone}) already has promotional code ${coupon.code} (${existingAssignment.status}). Duplicate assignments are not allowed.`
      });
    }

    let assignment;
    try {
      assignment = await CustomerPromoAssignment.create({
        customer: customer._id,
        coupon: coupon._id,
        event: event._id,
        eventRegistration: registration._id,
        status: 'unused',
        assignedAt: new Date()
      });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({
          success: false,
          error: `Customer already has an assignment for promotional code ${coupon.code}.`
        });
      }
      throw err;
    }

    // Consume OTP & finalize registration record
    registration.otpVerified = true;
    registration.otpVerifiedAt = new Date();
    registration.otpHash = 'VERIFIED_SINGLE_USE';
    registration.customer = customer._id;
    registration.assignment = assignment._id;
    registration.status = 'completed';
    await registration.save();

    // Send confirmation SMS ONLY after assignment is saved (and never roll back on SMS failure)
    const discountLabel = formatDiscountLabel(coupon);
    if (registration.smsStatus !== 'sent') {
      const smsRes = await sendEventConfirmationSMS({
        mobile: registration.phone,
        discountLabel,
        promoCode: coupon.code,
        expiryDate: coupon.expiryDate
      });

      registration.smsStatus = smsRes.success ? 'sent' : 'failed';
      registration.smsError = smsRes.success ? '' : (smsRes.error || 'Failed to send SMS');
      if (smsRes.success) {
        registration.smsSentAt = new Date();
      }
      await registration.save();
    }

    res.json({
      success: true,
      message: 'Congratulations! Registration Completed Successfully.',
      registration: {
        registrationId: registration.id,
        studentName: registration.studentName,
        phone: registration.phone,
        email: registration.email,
        eventName: event.name,
        promoCode: coupon.code,
        discountLabel,
        assignmentStatus: assignment.status,
        smsStatus: registration.smsStatus,
        smsError: registration.smsError
      }
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Retry sending confirmation SMS for a completed registration
// @route   POST /api/event-portal/registrations/:id/retry-sms
// @access  Private (Event Manager)
const retryEventConfirmationSms = async (req, res, next) => {
  try {
    const registration = await EventRegistration.findOne({
      _id: req.params.id,
      eventManager: req.eventManager._id
    }).populate('coupon');

    if (!registration) {
      return res.status(404).json({ success: false, error: 'Registration record not found.' });
    }

    if (!registration.otpVerified || !registration.assignment) {
      return res.status(400).json({
        success: false,
        error: 'Cannot send confirmation SMS before OTP verification and promo assignment.'
      });
    }

    if (registration.smsStatus === 'sent') {
      return res.json({
        success: true,
        smsStatus: 'sent',
        message: 'Confirmation SMS has already been sent.'
      });
    }

    const smsRes = await sendEventConfirmationSMS({
      mobile: registration.phone,
      discountLabel: formatDiscountLabel(registration.coupon),
      promoCode: registration.coupon?.code || '',
      expiryDate: registration.coupon?.expiryDate
    });

    registration.smsStatus = smsRes.success ? 'sent' : 'failed';
    registration.smsError = smsRes.success ? '' : (smsRes.error || 'Failed to send SMS');
    if (smsRes.success) {
      registration.smsSentAt = new Date();
    }
    await registration.save();

    res.json({
      success: true,
      smsStatus: registration.smsStatus,
      smsError: registration.smsError
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getManagerEvents,
  sendEventRegistrationOtp,
  resendEventRegistrationOtp,
  verifyEventRegistrationOtp,
  retryEventConfirmationSms
};
