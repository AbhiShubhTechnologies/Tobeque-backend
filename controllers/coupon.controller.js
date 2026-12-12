const { Coupon, AdminLog } = require('../models');

// @desc    Get All Coupons
// @route   GET /api/coupons
// @access  Private
const getCoupons = async (req, res, next) => {
  try {
    const coupons = await Coupon.find().sort({ createdAt: -1 });
    res.json({
      success: true,
      coupons
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get Event-Eligible Coupons (active, not expired, usage left, show_on_event_form = true)
// @route   GET /api/coupons/event-eligible
// @access  Private (Admin)
const getEventEligibleCoupons = async (req, res, next) => {
  try {
    const startOfToday = new Date(); startOfToday.setUTCHours(0, 0, 0, 0);
    const coupons = await Coupon.find({
      status: true,
      show_on_event_form: true,
      expiryDate: { $gte: startOfToday },
      $expr: { $lt: ['$usedCount', '$usageLimit'] }
    }).sort({ createdAt: -1 });

    res.json({
      success: true,
      coupons
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create Coupon
// @route   POST /api/coupons
// @access  Private
const createCoupon = async (req, res, next) => {
  try {
    const {
      code,
      type,
      discountValue,
      minOrderAmount,
      maxDiscountAmount,
      usageLimit,
      startDate,
      expiryDate,
      status,
      freeShipping,
      show_on_event_form
    } = req.body;

    const codeUpper = code.toString().toUpperCase().trim();

    const couponExists = await Coupon.findOne({ code: codeUpper });
    if (couponExists) {
      return res.status(400).json({ success: false, error: `Coupon code '${codeUpper}' already exists` });
    }

    const parsedMaxDiscount =
      maxDiscountAmount !== undefined && maxDiscountAmount !== '' && maxDiscountAmount !== null
        ? parseFloat(maxDiscountAmount)
        : null;

    const coupon = await Coupon.create({
      code: codeUpper,
      type,
      discountValue: parseFloat(discountValue),
      minOrderAmount: minOrderAmount ? parseFloat(minOrderAmount) : 0.00,
      maxDiscountAmount: Number.isFinite(parsedMaxDiscount) ? parsedMaxDiscount : null,
      usageLimit: usageLimit ? parseInt(usageLimit) : 100,
      startDate,
      expiryDate,
      status: status !== undefined ? status : true,
      freeShipping: freeShipping !== undefined ? freeShipping : false,
      show_on_event_form: Boolean(show_on_event_form)
    });

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Created coupon code: ${coupon.code}`,
      entityType: 'coupon',
      entityId: coupon.id,
      ipAddress: req.ip
    });

    res.status(201).json({
      success: true,
      coupon
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update Coupon
// @route   PUT /api/coupons/:id
// @access  Private
const updateCoupon = async (req, res, next) => {
  try {
    const coupon = await Coupon.findById(req.params.id);

    if (!coupon) {
      return res.status(404).json({ success: false, error: 'Coupon not found' });
    }

    const {
      code,
      type,
      discountValue,
      minOrderAmount,
      maxDiscountAmount,
      usageLimit,
      startDate,
      expiryDate,
      status,
      freeShipping,
      show_on_event_form
    } = req.body;

    if (code) {
      const codeUpper = code.toString().toUpperCase().trim();
      if (codeUpper !== coupon.code) {
        const couponExists = await Coupon.findOne({ code: codeUpper });
        if (couponExists) {
          return res.status(400).json({ success: false, error: `Coupon code '${codeUpper}' already exists` });
        }
        coupon.code = codeUpper;
      }
    }

    coupon.type = type || coupon.type;
    coupon.discountValue = discountValue !== undefined ? parseFloat(discountValue) : coupon.discountValue;
    coupon.minOrderAmount = minOrderAmount !== undefined ? parseFloat(minOrderAmount) : coupon.minOrderAmount;
    if (maxDiscountAmount !== undefined) {
      const parsedMax = maxDiscountAmount !== '' && maxDiscountAmount !== null ? parseFloat(maxDiscountAmount) : null;
      coupon.maxDiscountAmount = Number.isFinite(parsedMax) ? parsedMax : null;
    }
    coupon.usageLimit = usageLimit !== undefined ? parseInt(usageLimit) : coupon.usageLimit;
    coupon.startDate = startDate || coupon.startDate;
    coupon.expiryDate = expiryDate || coupon.expiryDate;
    coupon.status = status !== undefined ? status : coupon.status;
    coupon.freeShipping = freeShipping !== undefined ? freeShipping : coupon.freeShipping;
    if (show_on_event_form !== undefined) {
      coupon.show_on_event_form = Boolean(show_on_event_form);
    }

    await coupon.save();

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Updated coupon: ${coupon.code}`,
      entityType: 'coupon',
      entityId: coupon.id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      coupon
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete Coupon
// @route   DELETE /api/coupons/:id
// @access  Private
const deleteCoupon = async (req, res, next) => {
  try {
    const coupon = await Coupon.findById(req.params.id);

    if (!coupon) {
      return res.status(404).json({ success: false, error: 'Coupon not found' });
    }

    const couponCode = coupon.code;
    const couponId = coupon.id;

    await coupon.deleteOne();

    await AdminLog.create({
      adminId: req.admin?.id || null,
      actorType: req.admin ? 'admin' : 'krish_admin',
      action: `Deleted coupon: ${couponCode}`,
      entityType: 'coupon',
      entityId: couponId,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      message: 'Coupon code deleted successfully'
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getCoupons,
  getEventEligibleCoupons,
  createCoupon,
  updateCoupon,
  deleteCoupon
};
