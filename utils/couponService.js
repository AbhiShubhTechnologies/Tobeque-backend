const { Coupon, CustomerPromoAssignment } = require('../models');

/**
 * Compute discount amount from a Coupon document and subtotal,
 * respecting maxDiscountAmount and capping at subtotal.
 */
function calculateCouponDiscount(coupon, subtotal) {
  const numericSubtotal = Math.max(0, parseFloat(subtotal) || 0);
  let discount = 0;

  if (coupon.type === 'percentage') {
    discount = (numericSubtotal * parseFloat(coupon.discountValue)) / 100;
    if (coupon.maxDiscountAmount !== null && coupon.maxDiscountAmount !== undefined) {
      const cap = parseFloat(coupon.maxDiscountAmount);
      if (Number.isFinite(cap) && cap >= 0 && discount > cap) {
        discount = cap;
      }
    }
  } else {
    discount = parseFloat(coupon.discountValue) || 0;
  }

  if (discount > numericSubtotal) {
    discount = numericSubtotal;
  }

  return Number(discount.toFixed(2));
}

function createCouponError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

/**
 * Validate a promo code for a customer (both regular and event-restricted coupons).
 * Does NOT mutate database state.
 */
async function validateCouponForCustomer({ code, subtotal, customer }) {
  if (!code || !String(code).trim()) {
    throw createCouponError(400, 'Coupon code is required');
  }

  const codeUpper = String(code).toUpperCase().trim();
  const coupon = await Coupon.findOne({ code: codeUpper });

  if (!coupon) {
    throw createCouponError(404, 'Invalid coupon code');
  }

  if (!coupon.status) {
    throw createCouponError(400, 'This coupon is no longer active');
  }

  const now = new Date();
  if (coupon.startDate && new Date(coupon.startDate) > now) {
    throw createCouponError(400, 'This coupon is not active yet');
  }

  if (coupon.expiryDate) {
    const effectiveExpiry = new Date(coupon.expiryDate);
    if (
      effectiveExpiry.getUTCHours() === 0 &&
      effectiveExpiry.getUTCMinutes() === 0 &&
      effectiveExpiry.getUTCSeconds() === 0 &&
      effectiveExpiry.getUTCMilliseconds() === 0
    ) {
      effectiveExpiry.setUTCHours(23, 59, 59, 999);
    }
    if (effectiveExpiry < now) {
      throw createCouponError(400, 'This coupon has expired');
    }
  }

  if (coupon.usedCount >= coupon.usageLimit) {
    throw createCouponError(400, 'This coupon has reached its usage limit');
  }

  if (subtotal !== undefined && subtotal !== null && parseFloat(subtotal) < parseFloat(coupon.minOrderAmount || 0)) {
    throw createCouponError(400, `Minimum order amount of ₹${coupon.minOrderAmount} required`);
  }

  let assignment = null;

  // Event-restricted promotional code checks
  if (coupon.show_on_event_form) {
    if (!customer || !customer._id) {
      throw createCouponError(
        401,
        'Please log in with your verified mobile number to use this event promotional code.'
      );
    }

    if (customer.status === 'blocked') {
      throw createCouponError(403, 'Your account has been blocked.');
    }

    if (!customer.phone || customer.phoneVerified === false) {
      throw createCouponError(
        403,
        'A verified mobile number is required to redeem this event promotional code.'
      );
    }

    // Find an unused assignment first so a user with multiple assignments of the same coupon can redeem each one
    assignment = await CustomerPromoAssignment.findOne({
      customer: customer._id,
      coupon: coupon._id,
      status: 'unused'
    }).sort({ assignedAt: 1, createdAt: 1 });

    if (!assignment) {
      const fallbackAssignment = await CustomerPromoAssignment.findOne({
        customer: customer._id,
        coupon: coupon._id
      }).sort({ assignedAt: -1, createdAt: -1 });

      if (!fallbackAssignment) {
        throw createCouponError(
          403,
          'This promotional code is exclusive to registered event participants and is not assigned to your account.'
        );
      }

      if (fallbackAssignment.status === 'redeemed') {
        throw createCouponError(
          400,
          'You have already redeemed all available assignments for this event promotional code.'
        );
      }

      if (fallbackAssignment.status === 'reserved') {
        throw createCouponError(
          409,
          'This promotional code is currently being processed for another checkout attempt.'
        );
      }

      throw createCouponError(403, 'This promotional code assignment is not active.');
    }
  }

  const discountAmount = calculateCouponDiscount(coupon, subtotal || 0);

  return {
    coupon,
    assignment,
    discountAmount
  };
}

/**
 * Concurrency-safe atomic claim for coupon redemption at verified order placement.
 * Uses conditional findOneAndUpdate so simultaneous checkout requests cannot double-redeem.
 * Returns { coupon, assignment, discountAmount, rollback() }.
 */
async function claimCouponForRedemption({ code, subtotal, customer }) {
  const { coupon, assignment, discountAmount } = await validateCouponForCustomer({
    code,
    subtotal,
    customer
  });

  let claimedAssignment = null;

  if (coupon.show_on_event_form) {
    claimedAssignment = await CustomerPromoAssignment.findOneAndUpdate(
      {
        _id: assignment._id,
        customer: customer._id,
        coupon: coupon._id,
        status: 'unused'
      },
      {
        $set: {
          status: 'redeemed',
          redeemedAt: new Date()
        }
      },
      { returnDocument: 'after' }
    );

    if (!claimedAssignment) {
      throw createCouponError(
        409,
        'This promotional code has already been redeemed or is being processed.'
      );
    }
  }

  // Atomically increment global campaign usage counter while respecting usageLimit
  const updatedCoupon = await Coupon.findOneAndUpdate(
    {
      _id: coupon._id,
      status: true,
      $expr: { $lt: ['$usedCount', '$usageLimit'] }
    },
    { $inc: { usedCount: 1 } },
    { returnDocument: 'after' }
  );

  if (!updatedCoupon) {
    // Roll back assignment claim if global campaign usage limit was reached concurrently
    if (claimedAssignment) {
      await CustomerPromoAssignment.updateOne(
        { _id: claimedAssignment._id, status: 'redeemed' },
        { $set: { status: 'unused', redeemedAt: null, redeemedOrder: null } }
      );
    }
    throw createCouponError(400, 'This coupon has reached its usage limit');
  }

  const rollback = async () => {
    await Coupon.updateOne(
      { _id: coupon._id, usedCount: { $gt: 0 } },
      { $inc: { usedCount: -1 } }
    ).catch(() => {});

    if (claimedAssignment) {
      await CustomerPromoAssignment.updateOne(
        { _id: claimedAssignment._id },
        { $set: { status: 'unused', redeemedAt: null, redeemedOrder: null } }
      ).catch(() => {});
    }
  };

  const attachOrder = async (orderId) => {
    if (claimedAssignment && orderId) {
      await CustomerPromoAssignment.updateOne(
        { _id: claimedAssignment._id },
        { $set: { redeemedOrder: orderId } }
      );
    }
  };

  return {
    coupon: updatedCoupon,
    assignment: claimedAssignment,
    discountAmount,
    rollback,
    attachOrder
  };
}

module.exports = {
  calculateCouponDiscount,
  validateCouponForCustomer,
  claimCouponForRedemption
};
