const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');

process.env.JWT_SECRET = 'test-only-jwt-secret-for-demo-login';
process.env.JWT_EXPIRES_IN = '7d';
process.env.NODE_ENV = 'test';

const state = {
  usersByEmail: new Map(),
  follows: new Set(), // "followerId:followingId"
};

function resetState() {
  state.usersByEmail.clear();
  state.follows.clear();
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

      // Rate limiter bypass for unit test
      if (s.includes('rate_limits')) {
        return { rows: [{ count: 1 }] };
      }

      if (s.startsWith('SELECT * FROM users WHERE email = $1')) {
        const u = state.usersByEmail.get(params[0]);
        return { rows: u ? [{ ...u }] : [] };
      }

      if (s.startsWith('INSERT INTO users (email, username, display_name, is_email_verified)')) {
        const [email, username, displayName] = params;
        let u = state.usersByEmail.get(email);
        if (!u) {
          u = {
            id: crypto.randomUUID(),
            email,
            username,
            display_name: displayName,
            is_email_verified: true,
            token_version: 0,
            password_hash: null,
          };
          state.usersByEmail.set(email, u);
        } else {
          u.is_email_verified = true;
        }
        return { rows: [{ ...u }] };
      }

      if (s.startsWith('INSERT INTO follows (follower_id, following_id)')) {
        const [a, b] = params;
        state.follows.add(`${a}:${b}`);
        state.follows.add(`${b}:${a}`);
        return { rows: [] };
      }

      return { rows: [] };
    },
  },
};

const app = require('../src/index');

test('POST /api/auth/demo-login returns 403 when ENABLE_DEMO_ACCOUNTS is not true', async () => {
  resetState();
  delete process.env.ENABLE_DEMO_ACCOUNTS;

  const res = await request(app)
    .post('/api/auth/demo-login')
    .send({ role: 'owner' });

  assert.equal(res.status, 403);
});

test('POST /api/auth/demo-login returns 400 for invalid role', async () => {
  resetState();
  process.env.ENABLE_DEMO_ACCOUNTS = 'true';

  const res = await request(app)
    .post('/api/auth/demo-login')
    .send({ role: 'admin' });

  assert.equal(res.status, 400);
});

test('POST /api/auth/demo-login seeds both accounts, ensures mutual follow, and returns JWT', async () => {
  resetState();
  process.env.ENABLE_DEMO_ACCOUNTS = 'true';

  const ownerRes = await request(app)
    .post('/api/auth/demo-login')
    .send({ role: 'owner' });

  assert.equal(ownerRes.status, 200);
  assert.equal(ownerRes.body.role, 'owner');
  assert.equal(ownerRes.body.user.username, 'demo_pemilik');
  assert.ok(ownerRes.body.token);

  const trustedRes = await request(app)
    .post('/api/auth/demo-login')
    .send({ role: 'trusted' });

  assert.equal(trustedRes.status, 200);
  assert.equal(trustedRes.body.role, 'trusted');
  assert.equal(trustedRes.body.user.username, 'demo_terpercaya');
  assert.ok(trustedRes.body.token);

  // Verify mutual follow was created automatically
  const ownerId = ownerRes.body.user.id;
  const trustedId = trustedRes.body.user.id;
  assert.ok(state.follows.has(`${ownerId}:${trustedId}`));
  assert.ok(state.follows.has(`${trustedId}:${ownerId}`));
});
