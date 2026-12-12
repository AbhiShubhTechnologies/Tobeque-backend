const mongoose = require('mongoose');

const EventRegistrationSchema = new mongoose.Schema({
  event: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Event',
    required: false,
    default: null,
    index: true
  },
  eventManager: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'EventManager',
    required: true,
    index: true
  },
  firstName: {
    type: String,
    trim: true,
    default: ''
  },
  lastName: {
    type: String,
    trim: true,
    default: ''
  },
  studentName: {
    type: String,
    required: true,
    trim: true
  },
  phone: {
    type: String,
    required: true,
    trim: true,
    index: true
  },
  email: {
    type: String,
    required: true,
    trim: true,
    lowercase: true
  },
  coupon: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Coupon',
    required: true,
    index: true
  },
  otpHash: {
    type: String,
    required: true
  },
  otpExpiry: {
    type: Date,
    required: true
  },
  otpAttempts: {
    type: Number,
    default: 0
  },
  otpResendCount: {
    type: Number,
    default: 0
  },
  lastOtpSentAt: {
    type: Date,
    default: Date.now
  },
  otpVerified: {
    type: Boolean,
    default: false,
    index: true
  },
  otpVerifiedAt: {
    type: Date,
    default: null
  },
  customer: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
    index: true
  },
  assignment: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'CustomerPromoAssignment',
    default: null
  },
  smsStatus: {
    type: String,
    enum: ['pending', 'sent', 'failed'],
    default: 'pending'
  },
  smsError: {
    type: String,
    default: ''
  },
  smsSentAt: {
    type: Date,
    default: null
  },
  status: {
    type: String,
    enum: ['pending_otp', 'completed', 'cancelled'],
    default: 'pending_otp',
    index: true
  }
}, {
  timestamps: true,
  toJSON: {
    virtuals: true,
    versionKey: false,
    transform: function (doc, ret) {
      ret.id = ret._id ? ret._id.toString() : ret.id;
      delete ret._id;
      delete ret.otpHash;
    }
  },
  toObject: {
    virtuals: true,
    versionKey: false,
    transform: function (doc, ret) {
      ret.id = ret._id ? ret._id.toString() : ret.id;
      delete ret._id;
      delete ret.otpHash;
    }
  }
});

module.exports = mongoose.model('EventRegistration', EventRegistrationSchema);
