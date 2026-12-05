const trustedService = require('../services/trusted.service');

function handleServiceError(res, next, error) {
  if (error && error.status) {
    return res.status(error.status).json({
      error: error.message,
      code: error.code,
    });
  }
  return next(error);
}

async function invite(req, res, next) {
  try {
    const relation = await trustedService.inviteTrustedPerson(
      req.user.id,
      req.body.trusted_user_id
    );
    return res.status(201).json({ relation });
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function getMe(req, res, next) {
  try {
    const data = await trustedService.getMyTrustedRelations(req.user.id);
    return res.json(data);
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function respond(req, res, next) {
  try {
    const relation = await trustedService.respondToInvite(
      req.params.id,
      req.user.id,
      req.body.action
    );
    return res.json({ relation });
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function cancelInvite(req, res, next) {
  try {
    const relation = await trustedService.cancelInvite(req.params.id, req.user.id);
    return res.json({ relation });
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function remove(req, res, next) {
  try {
    const relation = await trustedService.requestRemoval(req.params.id, req.user.id);
    return res.json({ relation });
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function cancelRemoval(req, res, next) {
  try {
    const relation = await trustedService.cancelRemoval(req.params.id, req.user.id);
    return res.json({ relation });
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

module.exports = {
  invite,
  getMe,
  respond,
  cancelInvite,
  remove,
  cancelRemoval,
};
