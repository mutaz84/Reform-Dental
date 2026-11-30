'use strict';
// Run: node control-center/tests/api.test.js   (uses the in-memory store; no database needed)
const assert = require('assert');
process.env.CONTROL_DB_CONNECTION = 'memory';
const path = require('path');
const api = (p) => require(path.join(__dirname, '..', 'api', p));
const { _setStore, memoryStore } = api('shared/store');
const validate = api('shared/validate');
const me = api('me'); const offices = api('offices'); const plans = api('plans');

const principal = (roles) => Buffer.from(JSON.stringify({ userId: 'u1', userDetails: 'max@example.com', identityProvider: 'aad', userRoles: ['anonymous', 'authenticated', ...roles] })).toString('base64');
const ADMIN = { 'x-ms-client-principal': principal(['controladmin']) };
async function call(fn, method, { id, body, headers = ADMIN } = {}) {
    const context = { log: { error() {} } };
    await fn(context, { method, headers, params: id === undefined ? {} : { id: String(id) }, body });
    return context.res;
}

(async () => {
    _setStore(memoryStore());

    // --- sign-in
    assert.strictEqual((await call(me, 'GET', { headers: {} })).status, 401, 'no sign-in');
    assert.strictEqual((await call(offices, 'GET', { headers: { 'x-ms-client-principal': principal([]) } })).status, 403, 'signed in without the role');
    assert.strictEqual((await call(offices, 'GET', { headers: { 'x-ms-client-principal': 'not-base64-json' } })).status, 401, 'garbage principal');
    const who = await call(me, 'GET');
    assert.deepStrictEqual([who.status, who.body.name], [200, 'max@example.com']);

    // --- plans
    let r = await call(plans, 'POST', { body: { name: 'Standard', monthlyPrice: '199', trialDays: 14, description: 'Up to 25 staff' } });
    assert.strictEqual(r.status, 201); const standard = r.body;
    assert.deepStrictEqual([standard.monthlyPrice, standard.trialDays, standard.isActive], [199, 14, true]);
    r = await call(plans, 'POST', { body: { name: 'standard', monthlyPrice: 10 } });
    assert.strictEqual(r.status, 409, 'duplicate plan name (any case)'); assert(r.body.fields.name);
    r = await call(plans, 'POST', { body: { name: 'X', monthlyPrice: '12.345', trialDays: 200 } });
    assert.strictEqual(r.status, 400); assert(r.body.fields.name && r.body.fields.monthlyPrice && r.body.fields.trialDays, JSON.stringify(r.body.fields));
    r = await call(plans, 'POST', { body: { name: 'Old plan', monthlyPrice: '$1,299.50', isActive: false } });
    assert.strictEqual(r.status, 201); assert.strictEqual(r.body.monthlyPrice, 1299.5); const oldPlan = r.body;
    r = await call(plans, 'PUT', { id: standard.id, body: { monthlyPrice: 249 } });
    assert.deepStrictEqual([r.status, r.body.monthlyPrice, r.body.name], [200, 249, 'Standard']);
    r = await call(plans, 'PUT', { id: 999, body: { monthlyPrice: 1 } });
    assert.strictEqual(r.status, 404);
    r = await call(plans, 'GET');
    assert.deepStrictEqual(r.body.map((p) => p.name), ['Old plan', 'Standard']);

    // --- offices: validation
    const good = { name: 'Smile Dental of Dallas', slug: 'smile-dallas', ownerFirstName: 'Dana', ownerLastName: 'Lee', ownerEmail: 'Dana@SmileDallas.com', planId: standard.id, trialDays: 14, city: 'Dallas', state: 'TX' };
    r = await call(offices, 'POST', { body: { ...good, slug: 'Smile Dallas!', ownerEmail: 'nope', planId: '' } });
    assert.strictEqual(r.status, 400);
    assert(r.body.fields.slug && r.body.fields.ownerEmail && r.body.fields.planId, JSON.stringify(r.body.fields));
    for (const [slug, ok] of [['ab', false], ['a-b', true], ['1abc', false], ['abc-', false], ['ab--cd', false], ['admin', false], ['gray-forest', false], ['x'.repeat(31), false], ['bright-smiles-2', true]])
        assert.strictEqual(!validate.slugProblem(slug), ok, slug);
    assert.strictEqual(validate.suggestSlug('Smile & Co. Dental — Dallas'), 'smile-and-co-dental-dallas');
    assert.strictEqual(validate.suggestSlug('123 Main Street Dental'), 'main-street-dental');
    r = await call(offices, 'POST', { body: { ...good, planId: oldPlan.id } });
    assert.strictEqual(r.status, 400, 'turned-off plan'); assert(r.body.fields.planId);
    r = await call(offices, 'POST', { body: { ...good, planId: 4242 } });
    assert.strictEqual(r.status, 400, 'missing plan');

    // --- offices: create, list, detail
    r = await call(offices, 'POST', { body: good });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body)); const smile = r.body;
    assert.deepStrictEqual([smile.status, smile.ownerEmail, smile.planName, smile.createdBy, smile.events.length], ['draft', 'dana@smiledallas.com', 'Standard', 'max@example.com', 1]);
    r = await call(offices, 'POST', { body: { ...good, name: 'Another' } });
    assert.strictEqual(r.status, 409, 'short name taken'); assert(r.body.fields.slug);
    r = await call(offices, 'POST', { body: { ...good, name: 'North Smiles', slug: 'north-smiles', ownerEmail: 'a@b.co' } });
    assert.strictEqual(r.status, 201); const north = r.body;
    r = await call(offices, 'GET');
    assert.deepStrictEqual(r.body.map((o) => o.slug), ['north-smiles', 'smile-dallas']);
    r = await call(offices, 'GET', { id: 'abc' });
    assert.strictEqual(r.status, 404);
    r = await call(offices, 'GET', { id: 777 });
    assert.strictEqual(r.status, 404);

    // --- offices: edit
    r = await call(offices, 'PUT', { id: smile.id, body: { ownerEmail: 'owner@smiledallas.com', notes: 'Signed 11/30', slug: 'smile-dallas' } });
    assert.deepStrictEqual([r.status, r.body.ownerEmail, r.body.notes], [200, 'owner@smiledallas.com', 'Signed 11/30']);
    assert.strictEqual(r.body.events[0].message, 'Changed owner email, notes.', 'unchanged short name is not listed');
    r = await call(offices, 'PUT', { id: smile.id, body: { slug: 'north-smiles' } });
    assert.strictEqual(r.status, 409);
    r = await call(offices, 'PUT', { id: smile.id, body: { name: '' } });
    assert.strictEqual(r.status, 400);
    r = await call(offices, 'PUT', { id: smile.id, body: {} });
    assert.deepStrictEqual([r.status, r.body.events.length], [200, 2], 'nothing changed, no event');
    // after setup starts, the short name is locked
    const store = api('shared/store').getStore();
    store._db.offices.find((o) => o.Id === smile.id).Status = 'setting_up';
    r = await call(offices, 'PUT', { id: smile.id, body: { slug: 'smile-dfw' } });
    assert.strictEqual(r.status, 400); assert(/can’t change after setup/.test(r.body.fields.slug));
    r = await call(offices, 'PUT', { id: smile.id, body: { planId: oldPlan.id } });
    assert.strictEqual(r.status, 400, 'cannot move to a turned-off plan');

    // --- offices: delete
    r = await call(offices, 'DELETE', { id: smile.id });
    assert.strictEqual(r.status, 409, 'cannot delete once setup started');
    r = await call(offices, 'DELETE', { id: north.id });
    assert.deepStrictEqual([r.status, r.body.deleted], [200, true]);
    r = await call(offices, 'GET');
    assert.deepStrictEqual(r.body.map((o) => o.slug), ['smile-dallas']);
    r = await call(plans, 'GET');
    assert.strictEqual(r.body.find((p) => p.id === standard.id).officeCount, 1);

    // --- not connected yet
    _setStore(null);
    delete process.env.CONTROL_DB_CONNECTION;
    r = await call(offices, 'GET');
    assert.strictEqual(r.status, 503); assert(/CONTROL_DB_CONNECTION/.test(r.body.error));
    r = await call(offices, 'PATCH');
    assert.strictEqual(r.status, 503);

    console.log('control center API tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
