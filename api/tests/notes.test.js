'use strict';

// Sticky notes: private notes, the office board, checklists, due dates, assigning, photos and
// the recycle bin. Run from the api folder:  node --test tests/notes.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'notes-test-secret';

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');
const office = require('../shared/office');
const access = require('../shared/access');

const HOUSE = 1;
const PEOPLE = {
    admin: { Id: 1, Username: 'admin', SubscriptionId: HOUSE, Role: 'admin', FirstName: 'QA-TEST', LastName: 'Admin' },
    houseUser: { Id: 3, Username: 'house.user', SubscriptionId: HOUSE, Role: 'user', FirstName: 'QA-TEST', LastName: 'House' },
    owner: { Id: 13, Username: 'owner@qa-test.example', SubscriptionId: 3, Role: 'owner', FirstName: 'QA-TEST', LastName: 'Owner' },
    staff: { Id: 14, Username: 'staff@qa-test.example', SubscriptionId: 3, Role: 'user', FirstName: 'QA-TEST', LastName: 'Staff' },
    hygienist: { Id: 15, Username: 'hyg@qa-test.example', SubscriptionId: 3, Role: 'user', FirstName: 'QA-TEST', LastName: 'Hygienist' },
    manager: { Id: 16, Username: 'mgr@qa-test.example', SubscriptionId: 3, Role: 'manager', FirstName: 'QA-TEST', LastName: 'Manager' },
    gone: { Id: 17, Username: 'gone@qa-test.example', SubscriptionId: 3, Role: 'user', FirstName: 'QA-TEST', LastName: 'Gone', OnStaff: false },
    otherOwner: { Id: 20, Username: 'other@qa-test.example', SubscriptionId: 4, Role: 'owner', FirstName: 'QA-TEST', LastName: 'Other' },
    otherStaff: { Id: 21, Username: 'otherstaff@qa-test.example', SubscriptionId: 4, Role: 'user', FirstName: 'QA-TEST', LastName: 'Elsewhere' }
};
const SUBSCRIPTIONS = {
    1: { Id: 1, OwnerUserId: 1, Status: 'active', TrialEndsAt: null },
    3: { Id: 3, OwnerUserId: 13, Status: 'active', TrialEndsAt: null },
    4: { Id: 4, OwnerUserId: 20, Status: 'active', TrialEndsAt: null }
};

let store;           // { notes: [], files: [] }
let ready;           // the migration has run
let nextId;
let userPermissions; // userId -> [{ CategoryKey, PermissionKey, AccessLevel }]

function reset() {
    nextId = 1;
    ready = true;
    store = { notes: [], files: [] };
    userPermissions = {};
    office._resetCache();
    access.clearAccessCache();
}

const rs = (recordset = [], rowsAffected = [recordset.length]) => ({ recordset, rowsAffected });
const person = (id) => Object.values(PEOPLE).find((p) => p.Id === id);
const nameOf = (id) => { const p = person(id); return p ? (`${p.FirstName || ''} ${p.LastName || ''}`.trim() || p.Username) : null; };
const now = () => new Date();

function inScope(q, inputs) {
    if (!q.includes('@_officeSub')) return () => true;
    const house = /SubscriptionId IS NULL OR/.test(q);
    return (r) => (house ? (r.SubscriptionId == null || r.SubscriptionId === inputs._officeSub) : r.SubscriptionId === inputs._officeSub);
}
// Which notes the visibility clause lets through.
function visible(q, inputs) {
    const officeToo = q.includes("n.Scope = 'office' AND");
    const sc = inScope(q, inputs);
    return (r) => (r.Scope === 'personal' && r.UserId === inputs._me) || (officeToo && r.Scope === 'office' && sc(r));
}
function named(r) {
    return { ...r, CreatedByName: nameOf(r.UserId), AssignedToName: nameOf(r.AssignedTo), DoneByName: nameOf(r.DoneBy), ModifiedByName: nameOf(r.ModifiedBy) };
}
// Split "a = 1, b = COALESCE(x, y)" at top-level commas.
function splitSets(text) {
    const out = []; let depth = 0; let cur = '';
    for (const ch of text) {
        if (ch === '(') depth += 1;
        if (ch === ')') depth -= 1;
        if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}
function applySets(r, sets, inputs) {
    sets.forEach((a) => {
        const m = a.match(/^(\w+) = (.+)$/);
        if (!m) throw new Error('Bad SET: ' + a);
        const [, col, expr] = m;
        let v;
        if (expr === 'NULL') v = null;
        else if (expr === 'SYSUTCDATETIME()') v = now();
        else if (/^@\w+$/.test(expr)) v = inputs[expr.slice(1)];
        else if (/^CAST\(@(\w+) AS TIME\(0\)\)$/.test(expr)) v = inputs[expr.match(/@(\w+)/)[1]];
        else if (/^COALESCE\((\w+), SYSUTCDATETIME\(\)\)$/.test(expr)) v = r[col] || now();
        else if (/^COALESCE\((\w+), @(\w+)\)$/.test(expr)) v = r[col] != null ? r[col] : inputs[expr.match(/@(\w+)/)[1]];
        else if (/^\d+$/.test(expr)) v = Number(expr);
        else throw new Error('Unknown SET expression: ' + a);
        r[col] = v;
    });
}

function runQuery(s, text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();

    // --- shared plumbing (sign-in, office, permissions) ---
    if (q.includes("OBJECT_ID('dbo.StickyNotes'")) return rs([{ Ready: ready ? 1 : 0, HasFiles: ready ? 1 : 0 }]);
    if (q.includes("COL_LENGTH(@t, 'SubscriptionId')")) return rs([{ Has: 1 }]);
    if (q.includes("OBJECT_ID('dbo.UserClinics', 'U')")) return rs([{ Has: 0 }]);
    if (q.includes('FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName')) {
        const cols = { Users: ['Id', 'Username', 'SubscriptionId', 'FirstName', 'LastName'], Subscriptions: ['Id', 'OwnerUserId', 'Status'] }[inputs.tableName] || [];
        return rs(cols.map((COLUMN_NAME) => ({ COLUMN_NAME })));
    }
    if (/^SELECT TOP 1 Id, SubscriptionId FROM Users WHERE Id = @userId/.test(q)) { const p = person(inputs.userId); return rs(p ? [{ Id: p.Id, SubscriptionId: p.SubscriptionId }] : []); }
    if (/^SELECT TOP 1 Id, Username, Role, Permissions FROM Users WHERE Id = @userId/.test(q)) {
        const p = person(inputs.userId);
        return rs(p ? [{ Id: p.Id, Username: p.Username, Role: p.Role, Permissions: null }] : []);
    }
    if (q.includes('SELECT CategoryKey, PermissionKey, AccessLevel FROM dbo.UserPermissions')) return rs((userPermissions[inputs.userId] || []).map((r) => ({ ...r })));
    if (/^SELECT TOP 1 Username FROM dbo\.Users WHERE Id = @uid/.test(q)) { const p = person(inputs.uid); return rs(p ? [{ Username: p.Username }] : []); }
    if (/^SELECT TOP 1 SubscriptionId FROM dbo\.Users WHERE Id = @uid/.test(q)) { const p = person(inputs.uid); return rs(p ? [{ SubscriptionId: p.SubscriptionId }] : []); }
    if (q.includes('FROM dbo.UserClinics uc JOIN dbo.SubscriptionClinics sc')) return rs([{ SubscriptionId: null }]);
    if (q.includes("FROM Users WHERE Id = @id AND LOWER(Username) = 'admin'")) { const p = person(inputs.id); return rs(p && p.Username === 'admin' ? [{ ok: 1 }] : []); }
    if (/Subscriptions/.test(q) && /FROM dbo\.Subscriptions s .*JOIN dbo\.Users|OwnerUserId|FROM dbo\.Subscriptions WHERE Id = @sid|FROM Subscriptions/i.test(q)) {
        if (inputs.sid != null) return rs(SUBSCRIPTIONS[inputs.sid] ? [{ ...SUBSCRIPTIONS[inputs.sid] }] : []);
        return rs([{ Id: HOUSE, SubscriptionId: HOUSE, HouseId: HOUSE }]);
    }

    // --- people ---
    if (/^SELECT TOP 1 u\.Id, COALESCE\(.*\) AS Name FROM Users u WHERE u\.Id = @pid AND/.test(q)) {
        const p = person(inputs.pid);
        return rs(p && inScope(q, inputs)(p) ? [{ Id: p.Id, Name: nameOf(p.Id) }] : []);
    }
    if (q.includes('AS HasOnStaff')) return rs([{ HasActive: 1, HasOnStaff: 1 }]);
    if (/^SELECT TOP 500 u\.Id, COALESCE\(.*\) AS Name FROM Users u WHERE/.test(q)) {
        return rs(Object.values(PEOPLE).filter((p) => inScope(q, inputs)(p) && p.Username !== 'admin' && p.OnStaff !== false)
            .map((p) => ({ Id: p.Id, Name: nameOf(p.Id) })).sort((a, b) => a.Name.localeCompare(b.Name)));
    }

    // --- dbo.StickyNotes ---
    if (/^SELECT TOP 600 \* FROM \(SELECT n\.Id/.test(q)) {
        const state = q.includes('n.IsDeleted = 1 AND') && !q.includes('ISNULL(n.IsDeleted, 0) = 0') ? (r) => r.IsDeleted
            : q.includes('n.DoneAt IS NOT NULL') ? (r) => !r.IsDeleted && r.DoneAt
                : (r) => !r.IsDeleted && !r.DoneAt;
        let rows = s.notes.filter((r) => state(r) && visible(q, inputs)(r)).map(named);
        if (q.includes('ORDER BY n.IsPinned DESC')) {
            rows.sort((a, b) => (Number(b.IsPinned) - Number(a.IsPinned)) || ((a.SortOrder == null) - (b.SortOrder == null)) || ((a.SortOrder || 0) - (b.SortOrder || 0)) || (b.Id - a.Id));
        } else rows.sort((a, b) => b.Id - a.Id);
        return rs(rows);
    }
    if (/^SELECT n\.Id, n\.Scope, n\.UserId, n\.SubscriptionId, n\.Title/.test(q) && q.includes('WHERE n.Id = @id AND')) {
        return rs(s.notes.filter((r) => r.Id === inputs.id && visible(q, inputs)(r)).map(named));
    }
    if (/^SELECT TOP 1 n\.Id, n\.Scope, n\.UserId, n\.AssignedTo, n\.SubscriptionId, n\.IsDeleted, n\.DoneAt, n\.Checklist FROM dbo\.StickyNotes n WHERE n\.Id = @id AND/.test(q)) {
        return rs(s.notes.filter((r) => r.Id === inputs.id && visible(q, inputs)(r)).map((r) => ({ ...r })));
    }
    if (/^SELECT n\.Id, n\.Scope, n\.UserId, n\.AssignedTo FROM dbo\.StickyNotes n WHERE n\.IsDeleted = 1 AND/.test(q)) {
        return rs(s.notes.filter((r) => r.IsDeleted && visible(q, inputs)(r)).map((r) => ({ ...r })));
    }
    if (/^DECLARE @top INT = \(SELECT MIN\(SortOrder\) FROM dbo\.StickyNotes/.test(q)) {
        const same = s.notes.filter((r) => r.Scope === inputs.scope && !r.IsDeleted
            && ((inputs.scope === 'personal' && r.UserId === inputs.me) || (inputs.scope === 'office' && r.SubscriptionId === inputs.sub)));
        const orders = same.map((r) => r.SortOrder).filter((v) => v != null);
        const top = orders.length ? Math.min(...orders) : 0;
        const row = {
            Id: nextId++, Content: inputs.text, Color: inputs.color, UserId: inputs.me, SubscriptionId: inputs.sub, Scope: inputs.scope, Title: inputs.title,
            Checklist: inputs.checklist, IsPinned: !!inputs.pinned, SortOrder: top - 10, DueDate: inputs.due, DueTime: inputs.time, AssignedTo: inputs.assigned,
            DoneAt: null, DoneBy: null, IsDeleted: false, DeletedAt: null, CreatedDate: now(), ModifiedDate: now(), ModifiedBy: inputs.me
        };
        s.notes.push(row);
        return rs([{ Id: row.Id }], [1]);
    }
    if (/^SELECT Checklist FROM dbo\.StickyNotes WITH \(UPDLOCK, ROWLOCK\) WHERE Id = @id$/.test(q)) {
        const r = s.notes.find((x) => x.Id === inputs.id);
        return rs(r ? [{ Checklist: r.Checklist }] : []);
    }
    if (/^UPDATE n SET n\.SortOrder = v\.O FROM dbo\.StickyNotes n JOIN \(VALUES/.test(q)) {
        const pairs = Object.keys(inputs).filter((k) => /^r\d+$/.test(k)).map((k) => [inputs[k], inputs['o' + k.slice(1)]]);
        const officeOnly = q.includes("n.Scope = 'office' AND");
        let n = 0;
        pairs.forEach(([id, o]) => {
            const r = s.notes.find((x) => x.Id === id);
            if (!r) return;
            const ok = officeOnly ? (r.Scope === 'office' && inScope(q, inputs)(r)) : (r.Scope === 'personal' && r.UserId === inputs._me);
            if (ok) { r.SortOrder = o; n += 1; }
        });
        return rs([], [n]);
    }
    let m = q.match(/^UPDATE dbo\.StickyNotes SET (.+) WHERE Id = @(id|nid)$/);
    if (m) {
        const r = s.notes.find((x) => x.Id === inputs[m[2]]);
        if (!r) return rs([], [0]);
        applySets(r, splitSets(m[1]), inputs);
        return rs([], [1]);
    }
    if (/^DELETE FROM dbo\.StickyNotes WHERE Id = @id AND IsDeleted = 1$/.test(q) || /^DELETE FROM dbo\.StickyNotes WHERE IsDeleted = 1 AND Id IN \(/.test(q)) {
        const ids = inputs.id != null ? [inputs.id] : Object.keys(inputs).filter((k) => /^d\d+$/.test(k)).map((k) => inputs[k]);
        const before = s.notes.length;
        s.notes = s.notes.filter((r) => !(ids.includes(r.Id) && r.IsDeleted));
        const kept = new Set(s.notes.map((r) => r.Id));
        s.files = s.files.filter((f) => kept.has(f.NoteId)); // ON DELETE CASCADE
        return rs([], [before - s.notes.length]);
    }

    // --- dbo.StickyNoteFiles ---
    if (/^SELECT NoteId, FileKey, FileName, ContentType, SizeBytes FROM dbo\.StickyNoteFiles WHERE NoteId IN \(/.test(q)) {
        const ids = Object.keys(inputs).filter((k) => /^f\d+$/.test(k)).map((k) => inputs[k]);
        return rs(s.files.filter((f) => ids.includes(f.NoteId)).map(({ Content, ...rest }) => rest)); // eslint-disable-line no-unused-vars
    }
    if (/^SELECT COUNT\(\*\) AS Total FROM dbo\.StickyNoteFiles WHERE NoteId = @nid$/.test(q)) return rs([{ Total: s.files.filter((f) => f.NoteId === inputs.nid).length }]);
    if (/^INSERT INTO dbo\.StickyNoteFiles/.test(q)) {
        s.files.push({ Id: nextId++, FileKey: inputs.fk, NoteId: inputs.nid, SubscriptionId: inputs.sub, FileName: inputs.name, ContentType: inputs.type, SizeBytes: inputs.size, Content: inputs.content, CreatedBy: inputs.me });
        return rs([], [1]);
    }
    if (/^SELECT TOP 1 Id, NoteId, FileName, ContentType, SizeBytes FROM dbo\.StickyNoteFiles WHERE FileKey = @fk$/.test(q)) {
        const f = s.files.find((x) => x.FileKey === inputs.fk);
        return rs(f ? [{ Id: f.Id, NoteId: f.NoteId, FileName: f.FileName, ContentType: f.ContentType, SizeBytes: f.SizeBytes }] : []);
    }
    if (/^SELECT Content FROM dbo\.StickyNoteFiles WHERE Id = @id$/.test(q)) { const f = s.files.find((x) => x.Id === inputs.id); return rs(f ? [{ Content: f.Content }] : []); }
    if (/^DELETE FROM dbo\.StickyNoteFiles WHERE Id = @id$/.test(q)) {
        const before = s.files.length;
        s.files = s.files.filter((f) => f.Id !== inputs.id);
        return rs([], [before - s.files.length]);
    }
    throw new Error(`Unexpected query in test: ${q.slice(0, 220)}`);
}

class FakeRequest {
    constructor(tx) { this.inputs = {}; this.tx = tx || null; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(this.tx ? this.tx.store : store, text, this.inputs); }
}
class FakeTransaction {
    constructor() { this.store = null; }
    async begin() { this.store = { notes: store.notes.map((r) => ({ ...r })), files: store.files.map((r) => ({ ...r })) }; }
    async commit() { store = this.store; }
    async rollback() { this.store = null; }
}
sql.Transaction = FakeTransaction;
sql.Request = function (tx) { return new FakeRequest(tx); };
const fakePool = { connected: true, request: () => new FakeRequest() };
db.getPool = async () => fakePool;
db.resetPool = async () => {};

const notesHandler = require('../notes');
const photosHandler = require('../note-photos');
const quietLog = Object.assign(() => {}, { warn() {}, error(...a) { if (process.env.NOTES_DEBUG) console.error(...a); }, info() {} });

async function call(handler, who, { method = 'GET', id, key, query = {}, body } = {}) {
    const bindingData = {};
    if (id != null) bindingData.id = String(id);
    if (key != null) bindingData.key = key;
    const context = { res: null, log: quietLog, bindingData };
    const headers = {};
    if (who) headers.authorization = `Bearer ${auth.issueToken({ Id: who.Id, Username: who.Username, Role: who.Role }).token}`;
    await handler(context, { method, params: bindingData, query, body, headers });
    return context.res;
}
const notes = (who, opts) => call(notesHandler, who, opts);
const photos = (who, opts) => call(photosHandler, who, opts);
const add = async (who, body) => { const r = await notes(who, { method: 'POST', body }); assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body; };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('QA-TEST photo bytes')]);

test.beforeEach(reset);

test('private notes: only the writer sees them, newest on top, old notes still show', async () => {
    store.notes.push({ Id: 900, Content: 'QA-TEST old note', Color: '#fef3c7', UserId: 14, SubscriptionId: null, Scope: 'personal', Title: null, Checklist: null,
        IsPinned: false, SortOrder: null, DueDate: null, DueTime: null, AssignedTo: null, DoneAt: null, DoneBy: null, IsDeleted: false, DeletedAt: null,
        CreatedDate: new Date('2026-01-05T10:00:00Z'), ModifiedDate: new Date('2026-01-05T10:00:00Z'), ModifiedBy: 14 });
    const a = await add(PEOPLE.staff, { title: 'QA-TEST Lab', text: 'Call the lab about the crown', color: 'pink' });
    const b = await add(PEOPLE.staff, { text: 'QA-TEST gloves' });
    assert.equal(a.scope, 'personal');
    assert.equal(a.color, 'pink');
    assert.equal(a.canEdit, true);
    assert.ok(b.sortOrder < a.sortOrder, 'a new note goes on top');
    let res = await notes(PEOPLE.staff);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.personal.map((n) => n.id), [b.id, a.id, 900]);
    const old = res.body.personal[2];
    assert.equal(old.color, 'yellow', 'old color codes still map to a color');
    assert.equal(new Date(old.createdAt).toISOString(), '2026-01-05T10:00:00.000Z', 'the real date it was written');
    assert.equal(res.body.officeAccess, 'full');
    res = await notes(PEOPLE.hygienist);
    assert.deepEqual(res.body.personal, [], 'someone else in the same office sees none of them');
    res = await notes(PEOPLE.hygienist, { method: 'PUT', id: a.id, body: { text: 'x' } });
    assert.equal(res.status, 404);
    res = await notes(PEOPLE.hygienist, { method: 'DELETE', id: a.id });
    assert.equal(res.status, 404);
    res = await notes(null);
    assert.equal(res.status, 401);
});

test('the office board: everyone in the office sees it, other offices don\'t', async () => {
    const n = await add(PEOPLE.staff, { scope: 'office', title: 'QA-TEST Order gloves', checklist: [{ text: 'Medium' }, { text: 'Large' }, { text: '  ' }] });
    assert.equal(n.scope, 'office');
    assert.equal(n.checklist.length, 2, 'empty checklist lines are dropped');
    assert.ok(n.checklist.every((it) => /^[A-Za-z0-9_-]+$/.test(it.id) && it.done === false));
    let res = await notes(PEOPLE.owner);
    assert.deepEqual(res.body.office.map((x) => [x.title, x.createdByName, x.canEdit, x.canDelete]), [['QA-TEST Order gloves', 'QA-TEST Staff', true, true]]);
    res = await notes(PEOPLE.hygienist);
    assert.deepEqual(res.body.office.map((x) => [x.canEdit, x.canDelete]), [[false, false]], 'a coworker can read it but not change it');
    res = await notes(PEOPLE.hygienist, { method: 'PUT', id: n.id, body: { title: 'changed' } });
    assert.equal(res.status, 403);
    res = await notes(PEOPLE.hygienist, { method: 'DELETE', id: n.id });
    assert.equal(res.status, 403);
    res = await notes(PEOPLE.manager);
    assert.deepEqual(res.body.office.map((x) => [x.canEdit, x.canDelete]), [[true, true]], 'managers can tidy the board');
    res = await notes(PEOPLE.otherOwner);
    assert.deepEqual(res.body.office, []);
    res = await notes(PEOPLE.otherOwner, { method: 'PUT', id: n.id, body: { title: 'x' } });
    assert.equal(res.status, 404);
    res = await notes(PEOPLE.houseUser);
    assert.deepEqual(res.body.office, [], 'the house office has its own board');
});

test('assigning: only to someone in the office; they can tick items and mark it done', async () => {
    let res = await notes(PEOPLE.staff, { method: 'POST', body: { scope: 'office', text: 'QA-TEST x', assignedTo: PEOPLE.otherStaff.Id } });
    assert.equal(res.status, 400, 'someone in another office');
    res = await notes(PEOPLE.staff, { method: 'POST', body: { scope: 'personal', text: 'QA-TEST x', assignedTo: PEOPLE.hygienist.Id } });
    assert.equal(res.status, 201);
    assert.equal(res.body.assignedTo, null, 'private notes aren\'t assigned');
    const n = await add(PEOPLE.staff, { scope: 'office', title: 'QA-TEST Restock room 2', checklist: [{ text: 'Gauze' }, { text: 'Bibs' }], assignedTo: PEOPLE.hygienist.Id, dueDate: '2026-12-03', dueTime: '09:30' });
    assert.equal(n.assignedToName, 'QA-TEST Hygienist');
    assert.equal(n.dueDate, '2026-12-03');
    assert.equal(n.dueTime, '09:30');
    res = await notes(PEOPLE.hygienist);
    const mine = res.body.office[0];
    assert.equal(mine.canEdit, true, 'the person it\'s for can work on it');
    assert.equal(mine.canDelete, false, '...but not delete it');
    res = await notes(PEOPLE.hygienist, { method: 'PUT', id: n.id, body: { toggle: { item: n.checklist[0].id, done: true } } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.checklist.map((i) => i.done), [true, false]);
    res = await notes(PEOPLE.hygienist, { method: 'PUT', id: n.id, body: { toggle: { item: 'nope', done: true } } });
    assert.equal(res.status, 409);
    res = await notes(PEOPLE.hygienist, { method: 'PUT', id: n.id, body: { done: true } });
    assert.equal(res.status, 200);
    assert.ok(res.body.doneAt);
    assert.equal(res.body.doneByName, 'QA-TEST Hygienist');
    res = await notes(PEOPLE.owner);
    assert.equal(res.body.office.length, 0, 'done notes leave the board');
    res = await notes(PEOPLE.owner, { query: { view: 'done' } });
    assert.deepEqual(res.body.office.map((x) => x.id), [n.id]);
    res = await notes(PEOPLE.staff, { method: 'PUT', id: n.id, body: { done: false } });
    assert.equal(res.body.doneAt, null, 'and can come back');
    res = await notes(PEOPLE.staff, { method: 'PUT', id: n.id, body: { assignedTo: PEOPLE.otherStaff.Id } });
    assert.equal(res.status, 400);
    res = await notes(PEOPLE.staff, { method: 'PUT', id: n.id, body: { assignedTo: null } });
    assert.equal(res.body.assignedTo, null);
    res = await notes(PEOPLE.hygienist, { method: 'PUT', id: n.id, body: { title: 'x' } });
    assert.equal(res.status, 403, 'once unassigned, it\'s back to read only for them');
});

test('the team list for assigning is this office\'s people on staff', async () => {
    let res = await notes(PEOPLE.staff, { query: { team: '1' } });
    assert.deepEqual(res.body.team.map((p) => p.id).sort(), [13, 14, 15, 16]);
    res = await notes(PEOPLE.otherOwner, { query: { team: '1' } });
    assert.deepEqual(res.body.team.map((p) => p.id).sort(), [20, 21]);
});

test('office board permissions: read only, hidden, and saved changes', async () => {
    const n = await add(PEOPLE.owner, { scope: 'office', text: 'QA-TEST huddle Friday' });
    userPermissions[14] = [{ CategoryKey: 'meta', PermissionKey: 'v2', AccessLevel: 'full' }, { CategoryKey: 'notes', PermissionKey: 'office', AccessLevel: 'readonly' }];
    let res = await notes(PEOPLE.staff);
    assert.equal(res.body.officeAccess, 'readonly');
    assert.deepEqual(res.body.office.map((x) => x.id), [n.id]);
    res = await notes(PEOPLE.staff, { method: 'POST', body: { scope: 'office', text: 'QA-TEST nope' } });
    assert.equal(res.status, 403);
    res = await notes(PEOPLE.staff, { method: 'POST', body: { text: 'QA-TEST mine still works' } });
    assert.equal(res.status, 201);
    res = await notes(PEOPLE.staff, { method: 'PUT', body: { reorder: { scope: 'office', ids: [n.id] } } });
    assert.equal(res.status, 403);
    userPermissions[14] = [{ CategoryKey: 'meta', PermissionKey: 'v2', AccessLevel: 'full' }, { CategoryKey: 'notes', PermissionKey: 'office', AccessLevel: 'hidden' }];
    access.clearAccessCache();
    res = await notes(PEOPLE.staff);
    assert.equal(res.body.office, null);
    assert.equal(res.body.officeAccess, 'hidden');
    res = await notes(PEOPLE.staff, { id: n.id });
    assert.equal(res.status, 404);
});

test('checks what is written', async () => {
    let res = await notes(PEOPLE.staff, { method: 'POST', body: { text: '   ' } });
    assert.equal(res.status, 400);
    res = await notes(PEOPLE.staff, { method: 'POST', body: { text: 'QA-TEST', dueDate: '12/03/2026' } });
    assert.equal(res.status, 400);
    res = await notes(PEOPLE.staff, { method: 'POST', body: { text: 'QA-TEST', dueDate: '2026-12-03', dueTime: '25:00' } });
    assert.equal(res.status, 400);
    res = await notes(PEOPLE.staff, { method: 'POST', body: { text: 'QA-TEST', checklist: Array.from({ length: 101 }, (_, i) => ({ text: 'x' + i })) } });
    assert.equal(res.status, 400);
    res = await notes(PEOPLE.staff, { method: 'POST', body: { text: 'QA-TEST', checklist: 'nope' } });
    assert.equal(res.status, 400);
    res = await notes(PEOPLE.staff, { method: 'POST', body: { text: 'QA-TEST', color: 'url(javascript:x)', dueTime: '10:00' } });
    assert.equal(res.status, 201);
    assert.equal(res.body.color, 'yellow');
    assert.equal(res.body.dueTime, null, 'no time without a date');
    const id = res.body.id;
    res = await notes(PEOPLE.staff, { method: 'PUT', id, body: { dueDate: '2026-12-24', dueTime: '08:05', pinned: true, color: 'green', title: 'QA-TEST <b>bold</b>' } });
    assert.deepEqual([res.body.dueDate, res.body.dueTime, res.body.pinned, res.body.color, res.body.title], ['2026-12-24', '08:05', true, 'green', 'QA-TEST <b>bold</b>']);
    res = await notes(PEOPLE.staff, { method: 'PUT', id, body: { dueDate: null } });
    assert.deepEqual([res.body.dueDate, res.body.dueTime], [null, null], 'clearing the date clears the time');
    res = await notes(PEOPLE.staff, { method: 'PUT', id: 'abc', body: {} });
    assert.equal(res.status, 404);
});

test('recycle bin: delete, put back, delete for good, empty', async () => {
    const a = await add(PEOPLE.staff, { text: 'QA-TEST a' });
    const b = await add(PEOPLE.staff, { scope: 'office', text: 'QA-TEST b' });
    const c = await add(PEOPLE.owner, { scope: 'office', text: 'QA-TEST c' });
    let res = await notes(PEOPLE.staff, { method: 'DELETE', id: a.id, query: { permanent: '1' } });
    assert.equal(res.status, 409, 'only from the bin');
    for (const n of [a, b]) assert.equal((await notes(PEOPLE.staff, { method: 'DELETE', id: n.id })).status, 200);
    assert.equal((await notes(PEOPLE.owner, { method: 'DELETE', id: c.id })).status, 200);
    res = await notes(PEOPLE.staff);
    assert.equal(res.body.personal.length + res.body.office.length, 0);
    res = await notes(PEOPLE.staff, { query: { view: 'deleted' } });
    assert.deepEqual([...res.body.personal, ...res.body.office].map((n) => n.id).sort(), [a.id, b.id].sort(), 'only what you could put back');
    assert.ok(res.body.personal[0].deletedAt);
    res = await notes(PEOPLE.staff, { method: 'PUT', id: a.id, body: { text: 'x' } });
    assert.equal(res.status, 409);
    res = await notes(PEOPLE.staff, { method: 'PUT', id: a.id, body: { restore: true } });
    assert.equal(res.status, 200);
    assert.equal(res.body.deletedAt, null);
    res = await notes(PEOPLE.staff, { method: 'PUT', id: c.id, body: { restore: true } });
    assert.equal(res.status, 403, 'not someone else\'s office note');
    res = await notes(PEOPLE.staff, { method: 'DELETE', query: { bin: '1' } });
    assert.deepEqual(res.body, { ok: true, removed: 1 });
    assert.deepEqual(store.notes.map((n) => n.Id).sort(), [a.id, c.id].sort(), 'the owner\'s note is still in their bin');
    res = await notes(PEOPLE.owner, { method: 'DELETE', id: c.id, query: { permanent: '1' } });
    assert.equal(res.status, 200);
    assert.deepEqual(store.notes.map((n) => n.Id), [a.id]);
});

test('reordering only moves your own notes, or the office board', async () => {
    const a = await add(PEOPLE.staff, { text: 'QA-TEST a' });
    const b = await add(PEOPLE.staff, { text: 'QA-TEST b' });
    const theirs = await add(PEOPLE.hygienist, { text: 'QA-TEST theirs' });
    let res = await notes(PEOPLE.staff, { method: 'PUT', body: { reorder: { scope: 'personal', ids: [a.id, b.id, theirs.id] } } });
    assert.equal(res.body.changed, 2);
    res = await notes(PEOPLE.staff);
    assert.deepEqual(res.body.personal.map((n) => n.id), [a.id, b.id]);
    assert.equal(store.notes.find((n) => n.Id === theirs.id).SortOrder, -10, 'someone else\'s note didn\'t move');
    const p = await add(PEOPLE.staff, { text: 'QA-TEST pinned', pinned: true });
    res = await notes(PEOPLE.staff);
    assert.equal(res.body.personal[0].id, p.id, 'pinned notes stay first');
    const o1 = await add(PEOPLE.owner, { scope: 'office', text: 'QA-TEST o1' });
    const o2 = await add(PEOPLE.owner, { scope: 'office', text: 'QA-TEST o2' });
    const elsewhere = await add(PEOPLE.otherOwner, { scope: 'office', text: 'QA-TEST far' });
    res = await notes(PEOPLE.staff, { method: 'PUT', body: { reorder: { scope: 'office', ids: [o1.id, o2.id, elsewhere.id] } } });
    assert.equal(res.body.changed, 2);
});

test('moving a note between your notes and the office board', async () => {
    const n = await add(PEOPLE.staff, { text: 'QA-TEST share me' });
    let res = await notes(PEOPLE.staff, { method: 'PUT', id: n.id, body: { scope: 'office', assignedTo: PEOPLE.hygienist.Id } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.scope, res.body.assignedTo], ['office', 15]);
    assert.equal(store.notes.find((x) => x.Id === n.id).SubscriptionId, 3);
    res = await notes(PEOPLE.manager, { method: 'PUT', id: n.id, body: { scope: 'personal' } });
    assert.equal(res.status, 403, 'only the writer moves it');
    res = await notes(PEOPLE.staff, { method: 'PUT', id: n.id, body: { scope: 'personal' } });
    assert.deepEqual([res.body.scope, res.body.assignedTo], ['personal', null]);
    res = await notes(PEOPLE.hygienist);
    assert.deepEqual(res.body.office, []);
});

test('photos: pictures only, size and count limits, and only for people who can see the note', async () => {
    const n = await add(PEOPLE.staff, { scope: 'office', text: 'QA-TEST broken handpiece' });
    let res = await photos(PEOPLE.staff, { method: 'POST', body: { noteId: n.id, name: 'x.exe', data: Buffer.from('MZ nope').toString('base64') } });
    assert.equal(res.status, 415);
    res = await photos(PEOPLE.staff, { method: 'POST', body: { noteId: n.id, name: 'big.jpg', data: Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024)]).toString('base64') } });
    assert.equal(res.status, 413);
    res = await photos(PEOPLE.hygienist, { method: 'POST', body: { noteId: n.id, name: 'x.jpg', data: JPEG.toString('base64') } });
    assert.equal(res.status, 403, 'a coworker who can\'t change the note');
    res = await photos(PEOPLE.otherOwner, { method: 'POST', body: { noteId: n.id, name: 'x.jpg', data: JPEG.toString('base64') } });
    assert.equal(res.status, 404);
    res = await photos(PEOPLE.staff, { method: 'POST', body: { noteId: n.id, name: '../../handpiece', data: 'data:image/jpeg;base64,' + JPEG.toString('base64') } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const photo = res.body.photo;
    assert.match(photo.key, /^np_[A-Za-z0-9_-]{20}$/);
    assert.equal(photo.name, 'handpiece.jpg');
    assert.equal(photo.type, 'image/jpeg');
    for (let i = 0; i < 5; i += 1) assert.equal((await photos(PEOPLE.staff, { method: 'POST', body: { noteId: n.id, name: 'p.jpg', data: JPEG.toString('base64') } })).status, 200);
    res = await photos(PEOPLE.staff, { method: 'POST', body: { noteId: n.id, name: 'p.jpg', data: JPEG.toString('base64') } });
    assert.equal(res.status, 409, 'up to 6 per note');
    res = await notes(PEOPLE.hygienist);
    assert.equal(res.body.office[0].photos.length, 6);
    res = await photos(PEOPLE.hygienist, { key: photo.key });
    assert.equal(res.status, 200, 'coworkers can look at it');
    assert.equal(res.isRaw, true);
    assert.equal(res.headers['Content-Type'], 'image/jpeg');
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(Buffer.compare(res.body, JPEG), 0);
    res = await photos(PEOPLE.otherOwner, { key: photo.key });
    assert.equal(res.status, 404);
    res = await photos(PEOPLE.hygienist, { method: 'DELETE', key: photo.key });
    assert.equal(res.status, 403);
    res = await photos(PEOPLE.staff, { method: 'DELETE', key: photo.key });
    assert.equal(res.status, 200);
    assert.equal(store.files.length, 5);
    // A private note's photos stay private.
    const mine = await add(PEOPLE.staff, { text: 'QA-TEST private' });
    const pk = (await photos(PEOPLE.staff, { method: 'POST', body: { noteId: mine.id, name: 'p.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]).toString('base64') } })).body.photo.key;
    res = await photos(PEOPLE.owner, { key: pk });
    assert.equal(res.status, 404);
    // Deleting a note for good deletes its photos.
    await notes(PEOPLE.staff, { method: 'DELETE', id: n.id });
    await notes(PEOPLE.staff, { method: 'DELETE', id: n.id, query: { permanent: '1' } });
    assert.deepEqual(store.files.map((f) => f.NoteId), [mine.id]);
});

test('before sticky-notes-migration.sql: says which file to run', async () => {
    ready = false;
    let res = await notes(PEOPLE.staff);
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'NOTES_MISSING');
    res = await photos(PEOPLE.staff, { key: 'np_aaaaaaaaaaaaaaaaaaaa' });
    assert.equal(res.status, 503);
});
