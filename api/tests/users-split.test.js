'use strict';

// Logins separate from employees: private details in dbo.EmployeePrivateInfo (SSN last 4 only),
// "can sign in" and "on staff" switches, and the Logins & Access changes (accessOnly).
// Run from the api folder:  node --test tests/users-split.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'users-split-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');
const office = require('../shared/office');
const access = require('../shared/access');

const PRIVATE = ['SSN', 'DateOfBirth', 'Gender', 'Address', 'City', 'State', 'ZipCode', 'HomePhone', 'PersonalEmail',
    'EmergencyContactName', 'EmergencyContactRelationship', 'EmergencyContactPhone', 'EmergencyContactEmail',
    'HourlyRate', 'Salary', 'NextReviewDate', 'SeparationDate', 'SeparationReason', 'Documents'];
const USER_COLUMNS = ['Id', 'Username', 'PasswordHash', 'FirstName', 'MiddleName', 'LastName', 'WorkEmail', 'CellPhone', 'JobTitle', 'StaffType',
    'EmployeeType', 'Department', 'EmployeeStatus', 'Role', 'HireDate', 'Color', 'ProfileImage', 'Permissions', 'CreatedDate', 'ModifiedDate',
    'IsActive', 'IsOnline', 'LastSeen', 'RoleId', 'Title', 'OfficeLocation', 'DirectSupervisor', 'PhotoFileName', 'FailedLoginAttempts',
    'SubscriptionId', ...PRIVATE];

let PEOPLE, EPI, splitColumns, privateTable, sessions, nextId;

function person(Id, Username, Role, SubscriptionId, extra = {}) {
    const row = { Id, Username, Role, SubscriptionId, PasswordHash: 'old-hash', FirstName: 'QA-TEST', LastName: Username, JobTitle: 'Assistant',
        EmployeeStatus: 'Active', IsActive: true, Permissions: null, FailedLoginAttempts: 2, CanSignIn: true, OnStaff: true };
    PRIVATE.forEach((c) => { row[c] = null; });
    return Object.assign(row, extra);
}

function reset({ split = true, table = true } = {}) {
    PEOPLE = [
        person(1, 'admin', 'admin', 1),
        person(13, 'owner3', 'admin', 3),
        person(14, 'staff3', 'user', 3, { SSN: '123-45-6789', DateOfBirth: '1990-04-12', HomePhone: '555-0111', HourlyRate: 22 }),
        person(15, 'manager3', 'manager', 3),
        person(20, 'owner4', 'admin', 4)
    ];
    EPI = new Map();
    splitColumns = split;
    privateTable = table;
    sessions = [{ UserId: 14, IsActive: true }, { UserId: 14, IsActive: true }, { UserId: 15, IsActive: true }];
    nextId = 100;
    office._resetCache();
    access.clearAccessCache();
}

const rs = (recordset = [], n) => ({ recordset, rowsAffected: [n == null ? recordset.length : n] });
const byId = (id) => PEOPLE.find((p) => p.Id === Number(id));
const visible = (callerId, t) => { const c = byId(callerId); return !!c && !!t && (c.Username === 'admin' || c.Id === t.Id || c.SubscriptionId === t.SubscriptionId); };
const usersColumns = () => USER_COLUMNS.concat(splitColumns ? ['CanSignIn', 'OnStaff'] : []);

// What the GET returns for a person: private parts from the private table when they have a row there.
function readRow(p) {
    const row = {};
    usersColumns().filter((c) => c !== 'PasswordHash').forEach((c) => { row[c] = p[c]; });
    const epi = privateTable ? EPI.get(p.Id) : null;
    if (epi) PRIVATE.forEach((c) => { row[c] = c === 'SSN' ? epi.SSNLast4 : epi[c]; });
    return { ...row, ClinicIdsJson: '[]', ClinicsJson: '[]' };
}

function runQuery(text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();
    if (q.includes('SELECT CategoryKey, PermissionKey, AccessLevel FROM dbo.UserPermissions')) return rs([]);
    if (q.startsWith('SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        if (inputs.tableName === 'Users') return rs(usersColumns().map((COLUMN_NAME) => ({ COLUMN_NAME })));
        if (inputs.tableName === 'EmployeePrivateInfo') return rs(privateTable ? ['UserId', 'SSNLast4', ...PRIVATE.filter((c) => c !== 'SSN')].map((COLUMN_NAME) => ({ COLUMN_NAME })) : []);
        if (inputs.tableName === 'Subscriptions') return rs(['Id', 'OwnerUserId', 'Status'].map((COLUMN_NAME) => ({ COLUMN_NAME })));
        return rs([]);
    }
    if (/^IF (COL_LENGTH|OBJECT_ID)\('dbo\.(Users|UserPermissions)/.test(q)) return rs([]);
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) return rs([{ Has: 1 }]);
    if (/^SELECT TOP 1 Id, SubscriptionId FROM Users WHERE Id = @userId/.test(q)) { const p = byId(inputs.userId); return rs(p ? [{ Id: p.Id, SubscriptionId: p.SubscriptionId }] : []); }
    if (/^SELECT TOP 1 Id, Username, Role, Permissions FROM Users WHERE Id = @userId/.test(q)) { const p = byId(inputs.userId); return rs(p ? [{ Id: p.Id, Username: p.Username, Role: p.Role, Permissions: null }] : []); }
    if (/^SELECT TOP 1 Username FROM dbo\.Users WHERE Id = @uid/.test(q)) { const p = byId(inputs.uid); return rs(p ? [{ Username: p.Username }] : []); }
    if (/^SELECT TOP 1 SubscriptionId FROM dbo\.Users WHERE Id = @uid/.test(q)) { const p = byId(inputs.uid); return rs(p ? [{ SubscriptionId: p.SubscriptionId }] : []); }
    if (q.includes('FROM dbo.UserClinics uc JOIN dbo.SubscriptionClinics sc')) return rs([{ SubscriptionId: null }]);
    if (q.includes("FROM Users WHERE Id = @id AND LOWER(Username) = 'admin'")) { const p = byId(inputs.id); return rs(p && p.Username === 'admin' ? [{ ok: 1 }] : []); }
    if (/Subscriptions/.test(q) && (inputs.sid != null || /OwnerUserId/.test(q))) {
        return rs(inputs.sid != null ? [{ Id: inputs.sid, OwnerUserId: 13, Status: 'active', TrialEndsAt: null }] : [{ Id: 1 }]);
    }
    if (/^SELECT TOP 1 u\.Id, u\.Username, u\.Role FROM Users u WHERE u\.Id = @targetId/.test(q)) {
        const t = byId(inputs.targetId); return rs(t && visible(inputs._tenantUserId, t) ? [{ Id: t.Id, Username: t.Username, Role: t.Role }] : []);
    }

    // reading people
    if (/^SELECT u\.Id, .* FROM Users u .*WHERE .*u\.Id = @id/.test(q)) {
        assert.equal(q.includes('LEFT JOIN dbo.EmployeePrivateInfo epi'), privateTable, 'joins the private table only when it exists');
        const p = byId(inputs.id); return rs(p ? [readRow(p)] : []);
    }
    if (/^SELECT u\.Id, .* FROM Users u /.test(q)) {
        assert.equal(q.includes('LEFT JOIN dbo.EmployeePrivateInfo epi'), privateTable);
        return rs(PEOPLE.filter((p) => visible(inputs._tenantUserId, p)).map(readRow));
    }
    if (/^SELECT TOP 1 Id FROM Users WHERE LOWER\(Username\) = LOWER\(@(candidate|wanted)\)/.test(q)) {
        const name = String(inputs.candidate || inputs.wanted).toLowerCase();
        return rs(PEOPLE.filter((p) => p.Username.toLowerCase() === name && p.Id !== inputs.id).map((p) => ({ Id: p.Id })));
    }

    // writing people
    if (/^MERGE dbo\.EmployeePrivateInfo/.test(q)) {
        const row = EPI.get(inputs.pi_userId) || { UserId: inputs.pi_userId };
        Object.keys(inputs).filter((k) => k.startsWith('pi_') && !['pi_userId', 'pi_by'].includes(k)).forEach((k) => {
            const col = k.slice(3); row[col === 'SSN' ? 'SSNLast4' : col] = inputs[k];
        });
        row.ModifiedBy = inputs.pi_by;
        EPI.set(inputs.pi_userId, row);
        return rs([], 1);
    }
    if (/^INSERT INTO Users .*OUTPUT INSERTED\.Id/.test(q)) {
        const p = person(nextId++, inputs.username, inputs.role, 3, {
            FirstName: inputs.firstName, LastName: inputs.lastName, JobTitle: inputs.jobTitle, PasswordHash: inputs.passwordHash,
            CanSignIn: q.includes('@canSignIn') ? !!inputs.canSignIn : true, OnStaff: q.includes('@onStaff') ? !!inputs.onStaff : true
        });
        ['ssn:SSN', 'dateOfBirth:DateOfBirth', 'homePhone:HomePhone', 'hourlyRate:HourlyRate', 'address:Address'].forEach((pair) => { const [k, c] = pair.split(':'); p[c] = inputs[k]; });
        PEOPLE.push(p);
        return rs([{ Id: p.Id }]);
    }
    if (/^UPDATE Users SET FirstName=@firstName/.test(q)) {
        const p = byId(inputs.id);
        Object.assign(p, { FirstName: inputs.firstName, JobTitle: inputs.jobTitle, SSN: inputs.ssn, DateOfBirth: inputs.dateOfBirth, HomePhone: inputs.homePhone, HourlyRate: inputs.hourlyRate, Address: inputs.address });
        return rs([], 1);
    }
    if (/^UPDATE Users SET \[/.test(q)) {
        const p = byId(inputs.id);
        Object.keys(inputs).filter((k) => k.startsWith('p_')).forEach((k) => { p[k.slice(2)] = inputs[k]; });
        return rs([], 1);
    }
    if (/^UPDATE Users SET (Username|Role|CanSignIn|OnStaff|PasswordHash) = @/.test(q)) {
        const p = byId(inputs.id);
        if (q.includes('Username = @username')) p.Username = inputs.username;
        if (q.includes('Role = @role')) p.Role = inputs.role;
        if (q.includes('CanSignIn = @canSignIn')) p.CanSignIn = !!inputs.canSignIn;
        if (q.includes('OnStaff = @onStaff')) p.OnStaff = !!inputs.onStaff;
        if (q.includes('PasswordHash = @passwordHash')) p.PasswordHash = inputs.passwordHash;
        if (q.includes('FailedLoginAttempts = 0')) p.FailedLoginAttempts = 0;
        return rs([], 1);
    }
    if (/UserLoginSessions/.test(q)) {
        let n = 0; sessions.forEach((s) => { if (s.UserId === inputs.id && s.IsActive) { s.IsActive = false; n += 1; } }); return rs([], n);
    }
    if (/UserPermissions|UserClinics|Schedules|UserHRInfo/.test(q)) return rs([], 0);
    throw new Error(`Unexpected query in test: ${q.slice(0, 200)}`);
}

class FakeRequest {
    constructor() { this.inputs = {}; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(text, this.inputs); }
}
class FakeTransaction { async begin() {} async commit() {} async rollback() {} request() { return new FakeRequest(); } }
sql.Request = function () { return new FakeRequest(); };
sql.Transaction = FakeTransaction;
db.getPool = async () => ({ connected: true, request: () => new FakeRequest(), close: async () => {} });
db.resetPool = async () => {};

const usersHandler = require('../users/index.js');
const quietLog = Object.assign(() => {}, { warn() {}, error(...a) { if (process.env.US_DEBUG) console.error(...a); }, info() {} });

async function call(whoId, method, targetId, body) {
    const p = byId(whoId);
    const context = { res: null, log: quietLog, bindingData: targetId ? { id: String(targetId) } : {} };
    const headers = { authorization: `Bearer ${auth.issueToken({ Id: p.Id, Username: p.Username, Role: p.Role }).token}` };
    await usersHandler(context, { method, params: targetId ? { id: String(targetId) } : {}, query: {}, body, headers });
    return context.res;
}
const row = (list, id) => list.find((u) => Number(u.Id) === id);

test.beforeEach(() => reset());

// ---------------------------------------------------------------- private details

test('before the SQL runs, details come from Users as always, but SSNs only show the last 4', async () => {
    reset({ split: false, table: false });
    const res = await call(13, 'GET');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const staff = row(res.body, 14);
    assert.equal(staff.SSN, '6789');
    assert.equal(staff.DateOfBirth, '1990-04-12');
    assert.equal(staff.CanSignIn, undefined, 'no switches yet');
});

test('after the SQL runs, details come from the private table', async () => {
    EPI.set(14, { UserId: 14, SSNLast4: '6789', DateOfBirth: '1990-04-12', HomePhone: '555-0222', HourlyRate: 25 });
    const res = await call(13, 'GET', 14);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.SSN, '6789');
    assert.equal(res.body.HomePhone, '555-0222', 'the private table wins');
    assert.equal(res.body.HourlyRate, 25);
    assert.equal(res.body.CanSignIn, true);
    assert.equal(res.body.OnStaff, true);
});

test('saving a profile puts private details in the private table, keeps only the last 4 of the SSN, and blanks them in Users', async () => {
    const res = await call(13, 'PUT', 14, { firstName: 'QA-TEST Staff', jobTitle: 'Hygienist', ssn: '987-65-4321', dateOfBirth: '1991-05-06', homePhone: '555-0333', hourlyRate: 30, address: '1 QA-TEST St' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const p = byId(14);
    assert.equal(p.JobTitle, 'Hygienist');
    for (const c of ['SSN', 'DateOfBirth', 'HomePhone', 'HourlyRate', 'Address']) assert.equal(p[c], null, `${c} blank in Users`);
    const epi = EPI.get(14);
    assert.equal(epi.SSNLast4, '4321');
    assert.equal(epi.DateOfBirth, '1991-05-06');
    assert.equal(epi.HomePhone, '555-0333');
    assert.equal(epi.HourlyRate, 30);
    assert.equal(epi.ModifiedBy, 13);
    assert.ok(!JSON.stringify([...EPI.values(), ...PEOPLE]).includes('987-65'), 'the full SSN is stored nowhere');
});

test('an SSN with fewer than 4 digits is refused', async () => {
    const res = await call(13, 'PUT', 14, { firstName: 'x', ssn: '12' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /last 4 digits/);
    assert.equal(EPI.get(14), undefined);
});

test('without the private table, the SSN in Users is cut to the last 4 too', async () => {
    reset({ split: false, table: false });
    const res = await call(13, 'PUT', 14, { firstName: 'x', ssn: '987-65-4321', homePhone: '555-0444' });
    assert.equal(res.status, 200);
    assert.equal(byId(14).SSN, '4321');
    assert.equal(byId(14).HomePhone, '555-0444');
});

test('staff editing themselves: personal details go to the private table, only what they sent', async () => {
    EPI.set(14, { UserId: 14, SSNLast4: '6789', HourlyRate: 22, HomePhone: '555-0111' });
    const res = await call(14, 'PUT', 14, { firstName: 'QA-TEST Me', homePhone: '555-0999', hourlyRate: 99, jobTitle: 'Boss' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(byId(14).FirstName, 'QA-TEST Me');
    assert.equal(byId(14).JobTitle, 'Assistant');
    const epi = EPI.get(14);
    assert.equal(epi.HomePhone, '555-0999');
    assert.equal(epi.HourlyRate, 22, 'pay unchanged');
    assert.equal(epi.SSNLast4, '6789', 'untouched fields stay');
});

// ---------------------------------------------------------------- adding people

test('adding someone without a login makes a sign-in name for them and marks them as unable to sign in', async () => {
    const res = await call(13, 'POST', null, { firstName: 'Jane', lastName: "O'Neil", jobTitle: 'Hygienist', canSignIn: false, ssn: '111223333', dateOfBirth: '1992-01-02' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.match(res.body.username, /^jane\.oneil\.[0-9a-f]{6}$/);
    const p = byId(res.body.id);
    assert.equal(p.Username, res.body.username);
    assert.equal(p.CanSignIn, false);
    assert.equal(p.OnStaff, true);
    assert.equal(p.SSN, null);
    assert.equal(EPI.get(p.Id).SSNLast4, '3333');
    assert.equal(EPI.get(p.Id).DateOfBirth, '1992-01-02');
});

test('someone who can sign in needs a sign-in name, and "admin" is reserved', async () => {
    let res = await call(13, 'POST', null, { firstName: 'A', lastName: 'B', canSignIn: true });
    assert.equal(res.status, 400);
    res = await call(13, 'POST', null, { username: 'admin', firstName: 'A', lastName: 'B' });
    assert.equal(res.status, 400);
    res = await call(13, 'POST', null, { username: 'a b', firstName: 'A', lastName: 'B' });
    assert.equal(res.status, 400);
    res = await call(13, 'POST', null, { username: 'accountant3', firstName: 'A', lastName: 'B', onStaff: false });
    assert.equal(res.status, 201);
    assert.equal(byId(res.body.id).OnStaff, false);
    assert.equal(byId(res.body.id).CanSignIn, true);
});

// ---------------------------------------------------------------- Logins & Access

test('turning sign-in off saves it and signs the person out everywhere', async () => {
    const res = await call(13, 'PUT', 14, { accessOnly: true, canSignIn: false });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(byId(14).CanSignIn, false);
    assert.equal(res.body.user.signedOut, true);
    assert.deepEqual(sessions.map((s) => s.IsActive), [false, false, true], 'only their sessions end');
    assert.equal(byId(14).FirstName, 'QA-TEST', 'nothing else changes');
});

test('renaming the sign-in name checks it is free; giving a password resets the failed tries', async () => {
    let res = await call(13, 'PUT', 14, { accessOnly: true, username: 'Manager3' });
    assert.equal(res.status, 409);
    res = await call(13, 'PUT', 14, { accessOnly: true, username: 'jane.front' });
    assert.equal(res.status, 200);
    assert.equal(byId(14).Username, 'jane.front');
    res = await call(13, 'PUT', 14, { accessOnly: true, canSignIn: true, newPassword: 'QA-TEST-pass-22' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.notEqual(byId(14).PasswordHash, 'old-hash');
    assert.equal(byId(14).FailedLoginAttempts, 0);
    res = await call(13, 'PUT', 14, { accessOnly: true, newPassword: 'short' });
    assert.equal(res.status, 400);
});

test('access levels: managers can set user/manager, only admins touch admin, nobody changes their own', async () => {
    let res = await call(15, 'PUT', 14, { accessOnly: true, role: 'manager' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(byId(14).Role, 'manager');
    res = await call(15, 'PUT', 14, { accessOnly: true, role: 'admin' });
    assert.equal(res.status, 403);
    res = await call(15, 'PUT', 13, { accessOnly: true, role: 'user' });
    assert.equal(res.status, 403, 'a manager can\'t demote an admin');
    res = await call(13, 'PUT', 13, { accessOnly: true, role: 'user' });
    assert.equal(res.status, 400);
    res = await call(13, 'PUT', 14, { accessOnly: true, role: 'admin' });
    assert.equal(res.status, 200);
});

test('nobody turns off their own sign-in or the admin account\'s; staff can\'t use Logins & Access', async () => {
    let res = await call(13, 'PUT', 13, { accessOnly: true, canSignIn: false });
    assert.equal(res.status, 400);
    res = await call(1, 'PUT', 1, { accessOnly: true, canSignIn: false });
    assert.equal(res.status, 400);
    res = await call(1, 'PUT', 1, { accessOnly: true, username: 'root' });
    assert.equal(res.status, 400);
    res = await call(14, 'PUT', 14, { accessOnly: true, onStaff: false });
    assert.equal(res.status, 403);
    res = await call(13, 'PUT', 20, { accessOnly: true, canSignIn: false });
    assert.equal(res.status, 404, 'another office');
    assert.equal(byId(20).CanSignIn, true);
});

test('before the SQL runs, the switches say to run it', async () => {
    reset({ split: false, table: false });
    const res = await call(13, 'PUT', 14, { accessOnly: true, onStaff: false });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'EMPLOYEE_SPLIT_MISSING');
});
