const express = require('express');
const cors = require('cors');
const path = require('path');
try {
  require('dotenv').config();
} catch (_) {}

const { testConnection } = require('./config/database');
const { initializeFirebase } = require('./config/firebase');

// Route imports
const authRoutes = require('./routes/auth.routes');
const userRoutes = require('./routes/user.routes');
const followRoutes = require('./routes/follow.routes');
const leaderboardRoutes = require('./routes/leaderboard.routes');
const challengeRoutes = require('./routes/challenge.routes');
const badgeRoutes = require('./routes/badge.routes');
const notificationRoutes = require('./routes/notification.routes');
const trustedRoutes = require('./routes/trusted.routes');
const unlockRequestRoutes = require('./routes/unlockRequest.routes');
const deviceRoutes = require('./routes/device.routes');

const app = express();
const PORT = process.env.PORT || 3000;
// Trust Vercel Edge reverse proxy (1 hop) so req.ip reflects real client IP
app.set('trust proxy', 1);

// ==========================================
// Middleware
// ==========================================
// Restrict browser CORS to explicitly allowed origins; native mobile clients (no Origin header) are permitted
const allowedOrigins = (process.env.ALLOWED_ORIGINS || 'https://jeda-landing-page.vercel.app')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origin tidak diizinkan oleh kebijakan CORS'));
    },
  })
);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Serve uploaded files (avatars, etc.)
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

// ==========================================
// Routes
// ==========================================
// Health check & Root handlers
app.get(['/', '/health', '/api/health'], (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), message: 'Jeda Backend Live' });
});

// Route mounts
app.use('/api/auth', authRoutes);
app.use('/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/users', userRoutes);
app.use('/api/follows', followRoutes);
app.use('/follows', followRoutes);
app.use('/api/leaderboard', leaderboardRoutes);
app.use('/leaderboard', leaderboardRoutes);
app.use('/api/challenges', challengeRoutes);
app.use('/challenges', challengeRoutes);
app.use('/api/badges', badgeRoutes);
app.use('/badges', badgeRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/notifications', notificationRoutes);
app.use('/api/trusted', trustedRoutes);
app.use('/trusted', trustedRoutes);
app.use('/api/unlock-requests', unlockRequestRoutes);
app.use('/unlock-requests', unlockRequestRoutes);
app.use('/api/devices', deviceRoutes);
app.use('/devices', deviceRoutes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({
    error: 'Internal server error',
    message: process.env.NODE_ENV === 'development' ? err.message : undefined,
  });
});

// Initialize Firebase once
initializeFirebase();

// Local startup (only if executed directly, not on Vercel)
if (require.main === module) {
  testConnection()
    .then(() => {
      console.log('✅ Database connected');
      app.listen(PORT, () => {
        console.log(`🌿 Jeda Backend running on http://localhost:${PORT}`);
        console.log(`   Environment: ${process.env.NODE_ENV || 'development'}`);
      });
    })
    .catch((error) => {
      console.error('❌ Failed to connect database:', error.message);
    });
}

module.exports = app;
