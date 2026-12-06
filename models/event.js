const mongoose = require('mongoose');

const PromoAssignmentLimitSchema = new mongoose.Schema({
  couponId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Coupon',
    required: true
  },
  limit: {
    type: Number,
    required: true,
    min: 1
  }
}, { _id: false });

const EventSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  description: {
    type: String,
    default: '',
    trim: true
  },
  eventDate: {
    type: Date,
    required: true
  },
  status: {
    type: String,
    enum: ['draft', 'active', 'paused', 'completed'],
    default: 'draft'
  },
  promoCodes: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Coupon'
  }],
  allowAllManagers: {
    type: Boolean,
    default: true
  },
  assignedManagers: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'EventManager'
  }],
  registrationLimit: {
    type: Number,
    default: null,
    min: 1
  },
  promoAssignmentLimits: {
    type: [PromoAssignmentLimitSchema],
    default: []
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
    default: null
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Admin',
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

module.exports = mongoose.model('Event', EventSchema);
