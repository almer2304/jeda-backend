const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');

process.env.JWT_SECRET = 'test-only-jwt-secret-for-t15-trusted-person';
process.env.JWT_EXPIRES_IN = '7d';
process.env.ALLOWED_ORIGINS = 'https://jeda-landing-page.vercel.app';
process.env.NODE_ENV = 'test';

// ============================================================================
// In-memory PostgreSQL mock tailored for T15a (3 accounts: owner, trusted, other)
// ============================================================================
const dbState = {
  users: new Map(),
  follows: new Set(), // "followerId->followingId"
  relations: new Map(),
  requests: new Map(),
  devices: new Map(), // "userId::deviceId" -> row
  notifications: [],
  invalidTokensToReturn: new Set(),
};

function resetDbState() {
  dbState.users.clear();
  dbState.follows.clear();
  dbState.relations.clear();
  dbState.requests.clear();
  dbState.devices.clear();
  dbState.notifications.length = 0;
  dbState.invalidTokensToReturn.clear();

  const seedUsers = [
    { id: 'user-owner', username: 'owner_a', display_name: 'Pemilik A', avatar_url: null, token_version: 0, is_email_verified: true },
    { id: 'user-trusted', username: 'trusted_b', display_name: 'Terpercaya B', avatar_url: null, token_version: 0, is_email_verified: true },
    { id: 'user-other', username: 'other_c', display_name: 'Orang Lain C', avatar_url: null, token_version: 0, is_email_verified: true },
  ];
  for (const u of seedUsers) {
    dbState.users.set(u.id, u);
  }
  // owner <-> trusted are mutual followers; other is NOT mutual
  dbState.follows.add('user-owner->user-trusted');
  dbState.follows.add('user-trusted->user-owner');
  dbState.follows.add('user-owner->user-other'); // one-way only
}

const mockDbPath = require.resolve('../src/config/database');
require.cache[mockDbPath] = {
  id: mockDbPath,
  filename: mockDbPath,
  loaded: true,
  exports: {
    testConnection: async () => true,
    getClient: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    query: async (sql, params = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();

      // Auth middleware user lookup
      if (s.includes('FROM users u WHERE u.id = $1') || s.includes('FROM users WHERE id = $1')) {
        const u = dbState.users.get(params[0]);
        return { rows: u ? [{ ...u }] : [] };
      }

      // Notifications insert
      if (s.startsWith('INSERT INTO notifications')) {
        const row = {
          id: crypto.randomUUID(),
          user_id: params[0],
          type: params[1],
          title: params[2],
          body: params[3],
          data: typeof params[4] === 'string' ? JSON.parse(params[4]) : params[4],
          is_read: false,
          created_at: new Date().toISOString(),
        };
        dbState.notifications.push(row);
        return { rows: [row] };
      }

      // Devices upsert
      if (s.startsWith('INSERT INTO devices')) {
        const [userId, deviceId, fcmToken, appVersion, platform] = params;
        const key = `${userId}::${deviceId}`;
        const existing = dbState.devices.get(key);
        const row = {
          id: existing?.id || crypto.randomUUID(),
          user_id: userId,
          device_id: deviceId,
          fcm_token: fcmToken,
          app_version: appVersion,
          platform,
          updated_at: new Date().toISOString(),
        };
        dbState.devices.set(key, row);
        return { rows: [row] };
      }

      // Devices lookup tokens
      if (s.startsWith('SELECT fcm_token FROM devices WHERE user_id = $1')) {
        const rows = [...dbState.devices.values()]
          .filter((d) => d.user_id === params[0] && d.fcm_token)
          .map((d) => ({ fcm_token: d.fcm_token }));
        return { rows };
      }

      // Devices invalidate bad tokens
      if (s.startsWith('UPDATE devices SET fcm_token = NULL')) {
        const [userId, invalidTokens] = params;
        for (const d of dbState.devices.values()) {
          if (d.user_id === userId && invalidTokens.includes(d.fcm_token)) {
            d.fcm_token = null;
          }
        }
        return { rows: [] };
      }

      // Mutual follow check
      if (s.includes('FROM follows WHERE follower_id = $1 AND following_id = $2')) {
        const isMutual =
          dbState.follows.has(`${params[0]}->${params[1]}`) &&
          dbState.follows.has(`${params[1]}->${params[0]}`);
        return { rows: [{ is_mutual: isMutual }] };
      }

      // Lazy expire invites
      if (s.startsWith("UPDATE trusted_relations SET status = 'expired'")) {
        const nowMs = Date.parse(params[0]);
        const uid = params[1];
        for (const rel of dbState.relations.values()) {
          if (
            (rel.owner_id === uid || rel.trusted_id === uid) &&
            rel.status === 'invited' &&
            Date.parse(rel.invite_expires_at) <= nowMs
          ) {
            rel.status = 'expired';
            rel.ended_at = rel.ended_at || params[0];
          }
        }
        return { rows: [] };
      }

      // Lazy revoke pending_removal
      if (s.startsWith("UPDATE trusted_relations SET status = 'revoked'")) {
        const nowMs = Date.parse(params[0]);
        const uid = params[1];
        for (const rel of dbState.relations.values()) {
          if (
            (rel.owner_id === uid || rel.trusted_id === uid) &&
            rel.status === 'pending_removal' &&
            Date.parse(rel.removal_effective_at) <= nowMs
          ) {
            rel.status = 'revoked';
            rel.ended_at = rel.ended_at || params[0];
          }
        }
        return { rows: [] };
      }

      // Invite daily rate limit count
      if (s.startsWith('SELECT COUNT(*)::int AS cnt FROM trusted_relations WHERE owner_id = $1 AND invited_at >=')) {
        const dayStartMs = Date.parse(params[1]);
        const cnt = [...dbState.relations.values()].filter(
          (r) => r.owner_id === params[0] && Date.parse(r.invited_at) >= dayStartMs
        ).length;
        return { rows: [{ cnt }] };
      }

      // Owner open relation check
      if (s.startsWith("SELECT id, status FROM trusted_relations WHERE owner_id = $1 AND status IN ('invited', 'active', 'pending_removal')")) {
        const found = [...dbState.relations.values()].find(
          (r) => r.owner_id === params[0] && ['invited', 'active', 'pending_removal'].includes(r.status)
        );
        return { rows: found ? [{ id: found.id, status: found.status }] : [] };
      }

      // Trusted capacity check
      if (s.startsWith("SELECT COUNT(*)::int AS cnt FROM trusted_relations WHERE trusted_id = $1 AND status IN ('invited', 'active', 'pending_removal')")) {
        const cnt = [...dbState.relations.values()].filter(
          (r) => r.trusted_id === params[0] && ['invited', 'active', 'pending_removal'].includes(r.status)
        ).length;
        return { rows: [{ cnt }] };
      }

      // Insert trusted_relations
      if (s.startsWith('INSERT INTO trusted_relations')) {
        const [ownerId, trustedId, invitedAt, inviteExpiresAt] = params;
        const openDup = [...dbState.relations.values()].find(
          (r) => r.owner_id === ownerId && ['invited', 'active', 'pending_removal'].includes(r.status)
        );
        if (openDup) {
          const e = new Error('duplicate key');
          e.code = '23505';
          throw e;
        }
        const row = {
          id: crypto.randomUUID(),
          owner_id: ownerId,
          trusted_id: trustedId,
          status: 'invited',
          invited_at: invitedAt,
          invite_expires_at: inviteExpiresAt,
          accepted_at: null,
          removal_requested_by: null,
          removal_effective_at: null,
          ended_at: null,
        };
        dbState.relations.set(row.id, row);
        return { rows: [{ ...row }] };
      }

      // GET /trusted/me as_owner
      if (s.includes('FROM trusted_relations tr JOIN users u ON u.id = tr.trusted_id WHERE tr.owner_id = $1')) {
        const rows = [...dbState.relations.values()]
          .filter((r) => r.owner_id === params[0] && ['invited', 'active', 'pending_removal'].includes(r.status))
          .sort((a, b) => Date.parse(b.invited_at) - Date.parse(a.invited_at))
          .slice(0, 1)
          .map((r) => {
            const u = dbState.users.get(r.trusted_id);
            return {
              ...r,
              trusted_username: u?.username,
              trusted_display_name: u?.display_name,
              trusted_avatar_url: u?.avatar_url,
            };
          });
        return { rows };
      }

      // GET /trusted/me as_trusted
      if (s.includes('FROM trusted_relations tr JOIN users u ON u.id = tr.owner_id WHERE tr.trusted_id = $1')) {
        const rows = [...dbState.relations.values()]
          .filter((r) => r.trusted_id === params[0] && ['invited', 'active', 'pending_removal'].includes(r.status))
          .sort((a, b) => Date.parse(b.invited_at) - Date.parse(a.invited_at))
          .map((r) => {
            const u = dbState.users.get(r.owner_id);
            return {
              ...r,
              owner_username: u?.username,
              owner_display_name: u?.display_name,
              owner_avatar_url: u?.avatar_url,
            };
          });
        return { rows };
      }

      // Relation existence checks
      if (s.startsWith('SELECT id, owner_id, trusted_id, status FROM trusted_relations WHERE id = $1 AND trusted_id = $2')) {
        const r = dbState.relations.get(params[0]);
        return { rows: r && r.trusted_id === params[1] ? [{ ...r }] : [] };
      }
      if (s.startsWith('SELECT id, owner_id, status FROM trusted_relations WHERE id = $1 AND owner_id = $2')) {
        const r = dbState.relations.get(params[0]);
        return { rows: r && r.owner_id === params[1] ? [{ ...r }] : [] };
      }
      if (s.startsWith('SELECT id, owner_id, trusted_id, status FROM trusted_relations WHERE id = $1 AND (owner_id = $2 OR trusted_id = $2)')) {
        const r = dbState.relations.get(params[0]);
        return { rows: r && (r.owner_id === params[1] || r.trusted_id === params[1]) ? [{ ...r }] : [] };
      }
      if (s.startsWith('SELECT id, owner_id, trusted_id, status, removal_requested_by FROM trusted_relations WHERE id = $1')) {
        const r = dbState.relations.get(params[0]);
        return { rows: r && (r.owner_id === params[1] || r.trusted_id === params[1]) ? [{ ...r }] : [] };
      }
      if (s.startsWith("SELECT id, trusted_id, status FROM trusted_relations WHERE owner_id = $1 AND status IN ('active', 'pending_removal')")) {
        const found = [...dbState.relations.values()].find(
          (r) => r.owner_id === params[0] && ['active', 'pending_removal'].includes(r.status)
        );
        return { rows: found ? [{ ...found }] : [] };
      }
      if (s.startsWith("SELECT id, status FROM trusted_relations WHERE id = $1 AND status IN ('active', 'pending_removal')")) {
        const r = dbState.relations.get(params[0]);
        return { rows: r && ['active', 'pending_removal'].includes(r.status) ? [{ ...r }] : [] };
      }

      // Accept / decline invite
      if (s.startsWith("UPDATE trusted_relations SET status = 'active', accepted_at = $1")) {
        const [nowIso, id, trustedId] = params;
        const r = dbState.relations.get(id);
        if (r && r.trusted_id === trustedId && r.status === 'invited' && Date.parse(r.invite_expires_at) > Date.parse(nowIso)) {
          r.status = 'active';
          r.accepted_at = nowIso;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }
      if (s.startsWith("UPDATE trusted_relations SET status = 'declined', ended_at = $1")) {
        const [nowIso, id, trustedId] = params;
        const r = dbState.relations.get(id);
        if (r && r.trusted_id === trustedId && r.status === 'invited' && Date.parse(r.invite_expires_at) > Date.parse(nowIso)) {
          r.status = 'declined';
          r.ended_at = nowIso;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }

      // Cancel invite
      if (s.startsWith("UPDATE trusted_relations SET status = 'cancelled', ended_at = $1")) {
        const [nowIso, id, ownerId] = params;
        const r = dbState.relations.get(id);
        if (r && r.owner_id === ownerId && r.status === 'invited') {
          r.status = 'cancelled';
          r.ended_at = nowIso;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }

      // Request removal
      if (s.startsWith("UPDATE trusted_relations SET status = 'pending_removal'")) {
        const [actorId, effectiveAt, id] = params;
        const r = dbState.relations.get(id);
        if (r && (r.owner_id === actorId || r.trusted_id === actorId) && r.status === 'active') {
          r.status = 'pending_removal';
          r.removal_requested_by = actorId;
          r.removal_effective_at = effectiveAt;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }

      // Cancel removal
      if (s.startsWith("UPDATE trusted_relations SET status = 'active', removal_requested_by = NULL")) {
        const [id, actorId, nowIso] = params;
        const r = dbState.relations.get(id);
        if (
          r &&
          r.removal_requested_by === actorId &&
          r.status === 'pending_removal' &&
          Date.parse(r.removal_effective_at) > Date.parse(nowIso)
        ) {
          r.status = 'active';
          r.removal_requested_by = null;
          r.removal_effective_at = null;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }

      // Lazy expire unlock_requests
      if (s.startsWith("UPDATE unlock_requests SET status = 'expired' WHERE (owner_id = $1 OR trusted_id = $1) AND status = 'pending'")) {
        const [uid, nowIso] = params;
        const nowMs = Date.parse(nowIso);
        for (const req of dbState.requests.values()) {
          if ((req.owner_id === uid || req.trusted_id === uid) && req.status === 'pending' && Date.parse(req.expires_at) <= nowMs) {
            req.status = 'expired';
          }
        }
        return { rows: [] };
      }
      if (s.startsWith("UPDATE unlock_requests SET status = 'expired' WHERE (owner_id = $1 OR trusted_id = $1) AND status = 'approved'")) {
        const [uid, nowIso] = params;
        const nowMs = Date.parse(nowIso);
        for (const req of dbState.requests.values()) {
          if ((req.owner_id === uid || req.trusted_id === uid) && req.status === 'approved' && Date.parse(req.consume_deadline) <= nowMs) {
            req.status = 'expired';
          }
        }
        return { rows: [] };
      }

      // Prune old unlock_requests
      if (s.startsWith('DELETE FROM unlock_requests')) {
        const cutoffMs = Date.parse(params[0]);
        for (const [id, req] of dbState.requests.entries()) {
          if (Date.parse(req.created_at) < cutoffMs) {
            dbState.requests.delete(id);
          }
        }
        return { rows: [] };
      }

      // Daily unlock_requests count
      if (s.startsWith('SELECT COUNT(*)::int AS cnt FROM unlock_requests WHERE owner_id = $1 AND created_at >=')) {
        const dayStartMs = Date.parse(params[1]);
        const cnt = [...dbState.requests.values()].filter(
          (r) => r.owner_id === params[0] && Date.parse(r.created_at) >= dayStartMs
        ).length;
        return { rows: [{ cnt }] };
      }

      // Pending unlock_requests check
      if (s.startsWith("SELECT id FROM unlock_requests WHERE owner_id = $1 AND status = 'pending'")) {
        const found = [...dbState.requests.values()].find((r) => r.owner_id === params[0] && r.status === 'pending');
        return { rows: found ? [{ id: found.id }] : [] };
      }

      // Insert unlock_requests
      if (s.startsWith('INSERT INTO unlock_requests')) {
        const [ownerId, trustedId, relationId, kind, appLabel, requestedMinutes, changeSummary, reason, createdAt, expiresAt] = params;
        const row = {
          id: crypto.randomUUID(),
          owner_id: ownerId,
          trusted_id: trustedId,
          relation_id: relationId,
          kind,
          app_label: appLabel,
          requested_minutes: requestedMinutes,
          change_summary: changeSummary,
          reason,
          status: 'pending',
          created_at: createdAt,
          expires_at: expiresAt,
          decided_at: null,
          consume_deadline: null,
          consumed_at: null,
          consume_key: null,
        };
        dbState.requests.set(row.id, row);
        return { rows: [{ ...row }] };
      }

      // Incoming unlock_requests
      if (s.includes('FROM unlock_requests r JOIN users u ON u.id = r.owner_id WHERE r.trusted_id = $1')) {
        const trustedId = params[0];
        const statusFilter = params[1];
        const rows = [...dbState.requests.values()]
          .filter((r) => r.trusted_id === trustedId && (!statusFilter || r.status === statusFilter))
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
          .map((r) => {
            const u = dbState.users.get(r.owner_id);
            return {
              ...r,
              owner_username: u?.username,
              owner_display_name: u?.display_name,
              owner_avatar_url: u?.avatar_url,
            };
          });
        return { rows };
      }

      // My unlock_requests
      if (s.includes('FROM unlock_requests r WHERE r.owner_id = $1')) {
        const rows = [...dbState.requests.values()]
          .filter((r) => r.owner_id === params[0])
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
          .slice(0, params[1]);
        return { rows };
      }

      // Get single unlock_request by id (participant only)
      if (s.includes('FROM unlock_requests r JOIN users uo ON uo.id = r.owner_id JOIN users ut ON ut.id = r.trusted_id WHERE r.id = $1')) {
        const r = dbState.requests.get(params[0]);
        if (!r || (r.owner_id !== params[1] && r.trusted_id !== params[1])) {
          return { rows: [] };
        }
        const uo = dbState.users.get(r.owner_id);
        const ut = dbState.users.get(r.trusted_id);
        return {
          rows: [{
            ...r,
            owner_username: uo?.username,
            owner_display_name: uo?.display_name,
            trusted_username: ut?.username,
            trusted_display_name: ut?.display_name,
          }],
        };
      }

      // Existence checks for decision / cancel / consume
      if (s.startsWith('SELECT id, owner_id, trusted_id, relation_id, status, expires_at FROM unlock_requests WHERE id = $1 AND trusted_id = $2')) {
        const r = dbState.requests.get(params[0]);
        return { rows: r && r.trusted_id === params[1] ? [{ ...r }] : [] };
      }
      if (s.startsWith('SELECT id, owner_id, status FROM unlock_requests WHERE id = $1 AND owner_id = $2')) {
        const r = dbState.requests.get(params[0]);
        return { rows: r && r.owner_id === params[1] ? [{ ...r }] : [] };
      }
      if (s.includes('consume_key, kind, requested_minutes, change_summary, consumed_at FROM unlock_requests WHERE id = $1 AND owner_id = $2')) {
        const r = dbState.requests.get(params[0]);
        return { rows: r && r.owner_id === params[1] ? [{ ...r }] : [] };
      }

      // Atomic approve
      if (s.startsWith("UPDATE unlock_requests SET status = 'approved'")) {
        const [nowIso, consumeDeadline, id, trustedId] = params;
        const r = dbState.requests.get(id);
        if (r && r.trusted_id === trustedId && r.status === 'pending' && Date.parse(r.expires_at) > Date.parse(nowIso)) {
          r.status = 'approved';
          r.decided_at = nowIso;
          r.consume_deadline = consumeDeadline;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }

      // Atomic deny
      if (s.startsWith("UPDATE unlock_requests SET status = 'denied'")) {
        const [nowIso, id, trustedId] = params;
        const r = dbState.requests.get(id);
        if (r && r.trusted_id === trustedId && r.status === 'pending' && Date.parse(r.expires_at) > Date.parse(nowIso)) {
          r.status = 'denied';
          r.decided_at = nowIso;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }

      // Atomic cancel
      if (s.startsWith("UPDATE unlock_requests SET status = 'cancelled'")) {
        const [nowIso, id, ownerId] = params;
        const r = dbState.requests.get(id);
        if (r && r.owner_id === ownerId && r.status === 'pending') {
          r.status = 'cancelled';
          r.decided_at = nowIso;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }

      // Atomic consume
      if (s.startsWith("UPDATE unlock_requests SET status = 'consumed'")) {
        const [nowIso, key, id, ownerId] = params;
        const r = dbState.requests.get(id);
        if (r && r.owner_id === ownerId && r.status === 'approved' && Date.parse(r.consume_deadline) > Date.parse(nowIso)) {
          r.status = 'consumed';
          r.consumed_at = nowIso;
          r.consume_key = key;
          return { rows: [{ ...r }] };
        }
        return { rows: [] };
      }

      return { rows: [] };
    },
  },
};

// Mock Firebase push delivery (captures payloads & simulates invalid token cleanup)
const sentPushes = [];
const mockFirebasePath = require.resolve('../src/config/firebase');
require.cache[mockFirebasePath] = {
  id: mockFirebasePath,
  filename: mockFirebasePath,
  loaded: true,
  exports: {
    initializeFirebase: () => {},
    verifyGoogleToken: async () => ({ uid: 'g', email: 'g@example.com' }),
    sendNeutralPushToTokens: async (tokens, payload) => {
      sentPushes.push({ tokens, payload });
      const invalidTokens = tokens.filter((t) => dbState.invalidTokensToReturn.has(t));
      return { sentCount: tokens.length - invalidTokens.length, invalidTokens };
    },
  },
};

const app = require('../src/index');
const { generateToken } = require('../src/middleware/auth');
const trustedService = require('../src/services/trusted.service');

const ownerToken = generateToken('user-owner', 0);
const trustedToken = generateToken('user-trusted', 0);
const otherToken = generateToken('user-other', 0);

const BASE_TIME = new Date('2026-12-05T03:00:00.000Z'); // 10:00 WIB

test.beforeEach(() => {
  resetDbState();
  sentPushes.length = 0;
  trustedService.setNowProvider(() => new Date(BASE_TIME.getTime()));
});

test('T15a Invitations: mutual-only, no self-invite, single open relation, expiry, anti-IDOR, & daily rate limit', async () => {
  // 1. Self-invite rejected (400)
  const selfRes = await request(app)
    .post('/api/trusted/invite')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ trusted_user_id: 'user-owner' });
  assert.equal(selfRes.status, 400);

  // 2. Non-mutual follow rejected (400)
  const nonMutualRes = await request(app)
    .post('/api/trusted/invite')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ trusted_user_id: 'user-other' });
  assert.equal(nonMutualRes.status, 400);
  assert.equal(nonMutualRes.body.code, 'not_mutual_follow');

  // 3. Valid invite to mutual friend -> 201 + neutral notification
  const invRes = await request(app)
    .post('/api/trusted/invite')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ trusted_user_id: 'user-trusted' });
  assert.equal(invRes.status, 201);
  const relId = invRes.body.relation.id;
  assert.equal(invRes.body.relation.status, 'invited');
  assert.equal(dbState.notifications.length, 1);
  assert.equal(dbState.notifications[0].body, 'Ada undangan baru di Jeda.');

  // 4. Second invite while one is open -> 409
  const dupRes = await request(app)
    .post('/api/trusted/invite')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ trusted_user_id: 'user-trusted' });
  assert.equal(dupRes.status, 409);

  // 5. Third party ('other') cannot respond to invite -> 404
  const idorRespond = await request(app)
    .post(`/api/trusted/${relId}/respond`)
    .set('Authorization', `Bearer ${otherToken}`)
    .send({ action: 'accept' });
  assert.equal(idorRespond.status, 404);

  // 6. Expired invite (>7 days) cannot be accepted -> 409
  trustedService.setNowProvider(() => new Date(BASE_TIME.getTime() + 8 * 24 * 60 * 60 * 1000));
  const expiredAccept = await request(app)
    .post(`/api/trusted/${relId}/respond`)
    .set('Authorization', `Bearer ${trustedToken}`)
    .send({ action: 'accept' });
  assert.equal(expiredAccept.status, 409);

  // 7. Rate limit: 5 invites per WIB day, 6th returns 429
  const rateDay = new Date('2026-12-20T03:00:00.000Z');
  trustedService.setNowProvider(() => new Date(rateDay.getTime()));
  for (let i = 1; i <= 5; i++) {
    const r = await request(app)
      .post('/api/trusted/invite')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ trusted_user_id: 'user-trusted' });
    assert.equal(r.status, 201);
    const cancel = await request(app)
      .post(`/api/trusted/${r.body.relation.id}/cancel-invite`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assert.equal(cancel.status, 200);
  }
  const sixth = await request(app)
    .post('/api/trusted/invite')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ trusted_user_id: 'user-trusted' });
  assert.equal(sixth.status, 429);
});

test('T15a Relations: 72h pending_removal cooldown, requester-only cancel, no auto-approve on trusted removal, & lazy revoke', async () => {
  const inv = await request(app)
    .post('/api/trusted/invite')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ trusted_user_id: 'user-trusted' });
  const relId = inv.body.relation.id;

  const acc = await request(app)
    .post(`/api/trusted/${relId}/respond`)
    .set('Authorization', `Bearer ${trustedToken}`)
    .send({ action: 'accept' });
  assert.equal(acc.status, 200);
  assert.equal(acc.body.relation.status, 'active');

  // Create a pending unlock request before trusted initiates removal
  const reqCreated = await request(app)
    .post('/api/unlock-requests')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({
      kind: 'temp_pass',
      app_label: 'Instagram',
      requested_minutes: 30, // server must force 10 for temp_pass
      reason: 'Saya perlu membalas pesan penting dari dosen pembimbing',
    });
  assert.equal(reqCreated.status, 201);
  assert.equal(reqCreated.body.request.requested_minutes, 10);

  // Trusted person initiates removal -> pending_removal (+72h), does NOT auto-approve pending request
  const rem = await request(app)
    .post(`/api/trusted/${relId}/remove`)
    .set('Authorization', `Bearer ${trustedToken}`);
  assert.equal(rem.status, 200);
  assert.equal(rem.body.relation.status, 'pending_removal');
  assert.equal(rem.body.relation.removal_requested_by, 'user-trusted');

  const checkPending = await request(app)
    .get(`/api/unlock-requests/${reqCreated.body.request.id}`)
    .set('Authorization', `Bearer ${ownerToken}`);
  assert.equal(checkPending.status, 200);
  assert.equal(checkPending.body.request.status, 'pending');

  // Owner cannot invite someone else while pending_removal -> 409
  const invDuringRemoval = await request(app)
    .post('/api/trusted/invite')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ trusted_user_id: 'user-trusted' });
  assert.equal(invDuringRemoval.status, 409);

  // Owner (non-requester) cannot cancel removal -> 409
  const wrongCancel = await request(app)
    .post(`/api/trusted/${relId}/cancel-removal`)
    .set('Authorization', `Bearer ${ownerToken}`);
  assert.equal(wrongCancel.status, 409);

  // Trusted (requester) CAN cancel removal -> back to active
  const rightCancel = await request(app)
    .post(`/api/trusted/${relId}/cancel-removal`)
    .set('Authorization', `Bearer ${trustedToken}`);
  assert.equal(rightCancel.status, 200);
  assert.equal(rightCancel.body.relation.status, 'active');

  // Initiate removal again and advance clock +73 hours -> lazy transition to revoked, owner returns to Mandiri
  await request(app)
    .post(`/api/trusted/${relId}/remove`)
    .set('Authorization', `Bearer ${ownerToken}`);
  trustedService.setNowProvider(() => new Date(BASE_TIME.getTime() + 73 * 60 * 60 * 1000));

  const meAfter = await request(app)
    .get('/api/trusted/me')
    .set('Authorization', `Bearer ${ownerToken}`);
  assert.equal(meAfter.status, 200);
  assert.equal(meAfter.body.as_owner, null);

  // Third party GET /trusted/me never exposes owner/trusted data
  const otherMe = await request(app)
    .get('/api/trusted/me')
    .set('Authorization', `Bearer ${otherToken}`);
  assert.equal(otherMe.status, 200);
  assert.equal(otherMe.body.as_owner, null);
  assert.deepEqual(otherMe.body.as_trusted, []);
});

test('T15a Unlock Requests: full approval + atomic idempotent consume, anti-IDOR 404s, double-decision 409, expiry, & daily cap', async () => {
  // 1. Without active relation -> 409 no_active_relation
  const noRel = await request(app)
    .post('/api/unlock-requests')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({
      kind: 'temp_pass',
      app_label: 'TikTok',
      reason: 'Alasan cukup panjang lebih dari lima belas huruf',
    });
  assert.equal(noRel.status, 409);
  assert.equal(noRel.body.code, 'no_active_relation');

  // Establish active relation + register device with an invalid token to verify cleanup
  await request(app)
    .post('/api/devices/register')
    .set('Authorization', `Bearer ${trustedToken}`)
    .send({ device_id: 'dev-trusted-1', fcm_token: 'stale-fcm-token', app_version: '1.0.0' });
  dbState.invalidTokensToReturn.add('stale-fcm-token');

  const inv = await request(app)
    .post('/api/trusted/invite')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ trusted_user_id: 'user-trusted' });
  await request(app)
    .post(`/api/trusted/${inv.body.relation.id}/respond`)
    .set('Authorization', `Bearer ${trustedToken}`)
    .send({ action: 'accept' });

  // Stale token was cleaned up automatically after push reported invalid
  assert.equal(dbState.devices.get('user-trusted::dev-trusted-1').fcm_token, null);

  // 2. Reason too short -> 400
  const shortReason = await request(app)
    .post('/api/unlock-requests')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ kind: 'temp_pass', app_label: 'TikTok', reason: 'pendek' });
  assert.equal(shortReason.status, 400);

  // 3. Valid loosen_rule request -> 201; notification is neutral and leaks NO reason
  const secretReason = 'Alasan pribadi sensitif yang tidak boleh bocor ke push';
  const createRes = await request(app)
    .post('/api/unlock-requests')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({
      kind: 'loosen_rule',
      app_label: 'TikTok',
      change_summary: 'Mengubah jadwal TikTok: 19:00–16:00 → 22:00–04:00',
      reason: secretReason,
    });
  assert.equal(createRes.status, 201);
  const reqId = createRes.body.request.id;

  const latestNotif = dbState.notifications[dbState.notifications.length - 1];
  assert.equal(latestNotif.body, 'Ada permintaan baru di Jeda.');
  assert.equal(JSON.stringify(latestNotif).includes(secretReason), false);

  // 4. Second pending request -> 409
  const secondPending = await request(app)
    .post('/api/unlock-requests')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ kind: 'temp_pass', app_label: 'TikTok', reason: 'Alasan kedua yang valid dan cukup panjang' });
  assert.equal(secondPending.status, 409);

  // 5. Anti-IDOR: owner cannot self-approve (404), stranger ('other') gets 404 on GET/decision/cancel/consume
  assert.equal(
    (await request(app).post(`/api/unlock-requests/${reqId}/decision`).set('Authorization', `Bearer ${ownerToken}`).send({ action: 'approve' })).status,
    404
  );
  assert.equal(
    (await request(app).get(`/api/unlock-requests/${reqId}`).set('Authorization', `Bearer ${otherToken}`)).status,
    404
  );
  assert.equal(
    (await request(app).post(`/api/unlock-requests/${reqId}/decision`).set('Authorization', `Bearer ${otherToken}`).send({ action: 'approve' })).status,
    404
  );
  assert.equal(
    (await request(app).post(`/api/unlock-requests/${reqId}/cancel`).set('Authorization', `Bearer ${otherToken}`)).status,
    404
  );
  assert.equal(
    (await request(app).post(`/api/unlock-requests/${reqId}/consume`).set('Authorization', `Bearer ${otherToken}`).send({ idempotency_key: 'k1' })).status,
    404
  );

  // 6. Consume before approved -> 409
  const earlyConsume = await request(app)
    .post(`/api/unlock-requests/${reqId}/consume`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ idempotency_key: 'key-1' });
  assert.equal(earlyConsume.status, 409);

  // 7. Trusted approves -> 200; double decision -> 409
  const approveRes = await request(app)
    .post(`/api/unlock-requests/${reqId}/decision`)
    .set('Authorization', `Bearer ${trustedToken}`)
    .send({ action: 'approve' });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.body.request.status, 'approved');

  const doubleDecision = await request(app)
    .post(`/api/unlock-requests/${reqId}/decision`)
    .set('Authorization', `Bearer ${trustedToken}`)
    .send({ action: 'deny' });
  assert.equal(doubleDecision.status, 409);

  // 8. Consume with key-1 -> 200; replay with SAME key-1 -> 200 idempotent; consume with DIFFERENT key-2 -> 409
  const consume1 = await request(app)
    .post(`/api/unlock-requests/${reqId}/consume`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ idempotency_key: 'key-1' });
  assert.equal(consume1.status, 200);
  assert.equal(consume1.body.status, 'consumed');
  assert.equal(consume1.body.idempotent_replay, false);
  assert.equal(consume1.body.kind, 'loosen_rule');

  const consumeReplay = await request(app)
    .post(`/api/unlock-requests/${reqId}/consume`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ idempotency_key: 'key-1' });
  assert.equal(consumeReplay.status, 200);
  assert.equal(consumeReplay.body.idempotent_replay, true);

  const consumeDiffKey = await request(app)
    .post(`/api/unlock-requests/${reqId}/consume`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ idempotency_key: 'key-2' });
  assert.equal(consumeDiffKey.status, 409);

  // 9. Request expiry (>15 min) cannot be approved -> 409
  const r2 = await request(app)
    .post('/api/unlock-requests')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ kind: 'temp_pass', app_label: 'Instagram', reason: 'Permintaan kedua untuk uji kedaluwarsa 15 menit' });
  assert.equal(r2.status, 201);
  trustedService.setNowProvider(() => new Date(BASE_TIME.getTime() + 16 * 60 * 1000));
  const lateApprove = await request(app)
    .post(`/api/unlock-requests/${r2.body.request.id}/decision`)
    .set('Authorization', `Bearer ${trustedToken}`)
    .send({ action: 'approve' });
  assert.equal(lateApprove.status, 409);

  // 10. Consume after consume_deadline (>10 min) -> 409
  const r3 = await request(app)
    .post('/api/unlock-requests')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ kind: 'temp_pass', app_label: 'Instagram', reason: 'Permintaan ketiga untuk uji batas waktu consume' });
  assert.equal(r3.status, 201);
  const app3 = await request(app)
    .post(`/api/unlock-requests/${r3.body.request.id}/decision`)
    .set('Authorization', `Bearer ${trustedToken}`)
    .send({ action: 'approve' });
  assert.equal(app3.status, 200);
  trustedService.setNowProvider(() => new Date(BASE_TIME.getTime() + 27 * 60 * 1000));
  const lateConsume = await request(app)
    .post(`/api/unlock-requests/${r3.body.request.id}/consume`)
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ idempotency_key: 'late-key' });
  assert.equal(lateConsume.status, 409);

  // 11. Daily limit (5 requests/day WIB): we already created 3 today -> create 4 & 5, 6th returns 429
  for (let i = 4; i <= 5; i++) {
    const ri = await request(app)
      .post('/api/unlock-requests')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ kind: 'temp_pass', app_label: 'YouTube', reason: `Permintaan harian ke-${i} yang panjangnya valid` });
    assert.equal(ri.status, 201);
    await request(app)
      .post(`/api/unlock-requests/${ri.body.request.id}/cancel`)
      .set('Authorization', `Bearer ${ownerToken}`);
  }
  const sixthReq = await request(app)
    .post('/api/unlock-requests')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ kind: 'temp_pass', app_label: 'YouTube', reason: 'Permintaan keenam hari ini harus kena rate limit' });
  assert.equal(sixthReq.status, 429);
});
