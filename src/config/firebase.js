const admin = require('firebase-admin');
const { getAuth } = require('firebase-admin/auth');
const { OAuth2Client } = require('google-auth-library');

const googleClient = new OAuth2Client();

/**
 * Initialize Firebase Admin SDK using environment variables.
 * Required for verifying Google Sign-In ID tokens.
 */
function initializeFirebase() {
  try {
    const projectId = process.env.FIREBASE_PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    let privateKey = process.env.FIREBASE_PRIVATE_KEY;

    if (!projectId || !clientEmail || !privateKey) {
      console.warn('⚠️  Firebase credentials not configured — Firebase auth will use Google OAuth client fallback');
      return;
    }

    if (admin.getApps && admin.getApps().length > 0) return;

    // Handle escaped newlines and quotes in private key
    if (typeof privateKey === 'string') {
      privateKey = privateKey.trim();
      if (privateKey.startsWith('"') && privateKey.endsWith('"')) {
        privateKey = privateKey.substring(1, privateKey.length - 1);
      }
      privateKey = privateKey.replace(/\\n/g, '\n');
    }

    const credentialObj = admin.credential
      ? admin.credential.cert({ projectId, clientEmail, privateKey })
      : null;

    if (credentialObj) {
      admin.initializeApp({ credential: credentialObj });
    } else {
      admin.initializeApp({
        projectId,
        clientEmail,
        privateKey,
      });
    }
  } catch (error) {
    console.warn('⚠️  Firebase Admin Init Warning:', error.message);
  }
}

/**
 * Verify a Google ID token from Google Sign-In.
 * Supports standard Google OAuth2 ID tokens as well as Firebase tokens.
 * @param {string} idToken - The Google ID token
 * @returns {Promise<{ uid: string, email: string, name?: string, picture?: string }>}
 */
async function verifyGoogleToken(idToken) {
  // First attempt: Standard Google ID Token verification (works with Flutter google_sign_in)
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: idToken,
    });
    const payload = ticket.getPayload();
    if (payload && payload.sub && payload.email) {
      return {
        uid: payload.sub,
        email: payload.email,
        name: payload.name,
        picture: payload.picture,
      };
    }
  } catch (googleErr) {
    // If standard verification fails, fallback to Firebase Admin Auth
    try {
      const decoded = await getAuth().verifyIdToken(idToken);
      return {
        uid: decoded.uid,
        email: decoded.email,
        name: decoded.name,
        picture: decoded.picture,
      };
    } catch {
      throw googleErr;
    }
  }
  throw new Error('Gagal memverifikasi token Google');
}

/**
 * Send a neutral FCM push notification to one or more device tokens.
 * Fails gracefully when Firebase Admin is not configured or messaging errors occur.
 * Never logs tokens or sensitive user data.
 * @param {string[]} tokens
 * @param {{ title: string, body: string, data?: Record<string, string> }} payload
 * @returns {Promise<{ sentCount: number, invalidTokens: string[] }>}
 */
async function sendNeutralPushToTokens(tokens, { title, body, data = {} }) {
  if (!Array.isArray(tokens) || tokens.length === 0) {
    return { sentCount: 0, invalidTokens: [] };
  }

  try {
    const apps = typeof admin.getApps === 'function' ? admin.getApps() : admin.apps || [];
    if (!apps || apps.length === 0) {
      return { sentCount: 0, invalidTokens: [] };
    }

    const { getMessaging } = require('firebase-admin/messaging');
    const messaging = getMessaging();

    const stringData = {};
    for (const [k, v] of Object.entries(data || {})) {
      if (v !== undefined && v !== null) {
        stringData[k] = String(v);
      }
    }

    const response = await messaging.sendEachForMulticast({
      tokens,
      notification: { title, body },
      data: stringData,
      android: {
        priority: 'high',
      },
    });

    const invalidTokens = [];
    if (Array.isArray(response.responses)) {
      response.responses.forEach((resp, idx) => {
        if (!resp.success && resp.error) {
          const code = resp.error.code || '';
          if (
            code === 'messaging/registration-token-not-registered' ||
            code === 'messaging/invalid-registration-token'
          ) {
            invalidTokens.push(tokens[idx]);
          }
        }
      });
    }

    return {
      sentCount: response.successCount || 0,
      invalidTokens,
    };
  } catch (error) {
    console.warn('⚠️  FCM push skipped/failed:', error.code || error.message);
    return { sentCount: 0, invalidTokens: [] };
  }
}

/**
 * Sends a silent (data-only, zero user-visible notification) FCM probe to a single device token.
 * Returns:
 * - 'delivered' if FCM accepted the message
 * - 'unregistered' if FCM explicitly reports the app/token is no longer registered (strong uninstall signal)
 * - 'skipped' if Firebase Admin is not configured or a transient error occurred
 * @param {string} token
 * @returns {Promise<'delivered' | 'unregistered' | 'skipped'>}
 */
async function sendSilentProbeToToken(token) {
  if (!token) return 'skipped';
  try {
    const apps = typeof admin.getApps === 'function' ? admin.getApps() : admin.apps || [];
    if (!apps || apps.length === 0) {
      return 'skipped';
    }
    const { getMessaging } = require('firebase-admin/messaging');
    await getMessaging().send({
      token,
      data: { type: 'jeda_probe' },
      android: { priority: 'normal' },
    });
    return 'delivered';
  } catch (error) {
    const code = error && error.code ? String(error.code) : '';
    if (
      code === 'messaging/registration-token-not-registered' ||
      code === 'messaging/invalid-registration-token'
    ) {
      return 'unregistered';
    }
    return 'skipped';
  }
}

module.exports = { initializeFirebase, verifyGoogleToken, sendNeutralPushToTokens, sendSilentProbeToToken };

