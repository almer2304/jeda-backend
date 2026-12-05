const { query } = require('../config/database');
const { policy, getWibDayStartUtc } = require('../config/policy');
const { notifyUserNeutral } = require('./device.service');

let _nowProvider = () => new Date();

function setNowProvider(fn) {
  _nowProvider = typeof fn === 'function' ? fn : () => new Date();
}

function getNow() {
  return _nowProvider();
}

function makeHttpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Lazily expires stale invites and completes matured `pending_removal` relations
 * using atomic conditional UPDATEs (no cron required).
 */
async function resolveLazyRelationTransitions(userId, now = getNow()) {
  const nowIso = now.toISOString();
  await query(
    `UPDATE trusted_relations
     SET status = 'expired', ended_at = COALESCE(ended_at, $1::timestamptz)
     WHERE (owner_id = $2 OR trusted_id = $2)
       AND status = 'invited'
       AND invite_expires_at <= $1::timestamptz`,
    [nowIso, userId]
  );

  await query(
    `UPDATE trusted_relations
     SET status = 'revoked', ended_at = COALESCE(ended_at, $1::timestamptz)
     WHERE (owner_id = $2 OR trusted_id = $2)
       AND status = 'pending_removal'
       AND removal_effective_at <= $1::timestamptz`,
    [nowIso, userId]
  );
}

async function inviteTrustedPerson(ownerId, trustedUserId) {
  if (!trustedUserId || ownerId === trustedUserId) {
    throw makeHttpError(400, 'cannot_invite_self', 'Tidak dapat mengundang diri sendiri');
  }

  const now = getNow();
  await resolveLazyRelationTransitions(ownerId, now);
  await resolveLazyRelationTransitions(trustedUserId, now);

  // Verify target user exists & is mutual follower with owner
  const mutualRes = await query(
    `SELECT
       EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2)
       AND EXISTS(SELECT 1 FROM follows WHERE follower_id = $2 AND following_id = $1) AS is_mutual`,
    [ownerId, trustedUserId]
  );
  if (!mutualRes.rows[0]?.is_mutual) {
    throw makeHttpError(400, 'not_mutual_follow', 'Orang terpercaya harus saling follow denganmu terlebih dahulu');
  }

  // Daily invite rate limit per owner (WIB calendar day)
  const dayStartIso = getWibDayStartUtc(now).toISOString();
  const rateRes = await query(
    `SELECT COUNT(*)::int AS cnt FROM trusted_relations
     WHERE owner_id = $1 AND invited_at >= $2::timestamptz`,
    [ownerId, dayStartIso]
  );
  if ((rateRes.rows[0]?.cnt || 0) >= policy.TRUSTED_INVITES_PER_DAY) {
    throw makeHttpError(429, 'invite_rate_limit', 'Batas undangan harian sudah tercapai');
  }

  // Owner cannot have another open relation ('invited', 'active', 'pending_removal')
  const openOwnerRes = await query(
    `SELECT id, status FROM trusted_relations
     WHERE owner_id = $1 AND status IN ('invited', 'active', 'pending_removal')
     LIMIT 1`,
    [ownerId]
  );
  if (openOwnerRes.rows.length > 0) {
    throw makeHttpError(409, 'open_relation_exists', 'Kamu masih memiliki hubungan atau undangan yang terbuka');
  }

  // Recipient capacity check (MAX_OWNERS_PER_TRUSTED)
  const capRes = await query(
    `SELECT COUNT(*)::int AS cnt FROM trusted_relations
     WHERE trusted_id = $1 AND status IN ('invited', 'active', 'pending_removal')`,
    [trustedUserId]
  );
  if ((capRes.rows[0]?.cnt || 0) >= policy.MAX_OWNERS_PER_TRUSTED) {
    throw makeHttpError(409, 'trusted_capacity_full', 'Pengguna ini sudah mencapai batas maksimal orang yang dijaga');
  }

  const expiresAt = new Date(now.getTime() + policy.TRUSTED_INVITE_TTL_DAYS * 24 * 60 * 60 * 1000);
  try {
    const insertRes = await query(
      `INSERT INTO trusted_relations (owner_id, trusted_id, status, invited_at, invite_expires_at)
       VALUES ($1, $2, 'invited', $3::timestamptz, $4::timestamptz)
       RETURNING *`,
      [ownerId, trustedUserId, now.toISOString(), expiresAt.toISOString()]
    );
    const relation = insertRes.rows[0];
    await notifyUserNeutral(trustedUserId, 'trusted_invite', { relation_id: relation.id });
    return relation;
  } catch (err) {
    if (err.code === '23505') {
      throw makeHttpError(409, 'open_relation_exists', 'Kamu masih memiliki hubungan atau undangan yang terbuka');
    }
    throw err;
  }
}

async function getMyTrustedRelations(userId) {
  const now = getNow();
  await resolveLazyRelationTransitions(userId, now);

  const asOwnerRes = await query(
    `SELECT tr.id, tr.owner_id, tr.trusted_id, tr.status, tr.invited_at, tr.invite_expires_at,
            tr.accepted_at, tr.removal_requested_by, tr.removal_effective_at, tr.ended_at,
            u.username AS trusted_username, u.display_name AS trusted_display_name, u.avatar_url AS trusted_avatar_url
     FROM trusted_relations tr
     JOIN users u ON u.id = tr.trusted_id
     WHERE tr.owner_id = $1 AND tr.status IN ('invited', 'active', 'pending_removal')
     ORDER BY tr.invited_at DESC
     LIMIT 1`,
    [userId]
  );

  const asTrustedRes = await query(
    `SELECT tr.id, tr.owner_id, tr.trusted_id, tr.status, tr.invited_at, tr.invite_expires_at,
            tr.accepted_at, tr.removal_requested_by, tr.removal_effective_at, tr.ended_at,
            u.username AS owner_username, u.display_name AS owner_display_name, u.avatar_url AS owner_avatar_url
     FROM trusted_relations tr
     JOIN users u ON u.id = tr.owner_id
     WHERE tr.trusted_id = $1 AND tr.status IN ('invited', 'active', 'pending_removal')
     ORDER BY tr.invited_at DESC`,
    [userId]
  );

  return {
    as_owner: asOwnerRes.rows[0] || null,
    as_trusted: asTrustedRes.rows,
    server_time: now.toISOString(),
  };
}

async function respondToInvite(relationId, trustedId, action) {
  const now = getNow();
  await resolveLazyRelationTransitions(trustedId, now);

  // Anti-IDOR: only trusted_id of this relation may see/respond
  const existingRes = await query(
    `SELECT id, owner_id, trusted_id, status FROM trusted_relations WHERE id = $1 AND trusted_id = $2`,
    [relationId, trustedId]
  );
  if (existingRes.rows.length === 0) {
    throw makeHttpError(404, 'relation_not_found', 'Undangan tidak ditemukan');
  }

  const nowIso = now.toISOString();
  let updateRes;
  if (action === 'accept') {
    updateRes = await query(
      `UPDATE trusted_relations
       SET status = 'active', accepted_at = $1::timestamptz
       WHERE id = $2 AND trusted_id = $3 AND status = 'invited' AND invite_expires_at > $1::timestamptz
       RETURNING *`,
      [nowIso, relationId, trustedId]
    );
  } else {
    updateRes = await query(
      `UPDATE trusted_relations
       SET status = 'declined', ended_at = $1::timestamptz
       WHERE id = $2 AND trusted_id = $3 AND status = 'invited' AND invite_expires_at > $1::timestamptz
       RETURNING *`,
      [nowIso, relationId, trustedId]
    );
  }

  if (updateRes.rows.length === 0) {
    throw makeHttpError(409, 'invite_not_pending_or_expired', 'Undangan sudah tidak aktif atau kedaluwarsa');
  }

  const updated = updateRes.rows[0];
  await notifyUserNeutral(updated.owner_id, 'trusted_invite', {
    relation_id: updated.id,
    status: updated.status,
  });
  return updated;
}

async function cancelInvite(relationId, ownerId) {
  const now = getNow();
  await resolveLazyRelationTransitions(ownerId, now);

  const existingRes = await query(
    `SELECT id, owner_id, status FROM trusted_relations WHERE id = $1 AND owner_id = $2`,
    [relationId, ownerId]
  );
  if (existingRes.rows.length === 0) {
    throw makeHttpError(404, 'relation_not_found', 'Undangan tidak ditemukan');
  }

  const updateRes = await query(
    `UPDATE trusted_relations
     SET status = 'cancelled', ended_at = $1::timestamptz
     WHERE id = $2 AND owner_id = $3 AND status = 'invited'
     RETURNING *`,
    [now.toISOString(), relationId, ownerId]
  );

  if (updateRes.rows.length === 0) {
    throw makeHttpError(409, 'invite_not_cancellable', 'Undangan tidak dapat dibatalkan');
  }
  return updateRes.rows[0];
}

async function requestRemoval(relationId, actorId) {
  const now = getNow();
  await resolveLazyRelationTransitions(actorId, now);

  const existingRes = await query(
    `SELECT id, owner_id, trusted_id, status FROM trusted_relations
     WHERE id = $1 AND (owner_id = $2 OR trusted_id = $2)`,
    [relationId, actorId]
  );
  if (existingRes.rows.length === 0) {
    throw makeHttpError(404, 'relation_not_found', 'Hubungan tidak ditemukan');
  }

  const effectiveAt = new Date(now.getTime() + policy.TRUSTED_REMOVAL_COOLDOWN_HOURS * 60 * 60 * 1000);
  const updateRes = await query(
    `UPDATE trusted_relations
     SET status = 'pending_removal',
         removal_requested_by = $1,
         removal_effective_at = $2::timestamptz
     WHERE id = $3
       AND (owner_id = $1 OR trusted_id = $1)
       AND status = 'active'
     RETURNING *`,
    [actorId, effectiveAt.toISOString(), relationId]
  );

  if (updateRes.rows.length === 0) {
    throw makeHttpError(409, 'relation_not_active', 'Hubungan tidak sedang aktif');
  }

  const updated = updateRes.rows[0];
  const otherUserId = updated.owner_id === actorId ? updated.trusted_id : updated.owner_id;
  await notifyUserNeutral(otherUserId, 'trusted_removal', {
    relation_id: updated.id,
    status: updated.status,
  });
  return updated;
}

async function cancelRemoval(relationId, actorId) {
  const now = getNow();
  await resolveLazyRelationTransitions(actorId, now);

  const existingRes = await query(
    `SELECT id, owner_id, trusted_id, status, removal_requested_by FROM trusted_relations
     WHERE id = $1 AND (owner_id = $2 OR trusted_id = $2)`,
    [relationId, actorId]
  );
  if (existingRes.rows.length === 0) {
    throw makeHttpError(404, 'relation_not_found', 'Hubungan tidak ditemukan');
  }

  const updateRes = await query(
    `UPDATE trusted_relations
     SET status = 'active',
         removal_requested_by = NULL,
         removal_effective_at = NULL
     WHERE id = $1
       AND removal_requested_by = $2
       AND status = 'pending_removal'
       AND removal_effective_at > $3::timestamptz
     RETURNING *`,
    [relationId, actorId, now.toISOString()]
  );

  if (updateRes.rows.length === 0) {
    throw makeHttpError(409, 'removal_cannot_be_cancelled', 'Penghentian hubungan hanya dapat dibatalkan oleh pemohon sebelum efektif');
  }

  const updated = updateRes.rows[0];
  const otherUserId = updated.owner_id === actorId ? updated.trusted_id : updated.owner_id;
  await notifyUserNeutral(otherUserId, 'trusted_removal', {
    relation_id: updated.id,
    status: updated.status,
  });
  return updated;
}

module.exports = {
  setNowProvider,
  getNow,
  resolveLazyRelationTransitions,
  inviteTrustedPerson,
  getMyTrustedRelations,
  respondToInvite,
  cancelInvite,
  requestRemoval,
  cancelRemoval,
};
