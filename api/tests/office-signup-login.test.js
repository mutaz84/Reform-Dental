'use strict';

// Sign-up tags the new owner and clinic with their own office; login tells the app which
// office signed in (the app clears browser data when the office changes).
// Run from the api folder:  node --test tests/office-signup-login.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'office-signup-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');

let queries;
let users;
let nextId;
let columns;

function reset() {
    queries = [];
    nextId = 500;
    users = [
        { Id: 1, Username: 'admin', SubscriptionId: 1, PasswordHash: auth.hashPassword('QA-TEST-pass-1') },
        { Id: 10, Username: 'owner@qa-test.example', SubscriptionId: 5, PasswordHash: auth.hashPassword('QA-TEST-pass-1') }
    ];
    columns = {
        Users: ['Username', 'PasswordHash', 'FirstName', 'LastName', 'WorkEmail', 'Role', 'IsActive', 'SubscriptionId'],
        Clinics: ['Name', 'Address', 'IsActive', 'SubscriptionId'],
        UserClinics: ['UserId', 'ClinicId'],
        Subscriptions: ['OwnerUserId', 'PlanId', 'Status'],
        SubscriptionEvents: []
    };
}

function runQuery(text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();
    queries.push({ text: q, inputs: { ...inputs } });
    const rs = (recordset = [], rowsAffected = [recordset.length]) => ({ recordset, rowsAffected });

    if (q.includes('FROM SubscriptionPlans WHERE Id = @id')) return rs([{ Id: inputs.id, Name: 'Starter', IsActive: 1, MaxClinics: 1 }]);
    if (q.includes('FROM Users WHERE LOWER(Username) = LOWER(@uname)')) return rs([]);
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        return rs((columns[inputs.tableName] || []).map((COLUMN_NAME) => ({ COLUMN_NAME })));
    }
    if (q.startsWith('INSERT INTO') && q.includes('OUTPUT INSERTED.Id')) return rs([{ Id: nextId++ }]);

    // shared/office.js
    if (q.includes('FROM dbo.Subscriptions s')) return rs([{ Id: 1 }]);
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) return rs([{ Has: 1 }]);
    if (q.startsWith('SELECT TOP 1 Username FROM dbo.Users WHERE Id = @uid')) {
        const u = users.find((x) => x.Id === inputs.uid);
        return rs(u ? [{ Username: u.Username }] : []);
    }
    if (q.startsWith('SELECT TOP 1 SubscriptionId FROM dbo.Users WHERE Id = @uid')) {
        const u = users.find((x) => x.Id === inputs.uid);
        return rs(u ? [{ SubscriptionId: u.SubscriptionId }] : []);
    }

    // shared/access.js: the new office is on a trial that ends in 10 days
    if (q.startsWith('SELECT TOP 1 * FROM dbo.Subscriptions WHERE Id = @sid')) {
        return rs(inputs.sid === 5 ? [{ Id: 5, Status: 'active', TrialEndsAt: new Date(Date.now() + 9.5 * 24 * 3600 * 1000) }] : [{ Id: inputs.sid, Status: 'active', TrialEndsAt: null }]);
    }

    if (q.includes("COL_LENGTH('dbo.Users', 'CanSignIn')")) return rs([{ Has: columns.Users.includes('CanSignIn') ? 1 : null }]);
    // login user lookup
    if (q.includes('FROM Users WHERE Username = @username AND IsActive = 1')) {
        const u = users.find((x) => x.Username === inputs.username);
        return rs(u ? [{ ...u, FirstName: 'QA-TEST', LastName: 'Person', Role: 'admin' }] : []);
    }

    return rs([], [0]);
}

class FakeRequest {
    constructor() { this.inputs = {}; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(text, this.inputs); }
}
const fakePool = { connected: true, request: () => new FakeRequest() };

db.getPool = async () => fakePool;
db.resetPool = async () => {};
sql.connect = async () => fakePool;
sql.Transaction = class { async begin() {} async commit() {} async rollback() {} };
sql.Request = FakeRequest;

const office = require('../shared/office');
const access = require('../shared/access');
const signup = require('../signup');
const login = require('../login');

const ctx = () => ({ res: null, log: Object.assign(() => {}, { warn() {}, error() {}, info() {} }) });

test.beforeEach(() => { reset(); office._resetCache(); access.clearAccessCache(); });

test('sign-up tags the new owner and clinic with the new office', async () => {
    const context = ctx();
    await signup(context, {
        method: 'POST',
        headers: {},
        body: {
            companyName: 'QA-TEST Smiles',
            ownerFirstName: 'QA-TEST',
            ownerLastName: 'Owner',
            email: 'qa-test-owner@example.com',
            password: 'QA-TEST-pass-1',
            planId: 2
        }
    });
    assert.equal(context.res.status, 201, JSON.stringify(context.res.body));
    const { subscriptionId, userId, clinicId } = context.res.body;
    const stampUser = queries.find((q) => q.text === 'UPDATE Users SET SubscriptionId = @subId WHERE Id = @userId');
    const stampClinic = queries.find((q) => q.text === 'UPDATE Clinics SET SubscriptionId = @subId WHERE Id = @clinicId');
    assert.ok(stampUser, 'owner tagged');
    assert.ok(stampClinic, 'clinic tagged');
    assert.deepEqual(stampUser.inputs, { subId: subscriptionId, userId });
    assert.deepEqual(stampClinic.inputs, { subId: subscriptionId, clinicId });
    // Tagged after the subscription exists, before anything else.
    const subInsert = queries.findIndex((q) => q.text.startsWith('INSERT INTO Subscriptions'));
    assert.ok(subInsert >= 0 && queries.indexOf(stampUser) > subInsert);
});

test('sign-up skips tagging on a database without the column', async () => {
    columns.Users = columns.Users.filter((c) => c !== 'SubscriptionId');
    columns.Clinics = columns.Clinics.filter((c) => c !== 'SubscriptionId');
    const context = ctx();
    await signup(context, {
        method: 'POST',
        headers: {},
        body: { companyName: 'QA-TEST Two', ownerFirstName: 'A', ownerLastName: 'B', email: 'qa-test-two@example.com', password: 'QA-TEST-pass-1', planId: 2 }
    });
    assert.equal(context.res.status, 201);
    assert.ok(!queries.some((q) => /SET SubscriptionId = @subId/.test(q.text)));
});

test('login says which office signed in', async () => {
    let context = ctx();
    await login(context, { method: 'POST', headers: {}, body: { username: 'owner@qa-test.example', password: 'QA-TEST-pass-1' } });
    assert.equal(context.res.status, 200, JSON.stringify(context.res.body));
    assert.equal(context.res.body.user.officeKey, 'office-5');
    assert.equal(context.res.body.user.officeIsHouse, false);
    assert.equal(context.res.body.user.officeAccess.state, 'trial');
    assert.equal(context.res.body.user.officeAccess.daysLeft, 10);

    context = ctx();
    await login(context, { method: 'POST', headers: {}, body: { username: 'admin', password: 'QA-TEST-pass-1' } });
    assert.equal(context.res.status, 200);
    assert.equal(context.res.body.user.officeKey, 'house');
    assert.equal(context.res.body.user.officeIsHouse, true);
    assert.equal(context.res.body.user.officeAccess.state, 'full');
});

test('someone whose sign-in is turned off is told so, but only after the right password', async () => {
    columns.Users.push('CanSignIn');
    users.push({ Id: 11, Username: 'nologin@qa-test.example', SubscriptionId: 5, CanSignIn: false, PasswordHash: auth.hashPassword('QA-TEST-pass-1') });
    users[1].CanSignIn = true;
    let context = ctx();
    await login(context, { method: 'POST', headers: {}, body: { username: 'nologin@qa-test.example', password: 'wrong-QA-TEST-pass' } });
    assert.equal(context.res.status, 401, 'a wrong password says nothing about the account');
    context = ctx();
    await login(context, { method: 'POST', headers: {}, body: { username: 'nologin@qa-test.example', password: 'QA-TEST-pass-1' } });
    assert.equal(context.res.status, 403);
    assert.equal(context.res.body.code, 'SIGN_IN_OFF');
    assert.equal(context.res.body.token, undefined);
    context = ctx();
    await login(context, { method: 'POST', headers: {}, body: { username: 'owner@qa-test.example', password: 'QA-TEST-pass-1' } });
    assert.equal(context.res.status, 200, 'others sign in as before');
    assert.equal(context.res.body.user.CanSignIn, undefined);
});
