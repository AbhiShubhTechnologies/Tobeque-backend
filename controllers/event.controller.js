const mongoose = require('mongoose');
const {
  Event,
  Coupon,
  EventManager,
  EventRegistration,
  CustomerPromoAssignment,
  AdminLog
} = require('../models');

const ALLOWED_STATUSES = ['draft', 'active', 'paused', 'completed'];

async function validateEventPromoIds(promoIds = []) {
  if (!Array.isArray(promoIds) || promoIds.length === 0) {
    return { valid: false, error: 'Please select at least one eligible promotional code for the event.' };
  }

  const cleanIds = [...new Set(promoIds.filter((id) => mongoose.Types.ObjectId.isValid(id)).map(String))];
  if (cleanIds.length === 0) {
    return { valid: false, error: 'Invalid promotional code selection.' };
  }

  const now = new Date();
  const coupons = await Coupon.find({ _id: { $in: cleanIds } });

  if (coupons.length !== cleanIds.length) {
    return { valid: false, error: 'One or more selected promotional codes could not be found.' };
  }

  const ineligible = coupons.filter((c) => {
    let expired = false;
    if (c.expiryDate) {
      const exp = new Date(c.expiryDate);
      if (exp.getUTCHours() === 0 && exp.getUTCMinutes() === 0 && exp.getUTCSeconds() === 0 && exp.getUTCMilliseconds() === 0) {
        exp.setUTCHours(23, 59, 59, 999);
      }
      expired = exp < now;
    }
    return !c.status || !c.show_on_event_form || expired || c.usedCount >= c.usageLimit;
  });

  if (ineligible.length > 0) {
    const codes = ineligible.map((c) => c.code).join(', ');
    return {
      valid: false,
      error: `The following promotional codes are not eligible for events (must be active, not expired, have usage remaining, and have "Show on Event Registration Form" enabled): ${codes}`
    };
  }

  return { valid: true, ids: cleanIds };
}

async function validateManagerIds(managerIds = []) {
  if (!Array.isArray(managerIds)) return [];
  const cleanIds = [...new Set(managerIds.filter((id) => mongoose.Types.ObjectId.isValid(id)).map(String))];
  if (cleanIds.length === 0) return [];
  const existing = await EventManager.find({ _id: { $in: cleanIds } }).select('_id');
  return existing.map((m) => m._id);
}

function sanitizePromoLimits(limits = [], allowedCouponIds = []) {
  if (!Array.isArray(limits)) return [];
  const allowedSet = new Set(allowedCouponIds.map(String));
  return limits
    .filter((entry) => entry && allowedSet.has(String(entry.couponId)) && parseInt(entry.limit, 10) > 0)
    .map((entry) => ({
      couponId: entry.couponId,
      limit: parseInt(entry.limit, 10)
    }));
}

// @desc    Get all events with participant and reward statistics
// @route   GET /api/events
// @access  Private (Admin)
const getEvents = async (req, res, next) => {
  try {
    const events = await Event.find()
      .populate('promoCodes', 'code type discountValue minOrderAmount maxDiscountAmount expiryDate status show_on_event_form freeShipping usageLimit usedCount')
      .populate('assignedManagers', 'name username email status')
      .sort({ eventDate: -1, createdAt: -1 });

    const eventIds = events.map((e) => e._id);

    const [regAgg, assignAgg] = await Promise.all([
      EventRegistration.aggregate([
        { $match: { event: { $in: eventIds } } },
        {
          $group: {
            _id: '$event',
            totalRegistrations: { $sum: 1 },
            otpVerifiedCount: { $sum: { $cond: ['$otpVerified', 1, 0] } }
          }
        }
      ]),
      CustomerPromoAssignment.aggregate([
        { $match: { event: { $in: eventIds } } },
        {
          $group: {
            _id: '$event',
            assignedCount: { $sum: 1 },
            redeemedCount: { $sum: { $cond: [{ $eq: ['$status', 'redeemed'] }, 1, 0] } },
            unusedCount: { $sum: { $cond: [{ $eq: ['$status', 'unused'] }, 1, 0] } }
          }
        }
      ])
    ]);

    const regMap = new Map(regAgg.map((r) => [String(r._id), r]));
    const assignMap = new Map(assignAgg.map((a) => [String(a._id), a]));

    const enriched = events.map((ev) => {
      const obj = ev.toJSON();
      const r = regMap.get(String(obj.id)) || { totalRegistrations: 0, otpVerifiedCount: 0 };
      const a = assignMap.get(String(obj.id)) || { assignedCount: 0, redeemedCount: 0, unusedCount: 0 };
      return {
        ...obj,
        stats: {
          participantCount: r.otpVerifiedCount,
          totalRegistrations: r.totalRegistrations,
          assignedRewardCount: a.assignedCount,
          redeemedRewardCount: a.redeemedCount,
          unusedRewardCount: a.unusedCount
        }
      };
    });

    res.json({
      success: true,
      events: enriched
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create a new offline promotional event
// @route   POST /api/events
// @access  Private (Admin)
const createEvent = async (req, res, next) => {
  try {
    const {
      name,
      description,
      eventDate,
      status,
      promoCodes,
      allowAllManagers,
      assignedManagers,
      registrationLimit,
      promoAssignmentLimits
    } = req.body;

    if (!name || !String(name).trim() || !eventDate) {
      return res.status(400).json({
        success: false,
        error: 'Event name and event date are required.'
      });
    }

    const promoCheck = await validateEventPromoIds(promoCodes);
    if (!promoCheck.valid) {
      return res.status(400).json({ success: false, error: promoCheck.error });
    }

    const validManagerIds = await validateManagerIds(assignedManagers);
    const parsedLimit =
      registrationLimit !== undefined && registrationLimit !== '' && registrationLimit !== null
        ? parseInt(registrationLimit, 10)
        : null;

    const eventStatus = ALLOWED_STATUSES.includes(status) ? status : 'draft';

    const event = await Event.create({
      name: String(name).trim(),
      description: description ? String(description).trim() : '',
      eventDate: new Date(eventDate),
      status: eventStatus,
      promoCodes: promoCheck.ids,
      allowAllManagers: allowAllManagers !== undefined ? Boolean(allowAllManagers) : true,
      assignedManagers: validManagerIds,
      registrationLimit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : null,
      promoAssignmentLimits: sanitizePromoLimits(promoAssignmentLimits, promoCheck.ids),
      createdBy: req.admin?.id || null,
      updatedBy: req.admin?.id || null
    });

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Created event: ${event.name} (${event.status})`,
      entityType: 'event',
      entityId: event.id,
      ipAddress: req.ip
    });

    const populated = await Event.findById(event._id)
      .populate('promoCodes', 'code type discountValue minOrderAmount maxDiscountAmount expiryDate status show_on_event_form freeShipping')
      .populate('assignedManagers', 'name username email status');

    res.status(201).json({
      success: true,
      event: populated
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update event details
// @route   PUT /api/events/:id
// @access  Private (Admin)
const updateEvent = async (req, res, next) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found.' });
    }

    const {
      name,
      description,
      eventDate,
      status,
      promoCodes,
      allowAllManagers,
      assignedManagers,
      registrationLimit,
      promoAssignmentLimits
    } = req.body;

    if (name !== undefined && String(name).trim()) {
      event.name = String(name).trim();
    }
    if (description !== undefined) {
      event.description = String(description).trim();
    }
    if (eventDate) {
      event.eventDate = new Date(eventDate);
    }
    if (status && ALLOWED_STATUSES.includes(status)) {
      event.status = status;
    }

    let finalPromoIds = event.promoCodes.map(String);
    if (Array.isArray(promoCodes)) {
      const promoCheck = await validateEventPromoIds(promoCodes);
      if (!promoCheck.valid) {
        return res.status(400).json({ success: false, error: promoCheck.error });
      }
      event.promoCodes = promoCheck.ids;
      finalPromoIds = promoCheck.ids;
    }

    if (allowAllManagers !== undefined) {
      event.allowAllManagers = Boolean(allowAllManagers);
    }

    if (Array.isArray(assignedManagers)) {
      event.assignedManagers = await validateManagerIds(assignedManagers);
    }

    if (registrationLimit !== undefined) {
      const parsedLimit =
        registrationLimit !== '' && registrationLimit !== null ? parseInt(registrationLimit, 10) : null;
      event.registrationLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : null;
    }

    if (Array.isArray(promoAssignmentLimits)) {
      event.promoAssignmentLimits = sanitizePromoLimits(promoAssignmentLimits, finalPromoIds);
    }

    event.updatedBy = req.admin?.id || null;
    await event.save();

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Updated event: ${event.name} (${event.status})`,
      entityType: 'event',
      entityId: event.id,
      ipAddress: req.ip
    });

    const populated = await Event.findById(event._id)
      .populate('promoCodes', 'code type discountValue minOrderAmount maxDiscountAmount expiryDate status show_on_event_form freeShipping')
      .populate('assignedManagers', 'name username email status');

    res.json({
      success: true,
      event: populated
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update event status (draft/active/paused/completed)
// @route   PUT /api/events/:id/status
// @access  Private (Admin)
const updateEventStatus = async (req, res, next) => {
  try {
    const { status } = req.body;
    if (!ALLOWED_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid event status.' });
    }

    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found.' });
    }

    event.status = status;
    event.updatedBy = req.admin?.id || null;
    await event.save();

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Changed event "${event.name}" status to ${status}`,
      entityType: 'event',
      entityId: event.id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      event
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete event (only if it has no promo assignments)
// @route   DELETE /api/events/:id
// @access  Private (Admin)
const deleteEvent = async (req, res, next) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found.' });
    }

    const existingAssignments = await CustomerPromoAssignment.countDocuments({ event: event._id });
    if (existingAssignments > 0) {
      return res.status(400).json({
        success: false,
        error: 'Cannot delete an event with assigned customer rewards. Mark it as Completed instead.'
      });
    }

    const eventName = event.name;
    await EventRegistration.deleteMany({ event: event._id });
    await event.deleteOne();

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Deleted event: ${eventName}`,
      entityType: 'event',
      entityId: req.params.id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      message: 'Event deleted successfully.'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get Event Participants & Reward Reporting (with filters & stats)
// @route   GET /api/events/participants
// @access  Private (Admin)
const getEventParticipants = async (req, res, next) => {
  try {
    const {
      eventId,
      managerId,
      couponId,
      startDate,
      endDate,
      redemptionStatus,
      search
    } = req.query;

    const match = {};
    if (eventId && mongoose.Types.ObjectId.isValid(eventId)) {
      match.event = new mongoose.Types.ObjectId(eventId);
    }
    if (managerId && mongoose.Types.ObjectId.isValid(managerId)) {
      match.eventManager = new mongoose.Types.ObjectId(managerId);
    }
    if (couponId && mongoose.Types.ObjectId.isValid(couponId)) {
      match.coupon = new mongoose.Types.ObjectId(couponId);
    }
    if (startDate || endDate) {
      match.createdAt = {};
      if (startDate) match.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        match.createdAt.$lte = end;
      }
    }
    if (search && String(search).trim()) {
      const regex = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const matchingCoupons = await Coupon.find({ code: regex }).select('_id');
      const couponIds = matchingCoupons.map((c) => c._id);
      match.$or = [
        { firstName: regex },
        { lastName: regex },
        { studentName: regex },
        { phone: regex },
        { email: regex },
        ...(couponIds.length > 0 ? [{ coupon: { $in: couponIds } }] : [])
      ];
    }

    const registrations = await EventRegistration.find(match)
      .populate('event', 'name eventDate status')
      .populate('eventManager', 'name username email')
      .populate('coupon', 'code type discountValue minOrderAmount maxDiscountAmount expiryDate')
      .populate('customer', 'firstName lastName phone email')
      .populate({
        path: 'assignment',
        populate: {
          path: 'redeemedOrder',
          select: 'orderNumber totalAmount discountAmount createdAt orderStatus paymentStatus'
        }
      })
      .sort({ createdAt: -1 });

    // Apply assignment/redemption status filter if specified
    const filtered = registrations.filter((reg) => {
      if (!redemptionStatus || redemptionStatus === 'all') return true;
      const aStatus = reg.assignment?.status || null;
      if (redemptionStatus === 'redeemed') return aStatus === 'redeemed';
      if (redemptionStatus === 'unused') return aStatus === 'unused' || aStatus === 'reserved';
      if (redemptionStatus === 'pending_otp') return !reg.otpVerified;
      return true;
    });

    const stats = filtered.reduce(
      (acc, reg) => {
        acc.totalRegistrations += 1;
        if (reg.otpVerified) acc.totalOtpVerified += 1;
        if (reg.assignment) {
          acc.totalAssignedRewards += 1;
          if (reg.assignment.status === 'redeemed') {
            acc.totalRedeemedRewards += 1;
          } else if (reg.assignment.status === 'unused' || reg.assignment.status === 'reserved') {
            acc.remainingUnusedRewards += 1;
          }
        }
        return acc;
      },
      {
        totalRegistrations: 0,
        totalOtpVerified: 0,
        totalAssignedRewards: 0,
        totalRedeemedRewards: 0,
        remainingUnusedRewards: 0
      }
    );

    const participants = filtered.map((reg) => {
      const nameParts = String(reg.studentName || '').trim().split(/\s+/).filter(Boolean);
      const firstName = reg.firstName || reg.customer?.firstName || nameParts[0] || '';
      const lastName = reg.lastName || reg.customer?.lastName || nameParts.slice(1).join(' ') || '';

      return {
        id: reg.id,
        firstName,
        lastName,
        studentName: reg.studentName || `${firstName} ${lastName}`.trim(),
        phone: reg.phone,
        email: reg.email,
        event: reg.event,
        eventManager: reg.eventManager,
        coupon: reg.coupon,
        customer: reg.customer,
        otpVerified: reg.otpVerified,
        otpVerifiedAt: reg.otpVerifiedAt,
        registrationStatus: reg.status,
        assignmentStatus: reg.assignment ? reg.assignment.status : 'unassigned',
        assignedAt: reg.assignment?.assignedAt || null,
        redeemedAt: reg.assignment?.redeemedAt || null,
        redeemedOrder: reg.assignment?.redeemedOrder || null,
        smsStatus: reg.smsStatus,
        smsError: reg.smsError,
        createdAt: reg.createdAt
      };
    });

    res.json({
      success: true,
      stats,
      participants
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Remove a user from event registration and revoke/remove their assigned promo code (Krish Admin only)
// @route   DELETE /api/krish-admin/events/participants/:id
// @access  Private (Krish Admin)
const deleteEventParticipant = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid participant registration ID.' });
    }

    const registration = await EventRegistration.findById(req.params.id);
    if (!registration) {
      return res.status(404).json({ success: false, error: 'Event registration not found.' });
    }

    const assignmentFilters = [{ eventRegistration: registration._id }];
    if (registration.assignment) {
      assignmentFilters.push({ _id: registration.assignment });
    }

    const deletedAssignments = await CustomerPromoAssignment.deleteMany({
      $or: assignmentFilters
    });

    await registration.deleteOne();

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Removed user from event registration: ${registration.studentName} (${registration.phone}), removed ${deletedAssignments.deletedCount || 0} promo assignment(s)`,
      entityType: 'event_registration',
      entityId: req.params.id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      message: 'User removed from the event registration and assigned promo code revoked.'
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getEvents,
  createEvent,
  updateEvent,
  updateEventStatus,
  deleteEvent,
  getEventParticipants,
  deleteEventParticipant
};
