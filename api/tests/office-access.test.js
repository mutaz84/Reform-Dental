'use strict';

// Free trial / read-only / locked offices (shared/access.js and the check in shared/auth.js).
// Run from the api folder:  node --test tests/office-access.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'office-access-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');

const DAY = 24 * 60 * 60 * 1000;
const HOUSE = 1;

let subscriptions;
let users;
let queries;
let failSubscriptionLookup;

function reset() {
    queries = [];
    failSubscriptionLookup = false;
    users = [
        { Id: 1, Username: 'admin', SubscriptionId: HOUSE },
        { Id: 2, Username: 'house.staff', SubscriptionId: HOUSE },
        { Id: 10, Username: 'trial@qa-test.example', SubscriptionId: 5 },
        { Id: 11, Username: 'readonly@qa-test.example', SubscriptionId: 6 },
        { Id: 12, Username: 'locked@qa-test.example', SubscriptionId: 7 },
        { Id: 13, Username: 'paid@qa-test.example', SubscriptionId: 8 }
    ];
    const now = Date.now();
    subscriptions = {
        1: { Id: 1, OwnerUserId: 1, Status: 'active', TrialEndsAt: null },
        5: { Id: 5, OwnerUserId: 10, Status: 'active', TrialEndsAt: new Date(now + 3.5 * DAY) },
        6: { Id: 6, OwnerUserId: 11, Status: 'active', TrialEndsAt: new Date(now - 2 * DAY) },
        7: { Id: 7, OwnerUserId: 12, Status: 'active', TrialEndsAt: new Date(now - 30 * DAY) },
        8: { Id: 8, OwnerUserId: 13, Status: 'active', TrialEndsAt: null }
    };
}

function runQuery(text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();
    queries.push({ text: q, inputs: { ...inputs } });
    const rs = (recordset = [], rowsAffected = [recordset.length]) => ({ recordset, rowsAffected });

    // shared/office.js
    if (q.includes('FROM dbo.Subscriptions s')) return rs([{ Id: HOUSE }]);
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) return rs([{ Has: 1 }]);
    if (q.startsWith('SELECT TOP 1 Username FROM dbo.Users WHERE Id = @uid')) {
        const u = users.find((x) => x.Id === inputs.uid);
        return rs(u ? [{ Username: u.Username }] : []);
    }
    if (q.startsWith('SELECT TOP 1 SubscriptionId FROM dbo.Users WHERE Id = @uid')) {
        const u = users.find((x) => x.Id === inputs.uid);
        return rs(u ? [{ SubscriptionId: u.SubscriptionId }] : []);
    }
    // shared/access.js
    if (q.startsWith('SELECT TOP 1 * FROM dbo.Subscriptions WHERE Id = @sid')) {
        if (failSubscriptionLookup) throw new Error('Database is waking up');
        return rs(subscriptions[inputs.sid] ? [{ ...subscriptions[inputs.sid] }] : []);
    }
    // tenant.isPlatformAdmin
    if (q.includes("FROM Users WHERE Id = @id AND LOWER(Username) = 'admin'")) {
        const u = users.find((x) => x.Id === inputs.id);
        return rs(u && u.Username === 'admin' ? [{ ok: 1 }] : []);
    }
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        if (inputs.tableName === 'Subscriptions') {
            return rs(['Id', 'OwnerUserId', 'PlanId', 'Status', 'TrialEndsAt', 'ApprovedAt', 'CancelledAt', 'LastPaidOn', 'ModifiedDate'].map((COLUMN_NAME) => ({ COLUMN_NAME })));
        }
        return rs([]);
    }
    // subscriptions admin actions
    if (q.startsWith('UPDATE Subscriptions SET TrialEndsAt = DATEADD(DAY, @days')) {
        const s = subscriptions[inputs.id];
        if (!s) return rs([], [0]);
        const base = s.TrialEndsAt && s.TrialEndsAt > new Date() ? s.TrialEndsAt : new Date();
        s.TrialEndsAt = new Date(base.getTime() + inputs.days * DAY);
        if (['cancelled', 'rejected', 'paused', 'pending'].includes(s.Status)) s.Status = 'active';
        return rs([{ TrialEndsAt: s.TrialEndsAt }], [1]);
    }
    if (q.startsWith('UPDATE Subscriptions SET TrialEndsAt = NULL')) {
        const s = subscriptions[inputs.id];
        if (!s) return rs([], [0]);
        s.TrialEndsAt = null;
        s.Status = 'active';
        return rs([], [1]);
    }
    // subscriptions list (admin screen)
    if (q.includes('FROM Subscriptions s') && q.includes('ORDER BY')) {
        return rs(Object.values(subscriptions).filter((x) => inputs.owner === undefined || x.OwnerUserId === inputs.owner).map((x) => ({ ...x })));
    }
    if (q.startsWith('INSERT INTO') && q.includes('OUTPUT INSERTED.Id')) return rs([{ Id: 900 }], [1]);
    return rs([], [1]);
}

class FakeRequest {
    constructor() { this.inputs = {}; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(text, this.inputs); }
}
const fakePool = { connected: true, request: () => new FakeRequest() };
db.getPool = async () => fakePool;
sql.connect = async () => fakePool;

const access = require('../shared/access');
const office = require('../shared/office');
const categories = require('../categories');
const officeStatus = require('../office-status');
const subscriptionsApi = require('../subscriptions');
const chat = require('../chat');

const person = (id) => users.find((u) => u.Id === id);
async function call(handler, userId, { method = 'GET', params = {}, query = {}, body } = {}) {
    const u = person(userId);
    const context = { res: null, log: Object.assign(() => {}, { warn() {}, error() {}, info() {} }) };
    const token = auth.issueToken({ Id: u.Id, Username: u.Username, Role: 'admin' }).token;
    const req = { method, params, query, body, headers: { authorization: `Bearer ${token}` } };
    req.__rdPermCaller = { username: u.Username, permissions: {} };
    await handler(context, req);
    return context.res;
}
const inserted = () => queries.some((q) => q.text.startsWith('INSERT INTO Categories'));

test.beforeEach(() => { reset(); access.clearAccessCache(); office._resetCache(); });

// ---------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------
test('rule: paid, trial, ended trial, cancelled, paused, pending, rejected', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    const rule = (sub) => access.accessFromSubscription(sub, now);
    assert.equal(rule({ Status: 'active', TrialEndsAt: null }).state, 'full');
    assert.equal(rule(null).state, 'full', 'no subscription row: never lock');

    const trial = rule({ Status: 'active', TrialEndsAt: '2026-12-11T12:00:00Z' });
    assert.equal(trial.state, 'trial');
    assert.equal(trial.daysLeft, 10);
    assert.equal(rule({ Status: 'active', TrialEndsAt: '2026-12-01T13:00:00Z' }).daysLeft, 1, 'last hours count as 1 day');

    const ended = rule({ Status: 'active', TrialEndsAt: '2026-11-28T12:00:00Z' });
    assert.equal(ended.state, 'readonly');
    assert.equal(ended.reason, 'trial_ended');
    assert.equal(ended.readOnlyUntil, '2026-12-05T12:00:00.000Z', `${access.READ_ONLY_DAYS} days after the trial ended`);
    assert.equal(rule({ Status: 'active', TrialEndsAt: '2026-11-24T11:00:00Z' }).state, 'locked');

    assert.equal(rule({ Status: 'cancellation_requested', TrialEndsAt: null }).state, 'full', 'still active until cancelled');
    const cancelled = rule({ Status: 'cancelled', CancelledAt: '2026-11-30T12:00:00Z' });
    assert.deepEqual([cancelled.state, cancelled.reason], ['readonly', 'cancelled']);
    assert.equal(rule({ Status: 'cancelled', CancelledAt: '2026-11-01T12:00:00Z' }).state, 'locked');
    assert.equal(rule({ Status: 'cancelled' }).state, 'locked', 'cancelled with no date');
    assert.deepEqual([rule({ Status: 'paused' }).state, rule({ Status: 'paused' }).reason], ['readonly', 'paused']);
    assert.deepEqual([rule({ Status: 'pending' }).state, rule({ Status: 'pending' }).reason], ['readonly', 'pending']);
    assert.equal(rule({ Status: 'rejected' }).state, 'locked');
    assert.equal(rule({ Status: 'something-new' }).state, 'full', 'unknown status: never lock');
});

// ---------------------------------------------------------------------------
// Enforced on every request
// ---------------------------------------------------------------------------
test('house office: never limited, even with an old trial date on its subscription', async () => {
    subscriptions[1].TrialEndsAt = new Date(Date.now() - 60 * DAY);
    const res = await call(categories, 2, { method: 'POST', body: { name: 'QA-TEST house', categoryType: 'equipment' } });
    assert.equal(res.status, 201);
    assert.equal((await call(officeStatus, 2)).body.state, 'full');
});

test('trial office: everything works, status shows the days left', async () => {
    const res = await call(categories, 10, { method: 'POST', body: { name: 'QA-TEST trial', categoryType: 'equipment' } });
    assert.equal(res.status, 201);
    const status = (await call(officeStatus, 10)).body;
    assert.equal(status.state, 'trial');
    assert.equal(status.daysLeft, 4);
    assert.equal(status.readOnlyDays, access.READ_ONLY_DAYS);
});

test('read-only office: can look, cannot add, change or delete', async () => {
    assert.equal((await call(categories, 11)).status, 200);
    for (const [method, params] of [['POST', {}], ['PUT', { id: '1' }], ['DELETE', { id: '1' }]]) {
        const res = await call(categories, 11, { method, params, body: { name: 'x', categoryType: 'equipment' } });
        assert.equal(res.status, 403, method);
        assert.equal(res.body.code, 'OFFICE_READ_ONLY');
        assert.equal(res.body.access.reason, 'trial_ended');
    }
    assert.ok(!inserted(), 'the change never reached the database');
    const status = (await call(officeStatus, 11)).body;
    assert.equal(status.state, 'readonly');
    assert.ok(status.readOnlyUntil);
});

test('locked office: nothing but its status and its own subscription', async () => {
    let res = await call(categories, 12);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'OFFICE_LOCKED');
    res = await call(categories, 12, { method: 'POST', body: { name: 'x', categoryType: 'equipment' } });
    assert.equal(res.status, 403);
    assert.ok(!inserted());
    assert.equal((await call(officeStatus, 12)).body.state, 'locked');
    res = await call(subscriptionsApi, 12);
    assert.equal(res.status, 200, 'can still see its own subscription');
    res = await call(subscriptionsApi, 12, { method: 'POST', params: { id: '7', action: 'change-plan' }, body: { planId: 2 } });
    assert.equal(res.status, 403, 'but cannot change it');
});

test('paid office: full access', async () => {
    const res = await call(categories, 13, { method: 'POST', body: { name: 'QA-TEST paid', categoryType: 'equipment' } });
    assert.equal(res.status, 201);
});

test('if the check itself fails (database waking up), nobody is locked out', async () => {
    failSubscriptionLookup = true;
    const res = await call(categories, 12, { method: 'POST', body: { name: 'QA-TEST', categoryType: 'equipment' } });
    assert.equal(res.status, 201);
});

test('the answer is remembered for a minute, not looked up on every request', async () => {
    await call(categories, 10);
    await call(categories, 10);
    await call(categories, 10);
    assert.equal(queries.filter((q) => q.text.startsWith('SELECT TOP 1 * FROM dbo.Subscriptions')).length, 1);
});

// ---------------------------------------------------------------------------
// Admin: extend a trial, mark it paid
// ---------------------------------------------------------------------------
test('admin extends an ended trial: the office can work again right away', async () => {
    assert.equal((await call(officeStatus, 12)).body.state, 'locked');
    const res = await call(subscriptionsApi, 1, { method: 'POST', params: { id: '7', action: 'extend-trial' }, body: { days: 14 } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const status = (await call(officeStatus, 12)).body;
    assert.equal(status.state, 'trial');
    assert.equal(status.daysLeft, 14);
});

test('admin extends a running trial from its current end date', async () => {
    await call(subscriptionsApi, 1, { method: 'POST', params: { id: '5', action: 'extend-trial' }, body: { days: 7 } });
    assert.equal((await call(officeStatus, 10)).body.daysLeft, 11);
});

test('admin marks a trial as paid: full access, no trial date', async () => {
    const res = await call(subscriptionsApi, 1, { method: 'POST', params: { id: '6', action: 'end-trial' } });
    assert.equal(res.status, 200);
    assert.equal(subscriptions[6].TrialEndsAt, null);
    assert.equal((await call(officeStatus, 11)).body.state, 'full');
    const q = queries.find((x) => x.text.startsWith('UPDATE Subscriptions SET TrialEndsAt = NULL'));
    assert.match(q.text, /LastPaidOn = CAST\(GETUTCDATE\(\) AS DATE\)/);
});

test('only the platform admin can extend or end a trial', async () => {
    let res = await call(subscriptionsApi, 10, { method: 'POST', params: { id: '5', action: 'extend-trial' }, body: { days: 30 } });
    assert.equal(res.status, 403);
    res = await call(subscriptionsApi, 10, { method: 'POST', params: { id: '5', action: 'end-trial' } });
    assert.equal(res.status, 403);
    res = await call(subscriptionsApi, 1, { method: 'POST', params: { id: '5', action: 'extend-trial' }, body: { days: 0 } });
    assert.equal(res.status, 400);
});

test('admin list shows each office\'s state; the house is always full', async () => {
    subscriptions[1].TrialEndsAt = new Date(Date.now() - 60 * DAY);
    const res = await call(subscriptionsApi, 1);
    assert.equal(res.status, 200);
    const byId = Object.fromEntries(res.body.map((r) => [r.Id, r.OfficeAccess.state]));
    assert.deepEqual(byId, { 1: 'full', 5: 'trial', 6: 'readonly', 7: 'locked', 8: 'full' });
});

test('read-only office: chat can still show who is online and mark messages read, but not send', async () => {
    let res = await call(chat, 11, { method: 'PUT', query: { action: 'status' }, body: { userId: 11, isOnline: true } });
    assert.notEqual(res.status, 403, 'presence is housekeeping');
    res = await call(chat, 11, { method: 'PUT', query: { action: 'markRead' }, body: { userId: 11, otherUserId: 2 } });
    assert.notEqual(res.status, 403);
    res = await call(chat, 11, { method: 'POST', body: { senderId: 11, receiverId: 2, message: 'QA-TEST' } });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'OFFICE_READ_ONLY');
    res = await call(chat, 12, { method: 'PUT', query: { action: 'status' }, body: { userId: 12, isOnline: true } });
    assert.equal(res.status, 403, 'a locked office gets nothing');
});
