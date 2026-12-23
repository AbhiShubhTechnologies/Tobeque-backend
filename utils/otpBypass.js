// Temporary website OTP bypass cutoff through Dec 31, 2026 (reverts to normal OTP on Jan 1, 2027 00:00 IST; set WEB_OTP_BYPASS_UNTIL=off to disable immediately)
const DEFAULT_WEB_OTP_BYPASS_UNTIL = '2027-01-01T00:00:00+05:30';

/**
 * Resolve the expiration timestamp (ms) for temporary website OTP-less login.
 * Returns 0 when disabled or unparseable.
 */
const getWebOtpBypassUntilMs = () => {
  const raw =
    process.env.WEB_OTP_BYPASS_UNTIL !== undefined
      ? String(process.env.WEB_OTP_BYPASS_UNTIL).trim()
      : DEFAULT_WEB_OTP_BYPASS_UNTIL;

  if (!raw || ['false', 'off', '0', 'no'].includes(raw.toLowerCase())) {
    return 0;
  }

  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
};

/**
 * Returns true only while the 7-day website OTP bypass window is active.
 */
const isWebOtpBypassActive = (nowMs = Date.now()) => {
  const untilMs = getWebOtpBypassUntilMs();
  return untilMs > 0 && nowMs < untilMs;
};

/**
 * Detect whether an incoming auth request originates from the website storefront.
 */
const isWebAuthClient = (req) => {
  const clientHeader = String(req?.headers?.['x-client-platform'] || '').toLowerCase();
  const platformBody = String(req?.body?.platform || req?.body?.client || '').toLowerCase();
  return clientHeader === 'web' || platformBody === 'web';
};

module.exports = {
  DEFAULT_WEB_OTP_BYPASS_UNTIL,
  getWebOtpBypassUntilMs,
  isWebOtpBypassActive,
  isWebAuthClient
};
