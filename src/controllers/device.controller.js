const deviceService = require('../services/device.service');

async function register(req, res, next) {
  try {
    const result = await deviceService.registerDevice(req.user.id, {
      deviceId: req.body.device_id,
      fcmToken: req.body.fcm_token,
      appVersion: req.body.app_version || null,
      platform: req.body.platform || 'android',
    });
    return res.json({
      message: 'Perangkat terdaftar',
      device: result.device,
      ...(result.device_secret ? { device_secret: result.device_secret } : {}),
    });
  } catch (error) {
    return next(error);
  }
}

async function heartbeat(req, res, next) {
  try {
    const result = await deviceService.recordDeviceHeartbeat({
      deviceId: req.body.device_id,
      deviceSecret: req.body.device_secret,
    });
    return res.json(result);
  } catch (error) {
    if (error && error.status) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
    return next(error);
  }
}

async function checkHeartbeats(req, res, next) {
  try {
    const expected = process.env.CRON_SECRET;
    const provided = req.get('X-Cron-Secret') || '';
    if (!expected || !deviceService.timingSafeHexEqual(provided, expected)) {
      return res.status(401).json({ error: 'Unauthorized cron request' });
    }

    const summary = await deviceService.checkStaleHeartbeats();
    return res.json({ message: 'Heartbeat check selesai', ...summary });
  } catch (error) {
    return next(error);
  }
}

module.exports = { register, heartbeat, checkHeartbeats };
