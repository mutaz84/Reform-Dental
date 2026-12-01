'use strict';

// Office records (procedures, instrument service tickets, logs) are kept per office on the server.
// Run from the api folder:  node --test tests/office-records.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'office-records-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');
const office = require('../shared/office');
const access = require('../shared/access');

const HOUSE = 1;
const PEOPLE = {
    admin: { Id: 1, Username: 'admin', SubscriptionId: HOUSE },
    houseStaff: { Id: 2, Username: 'house.staff', SubscriptionId: HOUSE },
    newOwner: { Id: 13, Username: 'owner@qa-test.example', SubscriptionId: 3 },
    otherOwner: { Id: 20, Username: 'other@qa-test.example', SubscriptionId: 4 },
    noOffice: { Id: 30, Username: 'nobody@qa-test.example', SubscriptionId: null }
};
const SUBSCRIPTIONS = {
    1: { Id: 1, OwnerUserId: 1, Status: 'active', TrialEndsAt: null },
    3: { Id: 3, OwnerUserId: 13, Status: 'active', TrialEndsAt: null },
    4: { Id: 4, OwnerUserId: 20, Status: 'active', TrialEndsAt: null }
};

let rows;
let tableExists;
let nextId;

function reset() {
    nextId = 1;
    tableExists = true;
    rows = [];
    Object.values(SUBSCRIPTIONS).forEach((s) => { s.Status = 'active'; s.TrialEndsAt = null; });
    office._resetCache();
    access.clearAccessCache();
    handler._resetCache();
}

const rs = (recordset = [], rowsAffected = [recordset.length]) => ({ recordset, rowsAffected });

// Which rows a scoped query can see: the house sees its own and unlinked ones, an office its own.
function inScope(q, inputs) {
    if (!q.includes('@_officeSub')) return () => true;
    const house = /SubscriptionId IS NULL OR/.test(q);
    return (r) => (house ? (r.SubscriptionId == null || r.SubscriptionId === inputs._officeSub) : r.SubscriptionId === inputs._officeSub);
}

function runQuery(store, text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();
    const person = (id) => Object.values(PEOPLE).find((p) => p.Id === id);

    if (q.includes("OBJECT_ID('dbo.OfficeRecords', 'U')")) return rs([{ Ready: tableExists ? 1 : 0 }]);
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) return rs([{ Has: 1 }]);
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        const cols = { Users: ['Id', 'Username', 'SubscriptionId'], Subscriptions: ['Id', 'OwnerUserId', 'Status'] }[inputs.tableName] || [];
        return rs(cols.map((COLUMN_NAME) => ({ COLUMN_NAME })));
    }
    if (/^SELECT TOP 1 Id, SubscriptionId FROM Users WHERE Id = @userId/.test(q)) {
        const p = person(inputs.userId);
        return rs(p ? [{ Id: p.Id, SubscriptionId: p.SubscriptionId }] : []);
    }
    if (/^SELECT TOP 1 Username FROM dbo\.Users WHERE Id = @uid/.test(q)) {
        const p = person(inputs.uid);
        return rs(p ? [{ Username: p.Username }] : []);
    }
    if (/^SELECT TOP 1 SubscriptionId FROM dbo\.Users WHERE Id = @uid/.test(q)) {
        const p = person(inputs.uid);
        return rs(p ? [{ SubscriptionId: p.SubscriptionId }] : []);
    }
    if (q.includes('FROM dbo.UserClinics uc JOIN dbo.SubscriptionClinics sc')) return rs([{ SubscriptionId: null }]);
    if (q.includes("FROM Users WHERE Id = @id AND LOWER(Username) = 'admin'")) {
        const p = person(inputs.id);
        return rs(p && p.Username === 'admin' ? [{ ok: 1 }] : []);
    }
    if (/FROM dbo\.Subscriptions s .*JOIN dbo\.Users|OwnerUserId|FROM dbo\.Subscriptions WHERE Id = @sid|FROM Subscriptions/i.test(q) && /Subscriptions/.test(q)) {
        if (inputs.sid != null) return rs(SUBSCRIPTIONS[inputs.sid] ? [{ ...SUBSCRIPTIONS[inputs.sid] }] : []);
        return rs([{ Id: HOUSE, SubscriptionId: HOUSE, HouseId: HOUSE }]);
    }
    if (/^SELECT RecordKey, Data, ModifiedDate FROM dbo\.OfficeRecords WHERE Kind = @kind AND IsDeleted = 0 AND/.test(q)) {
        return rs(store.filter((r) => r.Kind === inputs.kind && !r.IsDeleted && inScope(q, inputs)(r))
            .sort((a, b) => a.Id - b.Id).map((r) => ({ RecordKey: r.RecordKey, Data: r.Data, ModifiedDate: r.ModifiedDate })));
    }
    if (/^MERGE dbo\.OfficeRecords WITH \(HOLDLOCK\) AS t/.test(q)) {
        const hit = store.find((r) => r.Kind === inputs.kind && r.RecordKey === inputs.key && inScope(q, inputs)(r));
        if (hit) Object.assign(hit, { Data: inputs.data, IsDeleted: false, ModifiedDate: new Date(), ModifiedBy: inputs.by });
        else {
            if (store.some((r) => r.Kind === inputs.kind && r.RecordKey === inputs.key && r.SubscriptionId === inputs.sub)) throw new Error('Cannot insert duplicate key row');
            store.push({ Id: nextId++, SubscriptionId: inputs.sub, Kind: inputs.kind, RecordKey: inputs.key, Data: inputs.data, IsDeleted: false, CreatedDate: new Date(), ModifiedDate: new Date(), ModifiedBy: inputs.by });
        }
        return rs([], [1]);
    }
    if (/^SELECT COUNT\(\*\) AS Total FROM dbo\.OfficeRecords WHERE Kind = @kind AND IsDeleted = 0 AND/.test(q)) {
        return rs([{ Total: store.filter((r) => r.Kind === inputs.kind && !r.IsDeleted && inScope(q, inputs)(r)).length }]);
    }
    if (/^UPDATE dbo\.OfficeRecords SET IsDeleted = 1/.test(q)) {
        const keys = Object.keys(inputs).filter((k) => /^k\d+$/.test(k)).map((k) => inputs[k]);
        let n = 0;
        store.forEach((r) => {
            if (r.Kind === inputs.kind && keys.includes(r.RecordKey) && !r.IsDeleted && inScope(q, inputs)(r)) { r.IsDeleted = true; n += 1; }
        });
        return rs([], [n]);
    }
    throw new Error(`Unexpected query in test: ${q.slice(0, 200)}`);
}

class FakeRequest {
    constructor(tx) { this.inputs = {}; this.tx = tx || null; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(this.tx ? this.tx.rows : rows, text, this.inputs); }
}
class FakeTransaction {
    constructor() { this.rows = null; }
    async begin() { this.rows = rows.map((r) => ({ ...r })); }
    async commit() { rows = this.rows; }
    async rollback() { this.rows = null; }
}
sql.Transaction = FakeTransaction;
sql.Request = function (tx) { return new FakeRequest(tx); };
const fakePool = { connected: true, request: () => new FakeRequest() };
db.getPool = async () => fakePool;
db.resetPool = async () => {};

const handler = require('../office-records');

async function call(person, { method = 'GET', query = {}, body } = {}) {
    const context = { res: null, log: Object.assign(() => {}, { warn() {}, error() {}, info() {} }) };
    const token = auth.issueToken({ Id: person.Id, Username: person.Username, Role: 'admin' }).token;
    const req = { method, params: {}, query, body, headers: { authorization: `Bearer ${token}` } };
    await handler(context, req);
    return context.res;
}

const proc = (id, name) => ({ key: id, data: { id, name, instruments: [{ id: 'mirror-1', qty: 1 }] } });

test.beforeEach(reset);

test('an office saves a record and reads it back; other offices never see it', async () => {
    let res = await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'procedures', ...proc('proc-1', 'QA-TEST Cleaning') } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    res = await call(PEOPLE.newOwner, { query: { kind: 'procedures' } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map((r) => r.data.name), ['QA-TEST Cleaning']);
    assert.equal(rows[0].SubscriptionId, 3);
    assert.equal(rows[0].ModifiedBy, 13);

    for (const other of [PEOPLE.otherOwner, PEOPLE.houseStaff]) {
        res = await call(other, { query: { kind: 'procedures' } });
        assert.deepEqual(res.body, [], `${other.Username} sees nothing`);
    }
});

test('saving the same key again replaces it; several at once; the same key in two offices stays separate', async () => {
    await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'procedures', ...proc('proc-1', 'QA-TEST v1') } });
    await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'procedures', items: [proc('proc-1', 'QA-TEST v2'), proc('proc-2', 'QA-TEST Second')] } });
    await call(PEOPLE.otherOwner, { method: 'PUT', body: { kind: 'procedures', ...proc('proc-1', 'QA-TEST Other office') } });
    const mine = await call(PEOPLE.newOwner, { query: { kind: 'procedures' } });
    assert.deepEqual(mine.body.map((r) => [r.key, r.data.name]), [['proc-1', 'QA-TEST v2'], ['proc-2', 'QA-TEST Second']]);
    const theirs = await call(PEOPLE.otherOwner, { query: { kind: 'procedures' } });
    assert.deepEqual(theirs.body.map((r) => r.data.name), ['QA-TEST Other office']);
});

test('removing: one or several; only in your own office; a removed key can be saved again', async () => {
    await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'instrument-tickets', items: [{ key: 'isrv-1', data: { id: 'isrv-1' } }, { key: 'isrv-2', data: { id: 'isrv-2' } }, { key: 'isrv-3', data: { id: 'isrv-3' } }] } });
    await call(PEOPLE.otherOwner, { method: 'PUT', body: { kind: 'instrument-tickets', key: 'isrv-1', data: { id: 'isrv-1', other: true } } });

    let res = await call(PEOPLE.newOwner, { method: 'DELETE', query: { kind: 'instrument-tickets', key: 'isrv-1' } });
    assert.equal(res.body.removed, 1);
    res = await call(PEOPLE.newOwner, { method: 'DELETE', body: { kind: 'instrument-tickets', keys: ['isrv-2', 'isrv-3'] } });
    assert.equal(res.body.removed, 2);
    res = await call(PEOPLE.newOwner, { query: { kind: 'instrument-tickets' } });
    assert.deepEqual(res.body, []);
    res = await call(PEOPLE.otherOwner, { query: { kind: 'instrument-tickets' } });
    assert.deepEqual(res.body.map((r) => r.data.other), [true], 'the other office\'s isrv-1 is untouched');

    await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'instrument-tickets', key: 'isrv-1', data: { id: 'isrv-1', back: true } } });
    res = await call(PEOPLE.newOwner, { query: { kind: 'instrument-tickets' } });
    assert.deepEqual(res.body.map((r) => r.data.back), [true]);
});

test('the house keeps its records apart from new offices', async () => {
    await call(PEOPLE.houseStaff, { method: 'PUT', body: { kind: 'assignment-log', key: 'tal_1', data: { id: 'tal_1', action: 'Archived' } } });
    assert.equal(rows[0].SubscriptionId, HOUSE);
    let res = await call(PEOPLE.admin, { query: { kind: 'assignment-log' } });
    assert.deepEqual(res.body.map((r) => r.key), ['tal_1'], 'everyone in the house sees it');
    res = await call(PEOPLE.newOwner, { query: { kind: 'assignment-log' } });
    assert.deepEqual(res.body, []);
});

test('an office can keep only so many of each kind; a batch over the limit saves nothing', async () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ key: `act-${i}`, data: { id: `act-${i}` } }));
    let res = await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'task-activity', items } });
    assert.equal(res.status, 200);
    res = await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'task-activity', items: items.map((it) => ({ ...it, key: `${it.key}-b` })) } });
    assert.equal(res.status, 200);
    res = await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'task-activity', items: items.map((it) => ({ ...it, key: `${it.key}-c` })) } });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'OFFICE_RECORDS_FULL');
    res = await call(PEOPLE.newOwner, { query: { kind: 'task-activity' } });
    assert.equal(res.body.length, 400, 'the refused batch left nothing behind');
});

test('a read-only office can read but not change its records', async () => {
    await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'procedures', ...proc('proc-1', 'QA-TEST Before') } });
    SUBSCRIPTIONS[3].Status = 'paused';
    access.clearAccessCache();
    let res = await call(PEOPLE.newOwner, { query: { kind: 'procedures' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 1);
    res = await call(PEOPLE.newOwner, { method: 'PUT', body: { kind: 'procedures', ...proc('proc-2', 'QA-TEST Refused') } });
    assert.equal(res.status, 403);
    res = await call(PEOPLE.newOwner, { method: 'DELETE', query: { kind: 'procedures', key: 'proc-1' } });
    assert.equal(res.status, 403);
    assert.equal(rows.filter((r) => !r.IsDeleted).length, 1);
});

test('bad requests are refused with a reason', async () => {
    const bad = [
        { body: { kind: 'secrets', key: 'a', data: {} }, status: 400 },
        { body: { kind: 'procedures', key: 'has spaces', data: {} }, status: 400 },
        { body: { kind: 'procedures', key: 'proc-1' }, status: 400 },
        { body: { kind: 'procedures', key: 'proc-1', data: { big: 'x'.repeat(600 * 1024) } }, status: 400 },
        { body: { kind: 'procedures', items: [] }, status: 400 }
    ];
    for (const b of bad) {
        const res = await call(PEOPLE.newOwner, { method: 'PUT', body: b.body });
        assert.equal(res.status, b.status, JSON.stringify(b.body).slice(0, 80));
        assert.ok(res.body.error);
    }
    const res = await call(PEOPLE.newOwner, { query: { kind: 'nope' } });
    assert.equal(res.status, 400);
    assert.equal(rows.length, 0);
});

test('someone not linked to an office can\'t save; signing in is required', async () => {
    let res = await call(PEOPLE.noOffice, { method: 'PUT', body: { kind: 'procedures', ...proc('proc-1', 'x') } });
    assert.ok([403].includes(res.status), String(res.status));
    const context = { res: null, log: Object.assign(() => {}, { warn() {}, error() {} }) };
    await handler(context, { method: 'GET', params: {}, query: { kind: 'procedures' }, headers: {} });
    assert.equal(context.res.status, 401);
});

test('until the SQL is run, the answer says so (and nothing is mixed between offices)', async () => {
    tableExists = false;
    handler._resetCache();
    const res = await call(PEOPLE.newOwner, { query: { kind: 'procedures' } });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'OFFICE_RECORDS_MISSING');
});
