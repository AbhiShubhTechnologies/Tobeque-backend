const mongoose = require('mongoose');

const CustomerPromoAssignmentSchema = new mongoose.Schema({
  customer: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  coupon: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Coupon',
    required: true,
    index: true
  },
  event: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Event',
    required: false,
    default: null,
    index: true
  },
  eventRegistration: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'EventRegistration',
    required: true
  },
  status: {
    type: String,
    enum: ['unused', 'reserved', 'redeemed', 'revoked'],
    default: 'unused',
    index: true
  },
  assignedAt: {
    type: Date,
    default: Date.now
  },
  reservedAt: {
    type: Date,
    default: null
  },
  redeemedAt: {
    type: Date,
    default: null
  },
  redeemedOrder: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Order',
    default: null
  }
}, {
  timestamps: true,
  toJSON: {
    virtuals: true,
    versionKey: false,
    transform: function (doc, ret) {
      ret.id = ret._id ? ret._id.toString() : ret.id;
      delete ret._id;
    }
  },
  toObject: {
    virtuals: true,
    versionKey: false,
    transform: function (doc, ret) {
      ret.id = ret._id ? ret._id.toString() : ret.id;
      delete ret._id;
    }
  }
});

// Database-level enforcement: one assignment per customer per shared promo code across events
CustomerPromoAssignmentSchema.index({ customer: 1, coupon: 1 }, { unique: true });

module.exports = mongoose.model('CustomerPromoAssignment', CustomerPromoAssignmentSchema);
