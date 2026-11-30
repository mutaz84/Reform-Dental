'use strict';
const { send, bodyOf, idParam, handler, fail } = require('../shared/http');
const { requireAdmin } = require('../shared/auth');
const { getStore } = require('../shared/store');
const validate = require('../shared/validate');

const LABELS = { name: 'office name', slug: 'short name', ownerFirstName: 'owner first name', ownerLastName: 'owner last name', ownerEmail: 'owner email',
    ownerPhone: 'owner phone', city: 'city', state: 'state', planId: 'plan', trialDays: 'trial days', notes: 'notes' };

function isDuplicate(err) { return err && (err.number === 2601 || err.number === 2627); }

async function checkPlan(store, planId, currentPlanId) {
    const plan = await store.getPlan(planId);
    if (!plan) throw fail(400, 'Please fix the highlighted fields.', { planId: 'That plan doesn’t exist.' });
    if (!plan.isActive && planId !== currentPlanId) throw fail(400, 'Please fix the highlighted fields.', { planId: 'That plan is turned off. Choose another.' });
    return plan;
}

module.exports = handler(async (context, req, user) => {
    const store = getStore();
    const id = idParam(req);
    if (Number.isNaN(id)) throw fail(404, 'Office not found.');
    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'GET') {
        if (!id) return send(context, 200, await store.listOffices());
        const office = await store.getOffice(id);
        if (!office) throw fail(404, 'Office not found.');
        return send(context, 200, office);
    }

    if (method === 'POST' && !id) {
        const body = bodyOf(req);
        if (!body) throw fail(400, 'The request could not be read.');
        const v = validate.office(body);
        if (!v.ok) throw fail(400, 'Please fix the highlighted fields.', v.errors);
        await checkPlan(store, v.value.planId, null);
        if (await store.slugTaken(v.value.slug)) throw fail(409, 'Please fix the highlighted fields.', { slug: 'Another office already uses this short name.' });
        try {
            const office = await store.createOffice(v.value, user.name);
            return send(context, 201, office);
        } catch (err) {
            if (isDuplicate(err)) throw fail(409, 'Please fix the highlighted fields.', { slug: 'Another office already uses this short name.' });
            throw err;
        }
    }

    if (method === 'PUT' && id) {
        const existing = await store.getOffice(id);
        if (!existing) throw fail(404, 'Office not found.');
        const body = bodyOf(req);
        if (!body) throw fail(400, 'The request could not be read.');
        const v = validate.office(body, { partial: true });
        if (!v.ok) throw fail(400, 'Please fix the highlighted fields.', v.errors);
        const changes = {};
        Object.entries(v.value).forEach(([k, val]) => { if (existing[k] !== val) changes[k] = val; });
        if ('slug' in changes && existing.status !== 'draft') throw fail(400, 'Please fix the highlighted fields.', { slug: 'The short name can’t change after setup has started, because the website and database use it.' });
        if ('planId' in changes) await checkPlan(store, changes.planId, existing.planId);
        if ('slug' in changes && await store.slugTaken(changes.slug, id)) throw fail(409, 'Please fix the highlighted fields.', { slug: 'Another office already uses this short name.' });
        if (!Object.keys(changes).length) return send(context, 200, existing);
        const message = `Changed ${Object.keys(changes).map((k) => LABELS[k] || k).join(', ')}.`;
        try {
            return send(context, 200, await store.updateOffice(id, changes, user.name, message));
        } catch (err) {
            if (isDuplicate(err)) throw fail(409, 'Please fix the highlighted fields.', { slug: 'Another office already uses this short name.' });
            throw err;
        }
    }

    if (method === 'DELETE' && id) {
        const existing = await store.getOffice(id);
        if (!existing) throw fail(404, 'Office not found.');
        if (existing.status !== 'draft') throw fail(409, 'Only offices that haven’t been set up yet can be deleted.');
        await store.deleteOffice(id);
        return send(context, 200, { deleted: true });
    }

    throw fail(405, 'That action isn’t supported.');
}, { requireAdmin });
