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
const { sendEventConfirmationEmail } = require('../utils/emailService');
const { normalizePhone, getPhoneSearchQuery } = require('../utils/phoneUtils');

const OTP_EXPIRY_MINUTES = 10;
const OTP_RESEND_COOLDOWN_SECONDS = 30;
const MAX_OTP_VERIFY_ATTEMPTS = 5;
const MAX_OTP_RESENDS = 5;

const lookupOtpChallenges = new Map();
const verifiedExistingCustomerTokens = new Map();
const EXISTING_USER_VERIFICATION_TTL_MS = 15 * 60 * 1000;

function pruneExpiredLookupChallenges() {
  const now = Date.now();
  for (const [id, entry] of lookupOtpChallenges.entries()) {
    if (entry.expiresAt <= now) {
      lookupOtpChallenges.delete(id);
    }
  }
  for (const [tok, entry] of verifiedExistingCustomerTokens.entries()) {
    if (entry.expiresAt <= now) {
      verifiedExistingCustomerTokens.delete(tok);
    }
  }
}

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

const getEffectiveExpiryDate = (expiryDate) => {
  if (!expiryDate) return null;
  const d = new Date(expiryDate);
  if (Number.isNaN(d.getTime())) return null;
  if (
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  ) {
    d.setUTCHours(23, 59, 59, 999);
  }
  return d;
};

const isCouponEligibleForEventForm = (coupon, now = new Date()) => {
  if (!coupon || !coupon.status || !coupon.show_on_event_form) return false;
  const exp = getEffectiveExpiryDate(coupon.expiryDate);
  if (exp && exp < now) return false;
  if (Number(coupon.usedCount || 0) >= Number(coupon.usageLimit || 0)) return false;
  return true;
};

// Check event & coupon eligibility and return available slots if configured
async function validateEventAndCouponForManager(eventId, couponId, managerId) {
  if (!mongoose.Types.ObjectId.isValid(couponId)) {
    return { valid: false, status: 400, error: 'Invalid promotional code ID.' };
  }

  let event = null;
  if (eventId) {
    if (!mongoose.Types.ObjectId.isValid(eventId)) {
      return { valid: false, status: 400, error: 'Invalid event ID.' };
    }

    event = await Event.findOne({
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
  } else {
    event = await Event.findOne({
      status: 'active',
      $or: [
        { allowAllManagers: { $ne: false } },
        { assignedManagers: managerId }
      ]
    }).sort({ eventDate: 1, createdAt: -1 });

    if (!event) {
      const anyActiveEventExists = await Event.exists({ status: 'active' });
      if (anyActiveEventExists) {
        return {
          valid: false,
          status: 403,
          error: 'You are not authorized for any active event.'
        };
      }
    }
  }

  // Check overall event registration limit if linked to an event
  if (event && event.registrationLimit && event.registrationLimit > 0) {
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

  const now = new Date();
  const coupon = await Coupon.findById(couponId);
  if (!coupon || !coupon.status || !coupon.show_on_event_form) {
    return {
      valid: false,
      status: 400,
      error: 'The selected promotional code is inactive or not enabled for event registration.'
    };
  }

  const effectiveExpiry = getEffectiveExpiryDate(coupon.expiryDate);
  if (effectiveExpiry && effectiveExpiry < now) {
    return {
      valid: false,
      status: 400,
      error: `Promotional code ${coupon.code} has expired.`
    };
  }

  if (Number(coupon.usedCount || 0) >= Number(coupon.usageLimit || 0)) {
    return {
      valid: false,
      status: 400,
      error: `Promotional code ${coupon.code} has reached its overall campaign usage limit.`
    };
  }

  // Check event-specific promo assignment & limit if configured
  if (event) {
    if (
      Array.isArray(event.promoCodes) &&
      event.promoCodes.length > 0 &&
      !event.promoCodes.some((id) => String(id) === String(coupon._id))
    ) {
      return {
        valid: false,
        status: 400,
        error: `Promotional code ${coupon.code} is not enabled for this event.`
      };
    }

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
  }

  return { valid: true, event, coupon };
}

// @desc    Get active events and eligible event-form promo codes for the authenticated Event Manager
// @route   GET /api/event-portal/events
// @access  Private (Event Manager)
const getManagerEvents = async (req, res, next) => {
  try {
    const now = new Date();
    const [events, allFlaggedCoupons, anyActiveEventExists] = await Promise.all([
      Event.find({
        status: 'active',
        $or: [
          { allowAllManagers: { $ne: false } },
          { assignedManagers: req.eventManager._id }
        ]
      })
        .populate('promoCodes')
        .sort({ eventDate: 1, createdAt: -1 }),
      Coupon.find({
        status: true,
        show_on_event_form: true
      }).sort({ createdAt: -1 }),
      Event.exists({ status: 'active' })
    ]);

    const globalEligibleCoupons = allFlaggedCoupons.filter((c) => isCouponEligibleForEventForm(c, now));

    const eventIds = events.map((e) => e._id);
    const [regCounts, promoCounts] = eventIds.length > 0
      ? await Promise.all([
          EventRegistration.aggregate([
            { $match: { event: { $in: eventIds }, otpVerified: true } },
            { $group: { _id: '$event', count: { $sum: 1 } } }
          ]),
          CustomerPromoAssignment.aggregate([
            { $match: { event: { $in: eventIds } } },
            { $group: { _id: { event: '$event', coupon: '$coupon' }, count: { $sum: 1 } } }
          ])
        ])
      : [[], []];

    const regCountMap = new Map(regCounts.map((r) => [String(r._id), r.count]));
    const promoCountMap = new Map(
      promoCounts.map((p) => [`${p._id.event}:${p._id.coupon}`, p.count])
    );

    const formatPromo = (c, cap = null, usedInEvent = 0) => ({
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
    });

    const formatted = events.map((ev) => {
      const regCount = regCountMap.get(String(ev._id)) || 0;
      const limitMap = new Map(
        (ev.promoAssignmentLimits || []).map((l) => [String(l.couponId), l.limit])
      );

      // When an active event explicitly specifies promoCodes in krish-admin, use only those;
      // otherwise fall back to all globally enabled event-form coupons.
      const mergedMap = new Map();
      const hasExplicitEventPromos = Array.isArray(ev.promoCodes) && ev.promoCodes.length > 0;
      if (hasExplicitEventPromos) {
        ev.promoCodes.forEach((c) => {
          if (isCouponEligibleForEventForm(c, now)) {
            mergedMap.set(String(c._id), c);
          }
        });
      } else {
        globalEligibleCoupons.forEach((c) => {
          if (!mergedMap.has(String(c._id))) {
            mergedMap.set(String(c._id), c);
          }
        });
      }

      const eligiblePromos = Array.from(mergedMap.values())
        .filter((c) => {
          const cap = limitMap.get(String(c._id));
          if (!cap) return true;
          const usedInEvent = promoCountMap.get(`${ev._id}:${c._id}`) || 0;
          return usedInEvent < cap;
        })
        .map((c) => {
          const cap = limitMap.get(String(c._id));
          const usedInEvent = promoCountMap.get(`${ev._id}:${c._id}`) || 0;
          return formatPromo(c, cap, usedInEvent);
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

    const canRegisterWithoutEvent = formatted.length === 0 && !anyActiveEventExists;
    const topLevelPromoCodes =
      formatted.length > 0
        ? formatted[0].promoCodes
        : canRegisterWithoutEvent
        ? globalEligibleCoupons.map((c) => formatPromo(c))
        : [];

    res.json({
      success: true,
      events: formatted,
      promoCodes: topLevelPromoCodes,
      canRegisterWithoutEvent
    });
  } catch (error) {
    next(error);
  }
};

// Shared helper: parse and validate incoming registration student fields
function parseRegistrationStudentInput(body = {}) {
  const { firstName, lastName, studentName, phone, email } = body;

  let resolvedFirstName = '';
  let resolvedLastName = '';
  let resolvedStudentName = '';

  if (firstName !== undefined || lastName !== undefined) {
    resolvedFirstName = String(firstName || '').trim();
    resolvedLastName = String(lastName || '').trim();
    if (!resolvedFirstName) {
      return { error: 'First name is required.' };
    }
    resolvedStudentName = `${resolvedFirstName} ${resolvedLastName}`.trim();
  } else {
    resolvedStudentName = String(studentName || '').trim();
    if (resolvedStudentName.length < 1) {
      return { error: 'First name is required.' };
    }
    const split = splitFullName(resolvedStudentName);
    resolvedFirstName = split.firstName;
    resolvedLastName = split.lastName;
  }

  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone || !/^\+91\d{10}$/.test(normalizedPhone)) {
    return { error: 'Please enter a valid 10-digit mobile number.' };
  }

  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!isValidEmail(normalizedEmail)) {
    return { error: 'Please enter a valid email address.' };
  }

  return {
    firstName: resolvedFirstName,
    lastName: resolvedLastName,
    studentName: resolvedStudentName,
    normalizedPhone,
    email: normalizedEmail
  };
}

// Shared helper: reuse existing customer by mobile number or create a new customer
async function findOrCreateCustomerByPhone({ normalizedPhone, firstName, lastName, email }) {
  const phoneQuery = getPhoneSearchQuery(normalizedPhone);
  let customer = await User.findOne(phoneQuery);

  if (customer) {
    if (customer.status === 'blocked') {
      return {
        errorStatus: 403,
        error: 'This customer account is blocked and cannot receive rewards.'
      };
    }

    let dirty = false;
    if (!customer.phoneVerified) {
      customer.phoneVerified = true;
      dirty = true;
    }
    if (customer.phone !== normalizedPhone) {
      customer.phone = normalizedPhone;
      dirty = true;
    }
    if (!customer.firstName && firstName) {
      customer.firstName = firstName;
      dirty = true;
    }
    if (!customer.lastName && lastName) {
      customer.lastName = lastName;
      dirty = true;
    }
    if (!customer.email && email) {
      const emailOwner = await User.findOne({
        email,
        _id: { $ne: customer._id }
      }).select('_id');
      if (!emailOwner) {
        customer.email = email;
        dirty = true;
      }
    }
    if (dirty) await customer.save();
    return { customer };
  }

  let safeEmail = email;
  if (safeEmail) {
    const emailOwner = await User.findOne({ email: safeEmail }).select('_id');
    if (emailOwner) {
      safeEmail = undefined;
    }
  }

  customer = await User.create({
    firstName,
    lastName,
    phone: normalizedPhone,
    phoneVerified: true,
    ...(safeEmail ? { email: safeEmail } : {}),
    password: crypto.randomBytes(16).toString('hex'),
    status: 'active'
  });

  return { customer };
}

// @desc    Direct event registration without OTP: find/create customer, assign promo code, and send SMS + Email
// @route   POST /api/event-portal/registrations
// @access  Private (Event Manager)
const submitEventRegistration = async (req, res, next) => {
  try {
    const { eventId, couponId, verificationToken } = req.body;
    const parsed = parseRegistrationStudentInput(req.body);
    if (parsed.error) {
      return res.status(400).json({ success: false, error: parsed.error });
    }

    const { firstName, lastName, studentName, normalizedPhone, email } = parsed;

    // Require "Already Registered User" OTP verification when phone already belongs to a registered customer
    pruneExpiredLookupChallenges();
    const existingCustomer = await User.findOne(getPhoneSearchQuery(normalizedPhone));
    let verifiedExistingEntry = null;
    if (existingCustomer) {
      const tokenStr = verificationToken ? String(verificationToken) : '';
      const entry = tokenStr ? verifiedExistingCustomerTokens.get(tokenStr) : null;
      const isTokenValid =
        entry &&
        entry.expiresAt > Date.now() &&
        entry.managerId === String(req.eventManager._id) &&
        entry.customerId === String(existingCustomer._id) &&
        entry.phone === normalizedPhone;

      if (!isTokenValid) {
        return res.status(409).json({
          success: false,
          alreadyRegistered: true,
          error: `User with this mobile number (${normalizedPhone}) is already registered. Please verify them in the "Already Registered User" section to assign a coupon code.`
        });
      }
      verifiedExistingEntry = { token: tokenStr };
    }

    const check = await validateEventAndCouponForManager(eventId, couponId, req.eventManager._id);
    if (!check.valid) {
      return res.status(check.status).json({ success: false, error: check.error });
    }
    const { event, coupon } = check;

    const custResult = await findOrCreateCustomerByPhone({
      normalizedPhone,
      firstName,
      lastName,
      email
    });
    if (custResult.error) {
      return res.status(custResult.errorStatus || 400).json({
        success: false,
        error: custResult.error
      });
    }
    const { customer } = custResult;

    const registrationId = new mongoose.Types.ObjectId();
    const registration = await EventRegistration.create({
      _id: registrationId,
      event: event ? event._id : null,
      eventManager: req.eventManager._id,
      firstName,
      lastName,
      studentName,
      phone: normalizedPhone,
      email,
      coupon: coupon._id,
      otpHash: 'DIRECT_NO_OTP',
      otpExpiry: new Date(),
      otpVerified: true,
      otpVerifiedAt: new Date(),
      customer: customer._id,
      status: 'completed'
    });

    let assignment;
    try {
      assignment = await CustomerPromoAssignment.create({
        customer: customer._id,
        coupon: coupon._id,
        event: event ? event._id : null,
        eventRegistration: registration._id,
        status: 'unused',
        assignedAt: new Date()
      });
    } catch (err) {
      await EventRegistration.deleteOne({ _id: registration._id }).catch(() => {});
      throw err;
    }

    registration.assignment = assignment._id;
    await registration.save();

    if (verifiedExistingEntry) {
      verifiedExistingCustomerTokens.delete(verifiedExistingEntry.token);
    }

    const discountLabel = formatDiscountLabel(coupon);

    // Send confirmation SMS and SMS-like Email in parallel without rolling back registration on failure
    const [smsRes, emailRes] = await Promise.all([
      sendEventConfirmationSMS({
        mobile: registration.phone,
        discountLabel,
        promoCode: coupon.code,
        expiryDate: coupon.expiryDate
      }),
      sendEventConfirmationEmail({
        toEmail: registration.email,
        studentName,
        mobile: registration.phone,
        discountLabel,
        promoCode: coupon.code,
        expiryDate: coupon.expiryDate,
        eventName: event ? event.name : ''
      })
    ]);

    registration.smsStatus = smsRes.success ? 'sent' : 'failed';
    registration.smsError = smsRes.success ? '' : (smsRes.error || 'Failed to send SMS');
    if (smsRes.success) {
      registration.smsSentAt = new Date();
    }
    await registration.save();

    res.status(201).json({
      success: true,
      message: 'Congratulations! Registration Completed Successfully.',
      registration: {
        registrationId: registration.id,
        firstName,
        lastName,
        studentName: registration.studentName,
        phone: registration.phone,
        email: registration.email,
        eventName: event ? event.name : '',
        promoCode: coupon.code,
        discountLabel,
        assignmentStatus: assignment.status,
        smsStatus: registration.smsStatus,
        smsError: registration.smsError,
        emailStatus: emailRes.success ? 'sent' : 'failed',
        emailError: emailRes.success ? '' : (emailRes.reason || emailRes.error || 'Failed to send email')
      }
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
    const { eventId, couponId, firstName, lastName, studentName, phone, email } = req.body;

    let resolvedFirstName = '';
    let resolvedLastName = '';
    let resolvedStudentName = '';

    if (firstName !== undefined || lastName !== undefined) {
      resolvedFirstName = String(firstName || '').trim();
      resolvedLastName = String(lastName || '').trim();
      if (!resolvedFirstName) {
        return res.status(400).json({ success: false, error: 'First name is required.' });
      }
      resolvedStudentName = `${resolvedFirstName} ${resolvedLastName}`.trim();
    } else {
      resolvedStudentName = String(studentName || '').trim();
      if (resolvedStudentName.length < 1) {
        return res.status(400).json({ success: false, error: 'First name is required.' });
      }
      const split = splitFullName(resolvedStudentName);
      resolvedFirstName = split.firstName;
      resolvedLastName = split.lastName;
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone || !/^\+91\d{10}$/.test(normalizedPhone)) {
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

    const phoneQuery = getPhoneSearchQuery(normalizedPhone);

    // Check if user is already registered (in event registrations or as a registered customer)
    const [existingEventRegistration, existingCustomer] = await Promise.all([
      EventRegistration.findOne({
        ...phoneQuery,
        $or: [{ otpVerified: true }, { status: 'completed' }]
      }),
      User.findOne(phoneQuery)
    ]);

    if (existingEventRegistration) {
      return res.status(409).json({
        success: false,
        error: `User with this mobile number (${normalizedPhone}) is already registered.`
      });
    }

    if (existingCustomer) {
      if (existingCustomer.status === 'blocked') {
        return res.status(403).json({
          success: false,
          error: 'This customer account is blocked and cannot participate.'
        });
      }

      const isRegisteredCustomer = Boolean(
        existingCustomer.phoneVerified ||
        (existingCustomer.firstName && existingCustomer.firstName.trim()) ||
        (existingCustomer.email && existingCustomer.email.trim())
      );

      if (isRegisteredCustomer) {
        return res.status(409).json({
          success: false,
          error: `User with this mobile number (${normalizedPhone}) is already registered.`
        });
      }
    }

    const check = await validateEventAndCouponForManager(eventId, couponId, req.eventManager._id);
    if (!check.valid) {
      return res.status(check.status).json({ success: false, error: check.error });
    }

    const { event, coupon } = check;

    if (existingCustomer) {
      const existingAssignment = await CustomerPromoAssignment.findOne({
        customer: existingCustomer._id,
        coupon: coupon._id
      });

      if (existingAssignment) {
        return res.status(409).json({
          success: false,
          error: `User with this mobile number (${normalizedPhone}) is already registered with promo code ${coupon.code}.`
        });
      }
    }

    const registrationId = new mongoose.Types.ObjectId();
    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = hashRegistrationOtp(registrationId.toString(), normalizedPhone, otp);
    const otpExpiry = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);

    const registration = await EventRegistration.create({
      _id: registrationId,
      event: event ? event._id : null,
      eventManager: req.eventManager._id,
      firstName: resolvedFirstName,
      lastName: resolvedLastName,
      studentName: resolvedStudentName,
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

    // Prevent duplicate registrations or duplicate customer records at OTP verification time too
    const phoneQuery = getPhoneSearchQuery(registration.phone);
    const alreadyCompletedReg = await EventRegistration.findOne({
      _id: { $ne: registration._id },
      ...phoneQuery,
      $or: [{ otpVerified: true }, { status: 'completed' }]
    });

    if (alreadyCompletedReg) {
      registration.status = 'cancelled';
      registration.otpHash = 'VERIFIED_SINGLE_USE';
      await registration.save();
      return res.status(409).json({
        success: false,
        error: `User with this mobile number (${registration.phone}) is already registered.`
      });
    }

    // Identify existing customer by verified mobile number or create a new customer
    let customer = await User.findOne(phoneQuery);
    const fallbackSplit = splitFullName(registration.studentName);
    const resolvedFirstName = (registration.firstName || '').trim() || fallbackSplit.firstName;
    const resolvedLastName = (registration.lastName || '').trim() || fallbackSplit.lastName;

    if (customer) {
      if (customer.status === 'blocked') {
        return res.status(403).json({
          success: false,
          error: 'This customer account is blocked and cannot receive rewards.'
        });
      }
      // Normalize phone and populate missing profile fields without creating a duplicate user
      let dirty = false;
      if (!customer.phoneVerified) {
        customer.phoneVerified = true;
        dirty = true;
      }
      if (customer.phone !== registration.phone) {
        customer.phone = registration.phone;
        dirty = true;
      }
      if (!customer.firstName && resolvedFirstName) {
        customer.firstName = resolvedFirstName;
        dirty = true;
      }
      if (!customer.lastName && resolvedLastName) {
        customer.lastName = resolvedLastName;
        dirty = true;
      }
      if (!customer.email && registration.email) {
        const emailOwner = await User.findOne({
          email: registration.email,
          _id: { $ne: customer._id }
        }).select('_id');
        if (!emailOwner) {
          customer.email = registration.email;
          dirty = true;
        }
      }
      if (dirty) await customer.save();
    } else {
      // Safely handle email conflicts: never merge on unverified email
      let safeEmail = registration.email;
      if (safeEmail) {
        const emailOwner = await User.findOne({ email: safeEmail }).select('_id');
        if (emailOwner) {
          safeEmail = undefined;
        }
      }

      customer = await User.create({
        firstName: resolvedFirstName,
        lastName: resolvedLastName,
        phone: registration.phone,
        phoneVerified: true,
        ...(safeEmail ? { email: safeEmail } : {}),
        password: crypto.randomBytes(16).toString('hex'),
        status: 'active'
      });
    }

    const assignment = await CustomerPromoAssignment.create({
      customer: customer._id,
      coupon: coupon._id,
      event: event ? event._id : null,
      eventRegistration: registration._id,
      status: 'unused',
      assignedAt: new Date()
    });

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
        firstName: resolvedFirstName,
        lastName: resolvedLastName,
        studentName: registration.studentName,
        phone: registration.phone,
        email: registration.email,
        eventName: event ? event.name : '',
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

async function buildCustomerLookupPayload(customer, fallbackPhone) {
  const assignments = await CustomerPromoAssignment.find({ customer: customer._id })
    .populate('coupon', 'code type discountValue')
    .sort({ assignedAt: -1, createdAt: -1 })
    .lean();

  return {
    id: customer.id,
    firstName: customer.firstName || '',
    lastName: customer.lastName || '',
    phone: customer.phone || fallbackPhone,
    email: customer.email || '',
    phoneVerified: Boolean(customer.phoneVerified),
    assignedCoupons: assignments
      .filter((a) => a.coupon)
      .map((a) => ({
        couponId: String(a.coupon._id),
        code: a.coupon.code,
        status: a.status
      }))
  };
}

// @desc    Send OTP to verify an already-registered customer by mobile number
// @route   POST /api/event-portal/customers/send-otp
// @access  Private (Event Manager)
const sendRegisteredCustomerOtp = async (req, res, next) => {
  try {
    const normalizedPhone = normalizePhone(req.body?.phone);
    if (!normalizedPhone || !/^\+91\d{10}$/.test(normalizedPhone)) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid 10-digit mobile number.'
      });
    }

    const customer = await User.findOne(getPhoneSearchQuery(normalizedPhone));
    if (!customer) {
      return res.status(404).json({
        success: false,
        found: false,
        error: `No registered user found with mobile number ${normalizedPhone}. Please use New Registration.`
      });
    }

    if (customer.status === 'blocked') {
      return res.status(403).json({
        success: false,
        error: 'This customer account is blocked and cannot receive rewards.'
      });
    }

    pruneExpiredLookupChallenges();
    const challengeId = crypto.randomUUID();
    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = hashRegistrationOtp(challengeId, normalizedPhone, otp);

    lookupOtpChallenges.set(challengeId, {
      managerId: String(req.eventManager._id),
      customerId: String(customer._id),
      phone: normalizedPhone,
      otpHash,
      expiresAt: Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000,
      attempts: 0,
      resendCount: 0,
      lastSentAt: Date.now()
    });

    const smsSent = await sendOtpViaSMS(normalizedPhone, otp);
    if (!smsSent) {
      lookupOtpChallenges.delete(challengeId);
      return res.status(502).json({
        success: false,
        error: 'Failed to send verification OTP SMS. Please try again.'
      });
    }

    res.json({
      success: true,
      challengeId,
      phone: normalizedPhone,
      message: `Verification OTP sent to ${normalizedPhone}.`,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Resend OTP for existing-customer verification
// @route   POST /api/event-portal/customers/resend-otp
// @access  Private (Event Manager)
const resendRegisteredCustomerOtp = async (req, res, next) => {
  try {
    const { challengeId } = req.body || {};
    const challenge = challengeId ? lookupOtpChallenges.get(String(challengeId)) : null;

    if (!challenge || challenge.managerId !== String(req.eventManager._id)) {
      return res.status(404).json({
        success: false,
        error: 'Verification session not found or expired. Please enter the phone number again.'
      });
    }

    if (Date.now() > challenge.expiresAt) {
      lookupOtpChallenges.delete(String(challengeId));
      return res.status(401).json({
        success: false,
        error: 'OTP session expired. Please request a new OTP.'
      });
    }

    if (challenge.resendCount >= MAX_OTP_RESENDS) {
      return res.status(429).json({
        success: false,
        error: 'Maximum OTP resend limit reached. Please start again.'
      });
    }

    const secondsSinceLast = Math.floor((Date.now() - challenge.lastSentAt) / 1000);
    if (secondsSinceLast < OTP_RESEND_COOLDOWN_SECONDS) {
      const waitSec = OTP_RESEND_COOLDOWN_SECONDS - secondsSinceLast;
      return res.status(429).json({
        success: false,
        error: `Please wait ${waitSec} second(s) before resending OTP.`
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    challenge.otpHash = hashRegistrationOtp(String(challengeId), challenge.phone, otp);
    challenge.expiresAt = Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000;
    challenge.attempts = 0;
    challenge.resendCount += 1;
    challenge.lastSentAt = Date.now();

    const smsSent = await sendOtpViaSMS(challenge.phone, otp);
    if (!smsSent) {
      return res.status(502).json({
        success: false,
        error: 'Failed to resend OTP SMS. Please try again.'
      });
    }

    res.json({
      success: true,
      message: `A new OTP has been sent to ${challenge.phone}.`,
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify OTP for existing customer and return their profile + assigned promos
// @route   POST /api/event-portal/customers/verify-otp
// @access  Private (Event Manager)
const verifyRegisteredCustomerOtp = async (req, res, next) => {
  try {
    const { challengeId, otp } = req.body || {};
    if (!challengeId || !otp || !String(otp).trim()) {
      return res.status(400).json({ success: false, error: 'Verification code is required.' });
    }

    const challenge = lookupOtpChallenges.get(String(challengeId));
    if (!challenge || challenge.managerId !== String(req.eventManager._id)) {
      return res.status(404).json({
        success: false,
        error: 'Verification session not found or expired. Please send OTP again.'
      });
    }

    if (Date.now() > challenge.expiresAt) {
      lookupOtpChallenges.delete(String(challengeId));
      return res.status(401).json({
        success: false,
        error: 'OTP has expired. Please request a new OTP.'
      });
    }

    if (challenge.attempts >= MAX_OTP_VERIFY_ATTEMPTS) {
      return res.status(429).json({
        success: false,
        error: 'Maximum OTP verification attempts exceeded. Please resend a new OTP.'
      });
    }

    const isOtpValid = verifyRegistrationOtpHash(
      String(challengeId),
      challenge.phone,
      otp,
      challenge.otpHash
    );

    if (!isOtpValid) {
      challenge.attempts += 1;
      const remaining = Math.max(0, MAX_OTP_VERIFY_ATTEMPTS - challenge.attempts);
      return res.status(401).json({
        success: false,
        error: remaining > 0
          ? `Invalid OTP. ${remaining} attempt(s) remaining.`
          : 'Invalid OTP. Maximum attempts reached; please resend a new OTP.'
      });
    }

    lookupOtpChallenges.delete(String(challengeId));

    const customer = await User.findById(challenge.customerId);
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer account not found.' });
    }
    if (customer.status === 'blocked') {
      return res.status(403).json({
        success: false,
        error: 'This customer account is blocked and cannot receive rewards.'
      });
    }

    if (!customer.phoneVerified) {
      customer.phoneVerified = true;
      await customer.save();
    }

    const payload = await buildCustomerLookupPayload(customer, challenge.phone);
    const verificationToken = crypto.randomUUID();
    verifiedExistingCustomerTokens.set(verificationToken, {
      managerId: String(req.eventManager._id),
      customerId: String(customer._id),
      phone: challenge.phone,
      expiresAt: Date.now() + EXISTING_USER_VERIFICATION_TTL_MS
    });

    res.json({
      success: true,
      found: true,
      verificationToken,
      customer: payload
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify an already-registered customer by mobile number and return their profile + assigned promos
// @route   POST /api/event-portal/customers/lookup
// @access  Private (Event Manager)
const lookupRegisteredCustomerByPhone = async (req, res, next) => {
  try {
    const normalizedPhone = normalizePhone(req.body?.phone);
    if (!normalizedPhone || !/^\+91\d{10}$/.test(normalizedPhone)) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid 10-digit mobile number.'
      });
    }

    const customer = await User.findOne(getPhoneSearchQuery(normalizedPhone));
    if (!customer) {
      return res.status(404).json({
        success: false,
        found: false,
        error: `No registered user found with mobile number ${normalizedPhone}. Please use new registration.`
      });
    }

    if (customer.status === 'blocked') {
      return res.status(403).json({
        success: false,
        error: 'This customer account is blocked and cannot receive rewards.'
      });
    }

    const payload = await buildCustomerLookupPayload(customer, normalizedPhone);

    res.json({
      success: true,
      found: true,
      customer: payload
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getManagerEvents,
  lookupRegisteredCustomerByPhone,
  sendRegisteredCustomerOtp,
  resendRegisteredCustomerOtp,
  verifyRegisteredCustomerOtp,
  submitEventRegistration,
  sendEventRegistrationOtp,
  resendEventRegistrationOtp,
  verifyEventRegistrationOtp,
  retryEventConfirmationSms
};
