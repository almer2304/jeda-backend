const { query } = require('../config/database');
const { policy, getWibDayStartUtc } = require('../config/policy');
const { notifyUserNeutral } = require('./device.service');
const { getNow, resolveLazyRelationTransitions } = require('./trusted.service');

function makeHttpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Lazily transitions overdue `pending` and unconsumed `approved` requests to `expired`.
 */
async function resolveLazyRequestExpirations(userId, now = getNow()) {
  const nowIso = now.toISOString();
  await query(
    `UPDATE unlock_requests
     SET status = 'expired'
     WHERE (owner_id = $1 OR trusted_id = $1)
       AND status = 'pending'
       AND expires_at <= $2::timestamptz`,
    [userId, nowIso]
  );

  await query(
    `UPDATE unlock_requests
     SET status = 'expired'
     WHERE (owner_id = $1 OR trusted_id = $1)
       AND status = 'approved'
       AND consume_deadline <= $2::timestamptz`,
    [userId, nowIso]
  );
}

/**
 * Lazy retention cleanup (bounded small batch per call so reads stay fast).
 */
async function pruneOldUnlockRequests(now = getNow()) {
  try {
    const cutoff = new Date(now.getTime() - policy.UNLOCK_REQUEST_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    await query(
      `DELETE FROM unlock_requests
       WHERE id IN (
         SELECT id FROM unlock_requests
         WHERE created_at < $1::timestamptz
         LIMIT 50
       )`,
      [cutoff.toISOString()]
    );
  } catch (_) {
    // Non-fatal maintenance
  }
}

async function createUnlockRequest(ownerId, { kind, appLabel, changeSummary = null, reason }) {
  const now = getNow();
  await resolveLazyRelationTransitions(ownerId, now);
  await resolveLazyRequestExpirations(ownerId, now);

  const trimmedReason = String(reason || '').trim();
  if (trimmedReason.length < policy.REASON_MIN_CHARS || trimmedReason.length > policy.REASON_MAX_CHARS) {
    throw makeHttpError(
      400,
      'invalid_reason',
      `Alasan harus antara ${policy.REASON_MIN_CHARS}–${policy.REASON_MAX_CHARS} karakter`
    );
  }

  const trimmedAppLabel = String(appLabel || '').trim();
  if (!trimmedAppLabel || trimmedAppLabel.length > 120) {
    throw makeHttpError(400, 'invalid_app_label', 'Nama aplikasi wajib diisi (maks 120 karakter)');
  }

  let normalizedSummary = null;
  let enforcedMinutes = policy.TEMP_PASS_DURATION_MINUTES;
  if (kind === 'temp_pass') {
    enforcedMinutes = policy.TEMP_PASS_DURATION_MINUTES;
  } else if (kind === 'loosen_rule') {
    enforcedMinutes = 0;
    normalizedSummary = String(changeSummary || '').trim();
    if (!normalizedSummary || normalizedSummary.length > 300) {
      throw makeHttpError(400, 'invalid_change_summary', 'Ringkasan perubahan wajib diisi (maks 300 karakter)');
    }
  } else {
    throw makeHttpError(400, 'invalid_kind', 'Jenis permintaan tidak valid');
  }

  // Must have active or pending_removal relation
  const relRes = await query(
    `SELECT id, trusted_id, status FROM trusted_relations
     WHERE owner_id = $1 AND status IN ('active', 'pending_removal')
     ORDER BY invited_at DESC
     LIMIT 1`,
    [ownerId]
  );
  if (relRes.rows.length === 0) {
    throw makeHttpError(409, 'no_active_relation', 'Tidak ada hubungan orang terpercaya yang aktif');
  }
  const relation = relRes.rows[0];

  // Daily rate limit (WIB calendar day)
  const dayStartIso = getWibDayStartUtc(now).toISOString();
  const countRes = await query(
    `SELECT COUNT(*)::int AS cnt FROM unlock_requests
     WHERE owner_id = $1 AND created_at >= $2::timestamptz`,
    [ownerId, dayStartIso]
  );
  if ((countRes.rows[0]?.cnt || 0) >= policy.UNLOCK_REQUESTS_PER_DAY) {
    throw makeHttpError(429, 'daily_request_limit', 'Batas permintaan harian sudah tercapai');
  }

  // Max 1 pending request per owner
  const pendingRes = await query(
    `SELECT id FROM unlock_requests WHERE owner_id = $1 AND status = 'pending' LIMIT 1`,
    [ownerId]
  );
  if (pendingRes.rows.length > 0) {
    throw makeHttpError(409, 'pending_request_exists', 'Masih ada permintaan yang menunggu persetujuan');
  }

  const expiresAt = new Date(now.getTime() + policy.UNLOCK_REQUEST_TTL_MINUTES * 60 * 1000);
  try {
    const insertRes = await query(
      `INSERT INTO unlock_requests (
         owner_id, trusted_id, relation_id, kind, app_label,
         requested_minutes, change_summary, reason, status, created_at, expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9::timestamptz, $10::timestamptz)
       RETURNING *`,
      [
        ownerId,
        relation.trusted_id,
        relation.id,
        kind,
        trimmedAppLabel,
        enforcedMinutes,
        normalizedSummary,
        trimmedReason,
        now.toISOString(),
        expiresAt.toISOString(),
      ]
    );

    const created = insertRes.rows[0];
    await notifyUserNeutral(relation.trusted_id, 'unlock_request', {
      request_id: created.id,
      kind: created.kind,
    });
    return created;
  } catch (err) {
    if (err.code === '23505') {
      throw makeHttpError(409, 'pending_request_exists', 'Masih ada permintaan yang menunggu persetujuan');
    }
    throw err;
  }
}

async function getIncomingRequests(trustedId, { status = 'pending' } = {}) {
  const now = getNow();
  await resolveLazyRelationTransitions(trustedId, now);
  await resolveLazyRequestExpirations(trustedId, now);
  await pruneOldUnlockRequests(now);

  const allowedStatuses = ['pending', 'approved', 'denied', 'expired', 'cancelled', 'consumed'];
  const useFilter = status && allowedStatuses.includes(status);

  const res = useFilter
    ? await query(
        `SELECT r.id, r.owner_id, r.trusted_id, r.relation_id, r.kind, r.app_label,
                r.requested_minutes, r.change_summary, r.reason, r.status,
                r.created_at, r.expires_at, r.decided_at, r.consume_deadline, r.consumed_at,
                u.username AS owner_username, u.display_name AS owner_display_name, u.avatar_url AS owner_avatar_url
         FROM unlock_requests r
         JOIN users u ON u.id = r.owner_id
         WHERE r.trusted_id = $1 AND r.status = $2
         ORDER BY r.created_at DESC
         LIMIT 20`,
        [trustedId, status]
      )
    : await query(
        `SELECT r.id, r.owner_id, r.trusted_id, r.relation_id, r.kind, r.app_label,
                r.requested_minutes, r.change_summary, r.reason, r.status,
                r.created_at, r.expires_at, r.decided_at, r.consume_deadline, r.consumed_at,
                u.username AS owner_username, u.display_name AS owner_display_name, u.avatar_url AS owner_avatar_url
         FROM unlock_requests r
         JOIN users u ON u.id = r.owner_id
         WHERE r.trusted_id = $1
         ORDER BY r.created_at DESC
         LIMIT 20`,
        [trustedId]
      );

  return { requests: res.rows, server_time: now.toISOString() };
}

async function getMyRequests(ownerId, { limit = 10 } = {}) {
  const now = getNow();
  await resolveLazyRequestExpirations(ownerId, now);

  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 50);
  const res = await query(
    `SELECT r.id, r.owner_id, r.trusted_id, r.relation_id, r.kind, r.app_label,
            r.requested_minutes, r.change_summary, r.reason, r.status,
            r.created_at, r.expires_at, r.decided_at, r.consume_deadline, r.consumed_at
     FROM unlock_requests r
     WHERE r.owner_id = $1
     ORDER BY r.created_at DESC
     LIMIT $2`,
    [ownerId, safeLimit]
  );

  return { requests: res.rows, server_time: now.toISOString() };
}

async function getRequestById(requestId, actorId) {
  const now = getNow();
  await resolveLazyRequestExpirations(actorId, now);

  const res = await query(
    `SELECT r.id, r.owner_id, r.trusted_id, r.relation_id, r.kind, r.app_label,
            r.requested_minutes, r.change_summary, r.reason, r.status,
            r.created_at, r.expires_at, r.decided_at, r.consume_deadline, r.consumed_at,
            uo.username AS owner_username, uo.display_name AS owner_display_name,
            ut.username AS trusted_username, ut.display_name AS trusted_display_name
     FROM unlock_requests r
     JOIN users uo ON uo.id = r.owner_id
     JOIN users ut ON ut.id = r.trusted_id
     WHERE r.id = $1 AND (r.owner_id = $2 OR r.trusted_id = $2)`,
    [requestId, actorId]
  );

  if (res.rows.length === 0) {
    throw makeHttpError(404, 'request_not_found', 'Permintaan tidak ditemukan');
  }
  return { request: res.rows[0], server_time: now.toISOString() };
}

async function decideRequest(requestId, trustedId, action) {
  const now = getNow();
  await resolveLazyRelationTransitions(trustedId, now);
  await resolveLazyRequestExpirations(trustedId, now);

  // Anti-IDOR: only trusted_id of this request may decide; owner or strangers get 404
  const existingRes = await query(
    `SELECT id, owner_id, trusted_id, relation_id, status, expires_at
     FROM unlock_requests
     WHERE id = $1 AND trusted_id = $2`,
    [requestId, trustedId]
  );
  if (existingRes.rows.length === 0) {
    throw makeHttpError(404, 'request_not_found', 'Permintaan tidak ditemukan');
  }

  const existing = existingRes.rows[0];
  // Verify relation is still active or pending_removal
  const relRes = await query(
    `SELECT id, status FROM trusted_relations
     WHERE id = $1 AND status IN ('active', 'pending_removal')`,
    [existing.relation_id]
  );
  if (relRes.rows.length === 0) {
    throw makeHttpError(409, 'relation_not_active', 'Hubungan orang terpercaya sudah berakhir');
  }

  const nowIso = now.toISOString();
  let updateRes;
  if (action === 'approve') {
    const consumeDeadline = new Date(now.getTime() + policy.APPROVAL_CONSUME_WINDOW_MINUTES * 60 * 1000);
    updateRes = await query(
      `UPDATE unlock_requests
       SET status = 'approved',
           decided_at = $1::timestamptz,
           consume_deadline = $2::timestamptz
       WHERE id = $3
         AND trusted_id = $4
         AND status = 'pending'
         AND expires_at > $1::timestamptz
       RETURNING *`,
      [nowIso, consumeDeadline.toISOString(), requestId, trustedId]
    );
  } else {
    updateRes = await query(
      `UPDATE unlock_requests
       SET status = 'denied',
           decided_at = $1::timestamptz
       WHERE id = $2
         AND trusted_id = $3
         AND status = 'pending'
         AND expires_at > $1::timestamptz
       RETURNING *`,
      [nowIso, requestId, trustedId]
    );
  }

  if (updateRes.rows.length === 0) {
    const code = existing.status === 'expired' ? 'expired' : 'already_decided';
    throw makeHttpError(409, code, 'Permintaan sudah diputuskan atau kedaluwarsa');
  }

  const updated = updateRes.rows[0];
  await notifyUserNeutral(updated.owner_id, 'unlock_decision', {
    request_id: updated.id,
    status: updated.status,
  });
  return updated;
}

async function cancelRequest(requestId, ownerId) {
  const now = getNow();
  await resolveLazyRequestExpirations(ownerId, now);

  const existingRes = await query(
    `SELECT id, owner_id, status FROM unlock_requests WHERE id = $1 AND owner_id = $2`,
    [requestId, ownerId]
  );
  if (existingRes.rows.length === 0) {
    throw makeHttpError(404, 'request_not_found', 'Permintaan tidak ditemukan');
  }

  const updateRes = await query(
    `UPDATE unlock_requests
     SET status = 'cancelled', decided_at = $1::timestamptz
     WHERE id = $2 AND owner_id = $3 AND status = 'pending'
     RETURNING *`,
    [now.toISOString(), requestId, ownerId]
  );
  if (updateRes.rows.length === 0) {
    throw makeHttpError(409, 'request_not_pending', 'Permintaan tidak dapat dibatalkan');
  }
  return updateRes.rows[0];
}

async function consumeRequest(requestId, ownerId, idempotencyKey) {
  const now = getNow();
  await resolveLazyRequestExpirations(ownerId, now);

  const key = String(idempotencyKey || '').trim();
  if (!key || key.length > 128) {
    throw makeHttpError(400, 'invalid_idempotency_key', 'idempotency_key wajib diisi');
  }

  const existingRes = await query(
    `SELECT id, owner_id, status, consume_key, kind, requested_minutes, change_summary, consumed_at
     FROM unlock_requests
     WHERE id = $1 AND owner_id = $2`,
    [requestId, ownerId]
  );
  if (existingRes.rows.length === 0) {
    throw makeHttpError(404, 'request_not_found', 'Permintaan tidak ditemukan');
  }

  // Atomic conditional UPDATE
  const updateRes = await query(
    `UPDATE unlock_requests
     SET status = 'consumed',
         consumed_at = $1::timestamptz,
         consume_key = $2
     WHERE id = $3
       AND owner_id = $4
       AND status = 'approved'
       AND consume_deadline > $1::timestamptz
     RETURNING *`,
    [now.toISOString(), key, requestId, ownerId]
  );

  if (updateRes.rows.length === 1) {
    const row = updateRes.rows[0];
    return {
      id: row.id,
      status: row.status,
      kind: row.kind,
      requested_minutes: row.requested_minutes,
      change_summary: row.change_summary,
      consumed_at: row.consumed_at,
      idempotent_replay: false,
    };
  }

  // Re-check for safe idempotent replay with identical consume_key
  const latestRes = await query(
    `SELECT id, status, consume_key, kind, requested_minutes, change_summary, consumed_at
     FROM unlock_requests
     WHERE id = $1 AND owner_id = $2`,
    [requestId, ownerId]
  );
  const latest = latestRes.rows[0];
  if (latest && latest.status === 'consumed' && latest.consume_key === key) {
    return {
      id: latest.id,
      status: latest.status,
      kind: latest.kind,
      requested_minutes: latest.requested_minutes,
      change_summary: latest.change_summary,
      consumed_at: latest.consumed_at,
      idempotent_replay: true,
    };
  }

  throw makeHttpError(409, 'cannot_consume', 'Permintaan belum disetujui, sudah digunakan, atau batas waktu consume habis');
}

module.exports = {
  resolveLazyRequestExpirations,
  createUnlockRequest,
  getIncomingRequests,
  getMyRequests,
  getRequestById,
  decideRequest,
  cancelRequest,
  consumeRequest,
};
