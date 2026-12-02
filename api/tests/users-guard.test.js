'use strict';

// Changing or removing a user: only people in your own office (the platform admin sees all),
// the admin account only by itself, and staff editing themselves can't change their pay or job.
// Run from the api folder:  node --test tests/users-guard.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'users-guard-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');
const office = require('../shared/office');
const access = require('../shared/access');

let PEOPLE;
let log;

function person(Id, Username, Role, SubscriptionId, extra = {}) {
    return {
        Id, Username, Role, SubscriptionId, FirstName: 'QA-TEST', LastName: Username, JobTitle: 'Assistant', HourlyRate: 20, Salary: null,
        EmployeeStatus: 'Active', HomePhone: '555-0100', IsActive: true, PasswordHash: 'old-hash', Permissions: null, ...extra
    };
}

function reset() {
    PEOPLE = [
        person(1, 'admin', 'admin', 1),
        person(2, 'house.manager', 'manager', 1),
        person(13, 'owner3', 'owner', 3),
        person(14, 'staff3', 'user', 3),
        person(20, 'owner4', 'owner', 4),
        person(21, 'staff4', 'user', 4)
    ];
    log = [];
    office._resetCache();
    access.clearAccessCache();
}

const rs = (recordset = [], n) => ({ recordset, rowsAffected: [n == null ? recordset.length : n] });
const byId = (id) => PEOPLE.find((p) => p.Id === Number(id));
// Who a caller can see: the platform admin sees everyone; others see their own office.
const visible = (callerId, targetId) => {
    const c = byId(callerId); const t = byId(targetId);
    if (!c || !t) return false;
    return c.Username === 'admin' || c.Id === t.Id || c.SubscriptionId === t.SubscriptionId;
};

function runQuery(text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();
    if (q.includes('SELECT CategoryKey, PermissionKey, AccessLevel FROM dbo.UserPermissions')) return rs([]);
    if (q.startsWith('SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        if (inputs.tableName === 'Users') return rs(Object.keys(PEOPLE[0]).concat(['ModifiedDate', 'HRInfo']).map((COLUMN_NAME) => ({ COLUMN_NAME })));
        if (inputs.tableName === 'Subscriptions') return rs(['Id', 'OwnerUserId', 'Status'].map((COLUMN_NAME) => ({ COLUMN_NAME })));
        return rs([]);
    }
    if (/^IF (COL_LENGTH|OBJECT_ID)\(/.test(q)) return rs([]);
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) return rs([{ Has: 1 }]);
    if (/^SELECT TOP 1 Id, SubscriptionId FROM Users WHERE Id = @userId/.test(q)) { const p = byId(inputs.userId); return rs(p ? [{ Id: p.Id, SubscriptionId: p.SubscriptionId }] : []); }
    if (/^SELECT TOP 1 Id, Username, Role, Permissions FROM Users WHERE Id = @userId/.test(q)) { const p = byId(inputs.userId); return rs(p ? [{ Id: p.Id, Username: p.Username, Role: p.Role, Permissions: null }] : []); }
    if (/^SELECT TOP 1 Username FROM dbo\.Users WHERE Id = @uid/.test(q)) { const p = byId(inputs.uid); return rs(p ? [{ Username: p.Username }] : []); }
    if (/^SELECT TOP 1 SubscriptionId FROM dbo\.Users WHERE Id = @uid/.test(q)) { const p = byId(inputs.uid); return rs(p ? [{ SubscriptionId: p.SubscriptionId }] : []); }
    if (q.includes('FROM dbo.UserClinics uc JOIN dbo.SubscriptionClinics sc')) return rs([{ SubscriptionId: null }]);
    if (q.includes("FROM Users WHERE Id = @id AND LOWER(Username) = 'admin'")) { const p = byId(inputs.id); return rs(p && p.Username === 'admin' ? [{ ok: 1 }] : []); }
    if (/Subscriptions/.test(q) && (inputs.sid != null || /OwnerUserId/.test(q))) {
        return rs(inputs.sid != null ? [{ Id: inputs.sid, OwnerUserId: inputs.sid === 4 ? 20 : 13, Status: 'active', TrialEndsAt: null }] : [{ Id: 1 }]);
    }

    // the target check
    if (/^SELECT TOP 1 u\.Id, u\.Username, u\.Role FROM Users u WHERE u\.Id = @targetId AND \(u\.Id IN .* OR \(u\.SubscriptionId IS NOT NULL AND u\.SubscriptionId = \(SELECT TOP 1 c\.SubscriptionId FROM Users c WHERE c\.Id = @_tenantUserId\)\)\)$/.test(q)) {
        const t = byId(inputs.targetId);
        return rs(t && visible(inputs._tenantUserId, t.Id) ? [{ Id: t.Id, Username: t.Username, Role: t.Role }] : []);
    }
    if (/^SELECT Role FROM Users WHERE Id = @id/.test(q)) { const p = byId(inputs.id); return rs(p ? [{ Role: p.Role }] : []); }
    if (/^UPDATE Users SET PasswordHash = @passwordHash WHERE Id = @id/.test(q)) {
        const p = byId(inputs.id); if (p) p.PasswordHash = inputs.passwordHash; log.push(['password', inputs.id]); return rs([], p ? 1 : 0);
    }
    if (/^UPDATE Users SET \[/.test(q)) {   // own-profile update
        const p = byId(inputs.id);
        Object.keys(inputs).filter((k) => k.startsWith('p_')).forEach((k) => { p[k.slice(2)] = inputs[k]; });
        log.push(['self', inputs.id, Object.keys(inputs).filter((k) => k.startsWith('p_')).map((k) => k.slice(2)).sort()]);
        return rs([], 1);
    }
    if (/^UPDATE Users SET FirstName=@firstName/.test(q)) {   // full update
        const p = byId(inputs.id);
        Object.assign(p, { FirstName: inputs.firstName, JobTitle: inputs.jobTitle, HourlyRate: inputs.hourlyRate, Role: inputs.role || p.Role });
        log.push(['full', inputs.id]);
        return rs([], 1);
    }
    if (/^UPDATE Users SET IsActive = 0/.test(q)) { const p = byId(inputs.id); p.IsActive = false; log.push(['delete', inputs.id]); return rs([], 1); }
    if (/^DELETE FROM UserClinics|^INSERT INTO UserClinics/.test(q)) return rs([], 0);
    if (/Schedules/.test(q)) return rs([], 0);
    throw new Error(`Unexpected query in test: ${q.slice(0, 160)}`);
}

class FakeRequest {
    constructor() { this.inputs = {}; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(text, this.inputs); }
}
class FakeTransaction { async begin() {} async commit() {} async rollback() {} }
sql.Request = function () { return new FakeRequest(); };
sql.Transaction = FakeTransaction;
db.getPool = async () => ({ connected: true, request: () => new FakeRequest(), close: async () => {} });
db.resetPool = async () => {};

const usersHandler = require('../users/index.js');
const quietLog = Object.assign(() => {}, { warn() {}, error(...a) { if (process.env.UG_DEBUG) console.error(...a); }, info() {} });

async function call(whoId, method, targetId, body) {
    const p = byId(whoId);
    const context = { res: null, log: quietLog, bindingData: { id: String(targetId) } };
    const headers = { authorization: `Bearer ${auth.issueToken({ Id: p.Id, Username: p.Username, Role: p.Role }).token}` };
    await usersHandler(context, { method, params: { id: String(targetId) }, query: {}, body, headers });
    return context.res;
}

test.beforeEach(reset);

test('an office owner can\'t reset the password of someone in another office, or of the admin', async () => {
    for (const target of [21, 20, 2, 1]) {
        const res = await call(13, 'PUT', target, { passwordOnly: true, newPassword: 'QA-TEST-new-pass-9' });
        assert.ok([403, 404].includes(res.status), `target ${target}: ${res.status} ${JSON.stringify(res.body)}`);
        assert.equal(byId(target).PasswordHash, 'old-hash', `target ${target} password unchanged`);
    }
    assert.deepEqual(log, []);
});

test('nor change, promote or remove them', async () => {
    let res = await call(13, 'PUT', 21, { firstName: 'Hacked', jobTitle: 'x', role: 'admin' });
    assert.equal(res.status, 404);
    res = await call(13, 'PUT', 21, { permissionsOnly: true, permissions: { users: { edit: 'full' } } });
    assert.equal(res.status, 404);
    res = await call(13, 'DELETE', 21);
    assert.equal(res.status, 404);
    assert.equal(byId(21).IsActive, true);
    assert.equal(byId(21).FirstName, 'QA-TEST');
    assert.deepEqual(log, []);
});

test('inside their own office it works as before', async () => {
    let res = await call(13, 'PUT', 14, { passwordOnly: true, newPassword: 'QA-TEST-new-pass-9' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.notEqual(byId(14).PasswordHash, 'old-hash');
    res = await call(13, 'PUT', 14, { firstName: 'QA-TEST Renamed', jobTitle: 'Hygienist', hourlyRate: 31 });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(byId(14).JobTitle, 'Hygienist');
    res = await call(13, 'DELETE', 14);
    assert.equal(res.status, 200);
});

test('only the admin account changes the admin account; nobody removes it', async () => {
    let res = await call(2, 'PUT', 1, { passwordOnly: true, newPassword: 'QA-TEST-new-pass-9' });
    assert.equal(res.status, 403, 'a house manager can\'t');
    assert.equal(byId(1).PasswordHash, 'old-hash');
    res = await call(1, 'PUT', 1, { passwordOnly: true, newPassword: 'QA-TEST-new-pass-9' });
    assert.equal(res.status, 200, 'the admin can change its own password');
    res = await call(1, 'DELETE', 1);
    assert.equal(res.status, 403);
    res = await call(1, 'PUT', 21, { firstName: 'QA-TEST Fixed' });
    assert.equal(res.status, 200, 'the platform admin still reaches every office');
});

test('staff editing their own profile can update personal details but not pay, job, status or name to sign in', async () => {
    const res = await call(14, 'PUT', 14, {
        firstName: 'QA-TEST Me', homePhone: '555-0199', emergencyContactName: 'QA-TEST Mom',
        jobTitle: 'Office Manager', hourlyRate: 99, salary: 200000, employeeStatus: 'Active', username: 'boss', role: 'admin',
        hrInfo: { payType: 'salary' }, clinicIds: [99]
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const me = byId(14);
    assert.equal(me.FirstName, 'QA-TEST Me');
    assert.equal(me.HomePhone, '555-0199');
    assert.equal(me.JobTitle, 'Assistant');
    assert.equal(me.HourlyRate, 20);
    assert.equal(me.Role, 'user');
    assert.equal(me.Username, 'staff3');
    assert.deepEqual(log.map((l) => l[0]), ['self']);
    assert.ok(!log[0][2].includes('HourlyRate') && !log[0][2].includes('JobTitle') && !log[0][2].includes('Username'));
});

test('staff can still change their own password, but not their HR file or deactivate themselves', async () => {
    let res = await call(14, 'PUT', 14, { passwordOnly: true, newPassword: 'QA-TEST-new-pass-9' });
    assert.equal(res.status, 200);
    res = await call(14, 'PUT', 14, { hrInfoOnly: true, hrInfo: { payType: 'salary', salary: 200000 } });
    assert.equal(res.status, 403);
    res = await call(14, 'PUT', 14, { deactivateOnly: true, isActive: false });
    assert.equal(res.status, 403);
    res = await call(14, 'PUT', 13, { firstName: 'x' });
    assert.equal(res.status, 403, 'and not other people');
});
