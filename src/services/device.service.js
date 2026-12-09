const crypto = require('crypto');
const { query } = require('../config/database');
const { sendNeutralPushToTokens, sendSilentProbeToToken } = require('../config/firebase');
const { policy } = require('../config/policy');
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
  device_uninstalled: {
    title: 'Jeda',
    body: 'Ada pembaruan status perangkat di Jeda.',
  },
  device_offline: {
    title: 'Jeda',
    body: 'Ada pembaruan status perangkat di Jeda.',
  },
});

function hashDeviceSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Upsert a device record (FCM token per user + device_id).
 * Issues a one-time random `device_secret` (stored as SHA-256 hash) if this device
 * does not have a secret hash yet, enabling authenticated native background heartbeats.
 */
async function registerDevice(userId, { deviceId, fcmToken, appVersion = null, platform = 'android' }) {
  const existingRes = await query(
    `SELECT id, device_secret_hash FROM devices WHERE user_id = $1 AND device_id = $2 LIMIT 1`,
    [userId, deviceId]
  );
  const existing = existingRes.rows[0];
  let issuedSecret = null;
  let secretHash = existing?.device_secret_hash || null;

  if (!secretHash) {
    issuedSecret = crypto.randomBytes(32).toString('hex');
    secretHash = hashDeviceSecret(issuedSecret);
  }

  const result = await query(
    `INSERT INTO devices (
       user_id, device_id, fcm_token, app_version, platform,
       device_secret_hash, last_seen_at, uninstalled_detected_at, created_at, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), NULL, NOW(), NOW())
     ON CONFLICT (user_id, device_id)
     DO UPDATE SET
       fcm_token = COALESCE(EXCLUDED.fcm_token, devices.fcm_token),
       app_version = EXCLUDED.app_version,
       platform = EXCLUDED.platform,
       device_secret_hash = COALESCE(devices.device_secret_hash, EXCLUDED.device_secret_hash),
       last_seen_at = NOW(),
       uninstalled_detected_at = NULL,
       updated_at = NOW()
     RETURNING id, user_id, device_id, app_version, platform, last_seen_at, updated_at`,
    [userId, deviceId, fcmToken || null, appVersion, platform, secretHash]
  );

  return {
    device: result.rows[0],
    device_secret: issuedSecret, // Only non-null on initial issuance
  };
}

/**
 * Records a lightweight background heartbeat from native JobScheduler.
 * Authenticates via constant-time comparison of SHA-256(deviceSecret) against stored hash.
 */
async function recordDeviceHeartbeat({ deviceId, deviceSecret }) {
  const res = await query(
    `SELECT id, user_id, device_id, device_secret_hash FROM devices WHERE device_id = $1`,
    [deviceId]
  );

  const incomingHash = hashDeviceSecret(deviceSecret);
  const matched = res.rows.find(
    (row) => row.device_secret_hash && timingSafeHexEqual(row.device_secret_hash, incomingHash)
  );
  if (!matched) {
    const err = new Error('Kredensial perangkat tidak valid');
    err.status = 401;
    err.code = 'invalid_device_secret';
    throw err;
  }

  await query(
    `UPDATE devices
     SET last_seen_at = NOW(),
         uninstalled_detected_at = NULL,
         updated_at = NOW()
     WHERE id = $1`,
    [matched.id]
  );

  return { ok: true, device_id: matched.device_id };
}

/**
 * Cron job worker: checks devices belonging to Mode Komitmen owners whose heartbeat is stale
 * (> HEARTBEAT_STALE_HOURS). Runs a Silent FCM Probe before alerting the trusted person:
 * - FCM 'unregistered' -> marks uninstalled_detected_at, clears token, sends neutral device_uninstalled notice.
 * - Otherwise -> marks last_stale_alert_at, sends neutral device_offline notice (throttled by cooldown).
 */
async function checkStaleHeartbeats(now = new Date()) {
  const staleCutoff = new Date(now.getTime() - policy.HEARTBEAT_STALE_HOURS * 60 * 60 * 1000).toISOString();
  const cooldownCutoff = new Date(now.getTime() - policy.HEARTBEAT_ALERT_COOLDOWN_HOURS * 60 * 60 * 1000).toISOString();

  const staleRes = await query(
    `SELECT d.id, d.user_id AS owner_id, d.device_id, d.fcm_token, d.last_seen_at,
            tr.id AS relation_id, tr.trusted_id
     FROM devices d
     JOIN trusted_relations tr
       ON tr.owner_id = d.user_id
      AND tr.status IN ('active', 'pending_removal')
     WHERE d.last_seen_at < $1::timestamptz
       AND d.uninstalled_detected_at IS NULL
       AND (d.last_stale_alert_at IS NULL OR d.last_stale_alert_at < $2::timestamptz)
     ORDER BY d.last_seen_at ASC
     LIMIT 50`,
    [staleCutoff, cooldownCutoff]
  );

  let uninstalledAlerts = 0;
  let offlineAlerts = 0;

  for (const row of staleRes.rows) {
    const probeResult = row.fcm_token
      ? await sendSilentProbeToToken(row.fcm_token)
      : 'skipped';

    if (probeResult === 'unregistered') {
      await query(
        `UPDATE devices
         SET uninstalled_detected_at = $1::timestamptz,
             last_stale_alert_at = $1::timestamptz,
             fcm_token = NULL,
             updated_at = $1::timestamptz
         WHERE id = $2`,
        [now.toISOString(), row.id]
      );
      await notifyUserNeutral(row.trusted_id, 'device_uninstalled', {
        relation_id: row.relation_id,
        owner_id: row.owner_id,
        kind: 'uninstalled',
      });
      uninstalledAlerts += 1;
    } else {
      await query(
        `UPDATE devices
         SET last_stale_alert_at = $1::timestamptz,
             updated_at = $1::timestamptz
         WHERE id = $2`,
        [now.toISOString(), row.id]
      );
      await notifyUserNeutral(row.trusted_id, 'device_offline', {
        relation_id: row.relation_id,
        owner_id: row.owner_id,
        kind: 'offline',
      });
      offlineAlerts += 1;
    }
  }

  return {
    checked: staleRes.rows.length,
    uninstalled_alerts: uninstalledAlerts,
    offline_alerts: offlineAlerts,
  };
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
  hashDeviceSecret,
  timingSafeHexEqual,
  registerDevice,
  recordDeviceHeartbeat,
  checkStaleHeartbeats,
  notifyUserNeutral,
};
