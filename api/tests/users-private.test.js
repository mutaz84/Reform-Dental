'use strict';

// Private parts of a staff profile (SSN, pay, date of birth, home address, emergency contacts...)
// go only to admins, managers, people allowed to open profiles, and the person themself.
// Run from the api folder:  node --test tests/users-private.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'users-private-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');
const office = require('../shared/office');
const access = require('../shared/access');

const PRIVATE = ['SSN', 'Salary', 'HourlyRate', 'SeparationReason', 'Documents', 'FailedLoginAttempts',
    'EmergencyContactName', 'EmergencyContactRelationship', 'EmergencyContactPhone', 'EmergencyContactEmail',
    'Address', 'City', 'State', 'ZipCode', 'HomePhone', 'PersonalEmail', 'DateOfBirth', 'Gender', 'NextReviewDate', 'SeparationDate'];

function person(Id, Username, Role, extra = {}) {
    return {
        Id, Username, Role, SubscriptionId: 3, FirstName: 'QA-TEST', LastName: Username, JobTitle: 'Assistant', CellPhone: '555-0100',
        WorkEmail: `${Username}@qa-test.example`, Color: '#3b82f6', IsActive: true, Permissions: null,
        SSN: `123-45-67${Id}`, Salary: 50000 + Id, HourlyRate: 20 + Id, HRInfo: JSON.stringify({ shirtSize: 'M' }), SeparationReason: null,
        Documents: '[]', FailedLoginAttempts: 1, EmergencyContactName: 'QA-TEST Contact', EmergencyContactRelationship: 'Sibling',
        EmergencyContactPhone: '555-0199', EmergencyContactEmail: 'contact@qa-test.example', Address: '1 QA-TEST St', City: 'Dallas',
        State: 'TX', ZipCode: '75001', HomePhone: '555-0111', PersonalEmail: `${Username}@home.example`, DateOfBirth: '1990-04-12',
        Gender: 'F', NextReviewDate: '2027-01-15', SeparationDate: null,
        ...extra
    };
}
let PEOPLE;
let userPermissions;

function reset() {
    PEOPLE = [
        person(13, 'owner', 'owner'),
        person(14, 'manager', 'manager'),
        person(15, 'staff', 'user'),
        person(16, 'staff2', 'user')
    ];
    userPermissions = {};
    office._resetCache();
    access.clearAccessCache();
}

const rs = (recordset = []) => ({ recordset, rowsAffected: [recordset.length] });
const byId = (id) => PEOPLE.find((p) => p.Id === Number(id));

function runQuery(text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();
    if (q.startsWith('SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        if (inputs.tableName === 'Users') return rs(Object.keys(PEOPLE[0]).map((COLUMN_NAME) => ({ COLUMN_NAME })));
        if (inputs.tableName === 'Subscriptions') return rs(['Id', 'OwnerUserId', 'Status'].map((COLUMN_NAME) => ({ COLUMN_NAME })));
        return rs([]);
    }
    if (q.includes('SELECT CategoryKey, PermissionKey, AccessLevel FROM dbo.UserPermissions')) return rs(userPermissions[inputs.userId] || []);
    if (/^IF (COL_LENGTH|OBJECT_ID)\(/.test(q)) return rs([]);                       // storage checks (already there)
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) return rs([{ Has: 1 }]);
    if (/^SELECT TOP 1 Id, SubscriptionId FROM Users WHERE Id = @userId/.test(q)) {
        const p = byId(inputs.userId); return rs(p ? [{ Id: p.Id, SubscriptionId: p.SubscriptionId }] : []);
    }
    if (/^SELECT TOP 1 Id, Username, Role, Permissions FROM Users WHERE Id = @userId/.test(q)) {
        const p = byId(inputs.userId); return rs(p ? [{ Id: p.Id, Username: p.Username, Role: p.Role, Permissions: p.Permissions }] : []);
    }
    if (/^SELECT UserId, CategoryKey, PermissionKey, AccessLevel FROM dbo\.UserPermissions WHERE UserId IN/.test(q)) return rs([]);
    if (/^SELECT TOP 1 Username FROM dbo\.Users WHERE Id = @uid/.test(q)) { const p = byId(inputs.uid); return rs(p ? [{ Username: p.Username }] : []); }
    if (/^SELECT TOP 1 SubscriptionId FROM dbo\.Users WHERE Id = @uid/.test(q)) { const p = byId(inputs.uid); return rs(p ? [{ SubscriptionId: p.SubscriptionId }] : []); }
    if (q.includes('FROM dbo.UserClinics uc JOIN dbo.SubscriptionClinics sc')) return rs([{ SubscriptionId: null }]);
    if (q.includes("FROM Users WHERE Id = @id AND LOWER(Username) = 'admin'")) return rs([]);
    if (/Subscriptions/.test(q) && (inputs.sid != null || /OwnerUserId/.test(q))) {
        return rs(inputs.sid != null ? [{ Id: inputs.sid, OwnerUserId: 13, Status: 'active', TrialEndsAt: null }] : [{ Id: 1 }]);
    }
    const one = q.match(/^SELECT u\.Id, .* FROM Users u .*WHERE .*u\.Id = @id/);
    if (one) { const p = byId(inputs.id); return rs(p ? [{ ...p, ClinicIdsJson: '[]', ClinicsJson: '[]' }] : []); }
    if (/^SELECT u\.Id, .* FROM Users u /.test(q)) return rs(PEOPLE.map((p) => ({ ...p, ClinicIdsJson: '[]', ClinicsJson: '[]' })));
    throw new Error(`Unexpected query in test: ${q.slice(0, 160)}`);
}

class FakeRequest {
    constructor() { this.inputs = {}; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(text, this.inputs); }
}
sql.Request = function () { return new FakeRequest(); };
db.getPool = async () => ({ connected: true, request: () => new FakeRequest() });
db.resetPool = async () => {};

const usersHandler = require('../users/index.js');
const quietLog = Object.assign(() => {}, { warn() {}, error(...a) { if (process.env.UP_DEBUG) console.error(...a); }, info() {} });

async function get(who, id) {
    const p = byId(who);
    const context = { res: null, log: quietLog, bindingData: id ? { id } : {} };
    const headers = { authorization: `Bearer ${auth.issueToken({ Id: p.Id, Username: p.Username, Role: p.Role }).token}` };
    await usersHandler(context, { method: 'GET', params: id ? { id } : {}, query: {}, headers });
    return context.res;
}
const row = (list, id) => list.find((u) => Number(u.Id) === id);
const shown = (u) => PRIVATE.filter((f) => u[f] !== null && u[f] !== undefined);

test.beforeEach(reset);

test('staff get coworkers without the private parts, marked as hidden, and their own record in full', async () => {
    const res = await get(15);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const other = row(res.body, 16);
    assert.deepEqual(shown(other), [], 'nothing private about a coworker');
    assert.deepEqual(other.HRInfo, {});
    assert.equal(other.PrivateFieldsHidden, true);
    assert.equal(other.JobTitle, 'Assistant', 'work details still come through');
    assert.equal(other.CellPhone, '555-0100');
    assert.equal(other.WorkEmail, 'staff2@qa-test.example');

    const self = row(res.body, 15);
    assert.equal(self.SSN, '6715', 'only the last 4 digits');
    assert.equal(self.DateOfBirth, '1990-04-12');
    assert.equal(self.PrivateFieldsHidden, undefined);
    for (const managerRow of [row(res.body, 13), row(res.body, 14)]) assert.deepEqual(shown(managerRow), []);
});

test('managers and owners get everything, with nothing marked hidden', async () => {
    for (const who of [13, 14]) {
        const res = await get(who);
        assert.equal(res.status, 200);
        for (const u of res.body) {
            assert.equal(u.PrivateFieldsHidden, undefined);
            assert.equal(u.DateOfBirth, '1990-04-12');
            assert.ok(u.SSN);
        }
    }
});

test('staff allowed to open profiles (Users > Edit Users, Read) get everything', async () => {
    userPermissions[15] = [
        { CategoryKey: 'meta', PermissionKey: 'v2', AccessLevel: 'full' },
        { CategoryKey: 'users', PermissionKey: 'edit', AccessLevel: 'readonly' }
    ];
    const res = await get(15);
    assert.equal(row(res.body, 16).SSN, '6716');
    assert.equal(row(res.body, 16).PrivateFieldsHidden, undefined);
});

test('asking for one person follows the same rule', async () => {
    let res = await get(15, '16');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(shown(res.body), []);
    assert.equal(res.body.PrivateFieldsHidden, true);
    res = await get(15, '15');
    assert.equal(res.body.SSN, '6715');
    res = await get(14, '16');
    assert.equal(res.body.DateOfBirth, '1990-04-12');
});
