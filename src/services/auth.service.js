const { query } = require('../config/database');
const { verifyGoogleToken } = require('../config/firebase');
const { generateToken } = require('../middleware/auth');
const { sendEmail } = require('../config/smtp');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const MAX_OTP_ATTEMPTS = 5;
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes

function generateOtpCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

function hashOtp(otpCode) {
  return crypto.createHash('sha256').update(String(otpCode)).digest('hex');
}

function verifyOtpHash(plainOtp, storedHash) {
  if (!plainOtp || !storedHash) return false;
  const candidate = Buffer.from(hashOtp(plainOtp), 'utf8');
  const expected = Buffer.from(String(storedHash), 'utf8');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

/**
 * Register a new user with manual Email, Username, Password, and Display Name.
 * Automatically generates 6-digit OTP and sends it via Email.
 * @param {object} data - { email, username, password, display_name }
 * @returns {Promise<{ user: object, message: string }>}
 */
async function registerManual(data) {
  const { email, username, password, display_name } = data;

  if (!email || !password || !username) {
    throw new Error('Email, username, dan password wajib diisi');
  }

  // Cek duplikasi email
  const existingEmail = await query('SELECT id FROM users WHERE email = $1', [email]);
  if (existingEmail.rows.length > 0) {
    throw new Error('Email sudah terdaftar');
  }

  // Cek duplikasi username
  const existingUsername = await query('SELECT id FROM users WHERE username = $1', [username]);
  if (existingUsername.rows.length > 0) {
    throw new Error('Username sudah digunakan');
  }

  // Hash password
  const salt = await bcrypt.genSalt(10);
  const passwordHash = await bcrypt.hash(password, salt);

  // Generate cryptographically secure 6-digit OTP & store only its SHA-256 hash
  const otpCode = generateOtpCode();
  const otpHash = hashOtp(otpCode);
  const otpExpires = new Date(Date.now() + OTP_TTL_MS);

  const result = await query(
    `INSERT INTO users (email, username, display_name, password_hash, otp_code, otp_expires, otp_attempts, is_email_verified)
     VALUES ($1, $2, $3, $4, $5, $6, 0, false)
     RETURNING *`,
    [email, username, display_name || username, passwordHash, otpHash, otpExpires]
  );

  const newUser = result.rows[0];

  // Kirim email OTP
  await sendOtpEmail(email, newUser.display_name || username, otpCode);

  return {
    user: sanitizeUser(newUser),
    message: `Registrasi berhasil. Kode OTP verifikasi telah dikirim ke ${email}`,
  };
}

/**
 * Verify OTP code after registration.
 * If valid, verifies the user and returns JWT token so user directly logs in.
 * @param {string} email
 * @param {string} otpCode
 * @returns {Promise<{ user: object, token: string, message: string }>}
 */
async function verifyOtp(email, otpCode) {
  if (!email || !otpCode) {
    throw new Error('Email dan kode OTP wajib diisi');
  }

  const result = await query(
    `SELECT * FROM users WHERE email = $1`,
    [email]
  );

  if (result.rows.length === 0) {
    throw new Error('User tidak ditemukan');
  }

  const user = result.rows[0];

  if (!user.otp_code || !user.otp_expires) {
    throw new Error('Kode OTP tidak valid atau sudah hangus. Silakan minta kode baru');
  }

  if (new Date() > new Date(user.otp_expires)) {
    await query(
      `UPDATE users SET otp_code = NULL, otp_expires = NULL, otp_attempts = 0 WHERE id = $1`,
      [user.id]
    );
    throw new Error('Kode OTP sudah kadaluarsa. Silakan minta kirim ulang OTP');
  }

  const currentAttempts = Number(user.otp_attempts || 0);
  if (currentAttempts >= MAX_OTP_ATTEMPTS) {
    await query(
      `UPDATE users SET otp_code = NULL, otp_expires = NULL, otp_attempts = 0 WHERE id = $1`,
      [user.id]
    );
    throw new Error('Terlalu banyak percobaan salah (maks. 5). Kode OTP hangus, silakan minta kode baru');
  }

  if (!verifyOtpHash(otpCode, user.otp_code)) {
    const nextAttempts = currentAttempts + 1;
    if (nextAttempts >= MAX_OTP_ATTEMPTS) {
      await query(
        `UPDATE users SET otp_code = NULL, otp_expires = NULL, otp_attempts = 0 WHERE id = $1`,
        [user.id]
      );
      throw new Error('Terlalu banyak percobaan salah (maks. 5). Kode OTP hangus, silakan minta kode baru');
    }
    await query(
      `UPDATE users SET otp_attempts = $1 WHERE id = $2`,
      [nextAttempts, user.id]
    );
    throw new Error(`Kode OTP tidak valid (sisa percobaan: ${MAX_OTP_ATTEMPTS - nextAttempts})`);
  }

  // Mark as verified & clear OTP + attempt counter
  const updateResult = await query(
    `UPDATE users
     SET is_email_verified = true, otp_code = NULL, otp_expires = NULL, otp_attempts = 0
     WHERE id = $1
     RETURNING *`,
    [user.id]
  );

  const verifiedUser = updateResult.rows[0];
  const token = generateToken(verifiedUser.id, verifiedUser.token_version);

  return {
    user: sanitizeUser(verifiedUser),
    token,
    message: 'Verifikasi berhasil! Selamat datang di Jeda',
  };
}

/**
 * Resend OTP code for email verification.
 * @param {string} email
 */
async function resendOtp(email) {
  if (!email) throw new Error('Email wajib diisi');

  const result = await query('SELECT * FROM users WHERE email = $1', [email]);
  if (result.rows.length === 0) {
    throw new Error('User dengan email ini tidak ditemukan');
  }

  const user = result.rows[0];
  if (user.is_email_verified) {
    throw new Error('Akun ini sudah terverifikasi');
  }

  // Generate cryptographically secure 6-digit OTP & store hash
  const otpCode = generateOtpCode();
  const otpHash = hashOtp(otpCode);
  const otpExpires = new Date(Date.now() + OTP_TTL_MS);

  await query(
    `UPDATE users SET otp_code = $1, otp_expires = $2, otp_attempts = 0 WHERE id = $3`,
    [otpHash, otpExpires, user.id]
  );

  await sendOtpEmail(email, user.display_name || user.username, otpCode);

  return { message: `Kode OTP baru telah dikirim ke ${email}` };
}

/**
 * Login manually with email/username and password.
 * @param {string} identifier - Email or Username
 * @param {string} password
 * @returns {Promise<{ user: object, token: string }>}
 */
async function loginManual(identifier, password) {
  if (!identifier || !password) {
    throw new Error('Email/username dan password wajib diisi');
  }

  // Cari berdasarkan email atau username
  const result = await query(
    'SELECT * FROM users WHERE email = $1 OR username = $1',
    [identifier]
  );

  if (result.rows.length === 0) {
    throw new Error('Email/Username atau password salah');
  }

  const user = result.rows[0];

  if (!user.password_hash) {
    throw new Error('Akun ini dibuat melalui Google Sign-In. Silakan login dengan Google');
  }

  const isMatch = await bcrypt.compare(password, user.password_hash);
  if (!isMatch) {
    throw new Error('Email/Username atau password salah');
  }

  if (user.is_email_verified !== true) {
    throw new Error('Email belum diverifikasi. Silakan verifikasi kode OTP terlebih dahulu');
  }

  const token = generateToken(user.id, user.token_version);
  return {
    user: sanitizeUser(user),
    token,
  };
}

/**
 * Revoke all existing JWT tokens for a user by incrementing token_version.
 * Used on logout and password change.
 */
async function revokeUserTokens(userId) {
  await query(
    `UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = $1`,
    [userId]
  );
  return { message: 'Semua sesi berhasil dicabut' };
}

/**
 * Register or login a user via Google Sign-In.
 * @param {string} idToken - Firebase ID token from the client
 * @returns {Promise<{user: object, token: string, isNewUser: boolean}>}
 */
async function loginWithGoogle(idToken) {
  const decoded = await verifyGoogleToken(idToken);
  const { uid, email, name, picture } = decoded;

  // Check if user exists by firebase_uid or email
  let result = await query(
    'SELECT * FROM users WHERE firebase_uid = $1 OR email = $2',
    [uid, email]
  );

  if (result.rows.length > 0) {
    // Existing user — if firebase_uid was null, link it
    const user = result.rows[0];
    if (!user.firebase_uid) {
      await query('UPDATE users SET firebase_uid = $1 WHERE id = $2', [uid, user.id]);
    }
    const token = generateToken(user.id, user.token_version);
    return { user: sanitizeUser(user), token, isNewUser: false };
  }

  // New user — create account & auto verify email
  const username = await generateUniqueUsername(email, name);
  result = await query(
    `INSERT INTO users (firebase_uid, email, username, display_name, avatar_url, is_email_verified)
     VALUES ($1, $2, $3, $4, $5, true)
     RETURNING *`,
    [uid, email, username, name || email.split('@')[0], picture || null]
  );

  const user = result.rows[0];
  const token = generateToken(user.id, user.token_version);
  return { user: sanitizeUser(user), token, isNewUser: true };
}

/**
 * Send OTP Email Helper
 */
async function sendOtpEmail(toEmail, displayName, otpCode) {
  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 24px; color: #2D2D2D; background-color: #F8F5EE; border-radius: 12px; max-width: 500px; margin: 0 auto;">
      <h2 style="color: #4B6F44; text-align: center; margin-top: 0;">🌿 Verifikasi Akun Jeda</h2>
      <p>Halo <b>${displayName}</b>,</p>
      <p>Gunakan kode OTP berikut untuk memverifikasi akun Jeda kamu:</p>
      <div style="text-align: center; margin: 28px 0;">
        <span style="display: inline-block; font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #4B6F44; background: #E8EFE5; padding: 14px 28px; border-radius: 10px; border: 1px dashed #87A878;">
          ${otpCode}
        </span>
      </div>
      <p style="font-size: 13px; color: #666; text-align: center;">Kode OTP ini berlaku selama <b>10 menit</b>. Jangan berikan kode ini kepada siapapun.</p>
      <hr style="border: none; border-top: 1px solid #E0D9C8; margin: 24px 0;" />
      <p style="font-size: 11px; color: #999; text-align: center;">Jika kamu tidak merasa mendaftar di Jeda, abaikan email ini.</p>
    </div>
  `;

  return sendEmail({
    to: toEmail,
    subject: `🌿 [${otpCode}] Kode Verifikasi Akun Jeda`,
    html: htmlContent,
  });
}

/**
 * Generate a unique username from email or display name.
 */
async function generateUniqueUsername(email, name) {
  let base = (name || email.split('@')[0])
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .substring(0, 20);

  if (!base) base = 'user';

  let username = base;
  let counter = 1;

  while (true) {
    const check = await query('SELECT id FROM users WHERE username = $1', [username]);
    if (check.rows.length === 0) return username;
    username = `${base}${counter}`;
    counter++;
  }
}

/**
 * One-tap Demo Account Login for Competition Judges (Mode Demo).
 * Guarded by process.env.ENABLE_DEMO_ACCOUNTS === 'true'.
 * Idempotently ensures both demo accounts exist, are verified, and mutually follow each other.
 * No passwords are stored in code or APK.
 * @param {'owner' | 'trusted'} role
 * @returns {Promise<{ user: object, token: string, role: string }>}
 */
async function loginDemo(role) {
  if (process.env.ENABLE_DEMO_ACCOUNTS !== 'true') {
    const err = new Error('Akun demo tidak aktif di server ini');
    err.status = 403;
    throw err;
  }

  if (role !== 'owner' && role !== 'trusted') {
    const err = new Error('Role demo tidak valid (gunakan owner atau trusted)');
    err.status = 400;
    throw err;
  }

  const demoSpecs = {
    owner: {
      email: 'demo.pemilik@jeda.app',
      username: 'demo_pemilik',
      displayName: 'Demo Pemilik (Juri)',
    },
    trusted: {
      email: 'demo.terpercaya@jeda.app',
      username: 'demo_terpercaya',
      displayName: 'Demo Orang Terpercaya (Juri)',
    },
  };

  async function ensureDemoUser(spec) {
    const existing = await query('SELECT * FROM users WHERE email = $1', [spec.email]);
    if (existing.rows.length > 0) {
      const user = existing.rows[0];
      if (!user.is_email_verified) {
        const updated = await query(
          'UPDATE users SET is_email_verified = true WHERE id = $1 RETURNING *',
          [user.id]
        );
        return updated.rows[0];
      }
      return user;
    }

    const inserted = await query(
      `INSERT INTO users (email, username, display_name, is_email_verified)
       VALUES ($1, $2, $3, true)
       ON CONFLICT (email) DO UPDATE SET is_email_verified = true
       RETURNING *`,
      [spec.email, spec.username, spec.displayName]
    );
    return inserted.rows[0];
  }

  const ownerUser = await ensureDemoUser(demoSpecs.owner);
  const trustedUser = await ensureDemoUser(demoSpecs.trusted);

  // Ensure mutual follow so judges can immediately invite & test Mode Komitmen
  await query(
    `INSERT INTO follows (follower_id, following_id)
     VALUES ($1, $2), ($2, $1)
     ON CONFLICT DO NOTHING`,
    [ownerUser.id, trustedUser.id]
  );

  const targetUser = role === 'owner' ? ownerUser : trustedUser;
  const token = generateToken(targetUser.id, targetUser.token_version);

  return {
    user: sanitizeUser(targetUser),
    token,
    role,
  };
}

/**
 * Remove sensitive fields from user object.
 */
function sanitizeUser(user) {
  const { firebase_uid, password_hash, otp_code, otp_expires, otp_attempts, token_version, email_verify_token, email_verify_expires, ...safe } = user;
  return safe;
}

module.exports = {
  registerManual,
  verifyOtp,
  resendOtp,
  loginManual,
  loginWithGoogle,
  loginDemo,
  revokeUserTokens,
};
