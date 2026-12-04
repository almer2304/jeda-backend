const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

// Configure isolated test env before loading app modules
process.env.JWT_SECRET = 'test-only-jwt-secret-for-supertest';
process.env.JWT_EXPIRES_IN = '7d';
process.env.NODE_ENV = 'test';

// In-memory state simulating PostgreSQL tables for deterministic security tests
const validOtpPlain = '654321';
const validOtpHash = crypto.createHash('sha256').update(validOtpPlain).digest('hex');

const dbState = {
  users: new Map(),
  challenges: new Map(),
  participants: [],
  rateLimits: new Map(),
};

function seedFixtures() {
  dbState.users.clear();
  dbState.challenges.clear();
  dbState.participants = [];
  dbState.rateLimits.clear();

  const passwordHash = bcrypt.hashSync('Password123!', 10);

  dbState.users.set('user-a', {
    id: 'user-a',
    email: 'a@example.com',
    username: 'account_a',
    display_name: 'Account A',
    avatar_url: null,
    bio: 'Bio A',
    password_hash: passwordHash,
    is_email_verified: true,
    otp_code: validOtpHash,
    otp_expires: new Date(Date.now() + 10 * 60 * 1000),
    otp_attempts: 0,
    token_version: 0,
    total_points: 100,
    total_forced_opens: 0,
    longest_streak_days: 5,
    current_streak_days: 3,
    created_at: new Date(),
  });

  dbState.users.set('user-b', {
    id: 'user-b',
    email: 'b@example.com',
    username: 'account_b',
    display_name: 'Account B',
    avatar_url: null,
    bio: 'Bio B',
    password_hash: passwordHash,
    is_email_verified: false, // Unverified to test loginManual gate
    otp_code: null,
    otp_expires: null,
    otp_attempts: 0,
    token_version: 0,
    total_points: 200,
    total_forced_opens: 1,
    longest_streak_days: 7,
    current_streak_days: 7,
    created_at: new Date(),
  });

  dbState.challenges.set('challenge-b-private', {
    id: 'challenge-b-private',
    creator_id: 'user-b',
    title: 'Private Detox B',
    description: 'Only for B',
    package_name: 'com.instagram.android',
    app_name: 'Instagram',
    duration_hours: 24,
    challenge_type: 'private',
    status: 'active',
    creator_username: 'account_b',
    creator_name: 'Account B',
    creator_avatar: null,
  });

  dbState.participants.push({
    challenge_id: 'challenge-b-private',
    user_id: 'user-b',
    status: 'accepted',
    forced_open_count: 0,
  });
}

// Inject deterministic DB mock before requiring Express app
const dbModulePath = require.resolve('../src/config/database');
require.cache[dbModulePath] = {
  id: dbModulePath,
  filename: dbModulePath,
  loaded: true,
  exports: {
    testConnection: async () => true,
    getClient: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
    query: async (sql, params = []) => {
      const s = sql.trim();

      // Rate limiter upsert
      if (s.startsWith('INSERT INTO auth_rate_limits')) {
        const key = params[0];
        const next = (dbState.rateLimits.get(key) || 0) + 1;
        dbState.rateLimits.set(key, next);
        return { rows: [{ count: next }] };
      }

      // Streak update (legacy no-op)
      if (s.startsWith('WITH yesterday_violations')) {
        return { rows: [] };
      }

      // Streak Stage 2 client sync
      if (s.includes('SET current_streak_days = $1')) {
        const u = dbState.users.get(params[3]);
        if (u) {
          u.current_streak_days = params[0];
          u.longest_streak_days = Math.max(u.longest_streak_days || 0, params[1]);
          u.last_streak_date = params[2];
          return {
            rows: [{
              current_streak_days: u.current_streak_days,
              longest_streak_days: u.longest_streak_days,
              last_streak_date: u.last_streak_date,
            }],
          };
        }
        return { rows: [] };
      }

      // Auth middleware / profile lookup by user id
      if (s.includes('FROM users u WHERE u.id = $1')) {
        const u = dbState.users.get(params[0]);
        return { rows: u ? [{ ...u, followers_count: 0, following_count: 0 }] : [] };
      }

      // Login lookup by email or username
      if (s.includes('SELECT * FROM users WHERE email = $1 OR username = $1')) {
        const id = params[0];
        const found = [...dbState.users.values()].find((u) => u.email === id || u.username === id);
        return { rows: found ? [{ ...found }] : [] };
      }

      // OTP lookup by email
      if (s.includes('SELECT * FROM users WHERE email = $1')) {
        const found = [...dbState.users.values()].find((u) => u.email === params[0]);
        return { rows: found ? [{ ...found }] : [] };
      }

      // OTP attempt increment
      if (s.startsWith('UPDATE users SET otp_attempts = $1 WHERE id = $2')) {
        const u = dbState.users.get(params[1]);
        if (u) u.otp_attempts = params[0];
        return { rows: [] };
      }

      // OTP invalidation
      if (s.includes('SET otp_code = NULL, otp_expires = NULL, otp_attempts = 0 WHERE id = $1')) {
        const u = dbState.users.get(params[0]);
        if (u) {
          u.otp_code = null;
          u.otp_expires = null;
          u.otp_attempts = 0;
        }
        return { rows: [] };
      }

      // OTP verified
      if (s.includes('SET is_email_verified = true, otp_code = NULL')) {
        const u = dbState.users.get(params[0]);
        if (u) {
          u.is_email_verified = true;
          u.otp_code = null;
          u.otp_expires = null;
          u.otp_attempts = 0;
        }
        return { rows: u ? [{ ...u }] : [] };
      }

      // Logout token_version increment
      if (s.includes('SET token_version = COALESCE(token_version, 0) + 1 WHERE id = $1')) {
        const u = dbState.users.get(params[0]);
        if (u) u.token_version = (u.token_version || 0) + 1;
        return { rows: [] };
      }

      // Public profile count & badges
      if (s.includes('SELECT COUNT(*)::int as cnt FROM locked_apps')) {
        return { rows: [{ cnt: 2 }] };
      }
      if (s.includes('FROM user_badges ub JOIN badges b')) {
        return { rows: [] };
      }

      // Challenge expiration check (no-op)
      if (s.startsWith("UPDATE challenges SET status = 'completed'")) {
        return { rows: [] };
      }

      // Challenge detail lookup
      if (s.includes('FROM challenges c JOIN users u ON c.creator_id = u.id')) {
        const ch = dbState.challenges.get(params[0]);
        return { rows: ch ? [{ ...ch }] : [] };
      }

      // Challenge membership check
      if (s.includes('SELECT 1 FROM challenge_participants WHERE challenge_id = $1 AND user_id = $2')) {
        const exists = dbState.participants.some(
          (p) => p.challenge_id === params[0] && p.user_id === params[1]
        );
        return { rows: exists ? [{ '?column?': 1 }] : [] };
      }

      // Challenge participants & attempts lists
      if (s.includes('FROM challenge_participants cp JOIN users u')) {
        const rows = dbState.participants
          .filter((p) => p.challenge_id === params[0])
          .map((p) => {
            const u = dbState.users.get(p.user_id);
            return { ...p, username: u?.username, display_name: u?.display_name };
          });
        return { rows };
      }
      if (s.includes('FROM challenge_forced_opens cfo')) {
        return { rows: [] };
      }

      return { rows: [] };
    },
  },
};

const request = require('supertest');
const app = require('../src/index');
const { generateToken } = require('../src/middleware/auth');

test.beforeEach(() => {
  seedFixtures();
});

test('IDOR: Account A cannot read Account B private challenge (404), while Account B can (200)', async () => {
  const tokenA = generateToken('user-a', 0);
  const tokenB = generateToken('user-b', 0);

  const resA = await request(app)
    .get('/api/challenges/challenge-b-private')
    .set('Authorization', `Bearer ${tokenA}`);
  assert.equal(resA.status, 404);

  const resB = await request(app)
    .get('/api/challenges/challenge-b-private')
    .set('Authorization', `Bearer ${tokenB}`);
  assert.equal(resB.status, 200);
  assert.equal(resB.body.challenge.id, 'challenge-b-private');
});

test('Privacy: Public GET /api/users/:id/profile returns count only and omits locked package/app names', async () => {
  const res = await request(app).get('/api/users/user-b/profile');
  assert.equal(res.status, 200);
  assert.equal(res.body.profile.active_locks_count, 2);
  assert.equal(res.body.profile.active_locks, undefined);
});

test('OTP brute-force: >5 wrong attempts invalidate OTP so even the real OTP is rejected afterwards', async () => {
  for (let i = 1; i <= 5; i++) {
    const res = await request(app)
      .post('/api/auth/verify-otp')
      .send({ email: 'a@example.com', otp_code: `00000${i}` });
    assert.equal(res.status, 400);
  }

  // 6th attempt using the originally valid OTP must fail because OTP was invalidated after 5 failures
  const finalRes = await request(app)
    .post('/api/auth/verify-otp')
    .send({ email: 'a@example.com', otp_code: validOtpPlain });
  assert.equal(finalRes.status, 400);
});

test('Auth: loginManual rejects unverified email and logout revokes existing JWT via token_version', async () => {
  // Account B has is_email_verified = false
  const unverifiedRes = await request(app)
    .post('/api/auth/login')
    .send({ identifier: 'b@example.com', password: 'Password123!' });
  assert.equal(unverifiedRes.status, 401);

  // Account A logs in, gets token, calls logout, and old token is revoked
  const tokenA = generateToken('user-a', 0);
  const meBefore = await request(app)
    .get('/api/auth/me')
    .set('Authorization', `Bearer ${tokenA}`);
  assert.equal(meBefore.status, 200);

  const logoutRes = await request(app)
    .post('/api/auth/logout')
    .set('Authorization', `Bearer ${tokenA}`);
  assert.equal(logoutRes.status, 200);

  const meAfter = await request(app)
    .get('/api/auth/me')
    .set('Authorization', `Bearer ${tokenA}`);
  assert.equal(meAfter.status, 401);
});

test('Validation & Rate limit: /users/search rejects <2 chars and /auth/register enforces DB rate limit', async () => {
  const tokenA = generateToken('user-a', 0);
  const shortSearch = await request(app)
    .get('/api/users/search?q=a')
    .set('Authorization', `Bearer ${tokenA}`);
  assert.equal(shortSearch.status, 400);

  // Hit /api/auth/register 5 times (allowed up to 5 per 15 min), 6th must return 429
  for (let i = 1; i <= 5; i++) {
    await request(app)
      .post('/api/auth/register')
      .set('X-Forwarded-For', '203.0.113.55')
      .send({ email: `bad${i}`, username: 'x', password: '123' });
  }
  const rateLimited = await request(app)
    .post('/api/auth/register')
    .set('X-Forwarded-For', '203.0.113.55')
    .send({ email: 'bad6', username: 'x', password: '123' });
  assert.equal(rateLimited.status, 429);
});

test('Streak Stage 2: /users/me/sync-streak updates local streak snapshot and rejects invalid payloads', async () => {
  const tokenA = generateToken('user-a', 0);

  const badRes = await request(app)
    .post('/api/users/me/sync-streak')
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ current_streak_days: -1, longest_streak_days: 5, date_local: 'bad-date' });
  assert.equal(badRes.status, 400);

  const okRes = await request(app)
    .post('/api/users/me/sync-streak')
    .set('Authorization', `Bearer ${tokenA}`)
    .send({ current_streak_days: 4, longest_streak_days: 7, date_local: '2026-12-04' });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.streak.current_streak_days, 4);
  assert.equal(okRes.body.streak.longest_streak_days, 7);
});
