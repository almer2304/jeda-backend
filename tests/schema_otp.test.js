const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

process.env.JWT_SECRET = 'test-only-jwt-secret-for-schema-otp';
process.env.JWT_EXPIRES_IN = '7d';
process.env.NODE_ENV = 'test';

/**
 * Parses SUPABASE_FULL_SETUP.sql + all ordered migrations in src/db/migrations/
 * and tracks the effective SQL type/maxLength of users.otp_code as well as
 * presence of otp_attempts, token_version, and auth_rate_limits.
 */
function buildEffectiveSchemaFromSql() {
  const dbDir = path.join(__dirname, '..', 'src', 'db');
  const setupSql = fs.readFileSync(path.join(dbDir, 'SUPABASE_FULL_SETUP.sql'), 'utf8');
  const migrationsDir = path.join(dbDir, 'migrations');
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const schema = {
    otpCodeType: null,
    otpCodeMaxLen: null, // null means unbounded (TEXT)
    hasOtpAttempts: false,
    hasTokenVersion: false,
    hasAuthRateLimits: false,
    hasTrustedRelations: false,
    hasTrustedOwnerOpenUnique: false,
    hasTrustedNoSelfCheck: false,
    hasUnlockRequests: false,
    hasUnlockReasonCheck: false,
    hasUnlockPendingUnique: false,
    hasDevicesTable: false,
    hasDevicesUserDeviceUnique: false,
    hasDeviceHeartbeatCols: false,
  };

  function applySql(sql) {
    // Detect CREATE TABLE users ... otp_code <type>
    const createColMatch = sql.match(/otp_code\s+(character\s+varying\s*\((\d+)\)|varchar\s*\((\d+)\)|text)/i);
    if (createColMatch) {
      const len = createColMatch[2] || createColMatch[3];
      schema.otpCodeType = len ? `varchar(${len})` : 'text';
      schema.otpCodeMaxLen = len ? parseInt(len, 10) : null;
    }

    // Detect ALTER TABLE ... ALTER COLUMN otp_code TYPE <type>
    const alterTypeMatch = sql.match(/ALTER\s+COLUMN\s+otp_code\s+TYPE\s+(character\s+varying\s*\((\d+)\)|varchar\s*\((\d+)\)|text)/i);
    if (alterTypeMatch) {
      const len = alterTypeMatch[2] || alterTypeMatch[3];
      schema.otpCodeType = len ? `varchar(${len})` : 'text';
      schema.otpCodeMaxLen = len ? parseInt(len, 10) : null;
    }

    if (/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+otp_attempts/i.test(sql)) {
      schema.hasOtpAttempts = true;
    }
    if (/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+token_version/i.test(sql)) {
      schema.hasTokenVersion = true;
    }
    if (/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+auth_rate_limits/i.test(sql)) {
      schema.hasAuthRateLimits = true;
    }
    if (/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.trusted_relations/i.test(sql)) {
      schema.hasTrustedRelations = true;
    }
    if (/idx_trusted_relations_owner_open/i.test(sql)) {
      schema.hasTrustedOwnerOpenUnique = true;
    }
    if (/CHECK\s*\(\s*owner_id\s*<>\s*trusted_id\s*\)/i.test(sql)) {
      schema.hasTrustedNoSelfCheck = true;
    }
    if (/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.unlock_requests/i.test(sql)) {
      schema.hasUnlockRequests = true;
    }
    if (/char_length\s*\(\s*reason\s*\)\s*>=\s*15/i.test(sql)) {
      schema.hasUnlockReasonCheck = true;
    }
    if (/idx_unlock_requests_owner_pending/i.test(sql)) {
      schema.hasUnlockPendingUnique = true;
    }
    if (/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.devices/i.test(sql)) {
      schema.hasDevicesTable = true;
    }
    if (/UNIQUE\s*\(\s*user_id\s*,\s*device_id\s*\)/i.test(sql)) {
      schema.hasDevicesUserDeviceUnique = true;
    }
    if (/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+device_secret_hash/i.test(sql)) {
      schema.hasDeviceHeartbeatCols = true;
    }
  }

  applySql(setupSql);
  for (const file of migrationFiles) {
    applySql(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
  }

  return { schema, migrationFiles };
}

test('Schema + Migrations + End-to-End OTP flow: otp_code accepts 64-char SHA-256 hash without truncation', async () => {
  const { schema, migrationFiles } = buildEffectiveSchemaFromSql();

  assert.ok(migrationFiles.includes('003_security_hardening.sql'));
  assert.ok(migrationFiles.includes('004_fix_otp_column.sql'));
  assert.ok(migrationFiles.includes('005_trusted_person.sql'));
  assert.ok(migrationFiles.includes('006_device_heartbeat.sql'));
  assert.equal(schema.otpCodeType, 'text', `Expected users.otp_code to be text, got ${schema.otpCodeType}`);
  assert.equal(schema.otpCodeMaxLen, null, 'users.otp_code must not have a length limit < 64');
  assert.equal(schema.hasOtpAttempts, true);
  assert.equal(schema.hasTokenVersion, true);
  assert.equal(schema.hasAuthRateLimits, true);
  assert.equal(schema.hasTrustedRelations, true);
  assert.equal(schema.hasTrustedOwnerOpenUnique, true);
  assert.equal(schema.hasTrustedNoSelfCheck, true);
  assert.equal(schema.hasUnlockRequests, true);
  assert.equal(schema.hasUnlockReasonCheck, true);
  assert.equal(schema.hasUnlockPendingUnique, true);
  assert.equal(schema.hasDevicesTable, true);
  assert.equal(schema.hasDevicesUserDeviceUnique, true);
  assert.equal(schema.hasDeviceHeartbeatCols, true);

  // Capture sent OTP from mocked SMTP transport
  let capturedOtp = null;
  const smtpPath = require.resolve('../src/config/smtp');
  require.cache[smtpPath] = {
    id: smtpPath,
    filename: smtpPath,
    loaded: true,
    exports: {
      sendEmail: async ({ subject }) => {
        const m = String(subject).match(/\[(\d{6})\]/);
        if (m) capturedOtp = m[1];
        return { accepted: ['schema-otp@example.com'] };
      },
    },
  };

  // Schema-enforcing in-memory users store: throws PostgreSQL-like 22001 error if otp_code exceeds schema.otpCodeMaxLen
  const users = new Map();
  const dbPath = require.resolve('../src/config/database');
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      testConnection: async () => true,
      query: async (sql, params = []) => {
        const s = sql.trim();
        if (s === 'SELECT id FROM users WHERE email = $1') {
          return { rows: users.has(params[0]) ? [{ id: users.get(params[0]).id }] : [] };
        }
        if (s === 'SELECT id FROM users WHERE username = $1') {
          const found = [...users.values()].find((u) => u.username === params[0]);
          return { rows: found ? [{ id: found.id }] : [] };
        }
        if (s.startsWith('INSERT INTO users')) {
          const [email, username, display_name, password_hash, otp_code, otp_expires] = params;
          if (schema.otpCodeMaxLen !== null && String(otp_code).length > schema.otpCodeMaxLen) {
            throw new Error(`value too long for type character varying(${schema.otpCodeMaxLen})`);
          }
          const row = {
            id: 'schema-user-1',
            email,
            username,
            display_name,
            password_hash,
            otp_code,
            otp_expires,
            otp_attempts: 0,
            token_version: 0,
            is_email_verified: false,
          };
          users.set(email, row);
          return { rows: [{ ...row }] };
        }
        if (s === 'SELECT * FROM users WHERE email = $1') {
          const u = users.get(params[0]);
          return { rows: u ? [{ ...u }] : [] };
        }
        if (s.includes('SET is_email_verified = true, otp_code = NULL')) {
          const u = [...users.values()].find((x) => x.id === params[0]);
          u.is_email_verified = true;
          u.otp_code = null;
          u.otp_expires = null;
          u.otp_attempts = 0;
          return { rows: [{ ...u }] };
        }
        return { rows: [] };
      },
    },
  };

  // Clear auth.service from cache so it picks up the schema-enforcing DB & SMTP mocks
  delete require.cache[require.resolve('../src/services/auth.service')];
  const authService = require('../src/services/auth.service');

  const reg = await authService.registerManual({
    email: 'schema-otp@example.com',
    username: 'schema_otp_user',
    password: 'Password123!',
    display_name: 'Schema OTP User',
  });

  assert.ok(reg.user.id);
  assert.ok(capturedOtp && /^\d{6}$/.test(capturedOtp), '6-digit OTP should be sent via SMTP');
  const storedUser = users.get('schema-otp@example.com');
  assert.equal(storedUser.otp_code.length, 64, 'Stored OTP must be 64-char SHA-256 hex hash');
  assert.notEqual(storedUser.otp_code, capturedOtp, 'Stored OTP must not be plaintext');

  const verified = await authService.verifyOtp('schema-otp@example.com', capturedOtp);
  assert.equal(verified.user.is_email_verified, true);
  assert.ok(verified.token, 'Verified user should receive JWT');
});
