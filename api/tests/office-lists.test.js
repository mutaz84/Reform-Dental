'use strict';

// Office lists: a new office starts with empty lists and never sees another office's rows.
// Run from the api folder:  node --test tests/office-lists.test.js
// Uses a small in-memory stand-in for SQL Server, so no database is needed.

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'office-lists-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');

// ---------------------------------------------------------------------------
// In-memory database
// ---------------------------------------------------------------------------
const HOUSE = 1;
const NEW_OFFICE = 5;
const OTHER_OFFICE = 7;

const PEOPLE = {
    admin: { Id: 1, Username: 'admin', SubscriptionId: HOUSE },
    houseStaff: { Id: 2, Username: 'house.staff', SubscriptionId: HOUSE },
    houseLegacy: { Id: 3, Username: 'house.legacy', SubscriptionId: null, clinicSub: HOUSE },
    newOwner: { Id: 10, Username: 'owner@qa-test.example', SubscriptionId: NEW_OFFICE },
    newStaff: { Id: 11, Username: 'staff@qa-test.example', SubscriptionId: null, clinicSub: NEW_OFFICE },
    otherOwner: { Id: 30, Username: 'owner@other.example', SubscriptionId: OTHER_OFFICE },
    nobody: { Id: 20, Username: 'nobody', SubscriptionId: null }
};

let state;
let queries;

function freshState() {
    const row = (Id, name, SubscriptionId, extra = {}) => ({ Id, Name: name, IsActive: 1, SortOrder: 0, SubscriptionId, ...extra });
    return {
        houseId: HOUSE,
        columns: { Categories: true, VendorTypes: true, ComplianceTypes: true, Roles: true, Users: true },
        complianceTableExists: true,
        clinicLinkTables: true,
        users: Object.values(PEOPLE).map((p) => ({ ...p, FirstName: p.Username, LastName: '', Role: 'user', IsActive: 1, IsOnline: 0, LastSeen: null })),
        tables: {
            Categories: [
                row(1, 'House old category', null, { CategoryType: 'equipment' }),
                row(2, 'House new category', HOUSE, { CategoryType: 'equipment' }),
                row(3, 'Other office category', OTHER_OFFICE, { CategoryType: 'equipment' })
            ],
            VendorTypes: [row(1, 'House vendor type', null), row(2, 'Other office vendor type', OTHER_OFFICE)],
            ComplianceTypes: [row(1, 'House compliance type', null), row(2, 'Other office compliance type', OTHER_OFFICE)],
            Roles: [
                { Id: 1, RoleName: 'Hygienist', IsActive: 1, SubscriptionId: null },
                { Id: 2, RoleName: 'Other office role', IsActive: 1, SubscriptionId: OTHER_OFFICE }
            ]
        },
        settings: [
            { SettingKey: 'companyName', SettingValue: 'Reform Dental' },
            { SettingKey: 'workingHours', SettingValue: '{"start":"08:00"}' },
            { SettingKey: 'workingHours:subscription:7', SettingValue: '{"start":"09:00"}' }
        ],
        nextId: 100
    };
}

function scopeMatches(text, inputs, row) {
    if (text.includes('@_officeSub') && inputs._officeSub === undefined) {
        throw new Error('Must declare the scalar variable "@_officeSub".');
    }
    // peopleScope: own SubscriptionId, else the clinics an office covers.
    if (/NOT EXISTS \(SELECT 1 FROM dbo\.UserClinics/.test(text)) {
        return row.SubscriptionId === inputs._officeSub
            || (row.SubscriptionId == null && !(row.clinicSub && row.clinicSub !== inputs._officeSub));
    }
    if (/EXISTS \(SELECT 1 FROM dbo\.UserClinics/.test(text)) {
        return row.SubscriptionId === inputs._officeSub
            || (row.SubscriptionId == null && row.clinicSub === inputs._officeSub);
    }
    if (/\((\w+\.)?SubscriptionId IS NULL OR (\w+\.)?SubscriptionId = @_officeSub\)/.test(text)) {
        return row.SubscriptionId == null || row.SubscriptionId === inputs._officeSub;
    }
    if (/(\w+\.)?SubscriptionId = @_officeSub/.test(text)) return row.SubscriptionId === inputs._officeSub;
    assert.match(text, /1=1/, `list query has no office filter: ${text}`);
    return true;
}

function rowFilter(text, inputs) {
    return (row) => {
        if (/\bId\s*=\s*@id\b/.test(text) && row.Id !== Number(inputs.id)) return false;
        if (/\bId\s*=\s*@rid\b/.test(text) && row.Id !== Number(inputs.rid)) return false;
        if (/\bId\s*<>\s*@me\b/.test(text) && row.Id === Number(inputs.me)) return false;
        if (/IsActive = 1/.test(text) && !row.IsActive) return false;
        if (/CategoryType = @categoryType/.test(text) && row.CategoryType !== inputs.categoryType) return false;
        return scopeMatches(text, inputs, row);
    };
}

function runQuery(text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();
    queries.push({ text: q, inputs: { ...inputs } });
    const result = (recordset = [], rowsAffected = [recordset.length]) => ({ recordset, rowsAffected });

    // --- shared/office.js -------------------------------------------------
    if (q.includes('FROM dbo.Subscriptions s')) return result(state.houseId ? [{ Id: state.houseId }] : [{ Id: null }]);
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) {
        const table = String(inputs.t).replace(/^dbo\./, '');
        return result([{ Has: state.columns[table] ? 1 : 0 }]);
    }
    if (q.startsWith('SELECT TOP 1 Username FROM dbo.Users WHERE Id = @uid')) {
        const u = state.users.find((x) => x.Id === inputs.uid);
        return result(u ? [{ Username: u.Username }] : []);
    }
    if (q.startsWith('SELECT TOP 1 SubscriptionId FROM dbo.Users WHERE Id = @uid')) {
        const u = state.users.find((x) => x.Id === inputs.uid);
        return result(u ? [{ SubscriptionId: u.SubscriptionId }] : []);
    }
    if (q.includes("OBJECT_ID('dbo.UserClinics', 'U') IS NOT NULL AND OBJECT_ID('dbo.SubscriptionClinics', 'U') IS NOT NULL THEN 1")) {
        return result([{ Has: state.clinicLinkTables ? 1 : 0 }]);
    }
    if (q.includes('IF OBJECT_ID') && q.includes('FROM dbo.UserClinics uc JOIN dbo.SubscriptionClinics sc')) {
        const u = state.users.find((x) => x.Id === inputs.uid);
        return result([{ SubscriptionId: u && u.clinicSub ? u.clinicSub : null }]);
    }

    // --- shared/tenant.js / settings helpers ------------------------------
    if (q.includes("FROM Users WHERE Id = @id AND LOWER(Username) = 'admin'")) {
        const u = state.users.find((x) => x.Id === inputs.id);
        return result(u && u.Username === 'admin' ? [{ ok: 1 }] : []);
    }
    if (q.startsWith('SELECT TOP 1 SubscriptionId FROM Users WHERE Id = @userId')) {
        const u = state.users.find((x) => x.Id === inputs.userId);
        return result(u ? [{ SubscriptionId: u.SubscriptionId }] : []);
    }
    if (q.startsWith('SELECT SettingKey, SettingValue FROM Settings')) return result(state.settings.map((s) => ({ ...s })));
    if (q.startsWith('IF EXISTS (SELECT 1 FROM Settings WHERE SettingKey = @key)')) {
        const existing = state.settings.find((s) => s.SettingKey === inputs.key);
        if (existing) existing.SettingValue = inputs.value;
        else state.settings.push({ SettingKey: inputs.key, SettingValue: inputs.value });
        return result([], [1]);
    }

    // --- compliance-types column lookup -----------------------------------
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        if (inputs.tableName !== 'ComplianceTypes' || !state.complianceTableExists) return result([]);
        const cols = ['Id', 'Name', 'IsActive', 'SortOrder', 'ModifiedDate'];
        if (state.columns.ComplianceTypes) cols.push('SubscriptionId');
        return result(cols.map((COLUMN_NAME) => ({ COLUMN_NAME })));
    }

    // --- list tables ------------------------------------------------------
    const m = q.match(/^(SELECT .*? FROM|UPDATE|INSERT INTO|DELETE FROM) (Categories|VendorTypes|ComplianceTypes|Roles|Users)\b/);
    if (m) {
        const [, verb, table] = m;
        const rows = table === 'Users' ? state.users : state.tables[table];
        if (verb.startsWith('SELECT')) return result(rows.filter(rowFilter(q, inputs)).map((r) => ({ ...r })));
        if (verb === 'UPDATE') {
            const hit = rows.filter(rowFilter(q, inputs));
            hit.forEach((r) => {
                if (/SET IsActive = 0/.test(q)) r.IsActive = 0;
                if (/\bName\s*=\s*@name/.test(q)) r.Name = inputs.name;
                if (/\bRoleName\s*=\s*@roleName/.test(q)) r.RoleName = inputs.roleName;
            });
            return result([], [hit.length]);
        }
        if (verb === 'DELETE FROM') {
            const hit = rows.filter(rowFilter(q, inputs));
            state.tables[table] = rows.filter((r) => !hit.includes(r));
            return result([], [hit.length]);
        }
        // INSERT INTO T (a, b) OUTPUT ... VALUES (@a, @b)
        const cols = q.match(/INSERT INTO \w+ \(([^)]*)\)/)[1].split(',').map((s) => s.trim());
        const vals = q.match(/VALUES \((.*)\)$/)[1].split(',').map((s) => s.trim());
        const newRow = { Id: state.nextId++, IsActive: 1 };
        cols.forEach((c, i) => {
            const v = vals[i];
            newRow[c] = v && v.startsWith('@') ? inputs[v.slice(1)] : (v === '1' ? 1 : v);
        });
        if (!cols.includes('SubscriptionId')) newRow.SubscriptionId = null;
        rows.push(newRow);
        return result([{ ...newRow }], [1]);
    }

    throw new Error(`Unexpected query in test: ${q}`);
}

class FakeRequest {
    constructor() { this.inputs = {}; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(text, this.inputs); }
}

const fakePool = { connected: true, request: () => new FakeRequest() };

db.getPool = async () => fakePool;
sql.connect = async () => fakePool;

// Team chat writes its messages with tagged queries (sql.query`...${value}...`).
let chatCalls;
sql.query = async (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    chatCalls.push({ text, values });
    if (text.startsWith('INSERT INTO ChatMessages')) {
        return { recordset: [{ Id: 500, SenderId: values[0], ReceiverId: values[1], Message: values[2], IsRead: 0 }], rowsAffected: [1] };
    }
    if (text.startsWith('SELECT COUNT(*) AS UnreadCount')) return { recordset: [{ UnreadCount: 0 }], rowsAffected: [1] };
    if (text.startsWith('DELETE FROM ChatMessages')) return { recordset: [], rowsAffected: [1] };
    return { recordset: [], rowsAffected: [1] };
};

// Load handlers only after the fake pool is in place.
const office = require('../shared/office');
const categories = require('../categories');
const vendorTypes = require('../vendortypes');
const complianceTypes = require('../compliance-types');
const roles = require('../roles');
const settings = require('../settings');
const chat = require('../chat');

function signIn(person) {
    return auth.issueToken({ Id: person.Id, Username: person.Username, Role: person.Username === 'admin' ? 'admin' : 'user' }).token;
}

async function call(handler, person, { method = 'GET', params = {}, query = {}, body } = {}) {
    const context = { res: null, log: Object.assign(() => {}, { warn() {}, error() {}, info() {} }) };
    const req = {
        method,
        params,
        query,
        body,
        headers: person ? { authorization: `Bearer ${signIn(person)}` } : {}
    };
    // Roles changes need users.manage_permissions; give it to everyone in these tests.
    req.__rdPermCaller = person ? { username: person.Username, permissions: { users: { manage_permissions: 'full' } } } : null;
    await handler(context, req);
    return context.res;
}

const names = (res) => (res.body || []).map((r) => r.Name || r.RoleName).sort();

test.beforeEach(() => {
    state = freshState();
    queries = [];
    chatCalls = [];
    office._resetCache();
});

// ---------------------------------------------------------------------------
// Who belongs to which office
// ---------------------------------------------------------------------------
test('office is worked out for each kind of person', async () => {
    const ctx = (p) => office.officeContextForUser(fakePool, p.Id);
    assert.deepEqual(await ctx(PEOPLE.admin), { userId: 1, subscriptionId: HOUSE, houseId: HOUSE, isHouse: true, key: 'house' });
    assert.equal((await ctx(PEOPLE.houseStaff)).key, 'house');
    assert.equal((await ctx(PEOPLE.houseLegacy)).key, 'house', 'linked through a house clinic');
    assert.equal((await ctx(PEOPLE.newOwner)).key, `office-${NEW_OFFICE}`);
    assert.equal((await ctx(PEOPLE.newStaff)).key, `office-${NEW_OFFICE}`, 'linked through the new office clinic');
    const none = await ctx(PEOPLE.nobody);
    assert.equal(none.subscriptionId, -1);
    assert.equal(none.isHouse, false);
});

test('with no subscriptions set up, everyone is the house and lists work as before', async () => {
    state.houseId = null;
    const ctx = await office.officeContextForUser(fakePool, PEOPLE.newOwner.Id);
    assert.equal(ctx.key, 'house');
    const res = await call(categories, PEOPLE.newOwner);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 3);
});

// ---------------------------------------------------------------------------
// Categories (same pattern as vendor types)
// ---------------------------------------------------------------------------
test('categories: the house keeps its old and new rows, never another office\'s', async () => {
    const res = await call(categories, PEOPLE.houseStaff);
    assert.equal(res.status, 200);
    assert.deepEqual(names(res), ['House new category', 'House old category']);
});

test('categories: a new office starts empty and sees only what it adds', async () => {
    let res = await call(categories, PEOPLE.newOwner);
    assert.deepEqual(res.body, []);

    res = await call(categories, PEOPLE.newOwner, { method: 'POST', body: { name: 'QA-TEST Lasers', categoryType: 'equipment' } });
    assert.equal(res.status, 201);
    const added = state.tables.Categories.find((r) => r.Name === 'QA-TEST Lasers');
    assert.equal(added.SubscriptionId, NEW_OFFICE);

    res = await call(categories, PEOPLE.newStaff);
    assert.deepEqual(names(res), ['QA-TEST Lasers'], 'staff of the same office see it');
    res = await call(categories, PEOPLE.houseStaff);
    assert.ok(!names(res).includes('QA-TEST Lasers'), 'the house does not see it');
    res = await call(categories, PEOPLE.otherOwner);
    assert.deepEqual(names(res), ['Other office category']);
});

test('categories: one office cannot read, change or delete another office\'s row', async () => {
    let res = await call(categories, PEOPLE.newOwner, { params: { id: '1' } });
    assert.equal(res.body, null);
    res = await call(categories, PEOPLE.newOwner, { method: 'PUT', params: { id: '1' }, body: { name: 'hacked', categoryType: 'equipment' } });
    assert.equal(res.status, 404);
    res = await call(categories, PEOPLE.newOwner, { method: 'DELETE', params: { id: '2' } });
    assert.equal(res.status, 404);
    res = await call(categories, PEOPLE.houseStaff, { method: 'DELETE', params: { id: '3' } });
    assert.equal(res.status, 404, 'the house cannot touch another office either');
    assert.equal(state.tables.Categories.find((r) => r.Id === 1).Name, 'House old category');
    assert.ok(state.tables.Categories.every((r) => r.IsActive === 1));
});

test('categories: the house can still edit its old rows', async () => {
    const res = await call(categories, PEOPLE.houseStaff, { method: 'PUT', params: { id: '1' }, body: { name: 'House renamed', categoryType: 'equipment' } });
    assert.equal(res.status, 200);
    assert.equal(state.tables.Categories.find((r) => r.Id === 1).Name, 'House renamed');
});

test('categories: someone with no office sees nothing and cannot add', async () => {
    let res = await call(categories, PEOPLE.nobody);
    assert.deepEqual(res.body, []);
    res = await call(categories, PEOPLE.nobody, { method: 'POST', body: { name: 'x', categoryType: 'equipment' } });
    assert.equal(res.status, 403);
});

test('categories: before the database change is run, lists behave exactly as before', async () => {
    state.columns.Categories = false;
    const res = await call(categories, PEOPLE.newOwner);
    assert.equal(res.body.length, 3);
    const add = await call(categories, PEOPLE.newOwner, { method: 'POST', body: { name: 'QA-TEST x', categoryType: 'equipment' } });
    assert.equal(add.status, 201);
    assert.ok(!queries.some((q) => q.text.startsWith('INSERT') && q.text.includes('SubscriptionId')));
});

test('categories: signing in is still required', async () => {
    const res = await call(categories, null);
    assert.equal(res.status, 401);
});

// ---------------------------------------------------------------------------
// Vendor types, compliance types, roles
// ---------------------------------------------------------------------------
test('vendor types: new office empty, house unchanged, adds stay in the office', async () => {
    assert.deepEqual((await call(vendorTypes, PEOPLE.newOwner)).body, []);
    assert.deepEqual(names(await call(vendorTypes, PEOPLE.houseStaff)), ['House vendor type']);
    const res = await call(vendorTypes, PEOPLE.newOwner, { method: 'POST', body: { name: 'QA-TEST Lab' } });
    assert.equal(res.status, 201);
    assert.deepEqual(names(await call(vendorTypes, PEOPLE.newStaff)), ['QA-TEST Lab']);
    assert.deepEqual(names(await call(vendorTypes, PEOPLE.houseStaff)), ['House vendor type']);
});

test('compliance types: new office empty (no built-in starter list), house unchanged', async () => {
    assert.deepEqual((await call(complianceTypes, PEOPLE.newOwner)).body, []);
    assert.deepEqual(names(await call(complianceTypes, PEOPLE.houseStaff)), ['House compliance type']);
    const res = await call(complianceTypes, PEOPLE.newOwner, { method: 'POST', body: { name: 'QA-TEST OSHA' } });
    assert.equal(res.status, 201);
    assert.equal(state.tables.ComplianceTypes.find((r) => r.Name === 'QA-TEST OSHA').SubscriptionId, NEW_OFFICE);
    assert.equal((await call(complianceTypes, PEOPLE.newOwner, { method: 'DELETE', params: { id: '1' } })).status, 404);
    assert.equal((await call(complianceTypes, PEOPLE.nobody, { method: 'POST', body: { name: 'x' } })).status, 403);
});

test('compliance types: a database without the table gives an empty list', async () => {
    state.complianceTableExists = false;
    const res = await call(complianceTypes, PEOPLE.houseStaff);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, []);
});

test('roles: new office empty, house keeps its roles, adds stay in the office', async () => {
    assert.deepEqual((await call(roles, PEOPLE.newOwner)).body, []);
    assert.deepEqual(names(await call(roles, PEOPLE.houseStaff)), ['Hygienist']);
    const res = await call(roles, PEOPLE.newOwner, { method: 'POST', body: { roleName: 'QA-TEST Assistant' } });
    assert.equal(res.status, 201);
    assert.deepEqual(names(await call(roles, PEOPLE.newStaff)), ['QA-TEST Assistant']);
    assert.deepEqual(names(await call(roles, PEOPLE.houseStaff)), ['Hygienist']);
    assert.equal((await call(roles, PEOPLE.newOwner, { method: 'PUT', params: { id: '1' }, body: { roleName: 'x' } })).status, 404);
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
test('settings: a new office starts with no settings except the app name, and saves its own copy', async () => {
    let res = await call(settings, PEOPLE.newOwner);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { companyName: 'Reform Dental' });

    res = await call(settings, PEOPLE.newOwner, { method: 'POST', body: { workingHours: { start: '07:30' } } });
    assert.equal(res.status, 200);
    assert.ok(state.settings.some((s) => s.SettingKey === `workingHours:subscription:${NEW_OFFICE}`));
    assert.equal(state.settings.find((s) => s.SettingKey === 'workingHours').SettingValue, '{"start":"08:00"}', 'the house copy is untouched');

    res = await call(settings, PEOPLE.newStaff);
    assert.deepEqual(res.body.workingHours, { start: '07:30' });
});

test('settings: the house still reads the shared settings and not office copies', async () => {
    const res = await call(settings, PEOPLE.houseStaff);
    assert.deepEqual(res.body.workingHours, { start: '08:00' });
    assert.ok(!Object.keys(res.body).some((k) => k.includes(':subscription:')));
});

test('settings: a new office cannot change app branding or write another office\'s copy', async () => {
    let res = await call(settings, PEOPLE.newOwner, { method: 'POST', body: { companyName: 'Mine' } });
    assert.equal(res.status, 403);
    res = await call(settings, PEOPLE.newOwner, { method: 'POST', body: { 'workingHours:subscription:7': '{"start":"01:00"}' } });
    assert.equal(res.status, 200);
    assert.equal(state.settings.find((s) => s.SettingKey === 'workingHours:subscription:7').SettingValue, '{"start":"09:00"}');
});

test('settings: someone with no office gets nothing', async () => {
    const res = await call(settings, PEOPLE.nobody);
    assert.equal(res.status, 403);
});

// ---------------------------------------------------------------------------
// Team chat contacts
// ---------------------------------------------------------------------------
test('team chat: people only see others from their own office', async () => {
    const contacts = async (p, query = {}) => {
        const res = await call(chat, p, { query: { action: 'users', ...query } });
        assert.equal(res.status, 200);
        return res.body.map((u) => u.Id).sort((a, b) => a - b);
    };
    // House: admin, house staff, and people from before offices existed (no office tag, no other
    // office's clinic). Not the new office's staff, even the one only linked through a clinic.
    assert.deepEqual(await contacts(PEOPLE.houseStaff), [PEOPLE.admin.Id, PEOPLE.houseLegacy.Id, PEOPLE.nobody.Id]);
    assert.deepEqual(await contacts(PEOPLE.newOwner), [PEOPLE.newStaff.Id]);
    assert.deepEqual(await contacts(PEOPLE.newStaff), [PEOPLE.newOwner.Id]);
    assert.deepEqual(await contacts(PEOPLE.otherOwner), []);
    assert.deepEqual(await contacts(PEOPLE.nobody), []);
    // The caller's own sign-in decides, not a userId in the address.
    assert.deepEqual(await contacts(PEOPLE.otherOwner, { userId: String(PEOPLE.houseStaff.Id) }), []);
});

test('team chat: without the clinic link tables, the office tag alone decides', async () => {
    state.clinicLinkTables = false;
    const res = await call(chat, PEOPLE.newOwner, { query: { action: 'users' } });
    assert.deepEqual(res.body.map((u) => u.Id), []);
});

test('team chat: every action works as the signed-in person, whatever user ID is sent', async () => {
    const me = PEOPLE.newOwner.Id;
    const someoneElse = String(PEOPLE.admin.Id);

    await call(chat, PEOPLE.newOwner, { query: { action: 'unreadCount', userId: someoneElse } });
    await call(chat, PEOPLE.newOwner, { method: 'PUT', query: { action: 'markRead' }, body: { userId: someoneElse, otherUserId: PEOPLE.newStaff.Id } });
    await call(chat, PEOPLE.newOwner, { method: 'PUT', query: { action: 'status' }, body: { userId: someoneElse, isOnline: true } });
    await call(chat, PEOPLE.newOwner, { method: 'DELETE', params: { id: '42' }, query: { userId: someoneElse } });

    assert.equal(chatCalls.length, 4);
    assert.deepEqual(chatCalls[0].values.map(Number), [me], 'unread count is for the signed-in person');
    assert.deepEqual(chatCalls[1].values, [PEOPLE.newStaff.Id, me], 'marks read only messages sent to the signed-in person');
    assert.deepEqual(chatCalls[2].values, [1, me], 'online status is the signed-in person\'s');
    assert.deepEqual(chatCalls[3].values, [42, me], 'only deletes the signed-in person\'s own message');
});

test('team chat: messages go out as the signed-in person, only to people in the same office', async () => {
    const send = (person, receiverId, senderId) => call(chat, person, {
        method: 'POST',
        body: { senderId, receiverId, message: 'QA-TEST hello' }
    });

    // Same office (staff linked through the office's clinic): sent, as the signed-in person.
    let res = await send(PEOPLE.newOwner, PEOPLE.newStaff.Id, PEOPLE.admin.Id);
    assert.equal(res.status, 201);
    assert.equal(res.body.SenderId, PEOPLE.newOwner.Id);
    assert.equal(res.body.ReceiverId, PEOPLE.newStaff.Id);

    // Another office, or the house: refused, nothing written.
    chatCalls = [];
    res = await send(PEOPLE.newOwner, PEOPLE.otherOwner.Id);
    assert.equal(res.status, 403);
    res = await send(PEOPLE.newOwner, PEOPLE.houseStaff.Id);
    assert.equal(res.status, 403);
    res = await send(PEOPLE.houseStaff, PEOPLE.newStaff.Id);
    assert.equal(res.status, 403);
    assert.equal(chatCalls.length, 0);

    // The house can still message its own people.
    res = await send(PEOPLE.houseStaff, PEOPLE.admin.Id);
    assert.equal(res.status, 201);
    assert.equal(res.body.SenderId, PEOPLE.houseStaff.Id);
});
