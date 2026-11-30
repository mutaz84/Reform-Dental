'use strict';

// Saved dashboards stay in this site's own database; each office sees its own.
// Run from the api folder:  node --test tests/dashboard-configs.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');
const http = require('http');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'dashboard-configs-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');

// Any call to another server fails the test.
let outbound = 0;
https.request = () => { outbound += 1; throw new Error('No calls to other servers expected'); };
http.request = () => { outbound += 1; throw new Error('No calls to other servers expected'); };

const PEOPLE = {
    admin: { Id: 1, Username: 'admin', SubscriptionId: 1 },
    houseStaff: { Id: 2, Username: 'house.staff', SubscriptionId: 1 },
    newOwner: { Id: 13, Username: 'owner@qa-test.example', SubscriptionId: 3 }
};

let rows;
let queries;

function reset() {
    outbound = 0;
    queries = [];
    rows = [
        { Id: 'dash-house', SubscriptionId: 1, OwnerUserId: 2, Name: 'House overview', Description: null, SnapshotJson: '{"w":1}', CreatedAt: new Date(), UpdatedAt: new Date() },
        { Id: 'dash-admin', SubscriptionId: null, OwnerUserId: 1, Name: 'Admin only', Description: null, SnapshotJson: '{}', CreatedAt: new Date(), UpdatedAt: new Date() }
    ];
}

function visible(q, inputs) {
    return (r) => {
        if (/Id = @id/.test(q) && r.Id !== inputs.id) return false;
        if (q.includes('@scopeSubscriptionId')) {
            return r.SubscriptionId === inputs.scopeSubscriptionId || (r.SubscriptionId == null && r.OwnerUserId === inputs.scopeUserId);
        }
        if (q.includes('OwnerUserId = @scopeUserId')) return r.OwnerUserId === inputs.scopeUserId;
        return true;
    };
}

function runQuery(text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();
    queries.push(q);
    const rs = (recordset = [], rowsAffected = [recordset.length]) => ({ recordset, rowsAffected });
    const person = (id) => Object.values(PEOPLE).find((p) => p.Id === id);

    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        const cols = { Users: ['Id', 'Username', 'SubscriptionId'], Subscriptions: ['Id', 'OwnerUserId', 'Status'] }[inputs.tableName] || [];
        return rs(cols.map((COLUMN_NAME) => ({ COLUMN_NAME })));
    }
    if (q.startsWith('SELECT TOP 1 Id, SubscriptionId FROM Users WHERE Id = @userId')) {
        const p = person(inputs.userId);
        return rs(p ? [{ Id: p.Id, SubscriptionId: p.SubscriptionId }] : []);
    }
    if (q.includes("FROM Users WHERE Id = @id AND LOWER(Username) = 'admin'")) {
        const p = person(inputs.id);
        return rs(p && p.Username === 'admin' ? [{ ok: 1 }] : []);
    }
    if (q.startsWith('SELECT Id, SubscriptionId, OwnerUserId, Name, Description, SnapshotJson, CreatedAt, UpdatedAt FROM dbo.DashboardConfigs WHERE Id = @id')) {
        return rs(rows.filter((r) => r.Id === inputs.id).map((r) => ({ ...r })));
    }
    if (q.startsWith('SELECT Id, SubscriptionId, OwnerUserId, Name, Description, SnapshotJson, CreatedAt, UpdatedAt FROM dbo.DashboardConfigs WHERE')) {
        return rs(rows.filter(visible(q, inputs)).map((r) => ({ ...r })));
    }
    if (q.startsWith('IF EXISTS (SELECT 1 FROM dbo.DashboardConfigs WHERE')) {
        const existing = rows.find(visible(q.split(') BEGIN')[0], inputs));
        if (existing) {
            Object.assign(existing, { Name: inputs.name, Description: inputs.description, SnapshotJson: inputs.snapshotJson, SubscriptionId: inputs.subscriptionId, OwnerUserId: inputs.ownerUserId, UpdatedAt: new Date() });
        } else {
            if (rows.some((r) => r.Id === inputs.id)) throw new Error('Violation of PRIMARY KEY constraint');
            rows.push({ Id: inputs.id, SubscriptionId: inputs.subscriptionId, OwnerUserId: inputs.ownerUserId, Name: inputs.name, Description: inputs.description, SnapshotJson: inputs.snapshotJson, CreatedAt: new Date(), UpdatedAt: new Date() });
        }
        return rs([], [1]);
    }
    if (q.startsWith('DELETE FROM dbo.DashboardConfigs WHERE')) {
        const before = rows.length;
        rows = rows.filter((r) => !visible(q, inputs)(r));
        return rs([], [before - rows.length]);
    }
    throw new Error(`Unexpected query in test: ${q.slice(0, 160)}`);
}

class FakeRequest {
    constructor() { this.inputs = {}; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(text, this.inputs); }
    async batch(text) { queries.push(String(text).replace(/\s+/g, ' ').trim()); return { recordset: [], rowsAffected: [] }; }
}
const fakePool = { connected: true, request: () => new FakeRequest() };
db.getPool = async () => fakePool;
db.resetPool = async () => {};

const dashboards = require('../dashboard-configs');

async function call(person, { method = 'GET', params = {}, body, host = 'black-sky-06e87aa10.3.azurestaticapps.net' } = {}) {
    const context = { res: null, log: Object.assign(() => {}, { warn() {}, error() {}, info() {} }) };
    const token = auth.issueToken({ Id: person.Id, Username: person.Username, Role: 'admin' }).token;
    const req = { method, params, query: {}, body, headers: { authorization: `Bearer ${token}`, host, 'x-forwarded-host': host } };
    await dashboards(context, req);
    return context.res;
}

test.beforeEach(reset);

test('on black-sky, dashboards are answered here, never sent to another server', async () => {
    const res = await call(PEOPLE.newOwner);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(outbound, 0);
    assert.ok(queries.some((q) => q.includes('CREATE TABLE dbo.DashboardConfigs')), 'the table is created here if missing');
});

test('a new office is not signed out: it gets an empty list, then its own dashboards', async () => {
    let res = await call(PEOPLE.newOwner);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);

    res = await call(PEOPLE.newOwner, { method: 'POST', body: { id: 'dash-qa-test', name: 'QA-TEST board', snapshot: { widgets: [] } } });
    assert.equal(res.status, 200);
    assert.equal(res.body.subscriptionId, 3);
    assert.equal(res.body.ownerUserId, 13);

    res = await call(PEOPLE.newOwner);
    assert.deepEqual(res.body.map((d) => d.name), ['QA-TEST board']);
});

test('your office keeps its shared dashboards and never sees another office\'s', async () => {
    await call(PEOPLE.newOwner, { method: 'POST', body: { id: 'dash-qa-test', name: 'QA-TEST board' } });
    const res = await call(PEOPLE.houseStaff);
    assert.deepEqual(res.body.map((d) => d.id), ['dash-house']);
});

test('a new office cannot change or delete another office\'s dashboard', async () => {
    let res = await call(PEOPLE.newOwner, { method: 'DELETE', params: { id: 'dash-house' } });
    assert.equal(res.status, 200);
    assert.ok(rows.some((r) => r.Id === 'dash-house'), 'still there');
    res = await call(PEOPLE.newOwner, { method: 'PUT', params: { id: 'dash-house' }, body: { name: 'taken over' } });
    assert.equal(res.status, 500, 'same id belongs to someone else: refused by the database');
    assert.equal(rows.find((r) => r.Id === 'dash-house').Name, 'House overview');
});

test('the platform admin sees their own dashboards', async () => {
    const res = await call(PEOPLE.admin);
    assert.deepEqual(res.body.map((d) => d.id), ['dash-admin']);
});

test('signing in is still required', async () => {
    const context = { res: null, log: Object.assign(() => {}, { warn() {}, error() {} }) };
    await dashboards(context, { method: 'GET', params: {}, query: {}, headers: { host: 'black-sky-06e87aa10.3.azurestaticapps.net' } });
    assert.equal(context.res.status, 401);
});
