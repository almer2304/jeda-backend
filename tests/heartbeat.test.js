const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');

process.env.JWT_SECRET = 'test-only-jwt-secret-for-heartbeat';
process.env.JWT_EXPIRES_IN = '7d';
process.env.CRON_SECRET = 'test-only-cron-secret-value-123456';
process.env.NODE_ENV = 'test';

const state = {
  users: new Map(),
  devices: new Map(), // id -> row
  relations: new Map(), // id -> row
  notifications: [],
  probeResponses: new Map(), // token -> 'delivered' | 'unregistered' | 'skipped'
};

function resetState() {
  state.users.clear();
  state.devices.clear();
  state.relations.clear();
  state.notifications.length = 0;
  state.probeResponses.clear();

  state.users.set('owner-1', { id: 'owner-1', username: 'owner1', token_version: 0, is_email_verified: true });
  state.users.set('trusted-1', { id: 'trusted-1', username: 'trusted1', token_version: 0, is_email_verified: true });
  state.users.set('solo-2', { id: 'solo-2', username: 'solo2', token_version: 0, is_email_verified: true });

  state.relations.set('rel-1', {
    id: 'rel-1',
    owner_id: 'owner-1',
    trusted_id: 'trusted-1',
    status: 'active',
  });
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

      if (s.includes('FROM users u WHERE u.id = $1') || s.includes('FROM users WHERE id = $1')) {
        const u = state.users.get(params[0]);
        return { rows: u ? [{ ...u }] : [] };
      }

      if (s.startsWith('SELECT id, device_secret_hash FROM devices WHERE user_id = $1 AND device_id = $2')) {
        const found = [...state.devices.values()].find(
          (d) => d.user_id === params[0] && d.device_id === params[1]
        );
        return { rows: found ? [{ id: found.id, device_secret_hash: found.device_secret_hash }] : [] };
      }

      if (s.startsWith('INSERT INTO devices')) {
        const [userId, deviceId, fcmToken, appVersion, platform, secretHash] = params;
        const existing = [...state.devices.values()].find(
          (d) => d.user_id === userId && d.device_id === deviceId
        );
        const nowIso = new Date().toISOString();
        const row = {
          id: existing?.id || crypto.randomUUID(),
          user_id: userId,
          device_id: deviceId,
          fcm_token: fcmToken || existing?.fcm_token || null,
          app_version: appVersion,
          platform,
          device_secret_hash: existing?.device_secret_hash || secretHash,
          last_seen_at: nowIso,
          last_stale_alert_at: existing?.last_stale_alert_at || null,
          uninstalled_detected_at: null,
          updated_at: nowIso,
        };
        state.devices.set(row.id, row);
        return { rows: [{ ...row }] };
      }

      if (s.startsWith('SELECT id, user_id, device_id, device_secret_hash FROM devices WHERE device_id = $1')) {
        const rows = [...state.devices.values()].filter((d) => d.device_id === params[0]);
        return { rows };
      }

      if (s.startsWith('UPDATE devices SET last_seen_at = NOW()')) {
        const d = state.devices.get(params[0]);
        if (d) {
          d.last_seen_at = new Date().toISOString();
          d.uninstalled_detected_at = null;
        }
        return { rows: [] };
      }

      if (s.includes('FROM devices d JOIN trusted_relations tr')) {
        const staleCutoffMs = Date.parse(params[0]);
        const cooldownCutoffMs = Date.parse(params[1]);
        const rows = [];
        for (const d of state.devices.values()) {
          const rel = [...state.relations.values()].find(
            (r) => r.owner_id === d.user_id && ['active', 'pending_removal'].includes(r.status)
          );
          if (!rel) continue;
          if (Date.parse(d.last_seen_at) >= staleCutoffMs) continue;
          if (d.uninstalled_detected_at !== null) continue;
          if (d.last_stale_alert_at !== null && Date.parse(d.last_stale_alert_at) >= cooldownCutoffMs) continue;
          rows.push({
            id: d.id,
            owner_id: d.user_id,
            device_id: d.device_id,
            fcm_token: d.fcm_token,
            last_seen_at: d.last_seen_at,
            relation_id: rel.id,
            trusted_id: rel.trusted_id,
          });
        }
        return { rows };
      }

      if (s.startsWith('UPDATE devices SET uninstalled_detected_at = $1')) {
        const d = state.devices.get(params[1]);
        if (d) {
          d.uninstalled_detected_at = params[0];
          d.last_stale_alert_at = params[0];
          d.fcm_token = null;
        }
        return { rows: [] };
      }

      if (s.startsWith('UPDATE devices SET last_stale_alert_at = $1')) {
        const d = state.devices.get(params[1]);
        if (d) {
          d.last_stale_alert_at = params[0];
        }
        return { rows: [] };
      }

      if (s.startsWith('INSERT INTO notifications')) {
        const row = {
          id: crypto.randomUUID(),
          user_id: params[0],
          type: params[1],
          title: params[2],
          body: params[3],
          data: typeof params[4] === 'string' ? JSON.parse(params[4]) : params[4],
        };
        state.notifications.push(row);
        return { rows: [row] };
      }

      if (s.startsWith('SELECT fcm_token FROM devices WHERE user_id = $1')) {
        return { rows: [] };
      }

      return { rows: [] };
    },
  },
};

const mockFirebasePath = require.resolve('../src/config/firebase');
require.cache[mockFirebasePath] = {
  id: mockFirebasePath,
  filename: mockFirebasePath,
  loaded: true,
  exports: {
    initializeFirebase: () => {},
    verifyGoogleToken: async () => ({ uid: 'g', email: 'g@example.com' }),
    sendNeutralPushToTokens: async () => ({ sentCount: 0, invalidTokens: [] }),
    sendSilentProbeToToken: async (token) => state.probeResponses.get(token) || 'skipped',
  },
};

const app = require('../src/index');
const { generateToken } = require('../src/middleware/auth');

const ownerToken = generateToken('owner-1', 0);
const soloToken = generateToken('solo-2', 0);

test.beforeEach(() => resetState());

test('T15d Heartbeat: register issues one-time device_secret, heartbeat validates secret, & cron rejects bad header', async () => {
  const reg1 = await request(app)
    .post('/api/devices/register')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ device_id: 'dev-1', fcm_token: 'tok-1', app_version: '1.0.0' });
  assert.equal(reg1.status, 200);
  assert.ok(reg1.body.device_secret && reg1.body.device_secret.length >= 32);
  const secret = reg1.body.device_secret;

  // Second register does NOT re-issue secret
  const reg2 = await request(app)
    .post('/api/devices/register')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ device_id: 'dev-1', fcm_token: 'tok-1', app_version: '1.0.1' });
  assert.equal(reg2.status, 200);
  assert.equal(reg2.body.device_secret, undefined);

  // Wrong secret -> 401
  const badHb = await request(app)
    .post('/api/devices/heartbeat')
    .send({ device_id: 'dev-1', device_secret: 'wrong-secret-000000000000000000' });
  assert.equal(badHb.status, 401);

  // Valid secret -> 200
  const okHb = await request(app)
    .post('/api/devices/heartbeat')
    .send({ device_id: 'dev-1', device_secret: secret });
  assert.equal(okHb.status, 200);
  assert.equal(okHb.body.ok, true);

  // Cron without valid X-Cron-Secret -> 401
  const badCron = await request(app)
    .post('/api/devices/check-heartbeats')
    .set('X-Cron-Secret', 'wrong');
  assert.equal(badCron.status, 401);
});

test('T15d Silent FCM Probe: detects UNREGISTERED uninstall vs offline stale device, throttles alerts, & ignores non-Komitmen', async () => {
  // 1. Register Mode Komitmen owner device + solo owner device
  await request(app)
    .post('/api/devices/register')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ device_id: 'dev-komitmen-uninstalled', fcm_token: 'tok-uninstalled' });

  await request(app)
    .post('/api/devices/register')
    .set('Authorization', `Bearer ${soloToken}`)
    .send({ device_id: 'dev-solo', fcm_token: 'tok-solo' });

  // Make both devices stale (10 hours ago)
  const tenHoursAgo = new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString();
  for (const d of state.devices.values()) {
    d.last_seen_at = tenHoursAgo;
  }
  state.probeResponses.set('tok-uninstalled', 'unregistered');
  state.probeResponses.set('tok-solo', 'unregistered');

  const cron1 = await request(app)
    .post('/api/devices/check-heartbeats')
    .set('X-Cron-Secret', process.env.CRON_SECRET);
  assert.equal(cron1.status, 200);
  assert.equal(cron1.body.uninstalled_alerts, 1);
  assert.equal(cron1.body.offline_alerts, 0);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].user_id, 'trusted-1');
  assert.equal(state.notifications[0].type, 'device_uninstalled');
  assert.equal(state.notifications[0].body, 'Ada pembaruan status perangkat di Jeda.');

  // Running cron again must NOT spam duplicate uninstall alert
  const cron2 = await request(app)
    .post('/api/devices/check-heartbeats')
    .set('X-Cron-Secret', process.env.CRON_SECRET);
  assert.equal(cron2.status, 200);
  assert.equal(cron2.body.checked, 0);

  // 2. Test offline (FCM probe returns 'delivered', not unregistered)
  await request(app)
    .post('/api/devices/register')
    .set('Authorization', `Bearer ${ownerToken}`)
    .send({ device_id: 'dev-komitmen-offline', fcm_token: 'tok-offline' });
  for (const d of state.devices.values()) {
    if (d.device_id === 'dev-komitmen-offline') d.last_seen_at = tenHoursAgo;
  }
  state.probeResponses.set('tok-offline', 'delivered');

  const cron3 = await request(app)
    .post('/api/devices/check-heartbeats')
    .set('X-Cron-Secret', process.env.CRON_SECRET);
  assert.equal(cron3.status, 200);
  assert.equal(cron3.body.offline_alerts, 1);
  assert.equal(state.notifications[1].type, 'device_offline');

  // Cooldown prevents repeated offline alert immediately
  const cron4 = await request(app)
    .post('/api/devices/check-heartbeats')
    .set('X-Cron-Secret', process.env.CRON_SECRET);
  assert.equal(cron4.body.checked, 0);
});
