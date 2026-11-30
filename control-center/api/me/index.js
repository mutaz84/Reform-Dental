'use strict';
const { send, handler } = require('../shared/http');
const { requireAdmin } = require('../shared/auth');

module.exports = handler(async (context, req, user) => send(context, 200, { name: user.name, provider: user.provider }), { requireAdmin });
