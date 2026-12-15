const DEMO_PHONE_LAST10 = '9999999999';
const DEMO_OTP = '123456';

const DEMO_USER_DEFAULTS = {
  firstName: 'Apple',
  lastName: 'Reviewer',
  email: 'reviewer@tobeque.com',
  phone: DEMO_PHONE_LAST10,
  status: 'active',
};

/**
 * Standardize Indian phone numbers to +91XXXXXXXXXX when 10+ digits are provided.
 */
function normalizePhone(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length >= 10) {
    return `+91${digits.slice(-10)}`;
  }
  return String(phone).trim();
}

/**
 * Return true only when input corresponds to the whitelisted Apple Review demo number
 * (accepts 9999999999, +919999999999, 919999999999, 09999999999, with optional spaces/dashes).
 */
function isDemoPhoneNumber(phone) {
  if (!phone) return false;
  const digits = String(phone).replace(/\D/g, '');
  return (
    digits === DEMO_PHONE_LAST10 ||
    digits === `91${DEMO_PHONE_LAST10}` ||
    digits === `0${DEMO_PHONE_LAST10}`
  );
}

/**
 * Build a Mongoose filter matching normalized (+91XXXXXXXXXX), raw 10-digit, and trimmed phone strings.
 */
function getPhoneSearchQuery(phone) {
  const trimmed = String(phone || '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 10) {
    return { phone: trimmed };
  }
  const last10 = digits.slice(-10);
  const candidates = Array.from(
    new Set([`+91${last10}`, `91${last10}`, `0${last10}`, last10, trimmed].filter(Boolean))
  );
  return {
    $or: [
      ...candidates.map((value) => ({ phone: value })),
      { phone: { $regex: `^(\\+?91|0)?[\\s-]*${last10}$` } }
    ]
  };
}

module.exports = {
  DEMO_PHONE_LAST10,
  DEMO_OTP,
  DEMO_USER_DEFAULTS,
  normalizePhone,
  isDemoPhoneNumber,
  getPhoneSearchQuery,
};
