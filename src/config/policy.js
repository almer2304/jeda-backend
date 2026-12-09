/**
 * Centralized T15 Policy Constants (Server).
 *
 * Names mirror `lib/core/policy/policy_constants.dart` on the client.
 * Environment overrides are ONLY honored when `NODE_ENV !== 'production'`.
 * Production MUST always use the immutable default constants.
 */

const DEFAULTS = Object.freeze({
  TRUSTED_INVITE_TTL_DAYS: 7,
  TRUSTED_REMOVAL_COOLDOWN_HOURS: 72,
  TRUSTED_INVITES_PER_DAY: 5,
  MAX_OWNERS_PER_TRUSTED: 5,
  UNLOCK_REQUEST_TTL_MINUTES: 15,
  APPROVAL_CONSUME_WINDOW_MINUTES: 10,
  UNLOCK_REQUESTS_PER_DAY: 5, // per owner, WIB (UTC+7) local calendar day
  REASON_MIN_CHARS: 15,
  REASON_MAX_CHARS: 280,
  POLL_INTERVAL_SECONDS: 3,
  KOMITMEN_LOOSEN_EXTRA_WAIT_HOURS: 0,
  UNLOCK_REQUEST_RETENTION_DAYS: 30,
  TAMPER_ALERT_MIN_INTERVAL_MINUTES: 30,
  HEARTBEAT_STALE_HOURS: 8,
  HEARTBEAT_ALERT_COOLDOWN_HOURS: 12,
  TEMP_PASS_DURATION_MINUTES: 10,
});

function readNumericConstant(key) {
  const fallback = DEFAULTS[key];
  if (process.env.NODE_ENV === 'production') {
    return fallback;
  }
  const raw = process.env[key];
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Returns the start of the current calendar day in WIB (Asia/Jakarta, UTC+7) as a UTC Date.
 * Used for daily rate limits (`TRUSTED_INVITES_PER_DAY`, `UNLOCK_REQUESTS_PER_DAY`).
 */
function getWibDayStartUtc(now = new Date()) {
  const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
  const shifted = new Date(now.getTime() + WIB_OFFSET_MS);
  const startShiftedMs = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
    0,
    0,
    0,
    0
  );
  return new Date(startShiftedMs - WIB_OFFSET_MS);
}

const policy = {};
for (const key of Object.keys(DEFAULTS)) {
  Object.defineProperty(policy, key, {
    enumerable: true,
    get() {
      return readNumericConstant(key);
    },
  });
}

module.exports = {
  DEFAULTS,
  policy,
  getWibDayStartUtc,
};
