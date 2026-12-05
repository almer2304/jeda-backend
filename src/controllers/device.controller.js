const deviceService = require('../services/device.service');

async function register(req, res, next) {
  try {
    const device = await deviceService.registerDevice(req.user.id, {
      deviceId: req.body.device_id,
      fcmToken: req.body.fcm_token,
      appVersion: req.body.app_version || null,
      platform: req.body.platform || 'android',
    });
    return res.json({ message: 'Perangkat terdaftar', device });
  } catch (error) {
    return next(error);
  }
}

module.exports = { register };
