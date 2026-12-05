const unlockRequestService = require('../services/unlockRequest.service');

function handleServiceError(res, next, error) {
  if (error && error.status) {
    return res.status(error.status).json({
      error: error.message,
      code: error.code,
    });
  }
  return next(error);
}

async function create(req, res, next) {
  try {
    const requestRow = await unlockRequestService.createUnlockRequest(req.user.id, {
      kind: req.body.kind,
      appLabel: req.body.app_label,
      changeSummary: req.body.change_summary,
      reason: req.body.reason,
    });
    return res.status(201).json({ request: requestRow });
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function incoming(req, res, next) {
  try {
    const data = await unlockRequestService.getIncomingRequests(req.user.id, {
      status: req.query.status,
    });
    return res.json(data);
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function mine(req, res, next) {
  try {
    const data = await unlockRequestService.getMyRequests(req.user.id, {
      limit: req.query.limit,
    });
    return res.json(data);
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function getById(req, res, next) {
  try {
    const data = await unlockRequestService.getRequestById(req.params.id, req.user.id);
    return res.json(data);
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function decision(req, res, next) {
  try {
    const updated = await unlockRequestService.decideRequest(
      req.params.id,
      req.user.id,
      req.body.action
    );
    return res.json({ request: updated });
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function cancel(req, res, next) {
  try {
    const updated = await unlockRequestService.cancelRequest(req.params.id, req.user.id);
    return res.json({ request: updated });
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

async function consume(req, res, next) {
  try {
    const result = await unlockRequestService.consumeRequest(
      req.params.id,
      req.user.id,
      req.body.idempotency_key
    );
    return res.json(result);
  } catch (error) {
    return handleServiceError(res, next, error);
  }
}

module.exports = {
  create,
  incoming,
  mine,
  getById,
  decision,
  cancel,
  consume,
};
