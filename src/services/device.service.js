const { query } = require('../config/database');
const { sendNeutralPushToTokens } = require('../config/firebase');
const { createNotification } = require('./notification.service');

const NEUTRAL_PUSH_MESSAGES = Object.freeze({
  trusted_invite: {
    title: 'Jeda',
    body: 'Ada undangan baru di Jeda.',
  },
  unlock_request: {
    title: 'Jeda',
    body: 'Ada permintaan baru di Jeda.',
  },
  unlock_decision: {
    title: 'Jeda',
    body: 'Permintaanmu sudah dijawab.',
  },
  trusted_removal: {
    title: 'Jeda',
    body: 'Ada perubahan hubungan orang terpercaya di Jeda.',
  },
});

/**
 * Upsert a device record (FCM token per user + device_id).
 */
async function registerDevice(userId, { deviceId, fcmToken, appVersion = null, platform = 'android' }) {
  const result = await query(
    `INSERT INTO devices (user_id, device_id, fcm_token, app_version, platform, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
     ON CONFLICT (user_id, device_id)
     DO UPDATE SET
       fcm_token = EXCLUDED.fcm_token,
       app_version = EXCLUDED.app_version,
       platform = EXCLUDED.platform,
       updated_at = NOW()
     RETURNING id, user_id, device_id, app_version, platform, updated_at`,
    [userId, deviceId, fcmToken || null, appVersion, platform]
  );
  return result.rows[0];
}

/**
 * Create a neutral in-app notification row AND send a neutral FCM push to all registered devices
 * of [userId]. Only IDs are passed in [data] — never reasons or summaries.
 * Fails gracefully if push delivery fails; removes tokens reported invalid by FCM.
 */
async function notifyUserNeutral(userId, type, data = {}) {
  const template = NEUTRAL_PUSH_MESSAGES[type] || {
    title: 'Jeda',
    body: 'Ada pembaruan baru di Jeda.',
  };

  // Strip any accidental sensitive keys; keep only IDs / type
  const safeData = { type };
  for (const [k, v] of Object.entries(data || {})) {
    if (k.endsWith('_id') || k === 'id' || k === 'status' || k === 'kind') {
      safeData[k] = v;
    }
  }

  // 1. Persist in-app notification row (fallback when push fails or offline)
  await createNotification(userId, type, template.title, template.body, safeData);

  // 2. Best-effort neutral FCM push
  try {
    const devRes = await query(
      `SELECT fcm_token FROM devices
       WHERE user_id = $1 AND fcm_token IS NOT NULL AND fcm_token <> ''`,
      [userId]
    );
    const tokens = devRes.rows.map((r) => r.fcm_token).filter(Boolean);
    if (tokens.length === 0) return;

    const { invalidTokens } = await sendNeutralPushToTokens(tokens, {
      title: template.title,
      body: template.body,
      data: safeData,
    });

    if (invalidTokens.length > 0) {
      await query(
        `UPDATE devices SET fcm_token = NULL, updated_at = NOW()
         WHERE user_id = $1 AND fcm_token = ANY($2::text[])`,
        [userId, invalidTokens]
      );
    }
  } catch (error) {
    console.warn('⚠️  Push notification lookup/cleanup warning:', error.message);
  }
}

module.exports = {
  NEUTRAL_PUSH_MESSAGES,
  registerDevice,
  notifyUserNeutral,
};
