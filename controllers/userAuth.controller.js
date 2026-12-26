const jwt = require('jsonwebtoken');
const { User, Order, OrderItem, Product, Coupon, CustomerPromoAssignment } = require('../models');
const { sendOrderConfirmationEmail } = require('../utils/emailService');
const { sendOtpViaSMS, getLastSmsError } = require('../utils/smsService');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const { notifyAdminNewOrder } = require('../utils/adminNotificationService');
const { sendPurchaseEvent } = require('../utils/metaCapi');
const { validateCouponForCustomer, claimCouponForRedemption } = require('../utils/couponService');

const {
  DEMO_OTP,
  DEMO_USER_DEFAULTS,
  isDemoPhoneNumber,
  normalizePhone,
  getPhoneSearchQuery,
} = require('../utils/phoneUtils');

// Development fallback OTP if Fast2SMS key is missing
const DEV_OTP = '123456';
const OTP_EXPIRY_MINUTES = 30;

async function ensureDemoUser(phone, { touchLastActive = false } = {}) {
  const normalizedPhone = normalizePhone(phone);
  const searchQuery = getPhoneSearchQuery(phone);
  const oneYearFromNow = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

  let user = await User.findOne(searchQuery);

  if (!user) {
    user = await User.create({
      phone: normalizedPhone,
      firstName: DEMO_USER_DEFAULTS.firstName,
      lastName: DEMO_USER_DEFAULTS.lastName,
      email: DEMO_USER_DEFAULTS.email,
      password: DEMO_OTP,
      phoneVerified: true,
      status: DEMO_USER_DEFAULTS.status,
      otpCode: DEMO_OTP,
      otpExpiry: oneYearFromNow,
      lastActiveAt: new Date(),
    });
    return user;
  }

  if (!user.firstName) user.firstName = DEMO_USER_DEFAULTS.firstName;
  if (!user.lastName) user.lastName = DEMO_USER_DEFAULTS.lastName;
  if (!user.email) user.email = DEMO_USER_DEFAULTS.email;
  if (user.status === 'blocked') user.status = 'active';
  user.phoneVerified = true;
  user.otpCode = DEMO_OTP;
  user.otpExpiry = oneYearFromNow;
  if (touchLastActive) {
    user.lastActiveAt = new Date();
  }
  await user.save();
  return user;
}

const serializeUserAuthPayload = (user, overrides = {}) => ({
  id: user.id,
  phone: overrides.phone !== undefined ? overrides.phone : user.phone,
  firstName: overrides.firstName !== undefined ? overrides.firstName : user.firstName,
  lastName: overrides.lastName !== undefined ? overrides.lastName : user.lastName,
  email: overrides.email !== undefined ? overrides.email : user.email,
  status: overrides.status !== undefined ? overrides.status : user.status,
  address: user.address || '',
  city: user.city || '',
  state: user.state || '',
  zipCode: user.zipCode || '',
  gender: user.gender || '',
  shippingAddress: user.shippingAddress || '',
  shippingCity: user.shippingCity || '',
  shippingState: user.shippingState || '',
  shippingZipCode: user.shippingZipCode || '',
  profilePhoto: user.profilePhoto || '',
});

const generateUserToken = (id, client = 'app') => {
  const isWeb = client === 'web';
  return jwt.sign(
    { id, type: 'user', client: isWeb ? 'web' : 'app' },
    process.env.JWT_SECRET || 'supersecretjwtsecretkeyshouldbecomplex39284',
    { expiresIn: isWeb ? '24h' : (process.env.USER_JWT_EXPIRE || '365d') }
  );
};

// @desc    Send OTP to mobile number
// @route   POST /api/user-auth/send-otp
// @access  Public
const sendOtp = async (req, res, next) => {
  try {
    const { phone } = req.body;

    if (!phone) {
      return res.status(400).json({ success: false, error: 'Phone number is required' });
    }

    const normalizedPhone = normalizePhone(phone);
    const searchQuery = getPhoneSearchQuery(phone);

    // Apple App Store Review demo account bypass (recreates demo user if previously deleted)
    if (isDemoPhoneNumber(phone)) {
      await ensureDemoUser(phone);

      // Skip SMS gateway and return success
      return res.json({
        success: true,
        message: `OTP sent to ${normalizedPhone}`
      });
    }

    // Generate random 6-digit OTP or fallback to DEV_OTP if no Fast2SMS key
    const generatedOtp = process.env.FAST2SMS_API_KEY
      ? Math.floor(100000 + Math.random() * 900000).toString()
      : DEV_OTP;

    // Find or create user by phone
    let user = await User.findOne(searchQuery);

    if (!user) {
      user = await User.create({
        phone: normalizedPhone,
        firstName: '',
        lastName: '',
        password: generatedOtp,
        status: 'active'
      });
    } else if (user.phone !== normalizedPhone) {
      // Normalize stored phone number format
      user.phone = normalizedPhone;
    }

    if (user.status === 'blocked') {
      return res.status(403).json({ success: false, error: 'This account has been blocked. Please contact support.' });
    }

    // Set OTP and expiry
    const expiry = new Date(Date.now() + OTP_EXPIRY_MINUTES * 60 * 1000);
    user.otpCode = generatedOtp;
    user.otpExpiry = expiry;
    await user.save();

    // Send SMS via Fast2SMS
    const smsSent = await sendOtpViaSMS(normalizedPhone, generatedOtp);
    if (!smsSent) {
      const providerErr = getLastSmsError();
      if (providerErr) {
        console.error(`[Auth] OTP SMS failed for ${normalizedPhone}: ${providerErr}`);
      }
      return res.status(502).json({
        success: false,
        error: 'We are temporarily unable to send the OTP right now. Please try again in a few minutes.'
      });
    }

    res.json({
      success: true,
      message: `OTP sent to ${normalizedPhone}`
    });
  } catch (error) {
    next(error);
  }
};


// @desc    Verify OTP and log in user
// @route   POST /api/user-auth/verify-otp
// @access  Public
const verifyOtp = async (req, res, next) => {
  try {
    const { phone, otp } = req.body;

    if (!phone || !otp) {
      return res.status(400).json({ success: false, error: 'Phone number and OTP are required' });
    }

    const searchQuery = getPhoneSearchQuery(phone);
    const normalizedPhone = normalizePhone(phone);
    const clientHeader = (req.headers['x-client-platform'] || '').toLowerCase();
    const platformBody = (req.body.platform || req.body.client || '').toLowerCase();
    const client = (clientHeader === 'web' || platformBody === 'web') ? 'web' : 'app';

    // Apple App Store Review demo account bypass (automatically recreates demo user if deleted)
    if (isDemoPhoneNumber(phone)) {
      if (String(otp).trim() !== DEMO_OTP) {
        return res.status(401).json({ success: false, error: 'Invalid OTP. Please try again.' });
      }

      const user = await ensureDemoUser(phone, { touchLastActive: true });
      const token = generateUserToken(user.id, client);

      return res.json({
        success: true,
        token,
        user: serializeUserAuthPayload(user, {
          firstName: user.firstName || DEMO_USER_DEFAULTS.firstName,
          lastName: user.lastName || DEMO_USER_DEFAULTS.lastName,
          phone: String(phone).trim().startsWith('+91') ? (user.phone || normalizedPhone) : '9999999999',
          email: user.email || DEMO_USER_DEFAULTS.email,
          status: user.status || 'active',
        }),
      });
    }

    const user = await User.findOne(searchQuery);

    if (!user) {
      return res.status(404).json({ success: false, error: 'No account found for this phone number. Please request an OTP first.' });
    }

    if (user.status === 'blocked') {
      return res.status(403).json({ success: false, error: 'This account has been blocked.' });
    }

    // Validate OTP
    if (!user.otpCode || user.otpCode !== String(otp)) {
      return res.status(401).json({ success: false, error: 'Invalid OTP. Please try again.' });
    }

    // Check expiry
    if (!user.otpExpiry || new Date() > new Date(user.otpExpiry)) {
      return res.status(401).json({ success: false, error: 'OTP has expired. Please request a new one.' });
    }

    // Clear OTP after successful use & record activity
    user.otpCode = null;
    user.otpExpiry = null;
    user.phoneVerified = true;
    user.isGuest = false;
    user.lastActiveAt = new Date();
    await user.save();

    const token = generateUserToken(user.id, client);

    res.json({
      success: true,
      token,
      user: serializeUserAuthPayload(user),
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Validate a coupon code
// @route   POST /api/user-auth/validate-coupon
// @access  Public (customer auth enforced when coupon is event-restricted)
const validateCoupon = async (req, res, next) => {
  try {
    const { code, cartTotal } = req.body;
    const { coupon } = await validateCouponForCustomer({
      code,
      subtotal: cartTotal,
      customer: req.user || null
    });

    res.json({
      success: true,
      coupon: {
        code: coupon.code,
        type: coupon.type,
        discountValue: coupon.discountValue,
        minOrderAmount: coupon.minOrderAmount,
        maxDiscountAmount: coupon.maxDiscountAmount ?? null,
        freeShipping: coupon.freeShipping,
        show_on_event_form: Boolean(coupon.show_on_event_form)
      }
    });
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json({ success: false, error: error.message });
    }
    next(error);
  }
};

// @desc    Get logged-in user's profile
// @route   GET /api/user-auth/profile
// @access  Private (user)
const getUserProfile = async (req, res, next) => {
  try {
    const user = await User.findById(req.user.id).select('-password -otpCode -otpExpiry');

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    res.json({ success: true, user });
  } catch (error) {
    next(error);
  }
};

// @desc    Get logged-in user's order history (by user ID + phone number match in shipping address)
// @route   GET /api/user-auth/orders
// @access  Private (user)
const getUserOrders = async (req, res, next) => {
  try {
    // 1. Orders directly linked to this user account
    const userOrders = await Order.find({ user: req.user.id })
      .sort('-createdAt')
      .populate({
        path: 'items',
        populate: { path: 'product', select: 'name thumbnail images' }
      });

    // 2. Orders placed via the website with same phone number (stored in shippingAddress JSON)
    const user = await require('../models').User.findById(req.user.id).select('phone');
    let phoneOrders = [];
    if (user && user.phone) {
      const cleanPhone = String(user.phone).replace(/[^0-9]/g, '');
      // Match phone in shippingAddress JSON string (covers "phone":"...10digits..." patterns)
      if (cleanPhone.length >= 10) {
        const last10 = cleanPhone.slice(-10);
        phoneOrders = await Order.find({
          user: { $ne: req.user.id }, // not already in userOrders
          shippingAddress: { $regex: last10, $options: 'i' }
        })
          .sort('-createdAt')
          .populate({
            path: 'items',
            populate: { path: 'product', select: 'name thumbnail images' }
          });
      }
    }

    // 3. Merge and deduplicate by order _id, sort by createdAt desc
    const seen = new Set(userOrders.map(o => o._id.toString()));
    const combined = [...userOrders];
    for (const o of phoneOrders) {
      if (!seen.has(o._id.toString())) {
        combined.push(o);
        seen.add(o._id.toString());
      }
    }
    combined.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    res.json({ success: true, orders: combined });
  } catch (error) {
    next(error);
  }
};


// @desc    Update user profile details (name, email, address, sizes)
// @route   PUT /api/user-auth/profile
// @access  Private (user)
const updateUserProfile = async (req, res, next) => {
  try {
    const user = await User.findById(req.user.id);

    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    if (req.body.firstName !== undefined) user.firstName = req.body.firstName;
    if (req.body.lastName !== undefined) user.lastName = req.body.lastName;
    if (req.body.email !== undefined) {
      const trimmedEmail = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      user.email = trimmedEmail || undefined;
    }
    if (req.body.address !== undefined) user.address = req.body.address;
    if (req.body.city !== undefined) user.city = req.body.city;
    if (req.body.state !== undefined) user.state = req.body.state;
    if (req.body.zipCode !== undefined) user.zipCode = req.body.zipCode;
    if (req.body.gender !== undefined) user.gender = req.body.gender;
    
    if (req.body.shippingAddress !== undefined) user.shippingAddress = req.body.shippingAddress;
    if (req.body.shippingCity !== undefined) user.shippingCity = req.body.shippingCity;
    if (req.body.shippingState !== undefined) user.shippingState = req.body.shippingState;
    if (req.body.shippingZipCode !== undefined) user.shippingZipCode = req.body.shippingZipCode;

    await user.save();

    res.json({
      success: true,
      user: {
        id: user.id,
        phone: user.phone,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        status: user.status,
        address: user.address,
        city: user.city,
        state: user.state,
        zipCode: user.zipCode,
        gender: user.gender,
        shippingAddress: user.shippingAddress,
        shippingCity: user.shippingCity,
        shippingState: user.shippingState,
        shippingZipCode: user.shippingZipCode,
        profilePhoto: user.profilePhoto
      }
    });
  } catch (error) {
    next(error);
  }
};

// Persist first order address onto the customer profile if they have none saved yet
const saveDefaultAddressIfEmpty = async (userId, finalBillingAddress, finalAddress) => {
  if (!userId || !finalBillingAddress?.street || finalBillingAddress.street === 'N/A') return;
  const userDoc = await User.findById(userId);
  if (!userDoc) return;

  const hasExisting = Boolean(
    userDoc.address?.trim() ||
    userDoc.city?.trim() ||
    userDoc.state?.trim() ||
    userDoc.zipCode?.trim()
  );
  if (hasExisting) return;

  userDoc.address = finalBillingAddress.street || '';
  userDoc.city = finalBillingAddress.city || '';
  userDoc.state = finalBillingAddress.state || '';
  userDoc.zipCode = finalBillingAddress.zip || '';

  const hasSeparateShipping =
    finalAddress &&
    (finalAddress.street !== finalBillingAddress.street ||
      finalAddress.zip !== finalBillingAddress.zip ||
      finalAddress.city !== finalBillingAddress.city ||
      finalAddress.state !== finalBillingAddress.state);
  if (hasSeparateShipping) {
    userDoc.shippingAddress = finalAddress.street || '';
    userDoc.shippingCity = finalAddress.city || '';
    userDoc.shippingState = finalAddress.state || '';
    userDoc.shippingZipCode = finalAddress.zip || '';
  }

  await userDoc.save();
};

// Resolve authenticated customer or guest contact details for order placement without creating User accounts for guests
const resolveOrderActor = (req) => {
  const {
    shippingAddress,
    billingAddress,
    customerName,
    customerPhone,
    customerEmail
  } = req.body || {};

  const shipObj = typeof shippingAddress === 'object' && shippingAddress ? shippingAddress : {};
  const billObj = typeof billingAddress === 'object' && billingAddress ? billingAddress : {};

  if (req.user) {
    return {
      isGuest: false,
      userId: req.user.id,
      customer: req.user,
      guestName: '',
      guestEmail: '',
      guestPhone: '',
      resolvedName: customerName || billObj.name || shipObj.name || `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || '',
      resolvedPhone: customerPhone || billObj.phone || shipObj.phone || req.user.phone || '',
      resolvedEmail: customerEmail || billObj.email || shipObj.email || req.user.email || '',
      notifyUser: req.user,
    };
  }

  const resolvedName = String(customerName || billObj.name || shipObj.name || 'Guest Customer').trim();
  const rawPhone = String(customerPhone || billObj.phone || shipObj.phone || '').trim();
  const resolvedPhone = normalizePhone(rawPhone) || rawPhone;
  const resolvedEmail = String(customerEmail || billObj.email || shipObj.email || '').trim().toLowerCase();
  const nameParts = resolvedName.split(/\s+/);

  return {
    isGuest: true,
    userId: null,
    customer: null,
    guestName: resolvedName,
    guestEmail: resolvedEmail,
    guestPhone: resolvedPhone,
    resolvedName,
    resolvedPhone,
    resolvedEmail,
    notifyUser: {
      firstName: nameParts[0] || 'Guest',
      lastName: nameParts.slice(1).join(' ') || '',
      email: resolvedEmail,
      phone: resolvedPhone,
      isGuest: true,
    },
  };
};

// Use existing account when logged in, or find/create a Guest customer entry when checking out without login
const resolveOrderCustomerId = async (actor, finalBillingAddress, finalAddress) => {
  if (!actor.isGuest && actor.userId) {
    await saveDefaultAddressIfEmpty(actor.userId, finalBillingAddress, finalAddress).catch((err) => {
      console.error('[Profile] Failed to auto-save order address:', err.message);
    });
    return actor.userId;
  }

  const searchQuery = getPhoneSearchQuery(actor.resolvedPhone);
  let customerDoc = await User.findOne(searchQuery).sort({ isGuest: 1, createdAt: 1 });

  const nameParts = String(actor.resolvedName || 'Guest Customer').trim().split(/\s+/).filter(Boolean);
  const firstName = nameParts[0] || 'Guest';
  const lastName = nameParts.slice(1).join(' ');

  if (!customerDoc) {
    customerDoc = await User.create({
      firstName,
      lastName,
      phone: actor.resolvedPhone,
      ...(actor.resolvedEmail ? { email: actor.resolvedEmail } : {}),
      phoneVerified: false,
      isGuest: true,
      password: crypto.randomBytes(16).toString('hex'),
      status: 'active'
    });
    await saveDefaultAddressIfEmpty(customerDoc.id, finalBillingAddress, finalAddress).catch((err) => {
      console.error('[Profile] Failed to save guest order address:', err.message);
    });
    return customerDoc._id;
  }

  if (customerDoc.isGuest) {
    let dirty = false;
    if (!customerDoc.firstName && firstName) {
      customerDoc.firstName = firstName;
      dirty = true;
    }
    if (!customerDoc.lastName && lastName) {
      customerDoc.lastName = lastName;
      dirty = true;
    }
    if (!customerDoc.email && actor.resolvedEmail) {
      customerDoc.email = actor.resolvedEmail;
      dirty = true;
    }
    if (dirty) {
      await customerDoc.save();
    }
    await saveDefaultAddressIfEmpty(customerDoc.id, finalBillingAddress, finalAddress).catch((err) => {
      console.error('[Profile] Failed to update guest order address:', err.message);
    });
  }

  return customerDoc._id;
};

// @desc    Place a new order (supports authenticated users and guest checkout)
// @route   POST /api/user-auth/orders
// @access  Public (optional user auth)
const createOrder = async (req, res, next) => {
  try {
    const { shippingAddress, billingAddress, items, couponCode, paymentMethod, notes, companyName, companyGst, shippingCost: clientShippingCost, metaEventId, fbp, fbc } = req.body;

    if (!items || items.length === 0) {
      return res.status(400).json({ success: false, error: 'No items in order' });
    }

    const actor = resolveOrderActor(req);
    if (actor.isGuest && (!actor.resolvedPhone || !actor.resolvedEmail)) {
      return res.status(400).json({ success: false, error: 'Mobile number and email address are required to place an order.' });
    }

    // Generate unique order number
    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const randomStr = Math.floor(1000 + Math.random() * 9000);
    const orderNumber = `ORD-${dateStr}-${randomStr}`;

    let subtotal = 0;
    let totalTaxAmount = 0;

    // Process items and check stock
    const processedItems = [];
    for (const item of items) {
      const targetProdId = item.productId || item.id || item._id;
      const product = await Product.findById(targetProdId);
      if (!product) {
        return res.status(404).json({ success: false, error: `Product not found for ID ${targetProdId || 'unknown'}` });
      }
      
      const price = parseFloat(item.price);
      subtotal += price * item.quantity;
      const taxRate = product.taxRate || 0;
      const lineTotal = price * item.quantity;
      const basePrice = lineTotal / (1 + (taxRate / 100));
      const gst = lineTotal - basePrice;
      totalTaxAmount += gst;
      
      processedItems.push({
        productId: product.id,
        productName: product.name,
        sku: product.sku,
        price: price,
        quantity: item.quantity,
        variantDetails: item.variantDetails || null,
        taxRate: taxRate,
        taxAmount: gst
      });
    }

    let discountAmount = 0;
    let appliedCouponCode = null;
    let couponClaim = null;

    if (couponCode && String(couponCode).trim()) {
      try {
        couponClaim = await claimCouponForRedemption({
          code: couponCode,
          subtotal,
          customer: actor.customer
        });
        appliedCouponCode = couponClaim.coupon.code;
        discountAmount = couponClaim.discountAmount;
      } catch (couponErr) {
        return res.status(couponErr.statusCode || 400).json({
          success: false,
          error: couponErr.message
        });
      }
    }

    // Reduce total tax if discount applies proportionally
    const discountRatio = subtotal > 0 ? (discountAmount / subtotal) : 0;
    const finalTaxAmount = totalTaxAmount * (1 - discountRatio);

    // Accept shipping cost from frontend (already verified by Shiprocket or fallback rate)
    const shippingCost = parseFloat(clientShippingCost) || 0;
    const totalAmount = subtotal - discountAmount + shippingCost;

    // Format address object to match Admin OrderDetail.jsx expectation
    const finalAddress = typeof shippingAddress === 'object' ? {
      ...shippingAddress,
      ...(actor.resolvedEmail && !shippingAddress.email ? { email: actor.resolvedEmail } : {}),
    } : {
      name: actor.resolvedName || '',
      phone: actor.resolvedPhone || '',
      email: actor.resolvedEmail || '',
      street: shippingAddress || req.user?.address || 'N/A',
      city: req.user?.city || '',
      state: req.user?.state || '',
      zip: req.user?.zipCode || '',
      country: 'India'
    };

    const addressString = JSON.stringify(finalAddress);
    
    const finalBillingAddress = typeof billingAddress === 'object' ? {
      ...billingAddress,
      ...(actor.resolvedEmail && !billingAddress.email ? { email: actor.resolvedEmail } : {}),
    } : finalAddress;
    const billingAddressString = JSON.stringify(finalBillingAddress);

    const orderUserId = await resolveOrderCustomerId(actor, finalBillingAddress, finalAddress);

    // Create the order (roll back coupon claim if DB write fails)
    let order;
    try {
      order = await Order.create({
        user: orderUserId,
        isGuest: actor.isGuest,
        guestName: actor.guestName,
        guestEmail: actor.guestEmail,
        guestPhone: actor.guestPhone,
        orderNumber,
        subtotal,
        shippingCost,
        totalAmount,
        orderStatus: 'pending',
        paymentStatus: (paymentMethod === 'cod' && totalAmount > 0) ? 'pending' : 'paid',
        paymentMethod: paymentMethod || 'cod',
        shippingStatus: 'pending',
        shippingAddress: addressString,
        billingAddress: billingAddressString,
        discountAmount,
        taxAmount: finalTaxAmount,
        couponCode: appliedCouponCode,
        notes,
        companyName: companyName || '',
        companyGst: companyGst || '',
        metaEventId: metaEventId || (`evt_${orderNumber}`),
        metaPurchaseSent: false
      });

      if (couponClaim) {
        await couponClaim.attachOrder(order._id);
      }
    } catch (orderErr) {
      if (couponClaim) await couponClaim.rollback();
      throw orderErr;
    }

    // Create order items and deduct inventory
    for (const pItem of processedItems) {
      await OrderItem.create({
        order: order._id,
        product: pItem.productId,
        productName: pItem.productName,
        sku: pItem.sku,
        price: pItem.price,
        quantity: pItem.quantity,
        variantDetails: pItem.variantDetails,
        taxRate: pItem.taxRate,
        taxAmount: pItem.taxAmount
      });

      // Deduct inventory
      const productToUpdate = await Product.findById(pItem.productId);
      if (productToUpdate) {
        productToUpdate.stockQuantity = Math.max(0, productToUpdate.stockQuantity - pItem.quantity);
        await productToUpdate.save();
      }
    }

    // Order created successfully — trigger real-time admin alert
    notifyAdminNewOrder(order, actor.notifyUser).catch((err) => {
      console.error('[Notification] Failed to alert admin for order:', err);
    });

    // ── Meta CAPI: Purchase (COD) ────────────────────────────────────────────
    const finalEventId = order.metaEventId || metaEventId || (`evt_${order.orderNumber}`);
    if (paymentMethod === 'cod' && !order.metaPurchaseSent) {
      try {
        const capiItems = await OrderItem.find({ order: order._id });
        const userForCapi = actor.userId
          ? (await User.findById(actor.userId).select('email phone firstName lastName').lean()) || actor.notifyUser
          : actor.notifyUser;
        sendPurchaseEvent({
          order: order.toObject ? order.toObject() : order,
          user: userForCapi,
          items: capiItems,
          eventId: finalEventId,
          requestMeta: {
            ip: req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || '',
            userAgent: req.headers['user-agent'] || '',
            fbp: fbp || req.cookies?._fbp || '',
            fbc: fbc || req.cookies?._fbc || '',
          },
        });
        order.metaPurchaseSent = true;
        await order.save();
      } catch (capiErr) {
        console.error('[MetaCAPI] Error preparing COD Purchase event:', capiErr.message);
      }
    }

    res.status(201).json({
      success: true,
      message: 'Order created successfully',
      order,
      metaEventId: order.metaEventId
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Upload user profile photo
// @route   POST /api/user-auth/profile/photo
// @access  Private (user)
const uploadProfilePhoto = async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No image file provided' });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const photoUrl = req.file.path;
    user.profilePhoto = photoUrl;
    await user.save();

    res.json({
      success: true,
      message: 'Profile photo updated successfully',
      user: {
        id: user.id,
        phone: user.phone,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        status: user.status,
        address: user.address,
        city: user.city,
        state: user.state,
        zipCode: user.zipCode,
        gender: user.gender,
        profilePhoto: user.profilePhoto
      }
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get Razorpay Public Key
// @route   GET /api/user-auth/razorpay/config
// @access  Public
const getRazorpayConfig = (req, res, next) => {
  try {
    res.json({
      success: true,
      key: process.env.RAZORPAY_KEY_ID || ''
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create Razorpay Order
// @route   POST /api/user-auth/razorpay/create-order
// @access  Private (user)
const createRazorpayOrder = async (req, res, next) => {
  try {
    const { items, couponCode, shippingCost: clientShippingCost } = req.body;

    if (!items || items.length === 0) {
      return res.status(400).json({ success: false, error: 'No items in order' });
    }

    let subtotal = 0;
    
    for (const item of items) {
      const product = await Product.findById(item.productId);
      if (!product) {
        return res.status(404).json({ success: false, error: `Product not found for ID ${item.productId}` });
      }
      const price = parseFloat(item.price);
      subtotal += price * item.quantity;
    }

    let discountAmount = 0;
    if (couponCode && String(couponCode).trim()) {
      try {
        const result = await validateCouponForCustomer({
          code: couponCode,
          subtotal,
          customer: req.user
        });
        discountAmount = result.discountAmount;
      } catch (couponErr) {
        return res.status(couponErr.statusCode || 400).json({
          success: false,
          error: couponErr.message
        });
      }
    }

    const shippingCost = parseFloat(clientShippingCost) || 0;
    const totalAmount = Math.max(0, subtotal - discountAmount + shippingCost);

    // If total amount is 0 (e.g. 100% discount with free shipping), Razorpay cannot process a ₹0 transaction.
    if (totalAmount <= 0) {
      return res.json({
        success: true,
        isZeroAmount: true,
        amount: 0,
        currency: 'INR'
      });
    }

    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ success: false, error: 'Razorpay keys not configured on server.' });
    }

    const razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });

    const amountInPaise = Math.round(totalAmount * 100);

    const options = {
      amount: amountInPaise,
      currency: 'INR',
      receipt: `rcpt_${Date.now()}`
    };

    const order = await razorpay.orders.create(options);

    res.json({
      success: true,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify Razorpay Payment and Place Order (supports authenticated users and guest checkout)
// @route   POST /api/user-auth/razorpay/verify
// @access  Public (optional user auth)
const verifyRazorpayPayment = async (req, res, next) => {
  try {
    const { 
      razorpay_order_id, 
      razorpay_payment_id, 
      razorpay_signature,
      // Pass through for createOrder
      shippingAddress, 
      billingAddress, 
      items, 
      couponCode, 
      notes,
      companyName,
      companyGst,
      metaEventId,
      fbp,
      fbc
    } = req.body;

    const actor = resolveOrderActor(req);
    if (actor.isGuest && (!actor.resolvedPhone || !actor.resolvedEmail)) {
      return res.status(400).json({ success: false, error: 'Mobile number and email address are required to complete your order.' });
    }

    const isZeroAmountOrder = (razorpay_order_id === 'order_zero_discount' || razorpay_payment_id === 'pay_zero_discount');

    if (!isZeroAmountOrder) {
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
        return res.status(400).json({ success: false, error: 'Missing payment details' });
      }

      const secret = process.env.RAZORPAY_KEY_SECRET;
      
      const shasum = crypto.createHmac('sha256', secret);
      shasum.update(`${razorpay_order_id}|${razorpay_payment_id}`);
      const digest = shasum.digest('hex');

      if (digest !== razorpay_signature) {
        return res.status(400).json({ success: false, error: 'Payment signature verification failed. Transaction is not legit!' });
      }

      // Idempotency guard for duplicate verification callbacks / webhooks
      const existingOrder = await Order.findOne({ razorpayOrderId: razorpay_order_id });
      if (existingOrder) {
        return res.status(200).json({
          success: true,
          message: 'Order already verified',
          order: existingOrder,
          metaEventId: existingOrder.metaEventId
        });
      }
    }

    req.body.paymentMethod = 'online';

    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const randomStr = Math.floor(1000 + Math.random() * 9000);
    const orderNumber = `ORD-${dateStr}-${randomStr}`;

    let subtotal = 0;
    let totalTaxAmount = 0;
    const processedItems = [];
    for (const item of items) {
      const product = await Product.findById(item.productId);
      if (!product) return res.status(404).json({ success: false, error: `Product not found for ID ${item.productId}` });
      const price = parseFloat(item.price);
      subtotal += price * item.quantity;
      const taxRate = product.taxRate || 0;
      const lineTotal = price * item.quantity;
      const basePrice = lineTotal / (1 + (taxRate / 100));
      const gst = lineTotal - basePrice;
      totalTaxAmount += gst;
      processedItems.push({
        productId: product.id, productName: product.name, sku: product.sku,
        price: price, quantity: item.quantity, variantDetails: item.variantDetails || null,
        taxRate: taxRate, taxAmount: gst
      });
    }

    let discountAmount = 0;
    let appliedCouponCode = null;
    let couponClaim = null;
    if (couponCode && String(couponCode).trim()) {
      try {
        couponClaim = await claimCouponForRedemption({
          code: couponCode,
          subtotal,
          customer: actor.customer
        });
        appliedCouponCode = couponClaim.coupon.code;
        discountAmount = couponClaim.discountAmount;
      } catch (couponErr) {
        return res.status(couponErr.statusCode || 400).json({
          success: false,
          error: couponErr.message
        });
      }
    }

    const discountRatio = subtotal > 0 ? (discountAmount / subtotal) : 0;
    const finalTaxAmount = totalTaxAmount * (1 - discountRatio);
    const shippingCost = parseFloat(req.body.shippingCost) || 0;
    const totalAmount = Math.max(0, subtotal - discountAmount + shippingCost);

    const finalAddress = typeof shippingAddress === 'object' ? {
      ...shippingAddress,
      ...(actor.resolvedEmail && !shippingAddress.email ? { email: actor.resolvedEmail } : {}),
    } : {
      name: actor.resolvedName || '',
      phone: actor.resolvedPhone || '',
      email: actor.resolvedEmail || '',
      street: shippingAddress || req.user?.address || 'N/A',
      city: req.user?.city || '', state: req.user?.state || '', zip: req.user?.zipCode || '', country: 'India'
    };
    const finalBillingAddress = typeof billingAddress === 'object' ? {
      ...billingAddress,
      ...(actor.resolvedEmail && !billingAddress.email ? { email: actor.resolvedEmail } : {}),
    } : finalAddress;

    const orderUserId = await resolveOrderCustomerId(actor, finalBillingAddress, finalAddress);

    let order;
    try {
      order = await Order.create({
        user: orderUserId,
        isGuest: actor.isGuest,
        guestName: actor.guestName,
        guestEmail: actor.guestEmail,
        guestPhone: actor.guestPhone,
        orderNumber, subtotal, shippingCost, totalAmount, orderStatus: 'pending',
        paymentStatus: 'paid',
        paymentMethod: 'online',
        shippingStatus: 'pending',
        shippingAddress: JSON.stringify(finalAddress), billingAddress: JSON.stringify(finalBillingAddress),
        discountAmount, taxAmount: finalTaxAmount, couponCode: appliedCouponCode, notes,
        companyName: companyName || '', companyGst: companyGst || '',
        razorpayOrderId: isZeroAmountOrder ? 'order_zero_discount' : razorpay_order_id,
        razorpayPaymentId: isZeroAmountOrder ? 'pay_zero_discount' : razorpay_payment_id,
        metaEventId: metaEventId || (`evt_${orderNumber}`),
        metaPurchaseSent: false
      });

      if (couponClaim) {
        await couponClaim.attachOrder(order._id);
      }
    } catch (orderErr) {
      if (couponClaim) await couponClaim.rollback();
      throw orderErr;
    }

    for (const pItem of processedItems) {
      await OrderItem.create({
        order: order._id, product: pItem.productId, productName: pItem.productName, sku: pItem.sku,
        price: pItem.price, quantity: pItem.quantity, variantDetails: pItem.variantDetails,
        taxRate: pItem.taxRate, taxAmount: pItem.taxAmount
      });
      const productToUpdate = await Product.findById(pItem.productId);
      if (productToUpdate) {
        productToUpdate.stockQuantity = Math.max(0, productToUpdate.stockQuantity - pItem.quantity);
        await productToUpdate.save();
      }
    }

    // Order created & verified — trigger real-time admin alert
    notifyAdminNewOrder(order, actor.notifyUser).catch((err) => {
      console.error('[Notification] Failed to alert admin for verified order:', err);
    });

    // ── Meta CAPI: Purchase (Online – Razorpay verified) ─────────────────────
    const finalOnlineEventId = order.metaEventId || metaEventId || (`evt_${order.orderNumber}`);
    if (!order.metaPurchaseSent) {
      try {
        const capiOnlineItems = await OrderItem.find({ order: order._id });
        const userForCapiOnline = actor.userId
          ? (await User.findById(actor.userId).select('email phone firstName lastName').lean()) || actor.notifyUser
          : actor.notifyUser;
        sendPurchaseEvent({
          order: order.toObject ? order.toObject() : order,
          user: userForCapiOnline,
          items: capiOnlineItems,
          eventId: finalOnlineEventId,
          requestMeta: {
            ip: req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || '',
            userAgent: req.headers['user-agent'] || '',
            fbp: fbp || req.cookies?._fbp || '',
            fbc: fbc || req.cookies?._fbc || '',
          },
        });
        order.metaPurchaseSent = true;
        await order.save();
      } catch (capiErr) {
        console.error('[MetaCAPI] Error preparing online Purchase event:', capiErr.message);
      }
    }

    res.status(201).json({
      success: true,
      message: 'Order created and payment verified successfully',
      order,
      metaEventId: order.metaEventId
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update/Register FCM Token for push notifications
// @route   PUT /api/user-auth/fcm-token
// @access  Private (user)
const updateFcmToken = async (req, res, next) => {
  try {
    const { fcmToken, devicePlatform } = req.body;

    if (!fcmToken || typeof fcmToken !== 'string' || fcmToken.trim().length < 10) {
      return res.status(400).json({ success: false, error: 'Valid FCM token is required' });
    }

    const validPlatforms = ['android', 'ios', 'web'];
    const platform = validPlatforms.includes(devicePlatform) ? devicePlatform : null;

    await User.findByIdAndUpdate(
      req.user.id,
      {
        fcmToken: fcmToken.trim(),
        ...(platform && { devicePlatform: platform })
      },
      { new: true }
    );

    return res.json({
      success: true,
      message: 'FCM token registered successfully'
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get promo coupons assigned to the logged-in user (e.g. via event registration)
// @route   GET /api/user-auth/assigned-coupons
// @access  Private (user)
const getUserAssignedCoupons = async (req, res, next) => {
  try {
    const assignments = await CustomerPromoAssignment.find({ customer: req.user.id })
      .populate('coupon', 'code type discountValue minOrderAmount maxDiscountAmount expiryDate status freeShipping')
      .populate('redeemedOrder', 'orderNumber createdAt')
      .sort({ assignedAt: -1, createdAt: -1 });

    const coupons = assignments
      .filter((a) => a.coupon)
      .map((a) => ({
        id: a.id,
        status: a.status,
        assignedAt: a.assignedAt,
        redeemedAt: a.redeemedAt,
        redeemedOrder: a.redeemedOrder || null,
        coupon: {
          id: a.coupon.id,
          code: a.coupon.code,
          type: a.coupon.type,
          discountValue: a.coupon.discountValue,
          minOrderAmount: a.coupon.minOrderAmount,
          maxDiscountAmount: a.coupon.maxDiscountAmount ?? null,
          expiryDate: a.coupon.expiryDate,
          status: Boolean(a.coupon.status),
          freeShipping: Boolean(a.coupon.freeShipping)
        }
      }));

    res.json({ success: true, coupons });
  } catch (error) {
    next(error);
  }
};

// @desc    Remove FCM Token on logout
// @route   DELETE /api/user-auth/fcm-token
// @access  Private (user)
const removeFcmToken = async (req, res, next) => {
  try {
    await User.findByIdAndUpdate(req.user.id, { fcmToken: null, devicePlatform: null });
    return res.json({ success: true, message: 'FCM token removed' });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  sendOtp,
  verifyOtp,
  validateCoupon,
  getUserProfile,
  getUserOrders,
  getUserAssignedCoupons,
  updateUserProfile,
  createOrder,
  uploadProfilePhoto,
  createRazorpayOrder,
  verifyRazorpayPayment,
  getRazorpayConfig,
  updateFcmToken,
  removeFcmToken
};
