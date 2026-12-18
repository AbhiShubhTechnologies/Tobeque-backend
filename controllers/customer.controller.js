const { User, Order, AdminLog, CustomerPromoAssignment, EventRegistration } = require('../models');
const { getPhoneSearchQuery } = require('../utils/phoneUtils');

// @desc    Get List of Customers
// @route   GET /api/customers
// @access  Private
const getCustomers = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      search = '',
      status,
      sortBy = 'createdAt',
      sortDir = 'DESC'
    } = req.query;

    const offset = (page - 1) * limit;

    const where = {};

    if (status) {
      where.status = status;
    }

    if (search && String(search).trim()) {
      const trimmed = String(search).trim();
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escaped, 'i');
      const nameParts = trimmed.split(/\s+/).filter(Boolean);
      const orClauses = [
        { firstName: searchRegex },
        { lastName: searchRegex },
        { email: searchRegex },
        { phone: searchRegex }
      ];
      if (nameParts.length >= 2) {
        const firstPart = new RegExp(nameParts[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        const lastPart = new RegExp(nameParts.slice(1).join(' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        orClauses.push({ $and: [{ firstName: firstPart }, { lastName: lastPart }] });
      }
      where.$or = orClauses;
    }

    const count = await User.countDocuments(where);
    const rows = await User.find(where)
      .select('-password -otpCode -otpExpiry')
      .limit(parseInt(limit))
      .skip(parseInt(offset))
      .sort({ [sortBy]: sortDir.toUpperCase() === 'DESC' ? -1 : 1 });

    const customerIds = rows.map((r) => r._id);
    const assignments = customerIds.length > 0
      ? await CustomerPromoAssignment.find({ customer: { $in: customerIds } })
          .populate('coupon', 'code type discountValue')
          .sort({ assignedAt: -1 })
      : [];

    const assignmentsByCustomer = new Map();
    for (const a of assignments) {
      const key = String(a.customer);
      if (!assignmentsByCustomer.has(key)) assignmentsByCustomer.set(key, []);
      assignmentsByCustomer.get(key).push({
        id: a.id,
        status: a.status,
        assignedAt: a.assignedAt,
        coupon: a.coupon
      });
    }

    const enrichedRows = rows.map((r) => {
      const obj = r.toJSON();
      return {
        ...obj,
        promoAssignments: assignmentsByCustomer.get(String(obj.id)) || []
      };
    });

    res.json({
      success: true,
      data: {
        customers: enrichedRows,
        pagination: {
          total: count,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(count / limit)
        }
      }
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get Customer Detail & History
// @route   GET /api/customers/:id
// @access  Private
const getCustomerById = async (req, res, next) => {
  try {
    const customer = await User.findById(req.params.id).select('-password');

    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }

    // Fetch complete ordering history and event-assigned promo codes
    const [orders, promoAssignments] = await Promise.all([
      Order.find({ user: customer.id }).sort({ createdAt: -1 }),
      CustomerPromoAssignment.find({ customer: customer._id })
        .populate('coupon', 'code type discountValue minOrderAmount maxDiscountAmount expiryDate status')
        .populate('event', 'name eventDate status')
        .populate('redeemedOrder', 'orderNumber totalAmount discountAmount createdAt orderStatus')
        .populate('eventRegistration', 'firstName lastName studentName phone email otpVerified smsStatus createdAt')
        .sort({ assignedAt: -1, createdAt: -1 })
    ]);

    res.json({
      success: true,
      customer,
      orders,
      promoAssignments
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Toggle block/unblock user
// @route   PUT /api/customers/:id/status
// @access  Private
const toggleCustomerStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body; // status should be 'active' or 'blocked'

    const customer = await User.findById(id);

    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }

    if (status && ['active', 'blocked'].includes(status)) {
      customer.status = status;
    } else {
      customer.status = customer.status === 'active' ? 'blocked' : 'active';
    }

    await customer.save();

    await AdminLog.create({
      adminId: req.admin.id,
      action: `Toggled customer ${customer.email} account state to ${customer.status}`,
      entityType: 'customer',
      entityId: customer.id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      message: `Customer account has been ${customer.status === 'active' ? 'unblocked' : 'blocked'} successfully`,
      customer
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete Customer
// @route   DELETE /api/customers/:id
// @access  Private
const deleteCustomer = async (req, res, next) => {
  try {
    const { id } = req.params;

    const customer = await User.findById(id);

    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }

    // Remove all assigned event promo codes and event registration records for this customer
    const regFilter = customer.phone
      ? { $or: [{ customer: customer._id }, getPhoneSearchQuery(customer.phone)] }
      : { customer: customer._id };

    const [promoDeleteRes, regDeleteRes] = await Promise.all([
      CustomerPromoAssignment.deleteMany({ customer: customer._id }),
      EventRegistration.deleteMany(regFilter)
    ]);

    await User.findByIdAndDelete(id);

    await AdminLog.create({
      adminId: req.admin.id,
      action: `Deleted customer ${customer.email || customer.phone || id} (removed ${regDeleteRes.deletedCount || 0} event registration(s) and ${promoDeleteRes.deletedCount || 0} promo assignment(s))`,
      entityType: 'customer',
      entityId: id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      message: 'Customer, event registrations, and assigned promo codes deleted successfully'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete an assigned event promo code from a customer
// @route   DELETE /api/customers/:id/promos/:assignmentId
// @access  Private
const deleteCustomerPromoAssignment = async (req, res, next) => {
  try {
    const { id, assignmentId } = req.params;

    const customer = await User.findById(id);
    if (!customer) {
      return res.status(404).json({ success: false, error: 'Customer not found' });
    }

    const assignment = await CustomerPromoAssignment.findOne({
      _id: assignmentId,
      customer: customer._id
    }).populate('coupon', 'code');

    if (!assignment) {
      return res.status(404).json({ success: false, error: 'Assigned coupon not found for this customer' });
    }

    const couponCode = assignment.coupon?.code || 'PROMO';
    const linkedRegId = assignment.eventRegistration;

    await assignment.deleteOne();
    if (linkedRegId) {
      await EventRegistration.deleteOne({ _id: linkedRegId });
    }

    await AdminLog.create({
      adminId: req.admin.id,
      action: `Deleted assigned promo code ${couponCode} from customer ${customer.email || customer.phone || id}`,
      entityType: 'customer',
      entityId: customer.id,
      ipAddress: req.ip
    });

    res.json({
      success: true,
      message: `Promo code ${couponCode} deleted from customer successfully`
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getCustomers,
  getCustomerById,
  toggleCustomerStatus,
  deleteCustomer,
  deleteCustomerPromoAssignment
};
