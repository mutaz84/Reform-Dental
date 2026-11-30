'use strict';
const { send, bodyOf, idParam, handler, fail } = require('../shared/http');
const { requireAdmin } = require('../shared/auth');
const { getStore } = require('../shared/store');
const validate = require('../shared/validate');

module.exports = handler(async (context, req) => {
    const store = getStore();
    const id = idParam(req);
    if (Number.isNaN(id)) throw fail(404, 'Plan not found.');
    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'GET' && !id) return send(context, 200, await store.listPlans());
    if (method === 'GET' && id) {
        const plan = await store.getPlan(id);
        if (!plan) throw fail(404, 'Plan not found.');
        return send(context, 200, plan);
    }

    if (method === 'POST' && !id) {
        const body = bodyOf(req);
        if (!body) throw fail(400, 'The request could not be read.');
        const v = validate.plan(body);
        if (!v.ok) throw fail(400, 'Please fix the highlighted fields.', v.errors);
        if (await store.planNameTaken(v.value.name)) throw fail(409, 'Please fix the highlighted fields.', { name: 'A plan with this name already exists.' });
        return send(context, 201, await store.createPlan(v.value));
    }

    if (method === 'PUT' && id) {
        const existing = await store.getPlan(id);
        if (!existing) throw fail(404, 'Plan not found.');
        const body = bodyOf(req);
        if (!body) throw fail(400, 'The request could not be read.');
        const v = validate.plan(body, { partial: true });
        if (!v.ok) throw fail(400, 'Please fix the highlighted fields.', v.errors);
        if (v.value.name && v.value.name !== existing.name && await store.planNameTaken(v.value.name, id)) throw fail(409, 'Please fix the highlighted fields.', { name: 'A plan with this name already exists.' });
        return send(context, 200, await store.updatePlan(id, v.value));
    }

    throw fail(405, 'That action isn’t supported.');
}, { requireAdmin });
