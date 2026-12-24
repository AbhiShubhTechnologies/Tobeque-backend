const axios = require('axios');

let lastSmsError = '';

exports.getLastSmsError = () => lastSmsError;

/**
 * Sends OTP via Fast2SMS DLT route
 * @param {string} mobile - 10-digit mobile number
 * @param {string} otp - 6-digit OTP code
 */
exports.sendOtpViaSMS = async (mobile, otp) => {
  lastSmsError = '';
  try {
    const normalizedMobile = String(mobile).replace(/\D/g, '').slice(-10);

    if (process.env.FAST2SMS_API_KEY) {
      const response = await axios.post(
        'https://www.fast2sms.com/dev/bulkV2',
        {
          route: 'dlt',
          sender_id: process.env.FAST2SMS_SENDER_ID || 'KHUSEM',
          message: '208502',
          variables_values: String(otp),
          numbers: normalizedMobile,
          entity_id: '1101516100000091790',
          template_id: '1107177010472380353'
        },
        {
          headers: {
            authorization: process.env.FAST2SMS_API_KEY,
            'Content-Type': 'application/json'
          }
        }
      );

      if (response?.data && response.data.return === false) {
        lastSmsError = String(response.data.message || 'SMS provider rejected OTP request');
        console.error('Fast2SMS rejected OTP:', lastSmsError);
        return false;
      }

      if (process.env.NODE_ENV !== 'production') {
        console.log(`[Fast2SMS] OTP sent to ${normalizedMobile}`);
      }
      return true;
    }

    if (process.env.NODE_ENV !== 'production') {
      console.log(`[Dev Mode - Fast2SMS API Key missing] OTP for ${normalizedMobile}: ${otp}`);
    }
    return true;
  } catch (e) {
    const errDetail = e.response?.data?.message || e.response?.data?.error || e.message || 'SMS provider error';
    lastSmsError = String(errDetail);
    console.error('Fast2SMS error:', e.response?.data || e.message);
    return false;
  }
};

/**
 * Sends Event Registration Confirmation SMS through Fast2SMS.
 * Never throws; returns { success, error, devSimulated } so the caller can persist smsStatus.
 */
exports.sendEventConfirmationSMS = async ({ mobile, discountLabel, promoCode, expiryDate }) => {
  const normalizedMobile = String(mobile).replace(/\D/g, '').slice(-10);
  const formattedExpiry = expiryDate
    ? new Date(expiryDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : 'expiry';

  const messageText =
    `Congratulations! You have successfully registered at the Tobeque event and won ${discountLabel}. ` +
    `Your promotional code is ${promoCode}. Log in to Tobeque using your verified mobile number ` +
    `and redeem your reward once before ${formattedExpiry}. Happy Shopping! - Team Tobeque`;

  try {
    if (!process.env.FAST2SMS_API_KEY) {
      if (process.env.NODE_ENV !== 'production') {
        console.log(`[Dev Mode - Event Confirmation SMS to ${normalizedMobile}]: ${messageText}`);
      }
      return { success: true, devSimulated: true };
    }

    // Prefer DLT template when configured in production
    if (process.env.FAST2SMS_EVENT_TEMPLATE_ID && process.env.FAST2SMS_EVENT_MESSAGE_ID) {
      await axios.post(
        'https://www.fast2sms.com/dev/bulkV2',
        {
          route: 'dlt',
          sender_id: process.env.FAST2SMS_SENDER_ID || 'KHUSEM',
          message: process.env.FAST2SMS_EVENT_MESSAGE_ID,
          variables_values: `${discountLabel}|${promoCode}|${formattedExpiry}`,
          numbers: normalizedMobile,
          entity_id: process.env.FAST2SMS_ENTITY_ID || '1101516100000091790',
          template_id: process.env.FAST2SMS_EVENT_TEMPLATE_ID
        },
        {
          headers: {
            authorization: process.env.FAST2SMS_API_KEY,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true };
    }

    // Optional Quick SMS route if explicitly enabled
    if (process.env.FAST2SMS_ALLOW_QUICK_SMS === 'true') {
      await axios.post(
        'https://www.fast2sms.com/dev/bulkV2',
        {
          route: 'q',
          message: messageText,
          language: 'english',
          flash: 0,
          numbers: normalizedMobile
        },
        {
          headers: {
            authorization: process.env.FAST2SMS_API_KEY,
            'Content-Type': 'application/json'
          }
        }
      );
      return { success: true };
    }

    return {
      success: false,
      error: 'Event confirmation SMS template is not configured (set FAST2SMS_EVENT_TEMPLATE_ID and FAST2SMS_EVENT_MESSAGE_ID, or FAST2SMS_ALLOW_QUICK_SMS=true).'
    };
  } catch (e) {
    const errMsg = e.response?.data?.message || e.response?.data?.error || e.message || 'SMS provider error';
    console.error('[Fast2SMS Event Confirmation] error:', errMsg);
    return { success: false, error: String(errMsg) };
  }
};
