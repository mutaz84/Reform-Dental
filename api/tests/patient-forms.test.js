'use strict';

// Patient Forms: form designs per office, forms sent to patients (one-time links), and the
// patient's side of the link. Run from the api folder:  node --test tests/patient-forms.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'patient-forms-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');
const office = require('../shared/office');
const access = require('../shared/access');

const HOUSE = 1;
const PEOPLE = {
    admin: { Id: 1, Username: 'admin', SubscriptionId: HOUSE, Role: 'admin', FirstName: 'QA-TEST', LastName: 'Admin' },
    houseManager: { Id: 2, Username: 'house.manager', SubscriptionId: HOUSE, Role: 'manager', FirstName: 'QA-TEST', LastName: 'Manager' },
    houseUser: { Id: 3, Username: 'house.user', SubscriptionId: HOUSE, Role: 'user', FirstName: '', LastName: '' },
    owner: { Id: 13, Username: 'owner@qa-test.example', SubscriptionId: 3, Role: 'owner', FirstName: 'QA-TEST', LastName: 'Owner' },
    staff: { Id: 14, Username: 'staff@qa-test.example', SubscriptionId: 3, Role: 'user', FirstName: 'QA-TEST', LastName: 'Staff' },
    otherOwner: { Id: 20, Username: 'other@qa-test.example', SubscriptionId: 4, Role: 'owner', FirstName: 'QA-TEST', LastName: 'Other' },
    noOffice: { Id: 30, Username: 'nobody@qa-test.example', SubscriptionId: null, Role: 'owner' }
};
const SUBSCRIPTIONS = {
    1: { Id: 1, OwnerUserId: 1, Status: 'active', TrialEndsAt: null },
    3: { Id: 3, OwnerUserId: 13, Status: 'active', TrialEndsAt: null },
    4: { Id: 4, OwnerUserId: 20, Status: 'active', TrialEndsAt: null }
};

let store;          // { forms: [], requests: [] }
let tableExists;
let nextId;
let userPermissions; // userId -> [{ CategoryKey, PermissionKey, AccessLevel }]
let queryCount;

function reset() {
    nextId = 1;
    tableExists = true;
    store = { forms: [], requests: [] };
    userPermissions = {};
    queryCount = 0;
    Object.values(PEOPLE).forEach((p) => { delete p.Permissions; });
    Object.values(SUBSCRIPTIONS).forEach((s) => { s.Status = 'active'; s.TrialEndsAt = null; });
    office._resetCache();
    access.clearAccessCache();
    formsHandler._resetCache();
    publicHandler._reset();
}

const rs = (recordset = [], rowsAffected = [recordset.length]) => ({ recordset, rowsAffected });
const person = (id) => Object.values(PEOPLE).find((p) => p.Id === id);
const nameOf = (id) => {
    const p = person(id);
    if (!p) return null;
    return `${p.FirstName || ''} ${p.LastName || ''}`.trim() || p.Username;
};
const now = () => new Date();

// Which rows a scoped query can see: the house sees its own and unlinked ones, an office its own.
function inScope(q, inputs) {
    if (!q.includes('@_officeSub')) return () => true;
    const house = /SubscriptionId IS NULL OR/.test(q);
    return (r) => (house ? (r.SubscriptionId == null || r.SubscriptionId === inputs._officeSub) : r.SubscriptionId === inputs._officeSub);
}

function runQuery(s, text, inputs) {
    queryCount += 1;
    const q = String(text).replace(/\s+/g, ' ').trim();

    // --- shared plumbing (sign-in, office, access, permissions) ---
    if (/AS Ready$/.test(q) && q.includes('PatientForm')) return rs([{ Ready: tableExists ? 1 : 0 }]);
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) return rs([{ Has: 1 }]);
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        const cols = { Users: ['Id', 'Username', 'SubscriptionId'], Subscriptions: ['Id', 'OwnerUserId', 'Status'] }[inputs.tableName] || [];
        return rs(cols.map((COLUMN_NAME) => ({ COLUMN_NAME })));
    }
    if (/^SELECT TOP 1 Id, SubscriptionId FROM Users WHERE Id = @userId/.test(q)) {
        const p = person(inputs.userId);
        return rs(p ? [{ Id: p.Id, SubscriptionId: p.SubscriptionId }] : []);
    }
    if (/^SELECT TOP 1 Id, Username, Role, Permissions FROM Users WHERE Id = @userId/.test(q)) {
        const p = person(inputs.userId);
        return rs(p ? [{ Id: p.Id, Username: p.Username, Role: p.Role, Permissions: p.Permissions || null }] : []);
    }
    if (q.includes('SELECT CategoryKey, PermissionKey, AccessLevel FROM dbo.UserPermissions')) {
        return rs((userPermissions[inputs.userId] || []).map((r) => ({ ...r })));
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

    // --- dbo.PatientForms ---
    if (/^SELECT FormKey, Name, Design, ModifiedDate FROM dbo\.PatientForms WHERE IsDeleted = 0 AND/.test(q)) {
        return rs(s.forms.filter((r) => !r.IsDeleted && inScope(q, inputs)(r)).sort((a, b) => b.Id - a.Id)
            .map((r) => ({ FormKey: r.FormKey, Name: r.Name, Design: r.Design, ModifiedDate: r.ModifiedDate })));
    }
    if (/^MERGE dbo\.PatientForms WITH \(HOLDLOCK\) AS t/.test(q)) {
        const hit = s.forms.find((r) => r.FormKey === inputs.key && inScope(q, inputs)(r));
        if (hit) Object.assign(hit, { Name: inputs.name, Design: inputs.design, IsDeleted: false, ModifiedDate: now(), ModifiedBy: inputs.by });
        else {
            if (s.forms.some((r) => r.FormKey === inputs.key && r.SubscriptionId === inputs.sub)) throw new Error('Cannot insert duplicate key row');
            s.forms.push({ Id: nextId++, SubscriptionId: inputs.sub, FormKey: inputs.key, Name: inputs.name, Design: inputs.design, IsDeleted: false, ModifiedDate: now(), CreatedBy: inputs.by, ModifiedBy: inputs.by });
        }
        return rs([{ ModifiedDate: now() }], [1]);
    }
    if (/^SELECT COUNT\(\*\) AS Total FROM dbo\.PatientForms WHERE IsDeleted = 0 AND/.test(q)) {
        return rs([{ Total: s.forms.filter((r) => !r.IsDeleted && inScope(q, inputs)(r)).length }]);
    }
    if (/^UPDATE dbo\.PatientForms SET IsDeleted = 1/.test(q)) {
        let n = 0;
        s.forms.forEach((r) => { if (r.FormKey === inputs.key && !r.IsDeleted && inScope(q, inputs)(r)) { r.IsDeleted = true; n += 1; } });
        return rs([], [n]);
    }
    if (/^SELECT TOP 1 Name, Design FROM dbo\.PatientForms WHERE FormKey = @fk AND IsDeleted = 0 AND/.test(q)) {
        const r = s.forms.find((x) => x.FormKey === inputs.fk && !x.IsDeleted && inScope(q, inputs)(x));
        return rs(r ? [{ Name: r.Name, Design: r.Design }] : []);
    }

    // --- dbo.PatientFormRequests (office side) ---
    const withNames = (r) => ({ ...r, CreatedByName: nameOf(r.CreatedBy), ReviewedByName: nameOf(r.ReviewedBy) });
    if (/^SELECT TOP 1000 r\.RequestKey/.test(q)) {
        return rs(s.requests.filter(inScope(q, inputs)).sort((a, b) => b.Id - a.Id).map((r) => {
            const { Design, Answers, TokenHash, ...rest } = withNames(r); // eslint-disable-line no-unused-vars
            return rest;
        }));
    }
    if (/^SELECT TOP 1 r\.\*/.test(q)) {
        const r = s.requests.find((x) => x.RequestKey === inputs.key && inScope(q, inputs)(x));
        return rs(r ? [withNames(r)] : []);
    }
    if (/^SELECT COUNT\(\*\) AS Total FROM dbo\.PatientFormRequests WHERE/.test(q)) {
        return rs([{ Total: s.requests.filter(inScope(q, inputs)).length }]);
    }
    if (/^INSERT INTO dbo\.PatientFormRequests/.test(q)) {
        if (s.requests.some((r) => r.RequestKey === inputs.rk || r.TokenHash === inputs.hash)) throw new Error('Cannot insert duplicate key row');
        s.requests.push({
            Id: nextId++, SubscriptionId: inputs.sub, RequestKey: inputs.rk, FormKey: inputs.fk, FormName: inputs.fn, Design: inputs.design,
            PatientName: inputs.pn, Note: inputs.note, TokenHash: inputs.hash, Status: 'sent', ExpiresAt: inputs.exp,
            OpenedAt: null, SubmittedAt: null, Answers: null, ReviewedAt: null, ReviewedBy: null, CreatedBy: inputs.by, CreatedDate: now(), ModifiedDate: now()
        });
        return rs([], [1]);
    }
    const officeUpdate = (cond, change) => {
        let n = 0;
        s.requests.forEach((r) => { if (r.RequestKey === inputs.key && inScope(q, inputs)(r) && cond(r)) { change(r); n += 1; } });
        return rs([], [n]);
    };
    if (/^UPDATE dbo\.PatientFormRequests SET ReviewedAt = SYSUTCDATETIME\(\), ReviewedBy = @by/.test(q)) {
        return officeUpdate((r) => r.SubmittedAt != null, (r) => { r.ReviewedAt = now(); r.ReviewedBy = inputs.by; });
    }
    if (/^UPDATE dbo\.PatientFormRequests SET ReviewedAt = NULL/.test(q)) {
        return officeUpdate(() => true, (r) => { r.ReviewedAt = null; r.ReviewedBy = null; });
    }
    if (/^UPDATE dbo\.PatientFormRequests SET Status = 'cancelled'/.test(q)) {
        return officeUpdate((r) => r.SubmittedAt == null, (r) => { r.Status = 'cancelled'; });
    }
    if (/^UPDATE dbo\.PatientFormRequests SET TokenHash = @hash/.test(q)) {
        return officeUpdate((r) => r.SubmittedAt == null, (r) => { Object.assign(r, { TokenHash: inputs.hash, ExpiresAt: inputs.exp, Status: 'sent', OpenedAt: null }); });
    }
    if (/^DELETE FROM dbo\.PatientFormRequests WHERE RequestKey = @key AND/.test(q)) {
        const before = s.requests.length;
        s.requests = s.requests.filter((r) => !(r.RequestKey === inputs.key && inScope(q, inputs)(r)));
        return rs([], [before - s.requests.length]);
    }

    // --- dbo.PatientFormRequests (patient side) ---
    if (/^SELECT TOP 1 Id, FormName, Design, Status, ExpiresAt, OpenedAt, SubmittedAt, CASE WHEN ExpiresAt <= SYSUTCDATETIME\(\)/.test(q)) {
        const r = s.requests.find((x) => x.TokenHash === inputs.h);
        return rs(r ? [{ Id: r.Id, FormName: r.FormName, Design: r.Design, Status: r.Status, ExpiresAt: r.ExpiresAt, OpenedAt: r.OpenedAt, SubmittedAt: r.SubmittedAt, Expired: r.ExpiresAt <= now() ? 1 : 0 }] : []);
    }
    if (/^UPDATE dbo\.PatientFormRequests SET OpenedAt = SYSUTCDATETIME\(\), Status = 'opened' WHERE Id = @id AND OpenedAt IS NULL AND SubmittedAt IS NULL/.test(q)) {
        let n = 0;
        s.requests.forEach((r) => { if (r.Id === inputs.id && r.OpenedAt == null && r.SubmittedAt == null) { r.OpenedAt = now(); r.Status = 'opened'; n += 1; } });
        return rs([], [n]);
    }
    if (/^UPDATE dbo\.PatientFormRequests SET Answers = @answers, SubmittedAt = SYSUTCDATETIME\(\), Status = 'submitted'.* WHERE Id = @id AND SubmittedAt IS NULL AND Status <> 'cancelled' AND ExpiresAt > SYSUTCDATETIME\(\)/.test(q)) {
        let n = 0;
        s.requests.forEach((r) => {
            if (r.Id === inputs.id && r.SubmittedAt == null && r.Status !== 'cancelled' && r.ExpiresAt > now()) {
                Object.assign(r, { Answers: inputs.answers, SubmittedAt: now(), Status: 'submitted' }); n += 1;
            }
        });
        return rs([], [n]);
    }
    throw new Error(`Unexpected query in test: ${q.slice(0, 200)}`);
}

class FakeRequest {
    constructor(tx) { this.inputs = {}; this.tx = tx || null; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(this.tx ? this.tx.store : store, text, this.inputs); }
}
class FakeTransaction {
    constructor() { this.store = null; }
    async begin() { this.store = { forms: store.forms.map((r) => ({ ...r })), requests: store.requests.map((r) => ({ ...r })) }; }
    async commit() { store = this.store; }
    async rollback() { this.store = null; }
}
sql.Transaction = FakeTransaction;
sql.Request = function (tx) { return new FakeRequest(tx); };
const fakePool = { connected: true, request: () => new FakeRequest() };
db.getPool = async () => fakePool;
db.resetPool = async () => {};

// The handlers take getPool when they load, so load them after the fake is in place.
const formsHandler = require('../patient-forms');
const requestsHandler = require('../patient-form-requests');
const publicHandler = require('../patient-form-public');

const quietLog = Object.assign(() => {}, { warn() {}, error(...a) { if (process.env.PF_DEBUG) console.error(...a); }, info() {} });

async function call(handler, who, { method = 'GET', key, query = {}, body } = {}) {
    const context = { res: null, log: quietLog, bindingData: key ? { key } : {} };
    const headers = {};
    if (who) headers.authorization = `Bearer ${auth.issueToken({ Id: who.Id, Username: who.Username, Role: who.Role }).token}`;
    await handler(context, { method, params: key ? { key } : {}, query, body, headers });
    return context.res;
}
const forms = (who, opts) => call(formsHandler, who, opts);
const requests = (who, opts) => call(requestsHandler, who, opts);
async function patient(token, { method = 'GET', body, ip = '203.0.113.7' } = {}) {
    const context = { res: null, log: quietLog };
    const headers = { 'x-forwarded-for': `${ip}:51000` };
    if (token != null) headers['x-form-token'] = token;
    await publicHandler(context, { method, headers, body });
    return context.res;
}

// A small consent form: a heading, a required name, a date, a yes/no, options and a signature.
function design(name = 'QA-TEST Consent') {
    return {
        name,
        thankYou: 'QA-TEST thanks',
        page: { size: 'letter' },
        pages: [{
            elements: [
                { id: 'h1', type: 'heading', text: name, x: 48, y: 40, w: 600, h: 40 },
                { id: 'e1', key: 'fullName', type: 'shortText', label: 'Full name', required: true, x: 48, y: 100, w: 300, h: 50 },
                { id: 'e2', key: 'dob', type: 'date', label: 'Date of birth', x: 360, y: 100, w: 200, h: 50 },
                { id: 'e3', key: 'email', type: 'email', label: 'Email', x: 48, y: 160, w: 300, h: 50 },
                { id: 'e4', key: 'allergies', type: 'yesno', label: 'Any allergies?', required: true, x: 48, y: 220, w: 300, h: 40 },
                { id: 'e5', key: 'contact', type: 'radio', label: 'Best way to reach you', options: ['Phone', 'Text', 'Email'], x: 48, y: 270, w: 400, h: 40 },
                { id: 'e6', key: 'history', type: 'checkboxes', label: 'History', options: ['Diabetes', 'Asthma'], x: 48, y: 320, w: 400, h: 40 },
                { id: 'e7', key: 'agree', type: 'checkbox', label: 'I agree', required: true, x: 48, y: 370, w: 400, h: 30 },
                { id: 'e8', key: 'sig', type: 'signature', label: 'Signature', required: true, x: 48, y: 420, w: 300, h: 80 }
            ]
        }]
    };
}
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const goodAnswers = () => ({ fullName: 'QA-TEST Patient', dob: '1990-04-05', email: 'qa-test@example.com', allergies: 'No', contact: 'Text', history: ['Asthma'], agree: true, sig: PNG });

async function saveForm(who, key = 'pf_consent', d = design()) {
    const res = await forms(who, { method: 'PUT', body: { key, name: d.name, design: d } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res;
}
async function send(who, formKey = 'pf_consent', extra = {}) {
    const res = await requests(who, { method: 'POST', body: { formKey, patientName: 'QA-TEST Patient', note: 'QA-TEST note', ...extra } });
    return res;
}

test.beforeEach(reset);

// ---------------------------------------------------------------- form designs

test('an office saves a form design and reads it back; other offices and the house never see it', async () => {
    await saveForm(PEOPLE.owner);
    let res = await forms(PEOPLE.owner);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map((f) => [f.key, f.name, f.design.pages[0].elements.length]), [['pf_consent', 'QA-TEST Consent', 9]]);
    assert.equal(store.forms[0].SubscriptionId, 3);
    assert.equal(store.forms[0].CreatedBy, 13);

    for (const other of [PEOPLE.otherOwner, PEOPLE.admin, PEOPLE.houseManager]) {
        res = await forms(other);
        assert.deepEqual(res.body, [], `${other.Username} sees nothing`);
    }
});

test('saving the same key replaces it; the same key in two offices stays separate; delete hides it', async () => {
    await saveForm(PEOPLE.owner, 'pf_consent', design('QA-TEST v1'));
    await saveForm(PEOPLE.owner, 'pf_consent', design('QA-TEST v2'));
    await saveForm(PEOPLE.otherOwner, 'pf_consent', design('QA-TEST other office'));
    let res = await forms(PEOPLE.owner);
    assert.deepEqual(res.body.map((f) => f.name), ['QA-TEST v2']);

    res = await forms(PEOPLE.owner, { method: 'DELETE', query: { key: 'pf_consent' } });
    assert.equal(res.body.removed, 1);
    res = await forms(PEOPLE.owner);
    assert.deepEqual(res.body, []);
    res = await forms(PEOPLE.otherOwner);
    assert.deepEqual(res.body.map((f) => f.name), ['QA-TEST other office'], 'the other office keeps its own copy');
});

test('bad designs are refused with a reason and nothing is saved', async () => {
    const big = design();
    big.pages[0].elements.push({ id: 'img', type: 'image', src: 'data:image/png;base64,' + 'A'.repeat(3.2 * 1024 * 1024) });
    const bad = [
        [{ key: 'has spaces', design: design() }, 400],
        [{ key: 'pf_x' }, 400],
        [{ key: 'pf_x', design: { pages: [] } }, 400],
        [{ key: 'pf_x', design: { pages: Array.from({ length: 31 }, () => ({ elements: [] })) } }, 400],
        [{ key: 'pf_x', design: { pages: [{ elements: Array.from({ length: 401 }, (_, i) => ({ id: 'e' + i })) }] } }, 400],
        [{ key: 'pf_x', design: big }, 413]
    ];
    for (const [body, status] of bad) {
        const res = await forms(PEOPLE.owner, { method: 'PUT', body });
        assert.equal(res.status, status, JSON.stringify(body).slice(0, 80));
        assert.ok(res.body.error);
    }
    assert.equal(store.forms.length, 0);
});

test('an office can keep up to 300 forms; the one over the limit is not saved', async () => {
    const small = { name: 'QA-TEST', pages: [{ elements: [] }] };
    for (let i = 0; i < 300; i += 1) {
        const res = await forms(PEOPLE.owner, { method: 'PUT', body: { key: `pf_${i}`, design: small } });
        assert.equal(res.status, 200);
    }
    const res = await forms(PEOPLE.owner, { method: 'PUT', body: { key: 'pf_over', design: small } });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'PATIENT_FORMS_FULL');
    assert.equal(store.forms.length, 300);
});

// ---------------------------------------------------------------- permissions

test('default permissions: staff can see forms but not change them; managers edit; users send', async () => {
    await saveForm(PEOPLE.owner);
    let res = await forms(PEOPLE.staff);
    assert.equal(res.status, 200, 'staff can see the forms (to send them)');
    res = await forms(PEOPLE.staff, { method: 'PUT', body: { key: 'pf_staff', design: design() } });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'PERMISSION_DENIED');
    assert.equal(res.body.permission, 'patient_forms.edit');
    res = await forms(PEOPLE.staff, { method: 'DELETE', query: { key: 'pf_consent' } });
    assert.equal(res.status, 403);

    res = await send(PEOPLE.staff);
    assert.equal(res.status, 201, 'staff can send a form to a patient');
    res = await requests(PEOPLE.staff);
    assert.equal(res.status, 200, 'and see the sent list');
    res = await requests(PEOPLE.staff, { method: 'DELETE', key: store.requests[0].RequestKey });
    assert.equal(res.status, 403, 'but not delete patient answers');

    res = await forms(PEOPLE.houseManager, { method: 'PUT', body: { key: 'pf_house', design: design() } });
    assert.equal(res.status, 200, 'a manager can edit forms');
    await send(PEOPLE.houseManager, 'pf_house');
    res = await requests(PEOPLE.houseManager, { method: 'DELETE', key: store.requests.find((r) => r.SubscriptionId === HOUSE).RequestKey });
    assert.equal(res.status, 403, 'a manager can\'t delete by default');
    res = await requests(PEOPLE.admin, { method: 'DELETE', key: store.requests.find((r) => r.SubscriptionId === HOUSE).RequestKey });
    assert.equal(res.status, 200, 'the admin can');
});

test('permissions saved in Manage Permissions are honoured (both storage forms)', async () => {
    // Users.Permissions JSON
    PEOPLE.staff.Permissions = JSON.stringify({ meta: { v2: 'full' }, patient_forms: { view: 'full', edit: 'full', send: 'hidden', view_answers: 'hidden', delete: 'hidden' } });
    let res = await forms(PEOPLE.staff, { method: 'PUT', body: { key: 'pf_staff', design: design() } });
    assert.equal(res.status, 200, 'edit turned on');
    res = await send(PEOPLE.staff, 'pf_staff');
    assert.equal(res.status, 403, 'send turned off');
    res = await requests(PEOPLE.staff);
    assert.equal(res.status, 403, 'the sent list needs send or view answers');

    // dbo.UserPermissions rows win over the JSON
    reset();
    await saveForm(PEOPLE.owner);
    userPermissions[14] = [
        { CategoryKey: 'meta', PermissionKey: 'v2', AccessLevel: 'full' },
        { CategoryKey: 'patient_forms', PermissionKey: 'view', AccessLevel: 'hidden' }
    ];
    res = await forms(PEOPLE.staff);
    assert.equal(res.status, 403, 'view turned off');

    // an office owner whose permissions say hidden is refused too
    userPermissions[13] = [
        { CategoryKey: 'meta', PermissionKey: 'v2', AccessLevel: 'full' },
        { CategoryKey: 'patient_forms', PermissionKey: 'send', AccessLevel: 'hidden' }
    ];
    res = await send(PEOPLE.owner);
    assert.equal(res.status, 403);
});

test('signing in is required; someone with no office can\'t save; a read-only office can only read', async () => {
    for (const handler of [formsHandler, requestsHandler]) {
        const res = await call(handler, null, {});
        assert.equal(res.status, 401);
    }
    let res = await forms(PEOPLE.noOffice, { method: 'PUT', body: { key: 'pf_x', design: design() } });
    assert.equal(res.status, 403);
    res = await send(PEOPLE.noOffice);
    assert.equal(res.status, 403);

    await saveForm(PEOPLE.owner);
    SUBSCRIPTIONS[3].Status = 'paused';
    access.clearAccessCache();
    res = await forms(PEOPLE.owner);
    assert.equal(res.status, 200);
    res = await forms(PEOPLE.owner, { method: 'PUT', body: { key: 'pf_2', design: design() } });
    assert.equal(res.status, 403);
    res = await send(PEOPLE.owner);
    assert.equal(res.status, 403);
    assert.equal(store.requests.length, 0);
});

test('until the SQL is run, every endpoint says so', async () => {
    tableExists = false;
    let res = await forms(PEOPLE.owner);
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'PATIENT_FORMS_MISSING');
    res = await requests(PEOPLE.owner);
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'PATIENT_FORMS_MISSING');
    res = await patient('a'.repeat(43));
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'UNAVAILABLE');
});

// ---------------------------------------------------------------- sending

test('sending makes a one-time link: only its hash is stored, and the form is a copy', async () => {
    await saveForm(PEOPLE.owner);
    const res = await send(PEOPLE.owner, 'pf_consent', { expiresDays: 14 });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const { key, token, expiresAt } = res.body;
    assert.match(key, /^pr_[A-Za-z0-9_-]{16}$/);
    assert.match(token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes');
    const row = store.requests[0];
    assert.equal(row.TokenHash, crypto.createHash('sha256').update(token).digest('hex'));
    assert.ok(!JSON.stringify(row).includes(token), 'the link itself is not stored anywhere');
    assert.equal(row.SubscriptionId, 3);
    assert.equal(row.PatientName, 'QA-TEST Patient');
    assert.equal(row.CreatedBy, 13);
    const days = (new Date(expiresAt) - Date.now()) / 86400000;
    assert.ok(days > 13.9 && days <= 14, String(days));

    // Changing the form afterwards doesn't change what the patient gets.
    await saveForm(PEOPLE.owner, 'pf_consent', design('QA-TEST changed later'));
    const got = await patient(token);
    assert.equal(got.status, 200);
    assert.equal(got.body.formName, 'QA-TEST Consent');
});

test('sending checks the patient name, the form, and the link length', async () => {
    await saveForm(PEOPLE.owner);
    let res = await requests(PEOPLE.owner, { method: 'POST', body: { formKey: 'pf_consent', patientName: '  ' } });
    assert.equal(res.status, 400);
    res = await send(PEOPLE.owner, 'pf_missing');
    assert.equal(res.status, 404);
    res = await send(PEOPLE.otherOwner, 'pf_consent');
    assert.equal(res.status, 404, 'another office can\'t send this office\'s form');
    await forms(PEOPLE.owner, { method: 'DELETE', query: { key: 'pf_consent' } });
    res = await send(PEOPLE.owner);
    assert.equal(res.status, 404, 'a deleted form can\'t be sent');

    await saveForm(PEOPLE.owner);
    for (const [asked, want] of [[0, 7], [-5, 1], [999, 60], ['abc', 7]]) {
        res = await send(PEOPLE.owner, 'pf_consent', { expiresDays: asked });
        const days = Math.round((new Date(res.body.expiresAt) - Date.now()) / 86400000);
        assert.equal(days, want, `expiresDays ${asked}`);
    }
});

// ---------------------------------------------------------------- the patient's side

test('the patient opens the link, gets only the form, fills it in once, and the office sees the answers', async () => {
    await saveForm(PEOPLE.owner);
    const { key, token } = (await send(PEOPLE.owner)).body;

    let res = await patient(token);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['design', 'expiresAt', 'formName']);
    assert.ok(!JSON.stringify(res.body).includes('QA-TEST Patient'), 'no patient name or note goes back to the browser');
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['X-Robots-Tag'], 'noindex, nofollow');
    assert.equal(store.requests[0].Status, 'opened');
    const openedAt = store.requests[0].OpenedAt;
    await patient(token);
    assert.equal(store.requests[0].OpenedAt, openedAt, 'opening again keeps the first time');

    res = await patient(token, { method: 'POST', body: { answers: { fullName: 'QA-TEST Patient' } } });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'CHECK_ANSWERS');
    assert.deepEqual(res.body.problems, ['Missing: Any allergies?', 'Missing: I agree', 'Missing: Signature']);
    assert.equal(store.requests[0].SubmittedAt, null);

    const answers = { ...goodAnswers(), extra: 'not on the form', contact: 'Carrier pigeon', history: ['Asthma', 'Made up'] };
    res = await patient(token, { method: 'POST', body: JSON.stringify({ answers }) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.thankYou, 'QA-TEST thanks');
    const saved = JSON.parse(store.requests[0].Answers);
    assert.deepEqual(saved, { fullName: 'QA-TEST Patient', dob: '1990-04-05', email: 'qa-test@example.com', allergies: 'No', history: ['Asthma'], agree: true, sig: PNG },
        'only this form\'s fields, only allowed options');
    assert.equal(store.requests[0].Status, 'submitted');

    res = await patient(token, { method: 'POST', body: { answers: goodAnswers() } });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'SUBMITTED');
    res = await patient(token);
    assert.equal(res.status, 409, 'the link stops working once sent');

    // The office side
    res = await requests(PEOPLE.owner);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 1);
    const item = res.body[0];
    assert.equal(item.key, key);
    assert.equal(item.status, 'submitted');
    assert.equal(item.createdByName, 'QA-TEST Owner');
    assert.equal(item.answers, undefined, 'the list has no answers');
    assert.equal(item.design, undefined);
    assert.ok(!('tokenHash' in item) && !JSON.stringify(item).includes(store.requests[0].TokenHash));

    res = await requests(PEOPLE.owner, { key });
    assert.equal(res.status, 200);
    assert.equal(res.body.answers.fullName, 'QA-TEST Patient');
    assert.equal(res.body.design.name, 'QA-TEST Consent');

    res = await requests(PEOPLE.otherOwner);
    assert.deepEqual(res.body, [], 'other offices don\'t see it');
    res = await requests(PEOPLE.otherOwner, { key });
    assert.equal(res.status, 404);
    res = await requests(PEOPLE.admin, { key });
    assert.equal(res.status, 404, 'not even the house');
});

test('a wrong, expired or cancelled link says why, and can be replaced with a new one', async () => {
    await saveForm(PEOPLE.owner);
    const { key, token } = (await send(PEOPLE.owner)).body;

    let res = await patient(crypto.randomBytes(32).toString('base64url'));
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'NOT_FOUND');
    const before = queryCount;
    for (const bad of [undefined, '', 'short', 'x'.repeat(43) + '!', 'a'.repeat(70)]) {
        res = await patient(bad);
        assert.equal(res.status, 404);
    }
    assert.equal(queryCount, before, 'badly formed links never reach the database');

    store.requests[0].ExpiresAt = new Date(Date.now() - 1000);
    res = await patient(token);
    assert.equal(res.status, 410);
    assert.equal(res.body.code, 'EXPIRED');
    res = await patient(token, { method: 'POST', body: { answers: goodAnswers() } });
    assert.equal(res.status, 410);

    res = await requests(PEOPLE.owner, { method: 'PUT', key, body: { action: 'newLink', expiresDays: 3 } });
    assert.equal(res.status, 200);
    const fresh = res.body.token;
    assert.notEqual(fresh, token);
    res = await patient(token);
    assert.equal(res.status, 404, 'the old link no longer works');
    res = await patient(fresh);
    assert.equal(res.status, 200);

    res = await requests(PEOPLE.owner, { method: 'PUT', key, body: { action: 'cancel' } });
    assert.equal(res.status, 200);
    res = await patient(fresh);
    assert.equal(res.status, 410);
    assert.equal(res.body.code, 'CANCELLED');

    // A new link revives a cancelled one; after the patient sends it back, it can't be cancelled or replaced.
    res = await requests(PEOPLE.owner, { method: 'PUT', key, body: { action: 'newLink' } });
    const third = res.body.token;
    res = await patient(third, { method: 'POST', body: { answers: goodAnswers() } });
    assert.equal(res.status, 200);
    for (const action of ['cancel', 'newLink']) {
        res = await requests(PEOPLE.owner, { method: 'PUT', key, body: { action } });
        assert.equal(res.status, 409, action);
    }
    assert.ok(store.requests[0].Answers, 'answers are kept');
});

test('marking reviewed only after the patient sends it back; who reviewed it is shown', async () => {
    await saveForm(PEOPLE.owner);
    const { key, token } = (await send(PEOPLE.owner)).body;
    let res = await requests(PEOPLE.owner, { method: 'PUT', key, body: { action: 'reviewed' } });
    assert.equal(res.status, 409);
    await patient(token, { method: 'POST', body: { answers: goodAnswers() } });
    res = await requests(PEOPLE.staff, { method: 'PUT', key, body: { action: 'reviewed' } });
    assert.equal(res.status, 200, 'staff can view answers by default, so they can mark them reviewed');
    res = await requests(PEOPLE.owner, { key });
    assert.equal(res.body.reviewedByName, 'QA-TEST Staff');
    assert.ok(res.body.reviewedAt);
    res = await requests(PEOPLE.owner, { method: 'PUT', key, body: { action: 'unreviewed' } });
    assert.equal(res.status, 200);
    assert.equal(store.requests[0].ReviewedAt, null);
    res = await requests(PEOPLE.owner, { method: 'PUT', key, body: { action: 'hack' } });
    assert.equal(res.status, 400);
    res = await requests(PEOPLE.otherOwner, { method: 'PUT', key, body: { action: 'reviewed' } });
    assert.equal(res.status, 409, 'another office changes nothing');
    assert.equal(store.requests[0].ReviewedAt, null);
});

test('deleting a sent form removes it and its answers, only in your own office', async () => {
    await saveForm(PEOPLE.owner);
    const { key } = (await send(PEOPLE.owner)).body;
    let res = await requests(PEOPLE.otherOwner, { method: 'DELETE', key });
    assert.equal(res.status, 404);
    assert.equal(store.requests.length, 1);
    res = await requests(PEOPLE.owner, { method: 'DELETE', key });
    assert.equal(res.status, 200);
    assert.equal(store.requests.length, 0);
    res = await requests(PEOPLE.owner, { method: 'DELETE', key: 'bad key!' });
    assert.equal(res.status, 404);
});

test('too many tries from one address are slowed down', async () => {
    await saveForm(PEOPLE.owner);
    const { token } = (await send(PEOPLE.owner)).body;
    for (let i = 0; i < 20; i += 1) {
        const res = await patient(token, { method: 'POST', body: { answers: {} }, ip: '198.51.100.9' });
        assert.equal(res.status, 400);
    }
    let res = await patient(token, { method: 'POST', body: { answers: goodAnswers() }, ip: '198.51.100.9' });
    assert.equal(res.status, 429);
    assert.equal(res.body.code, 'SLOW_DOWN');
    res = await patient(token, { method: 'POST', body: { answers: goodAnswers() }, ip: '198.51.100.10' });
    assert.equal(res.status, 200, 'another address is not affected');

    for (let i = 0; i < 120; i += 1) await patient('b'.repeat(43), { ip: '198.51.100.11' });
    res = await patient('b'.repeat(43), { ip: '198.51.100.11' });
    assert.equal(res.status, 429);
});

test('answers are checked: emails, dates, numbers, signatures and long text', () => {
    const { checkAnswers } = publicHandler;
    const d = { pages: [{ elements: [
        { key: 'email', type: 'email', label: 'Email' },
        { key: 'when', type: 'date', label: 'When' },
        { key: 'n', type: 'number', label: 'How many' },
        { key: 'sig', type: 'signature', label: 'Sign', required: true },
        { key: 'ini', type: 'initials', label: 'Initials' },
        { key: 'notes', type: 'longText', label: 'Notes' },
        { key: 'pick', type: 'dropdown', label: 'Pick', options: ['A', 'B'] },
        { id: 'noKeyUsesId', type: 'shortText', label: 'By id' },
        { key: 'para', type: 'paragraph', text: 'Static text is never an answer' }
    ] }] };
    let out = checkAnswers(d, { email: 'nope', when: '04/05/1990', n: 'twelve', sig: 'javascript:alert(1)' });
    assert.deepEqual(out.problems, ['Check the email address: Email', 'Check the date: When', 'Enter a number: How many', 'Missing: Sign']);

    out = checkAnswers(d, {
        email: 'qa-test@example.com', when: '1990-04-05', n: '12', sig: PNG, ini: 'data:image/svg+xml;base64,AAAA',
        notes: 'x'.repeat(6000), pick: 'C', noKeyUsesId: 'QA-TEST', para: 'injected'
    });
    assert.deepEqual(out.problems, []);
    assert.equal(out.answers.notes.length, 5000);
    assert.equal(out.answers.ini, undefined, 'only PNG drawings are kept');
    assert.equal(out.answers.pick, undefined);
    assert.equal(out.answers.noKeyUsesId, 'QA-TEST');
    assert.equal(out.answers.para, undefined);

    out = checkAnswers(d, { sig: 'data:image/png;base64,' + 'A'.repeat(400 * 1024) });
    assert.deepEqual(out.problems, ['Missing: Sign'], 'an oversized drawing is refused');
    out = checkAnswers(d, null);
    assert.deepEqual(out.problems, ['Missing: Sign']);
});

test('only GET, POST and OPTIONS reach the patient endpoint', async () => {
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
        const res = await patient('a'.repeat(43), { method });
        assert.equal(res.status, 405);
    }
    const context = { res: null, log: quietLog };
    await publicHandler(context, { method: 'OPTIONS', headers: {} });
    assert.equal(context.res.status, 204);
    assert.match(context.res.headers['Access-Control-Allow-Headers'], /X-Form-Token/);
});
