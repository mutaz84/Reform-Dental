'use strict';

// The Library: folders, meetings, notes, uploads to Azure storage, file links, search, trash and
// who can see what. Run from the api folder:  node --test tests/library.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_TOKEN_SECRET = process.env.AUTH_TOKEN_SECRET || 'library-test-secret';
const KEY = Buffer.from('qa-test-storage-key-'.repeat(4)).toString('base64');
const CONN = `DefaultEndpointsProtocol=https;AccountName=qatestlib;AccountKey=${KEY};EndpointSuffix=core.windows.net`;
process.env.LIBRARY_STORAGE_CONNECTION_STRING = CONN;

const sql = require('mssql');
const db = require('../shared/database');
const auth = require('../shared/auth');
const office = require('../shared/office');
const access = require('../shared/access');
const blob = require('../shared/blob');

const HOUSE = 1;
const PEOPLE = {
    admin: { Id: 1, Username: 'admin', SubscriptionId: HOUSE, Role: 'admin', FirstName: 'QA-TEST', LastName: 'Admin' },
    owner: { Id: 13, Username: 'owner@qa-test.example', SubscriptionId: 3, Role: 'owner', FirstName: 'QA-TEST', LastName: 'Owner' },
    staff: { Id: 14, Username: 'staff@qa-test.example', SubscriptionId: 3, Role: 'user', FirstName: 'QA-TEST', LastName: 'Staff' },
    hygienist: { Id: 15, Username: 'hyg@qa-test.example', SubscriptionId: 3, Role: 'user', FirstName: 'QA-TEST', LastName: 'Hygienist' },
    manager: { Id: 16, Username: 'mgr@qa-test.example', SubscriptionId: 3, Role: 'manager', FirstName: 'QA-TEST', LastName: 'Manager' },
    otherOwner: { Id: 20, Username: 'other@qa-test.example', SubscriptionId: 4, Role: 'owner', FirstName: 'QA-TEST', LastName: 'Other' }
};
const SUBSCRIPTIONS = {
    1: { Id: 1, OwnerUserId: 1, Status: 'active', TrialEndsAt: null },
    3: { Id: 3, OwnerUserId: 13, Status: 'active', TrialEndsAt: null },
    4: { Id: 4, OwnerUserId: 20, Status: 'active', TrialEndsAt: null }
};

let store;           // { folders, meetings, items, events, eventPeople }
let ready;
let calReady;        // the link column from part 2 of library-migration.sql
let hideNotesOnce;   // pretend someone else's notes arrive between the look-up and the insert
// Calendar offices (clinics) each person belongs to.
const USER_CLINICS = { 13: [7], 14: [7], 15: [7], 16: [7], 20: [9] };
let nextId;
let userPermissions;
let blobs;           // blob name -> size
let blobCalls;

function reset() {
    nextId = 1;
    ready = true;
    calReady = true;
    hideNotesOnce = false;
    store = { folders: [], meetings: [], items: [], events: [], eventPeople: [] };
    userPermissions = {};
    blobs = new Map();
    blobCalls = [];
    process.env.LIBRARY_STORAGE_CONNECTION_STRING = CONN;
    office._resetCache();
    access.clearAccessCache();
}
// Storage stand-in: HEAD tells whether the blob is there, DELETE removes it.
blob._request = async (method, url) => {
    const u = new URL(url);
    const name = decodeURIComponent(u.pathname.replace(/^\/library\//, ''));
    blobCalls.push([method, name, u.searchParams.get('sp')]);
    if (method === 'HEAD') return blobs.has(name) ? { status: 200, headers: { 'content-length': String(blobs.get(name)), 'content-type': 'application/octet-stream' } } : { status: 404, headers: {} };
    if (method === 'DELETE') { const had = blobs.delete(name); return { status: had ? 202 : 404, headers: {} }; }
    return { status: 400, headers: {} };
};

const rs = (recordset = [], rowsAffected = [recordset.length]) => ({ recordset, rowsAffected });
const person = (id) => Object.values(PEOPLE).find((p) => p.Id === id);
const nameOf = (id) => { const p = person(id); return p ? `${p.FirstName} ${p.LastName}` : null; };
const now = () => new Date();
function inScope(q, inputs) {
    if (!q.includes('@_officeSub')) return () => true;
    const house = /SubscriptionId IS NULL OR/.test(q);
    return (r) => (house ? (r.SubscriptionId == null || r.SubscriptionId === inputs._officeSub) : r.SubscriptionId === inputs._officeSub);
}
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
        else if (/^'\w+'$/.test(expr)) v = expr.slice(1, -1);
        else if (/^\d+$/.test(expr)) v = Number(expr);
        else throw new Error('Unknown SET expression: ' + a);
        r[col] = v;
    });
}
const tableOf = (name) => ({ LibraryFolders: 'folders', Meetings: 'meetings', LibraryItems: 'items' }[name]);
// The item list queries: which rows the WHERE clause lets through.
function itemFilter(q, inputs) {
    const sc = inScope(q, inputs);
    const like = inputs.like ? new RegExp(String(inputs.like).replace(/^%|%$/g, '').replace(/\[(.)\]/g, '$1').replace(/[.*+?^${}()|\\]/g, '\\$&'), 'i') : null;
    return (r) => {
        if (!sc(r)) return false;
        if (q.includes('i.Id = @id') && r.Id !== inputs.id) return false;
        if (q.includes('i.IsDeleted = 0') && r.IsDeleted) return false;
        if (q.includes('i.IsDeleted = 1') && !r.IsDeleted) return false;
        if (q.includes("i.Status = 'ready'") && r.Status !== 'ready') return false;
        if (q.includes('i.FolderId IS NULL AND i.MeetingId IS NULL') && (r.FolderId || r.MeetingId)) return false;
        if (q.includes('i.FolderId = @fid') && r.FolderId !== inputs.fid) return false;
        if (q.includes('i.MeetingId = @mid') && r.MeetingId !== inputs.mid) return false;
        if (like && !(like.test(r.Title || '') || like.test(r.FileName || '') || like.test(r.Body || ''))) return false;
        return true;
    };
}
function withMeeting(r, s) {
    const m = r.MeetingId ? s.meetings.find((x) => x.Id === r.MeetingId) : null;
    return { ...r, MeetingTitle: m ? m.Title : null, MeetingRestricted: m ? m.Restricted : null, MeetingDeleted: m ? m.IsDeleted : null, CreatedByName: nameOf(r.CreatedBy) };
}

// Calendar events someone can see: their offices, and private ('mine') events only for whoever made them.
function eventVisible(e, uid) {
    const p = person(uid);
    if (p && p.Username === 'admin') return true;
    if (!(USER_CLINICS[uid] || []).includes(e.ClinicId)) return false;
    const scope = e.DashboardScope || (e.OrganizerUserId == null ? 'office' : 'mine');
    return scope === 'office' || e.OrganizerUserId === uid;
}
const isMeetingType = (e) => /meeting/i.test(e.EventType || '') || ['training', 'huddle'].includes(String(e.EventType || '').toLowerCase());
// The one-notes-per-event index (UX_Meetings_Event).
function checkEventIndex(s, m) {
    if (m.EventId == null || m.IsDeleted) return;
    if (s.meetings.some((x) => x !== m && x.EventId === m.EventId && !x.IsDeleted && (x.SubscriptionId ?? null) === (m.SubscriptionId ?? null))) {
        const err = new Error('Cannot insert duplicate key row in object dbo.Meetings with unique index UX_Meetings_Event.');
        err.number = 2601;
        throw err;
    }
}

function runQuery(s, text, inputs) {
    const q = String(text).replace(/\s+/g, ' ').trim();

    // --- the calendar ---
    if (q.includes("COL_LENGTH('dbo.Meetings', 'EventId') AS Link")) {
        return rs([{ Link: calReady ? 4 : null, Ev: 1, Clinic: 4, Scope: 40, Organizer: 4, Loc: 510, EvType: 100, Link2: 1000, Att: 1 }]);
    }
    if (/^SELECT e\.Id, e\.Title, e\.StartDateTime, e\.EndDateTime, e\.Location, e\.EventType, e\.MeetingLink, CASE WHEN .* END AS Visible FROM dbo\.Events e WHERE e\.Id = @eid$/.test(q)) {
        return rs(s.events.filter((e) => e.Id === inputs.eid).map((e) => ({ ...e, Visible: eventVisible(e, inputs._tenantUserId) ? 1 : 0 })));
    }
    if (/^SELECT TOP 80 e\.Id, e\.Title, e\.StartDateTime/.test(q)) {
        assert.ok(q.includes("LIKE '%meeting%'"), 'only meeting-like events');
        const sc = inScope(q, inputs);
        return rs(s.events.filter((e) => e.StartDateTime >= inputs.lo && e.StartDateTime < inputs.hi && isMeetingType(e) && eventVisible(e, inputs._tenantUserId)
            && !s.meetings.some((m) => m.EventId === e.Id && !m.IsDeleted && sc(m))).sort((x, y) => x.StartDateTime - y.StartDateTime).map((e) => ({ ...e })));
    }
    if (/^SELECT TOP 100 ea\.UserId, .* FROM EventAttendees ea LEFT JOIN Users u ON u\.Id = ea\.UserId WHERE ea\.EventId = @eid ORDER BY ea\.Id$/.test(q)) {
        return rs(s.eventPeople.filter((p) => p.EventId === inputs.eid).map((p) => ({ UserId: p.UserId, Name: p.DisplayName || nameOf(p.UserId) })));
    }
    if (/^SELECT TOP 1 m\.Id(, m\.Restricted)? FROM dbo\.Meetings m WHERE m\.EventId = @eid (AND m\.Id <> @id )?AND m\.IsDeleted = 0 AND/.test(q)) {
        if (hideNotesOnce) { hideNotesOnce = false; return rs([]); }
        return rs(s.meetings.filter((m) => m.EventId === inputs.eid && !m.IsDeleted && (!q.includes('m.Id <> @id') || m.Id !== inputs.id) && inScope(q, inputs)(m))
            .sort((x, y) => x.Id - y.Id).slice(0, 1).map((m) => ({ Id: m.Id, Restricted: m.Restricted })));
    }
    if (/^UPDATE t SET EventId = NULL FROM dbo\.Meetings t WHERE t\.Id = @id AND t\.EventId IS NOT NULL AND EXISTS/.test(q)) {
        const t = s.meetings.find((m) => m.Id === inputs.id);
        if (t && t.EventId != null && s.meetings.some((m) => m.EventId === t.EventId && m.Id !== t.Id && !m.IsDeleted && (m.SubscriptionId ?? null) === (t.SubscriptionId ?? null))) { t.EventId = null; return rs([], [1]); }
        return rs([], [0]);
    }

    // --- shared plumbing (sign-in, office, permissions) ---
    if (q.includes("OBJECT_ID('dbo.LibraryItems', 'U')")) return rs([{ Ready: ready ? 1 : 0 }]);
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

    // --- folders ---
    if (/^SELECT f\.Id, f\.ParentId, f\.Name, f\.Restricted, f\.Locked, f\.CreatedBy, f\.IsDeleted, f\.DeletedAt FROM dbo\.LibraryFolders f WHERE/.test(q)) {
        const all = q.includes('WHERE 1 = 1');
        return rs(s.folders.filter((f) => (all || !f.IsDeleted) && inScope(q, inputs)(f)).map((f) => ({ ...f })));
    }
    if (/^INSERT INTO dbo\.LibraryFolders/.test(q)) {
        const f = { Id: nextId++, SubscriptionId: inputs.sub, ParentId: inputs.pid, Name: inputs.name, Restricted: !!inputs.r, Locked: !!inputs.l, CreatedBy: inputs.me, IsDeleted: false, DeletedAt: null, DeletedBy: null };
        s.folders.push(f);
        return rs([{ Id: f.Id }], [1]);
    }

    // --- meetings ---
    if (/^SELECT TOP 500 m\.Id, m\.Title/.test(q)) {
        const joined = q.includes('LEFT JOIN dbo.Events ev ON ev.Id = m.EventId');
        return rs(s.meetings.filter((m) => !m.IsDeleted && inScope(q, inputs)(m)).map((m) => {
            const items = s.items.filter((i) => i.MeetingId === m.Id && !i.IsDeleted && i.Status === 'ready');
            const ev = joined && m.EventId ? s.events.find((e) => e.Id === m.EventId) : null;
            const row = { ...m, Items: items.length, Recordings: items.filter((i) => i.Kind === 'recording' || /^(audio|video)\//.test(i.ContentType || '')).length };
            if (!q.includes('m.EventId')) delete row.EventId;
            if (joined) Object.assign(row, { EvId: ev ? ev.Id : null, EvStart: ev ? ev.StartDateTime : null, EvLoc: ev ? ev.Location : null });
            return row;
        }).sort((x, y) => (y.StartsAt || 0) - (x.StartsAt || 0)));
    }
    if (/^SELECT m\.Id, m\.Title, m\.StartsAt, m\.Location, m\.Attendees/.test(q) && q.includes('WHERE m.Id = @id AND')) {
        return rs(s.meetings.filter((m) => m.Id === inputs.id && inScope(q, inputs)(m)).map((m) => {
            const row = { ...m, CreatedByName: nameOf(m.CreatedBy), ModifiedByName: nameOf(m.ModifiedBy) };
            if (!q.includes('m.EventId')) delete row.EventId;
            return row;
        }));
    }
    if (/^SELECT TOP 50 m\.Id, m\.Title, m\.StartsAt, m\.Restricted FROM dbo\.Meetings m WHERE m\.IsDeleted = 0 AND \(m\.Title LIKE @like/.test(q)) {
        const re = new RegExp(String(inputs.like).replace(/^%|%$/g, ''), 'i');
        return rs(s.meetings.filter((m) => !m.IsDeleted && inScope(q, inputs)(m) && [m.Title, m.Agenda, m.Notes, m.Decisions, m.ActionItems, m.Location].some((v) => v && re.test(v))));
    }
    if (/^SELECT TOP 200 m\.Id, m\.Title, m\.StartsAt, m\.Restricted, m\.CreatedBy, m\.DeletedBy, m\.DeletedAt FROM dbo\.Meetings m WHERE m\.IsDeleted = 1/.test(q)) {
        return rs(s.meetings.filter((m) => m.IsDeleted && inScope(q, inputs)(m)));
    }
    if (/^SELECT m\.Id FROM dbo\.Meetings m WHERE m\.IsDeleted = 1 AND/.test(q)) return rs(s.meetings.filter((m) => m.IsDeleted && inScope(q, inputs)(m)).map((m) => ({ Id: m.Id })));
    let mm = q.match(/^INSERT INTO dbo\.Meetings \(SubscriptionId, (.+), CreatedBy, ModifiedBy\) OUTPUT INSERTED\.Id VALUES \(@sub, (.+), @me, @me\)$/);
    if (mm) {
        const cols = mm[1].split(', ');
        const vals = mm[2].split(', ');
        const m = { Id: nextId++, SubscriptionId: inputs.sub, Restricted: false, CreatedBy: inputs.me, ModifiedBy: inputs.me, CreatedDate: now(), ModifiedDate: now(), IsDeleted: false };
        cols.forEach((c, i) => { m[c] = inputs[vals[i].slice(1)]; });
        m.Restricted = !!m.Restricted;
        checkEventIndex(s, m);
        s.meetings.push(m);
        return rs([{ Id: m.Id }], [1]);
    }

    // --- items ---
    if (/^SELECT i\.FolderId, COUNT\(\*\) AS N FROM dbo\.LibraryItems i/.test(q)) {
        const counts = {};
        s.items.filter((i) => !i.IsDeleted && i.Status === 'ready' && i.FolderId && inScope(q, inputs)(i)).forEach((i) => { counts[i.FolderId] = (counts[i.FolderId] || 0) + 1; });
        return rs(Object.keys(counts).map((k) => ({ FolderId: Number(k), N: counts[k] })));
    }
    if (/^SELECT i\.Id, i\.FolderId, i\.MeetingId, i\.Kind/.test(q)) {
        let rows = s.items.filter(itemFilter(q, inputs)).map((r) => withMeeting(r, s));
        if (q.includes('ORDER BY i.CreatedDate DESC')) rows.sort((x, y) => y.Id - x.Id);
        return rs(rows);
    }
    if (/^SELECT i\.Id, i\.BlobName FROM dbo\.LibraryItems i WHERE i\.IsDeleted = 1 AND/.test(q)) return rs(s.items.filter((i) => i.IsDeleted && inScope(q, inputs)(i)).map((i) => ({ Id: i.Id, BlobName: i.BlobName })));
    if (/^SELECT i\.Id FROM dbo\.LibraryItems i WHERE \(/.test(q)) {
        const fids = Object.keys(inputs).filter((k) => /^pf\d+$/.test(k)).map((k) => inputs[k]);
        const mids = Object.keys(inputs).filter((k) => /^pm\d+$/.test(k)).map((k) => inputs[k]);
        return rs(s.items.filter((i) => inScope(q, inputs)(i) && (fids.includes(i.FolderId) || mids.includes(i.MeetingId))).map((i) => ({ Id: i.Id })));
    }
    if (/^SELECT BlobName FROM dbo\.LibraryItems WHERE Id IN \(/.test(q)) {
        const ids = Object.keys(inputs).filter((k) => /^d\d+$/.test(k)).map((k) => inputs[k]);
        return rs(s.items.filter((i) => ids.includes(i.Id)).map((i) => ({ BlobName: i.BlobName })));
    }
    if (/^DELETE FROM dbo\.LibraryItems WHERE Id IN \(/.test(q)) {
        const ids = Object.keys(inputs).filter((k) => /^d\d+$/.test(k)).map((k) => inputs[k]);
        const before = s.items.length;
        s.items = s.items.filter((i) => !ids.includes(i.Id));
        return rs([], [before - s.items.length]);
    }
    if (/^DELETE FROM dbo\.LibraryItems WHERE Id = @id AND Status = 'uploading'$/.test(q)) {
        const before = s.items.length;
        s.items = s.items.filter((i) => !(i.Id === inputs.id && i.Status === 'uploading'));
        return rs([], [before - s.items.length]);
    }
    if (/^INSERT INTO dbo\.LibraryItems/.test(q)) {
        const note = q.includes("'note'");
        const i = {
            Id: nextId++, SubscriptionId: inputs.sub, FolderId: inputs.fid, MeetingId: inputs.mid, Kind: note ? 'note' : inputs.kind, Title: inputs.title,
            Body: note ? inputs.body : null, FileName: inputs.fn || null, ContentType: inputs.ct || null, SizeBytes: inputs.size == null ? null : inputs.size,
            BlobName: inputs.blob || null, Status: note ? 'ready' : 'uploading', DurationSec: inputs.dur == null ? null : inputs.dur,
            CreatedBy: inputs.me, CreatedDate: now(), ModifiedDate: now(), IsDeleted: false, DeletedAt: null, DeletedBy: null
        };
        s.items.push(i);
        return rs([{ Id: i.Id }], [1]);
    }

    // --- trash lookups, updates and deletes on any of the three tables ---
    mm = q.match(/^SELECT TOP 1 t\.Id, t\.CreatedBy, t\.DeletedBy, .* FROM dbo\.(\w+) t WHERE t\.Id = @id AND t\.IsDeleted = 1 AND/);
    if (mm) {
        const t = tableOf(mm[1]);
        return rs(s[t].filter((r) => r.Id === inputs.id && r.IsDeleted && inScope(q, inputs)(r)).map((r) => ({ ...r, R: t === 'items' ? false : r.Restricted })));
    }
    mm = q.match(/^UPDATE dbo\.(LibraryFolders|Meetings|LibraryItems) SET (.+) WHERE Id = @id$/);
    if (mm) {
        const r = s[tableOf(mm[1])].find((x) => x.Id === inputs.id);
        if (!r) return rs([], [0]);
        const before = { ...r };
        applySets(r, splitSets(mm[2]), inputs);
        if (mm[1] === 'Meetings') { try { checkEventIndex(s, r); } catch (e) { Object.assign(r, before); throw e; } }
        return rs([], [1]);
    }
    mm = q.match(/^DELETE FROM dbo\.(LibraryFolders|Meetings) WHERE Id = @id$/);
    if (mm) {
        const t = tableOf(mm[1]);
        if (t === 'folders' && s.folders.some((f) => f.ParentId === inputs.id)) throw new Error('FK: folder still has folders inside');
        if (t === 'folders' && s.items.some((i) => i.FolderId === inputs.id)) throw new Error('FK: folder still has items');
        if (t === 'meetings' && s.items.some((i) => i.MeetingId === inputs.id)) throw new Error('FK: meeting still has items');
        const before = s[t].length;
        s[t] = s[t].filter((r) => r.Id !== inputs.id);
        return rs([], [before - s[t].length]);
    }
    throw new Error(`Unexpected query in test: ${q.slice(0, 240)}`);
}

class FakeRequest {
    constructor() { this.inputs = {}; }
    input(name, type, value) { this.inputs[name] = arguments.length === 2 ? type : value; return this; }
    async query(text) { return runQuery(store, text, this.inputs); }
}
const fakePool = { connected: true, request: () => new FakeRequest() };
db.getPool = async () => fakePool;
db.resetPool = async () => {};

const handler = require('../library');
const quietLog = Object.assign(() => {}, { warn() {}, error(...a) { if (process.env.LIB_DEBUG) console.error(...a); }, info() {} });

async function call(who, section, { method = 'GET', id, query = {}, body } = {}) {
    const bindingData = { section };
    if (id != null) bindingData.id = String(id);
    const context = { res: null, log: quietLog, bindingData };
    const headers = {};
    if (who) headers.authorization = `Bearer ${auth.issueToken({ Id: who.Id, Username: who.Username, Role: who.Role }).token}`;
    await handler(context, { method, params: bindingData, query, body, headers });
    return context.res;
}
const ok = async (p, code = 200) => { const r = await p; assert.equal(r.status, code, JSON.stringify(r.body)); return r.body; };
const lockdown = (id, entries) => { userPermissions[id] = [{ CategoryKey: 'meta', PermissionKey: 'v2', AccessLevel: 'full' }].concat(entries); access.clearAccessCache(); };

test.beforeEach(reset);

test('before library-migration.sql, and without Library access', async () => {
    ready = false;
    let r = await call(PEOPLE.owner, 'overview');
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'LIBRARY_MISSING');
    ready = true;
    lockdown(14, [{ CategoryKey: 'library', PermissionKey: 'view', AccessLevel: 'hidden' }]);
    r = await call(PEOPLE.staff, 'overview');
    assert.equal(r.status, 403);
    r = await call(null, 'overview');
    assert.equal(r.status, 401);
    r = await call(PEOPLE.owner, 'nope');
    assert.equal(r.status, 404);
});

test('folders: nested, restricted and locked', async () => {
    const policies = await ok(call(PEOPLE.owner, 'folders', { method: 'POST', body: { name: 'QA-TEST Policies' } }), 201);
    const hr = await ok(call(PEOPLE.owner, 'folders', { method: 'POST', body: { name: 'QA-TEST HR', restricted: true } }), 201);
    const inside = await ok(call(PEOPLE.owner, 'folders', { method: 'POST', body: { name: 'QA-TEST Reviews', parentId: hr.id } }), 201);
    const locked = await ok(call(PEOPLE.manager, 'folders', { method: 'POST', body: { name: 'QA-TEST Official', locked: true } }), 201);
    let r = await call(PEOPLE.staff, 'folders', { method: 'POST', body: { name: 'x', locked: true } });
    assert.equal(r.status, 403, 'staff can\'t lock folders');
    r = await call(PEOPLE.staff, 'folders', { method: 'POST', body: { name: 'x', restricted: true } });
    assert.equal(r.status, 403, 'staff can\'t make restricted folders they couldn\'t see');

    let o = await ok(call(PEOPLE.owner, 'overview'));
    assert.deepEqual(o.folders.map((f) => f.name).sort(), ['QA-TEST HR', 'QA-TEST Official', 'QA-TEST Policies', 'QA-TEST Reviews']);
    assert.equal(o.access.manage, true);
    o = await ok(call(PEOPLE.staff, 'overview'));
    assert.deepEqual(o.folders.map((f) => f.name).sort(), ['QA-TEST Official', 'QA-TEST Policies'], 'restricted folders and what\'s inside are hidden');
    assert.deepEqual(o.access, { view: 'full', record: true, restricted: false, manage: false, me: 14 });
    assert.equal(o.folders.find((f) => f.id === locked.id).canAdd, false);
    assert.equal(o.folders.find((f) => f.id === policies.id).canAdd, true);
    r = await call(PEOPLE.staff, 'items', { method: 'POST', body: { title: 'QA-TEST', body: 'x', folderId: locked.id } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'FOLDER_LOCKED');
    r = await call(PEOPLE.staff, 'folders', { method: 'POST', body: { name: 'QA-TEST sub', parentId: locked.id } });
    assert.equal(r.status, 403);
    r = await call(PEOPLE.staff, 'folder', { id: inside.id });
    assert.equal(r.status, 404, 'a folder inside a restricted folder is hidden too');
    await ok(call(PEOPLE.manager, 'items', { method: 'POST', body: { title: 'QA-TEST manual', body: 'x', folderId: locked.id } }), 201);

    // renaming and moving
    r = await call(PEOPLE.staff, 'folders', { method: 'PUT', id: policies.id, body: { name: 'mine now' } });
    assert.equal(r.status, 403, 'only the maker or a manager renames');
    r = await call(PEOPLE.owner, 'folders', { method: 'PUT', id: hr.id, body: { parentId: inside.id } });
    assert.equal(r.status, 400, 'not into a folder inside itself');
    const renamed = await ok(call(PEOPLE.owner, 'folders', { method: 'PUT', id: policies.id, body: { name: 'QA-TEST Office policies', locked: true } }));
    assert.deepEqual([renamed.name, renamed.locked], ['QA-TEST Office policies', true]);
    r = await call(PEOPLE.otherOwner, 'folder', { id: policies.id });
    assert.equal(r.status, 404, 'another office never sees it');
    o = await ok(call(PEOPLE.otherOwner, 'overview'));
    assert.deepEqual(o.folders, []);
});

test('meetings: everyone can add notes, only the maker or a manager deletes, restricted ones stay hidden', async () => {
    const m = await ok(call(PEOPLE.staff, 'meetings', { method: 'POST', body: {
        title: 'QA-TEST Staff meeting', startsAt: '2026-12-03T08:00', location: 'Break room',
        attendees: [{ id: 13, name: 'QA-TEST Owner' }, { name: 'QA-TEST Lab rep' }, {}],
        agenda: 'Sterilization schedule', actionItems: [{ text: 'Order autoclave pouches', who: 'Dana', due: '2026-12-10' }, { text: ' ' }]
    } }), 201);
    assert.equal(m.startsAt, '2026-12-03T08:00', 'the time comes back as entered');
    assert.equal(m.attendees.length, 2);
    assert.equal(m.actionItems.length, 1);
    assert.match(m.actionItems[0].id, /^a[0-9a-f]{8}$/);
    const edited = await ok(call(PEOPLE.hygienist, 'meetings', { method: 'PUT', id: m.id, body: { notes: 'QA-TEST Decided to run cycles at 7am', decisions: 'Autoclave at 7am' } }));
    assert.equal(edited.notes, 'QA-TEST Decided to run cycles at 7am', 'anyone can take notes');
    assert.equal(edited.modifiedByName, 'QA-TEST Hygienist');
    let r = await call(PEOPLE.hygienist, 'meetings', { method: 'DELETE', id: m.id });
    assert.equal(r.status, 403);
    r = await call(PEOPLE.staff, 'meetings', { method: 'PUT', id: m.id, body: { restricted: true } });
    assert.equal(r.status, 403, 'only people who can see restricted meetings can restrict one');
    r = await call(PEOPLE.staff, 'meetings', { method: 'POST', body: { title: 'QA-TEST', startsAt: 'next friday' } });
    assert.equal(r.status, 400);
    r = await call(PEOPLE.staff, 'meetings', { method: 'POST', body: { title: '  ' } });
    assert.equal(r.status, 400);

    const secret = await ok(call(PEOPLE.owner, 'meetings', { method: 'POST', body: { title: 'QA-TEST Pay review', restricted: true } }), 201);
    await ok(call(PEOPLE.owner, 'items', { method: 'POST', body: { title: 'QA-TEST raises', body: 'confidential', meetingId: secret.id } }), 201);
    let o = await ok(call(PEOPLE.staff, 'overview'));
    assert.deepEqual(o.meetings.map((x) => x.title), ['QA-TEST Staff meeting']);
    assert.deepEqual(o.recent.map((x) => x.title), [], 'the restricted meeting\'s note isn\'t in recent');
    r = await call(PEOPLE.staff, 'meetings', { id: secret.id });
    assert.equal(r.status, 404);
    r = await call(PEOPLE.staff, 'search', { query: { q: 'confidential' } });
    assert.deepEqual(r.body.items, []);
    o = await ok(call(PEOPLE.manager, 'overview'));
    assert.equal(o.meetings.length, 2, 'managers see restricted meetings');
    await ok(call(PEOPLE.manager, 'meetings', { method: 'DELETE', id: m.id }));
});

test('notes: the writer or a manager can change them', async () => {
    const n = await ok(call(PEOPLE.staff, 'items', { method: 'POST', body: { body: 'QA-TEST Lab pickup is Tuesdays\nCall before noon' } }), 201);
    assert.equal(n.title, 'QA-TEST Lab pickup is Tuesdays', 'a title from the first line');
    assert.equal(n.kind, 'note');
    let r = await call(PEOPLE.hygienist, 'items', { method: 'PUT', id: n.id, body: { body: 'x' } });
    assert.equal(r.status, 403);
    await ok(call(PEOPLE.manager, 'items', { method: 'PUT', id: n.id, body: { title: 'QA-TEST Lab pickup' } }));
    const changed = await ok(call(PEOPLE.staff, 'items', { method: 'PUT', id: n.id, body: { body: 'QA-TEST Tuesdays and Fridays' } }));
    assert.equal(changed.body, 'QA-TEST Tuesdays and Fridays');
    r = await call(PEOPLE.staff, 'items', { method: 'POST', body: { title: '', body: '  ' } });
    assert.equal(r.status, 400);
    const f = await ok(call(PEOPLE.owner, 'folders', { method: 'POST', body: { name: 'QA-TEST HR', restricted: true } }), 201);
    r = await call(PEOPLE.staff, 'items', { method: 'PUT', id: n.id, body: { folderId: f.id } });
    assert.equal(r.status, 404, 'can\'t move into a folder you can\'t see');
});

test('uploads: a write link, hidden until finished, then a read link', async () => {
    const f = await ok(call(PEOPLE.staff, 'folders', { method: 'POST', body: { name: 'QA-TEST Training' } }), 201);
    const start = await ok(call(PEOPLE.staff, 'upload', { method: 'POST', body: { fileName: 'C:\\fakepath\\Infection control 2026.pdf', contentType: 'application/pdf', size: 123456, folderId: f.id } }), 201);
    assert.equal(start.item.status, 'uploading');
    assert.equal(start.item.fileName, 'Infection control 2026.pdf');
    const url = new URL(start.upload.url);
    assert.equal(url.hostname, 'qatestlib.blob.core.windows.net');
    assert.equal(url.searchParams.get('sp'), 'cw');
    assert.equal(url.searchParams.get('spr'), 'https');
    assert.match(url.pathname, /^\/library\/office-3\/\d{4}\/\d{2}\/[0-9a-f]{24}-Infection-control-2026\.pdf$/);
    assert.equal(start.upload.blockSize, 8 * 1024 * 1024);
    const blobName = store.items[0].BlobName;

    let r = await call(PEOPLE.hygienist, 'folder', { id: f.id });
    assert.deepEqual(r.body.items, [], 'others don\'t see it until it\'s finished');
    r = await call(PEOPLE.staff, 'folder', { id: f.id });
    assert.equal(r.body.items.length, 1, 'the uploader sees it');
    r = await call(PEOPLE.staff, 'upload', { method: 'POST', id: start.item.id });
    assert.equal(r.status, 409, 'not in storage yet');
    blobs.set(blobName, 120000);
    r = await call(PEOPLE.hygienist, 'upload', { method: 'POST', id: start.item.id });
    assert.equal(r.status, 404, 'only the uploader finishes it');
    const done = await ok(call(PEOPLE.staff, 'upload', { method: 'POST', id: start.item.id }));
    assert.deepEqual([done.status, done.size], ['ready', 120000], 'the real size from storage');

    const link = await ok(call(PEOPLE.hygienist, 'file', { id: done.id }));
    const lu = new URL(link.url);
    assert.equal(lu.searchParams.get('sp'), 'r');
    assert.equal(lu.searchParams.get('rsct'), 'application/pdf');
    assert.match(lu.searchParams.get('rscd'), /^inline; filename="Infection control 2026\.pdf"/);
    assert.equal(link.inline, true);
    const dl = await ok(call(PEOPLE.hygienist, 'file', { id: done.id, query: { download: '1' } }));
    assert.match(new URL(dl.url).searchParams.get('rscd'), /^attachment;/);
    r = await call(PEOPLE.otherOwner, 'file', { id: done.id });
    assert.equal(r.status, 404);

    // Word, web pages and unknown types download instead of opening on the storage site.
    for (const [name, type] of [['Minutes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'], ['evil.html', 'text/html'], ['image.svg', 'image/svg+xml']]) {
        const s2 = await ok(call(PEOPLE.staff, 'upload', { method: 'POST', body: { fileName: name, contentType: type, size: 10 } }), 201);
        blobs.set(store.items.find((i) => i.Id === s2.item.id).BlobName, 10);
        await ok(call(PEOPLE.staff, 'upload', { method: 'POST', id: s2.item.id }));
        const l = await ok(call(PEOPLE.staff, 'file', { id: s2.item.id }));
        assert.equal(l.inline, false, name);
        assert.match(new URL(l.url).searchParams.get('rscd'), /^attachment;/, name);
        assert.equal(new URL(l.url).searchParams.get('rsct'), null, name);
    }
});

test('uploads: limits, recordings, giving up, and storage not set up', async () => {
    let r = await call(PEOPLE.staff, 'upload', { method: 'POST', body: { fileName: 'big.mp4', size: 3 * 1024 * 1024 * 1024 } });
    assert.equal(r.status, 413);
    r = await call(PEOPLE.staff, 'upload', { method: 'POST', body: { fileName: 'empty.txt', size: 0 } });
    assert.equal(r.status, 400);
    const m = await ok(call(PEOPLE.staff, 'meetings', { method: 'POST', body: { title: 'QA-TEST Huddle' } }), 201);
    const rec = await ok(call(PEOPLE.staff, 'upload', { method: 'POST', body: { kind: 'recording', fileName: 'Huddle recording.webm', contentType: 'audio/webm;codecs=opus', size: 5000, meetingId: m.id, durationSec: 312.4 } }), 201);
    assert.equal(rec.item.kind, 'recording');
    assert.equal(rec.item.durationSec, 312);
    assert.equal(rec.item.meetingId, m.id);
    assert.equal(rec.item.contentType, 'audio/webm;codecs=opus');
    blobs.set(store.items.find((i) => i.Id === rec.item.id).BlobName, 5000);
    await ok(call(PEOPLE.staff, 'upload', { method: 'POST', id: rec.item.id }));
    const l = await ok(call(PEOPLE.hygienist, 'file', { id: rec.item.id }));
    assert.equal(l.inline, true, 'recordings play in the app');
    assert.equal(new URL(l.url).searchParams.get('rsct'), 'audio/webm');
    const meeting = await ok(call(PEOPLE.hygienist, 'meetings', { id: m.id }));
    assert.deepEqual(meeting.items.map((i) => i.kind), ['recording']);
    const o = await ok(call(PEOPLE.hygienist, 'overview'));
    assert.equal(o.meetings[0].recordings, 1);

    lockdown(15, [{ CategoryKey: 'library', PermissionKey: 'view', AccessLevel: 'full' }, { CategoryKey: 'library', PermissionKey: 'record', AccessLevel: 'hidden' }]);
    r = await call(PEOPLE.hygienist, 'upload', { method: 'POST', body: { kind: 'recording', fileName: 'r.webm', size: 10, meetingId: m.id } });
    assert.equal(r.status, 403, 'recording in the app needs its own permission');

    const gone = await ok(call(PEOPLE.staff, 'upload', { method: 'POST', body: { fileName: 'x.pdf', size: 10 } }), 201);
    const gname = store.items.find((i) => i.Id === gone.item.id).BlobName;
    blobs.set(gname, 3);
    await ok(call(PEOPLE.staff, 'upload', { method: 'DELETE', id: gone.item.id }));
    assert.ok(!store.items.some((i) => i.Id === gone.item.id));
    assert.ok(!blobs.has(gname), 'the half-uploaded file is removed from storage');

    delete process.env.LIBRARY_STORAGE_CONNECTION_STRING;
    r = await call(PEOPLE.staff, 'upload', { method: 'POST', body: { fileName: 'x.pdf', size: 10 } });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'STORAGE_MISSING');
    const ov = await ok(call(PEOPLE.staff, 'overview'));
    assert.equal(ov.storage.configured, false);
});

test('read-only Library access can look and open but not add', async () => {
    const n = await ok(call(PEOPLE.owner, 'items', { method: 'POST', body: { title: 'QA-TEST Handbook', body: 'Welcome' } }), 201);
    lockdown(14, [{ CategoryKey: 'library', PermissionKey: 'view', AccessLevel: 'readonly' }]);
    const o = await ok(call(PEOPLE.staff, 'overview'));
    assert.equal(o.access.view, 'readonly');
    assert.equal(o.access.record, false);
    assert.equal(o.recent[0].canEdit, false);
    await ok(call(PEOPLE.staff, 'items', { id: n.id }));
    for (const [section, opts] of [['items', { method: 'POST', body: { body: 'x' } }], ['folders', { method: 'POST', body: { name: 'x' } }], ['meetings', { method: 'POST', body: { title: 'x' } }], ['upload', { method: 'POST', body: { fileName: 'x', size: 1 } }]]) {
        const r = await call(PEOPLE.staff, section, opts);
        assert.equal(r.status, 403, section);
    }
});

test('search finds names, note text and meeting notes you can see', async () => {
    await ok(call(PEOPLE.staff, 'items', { method: 'POST', body: { title: 'QA-TEST Supplier list', body: 'Henry Schein rep: call Tuesdays' } }), 201);
    const m = await ok(call(PEOPLE.staff, 'meetings', { method: 'POST', body: { title: 'QA-TEST Monthly', notes: 'We agreed Henry Schein delivers on Fridays' } }), 201);
    await ok(call(PEOPLE.staff, 'folders', { method: 'POST', body: { name: 'QA-TEST Henry Schein invoices' } }), 201);
    const r = await ok(call(PEOPLE.hygienist, 'search', { query: { q: 'henry schein' } }));
    assert.deepEqual(r.items.map((i) => i.title), ['QA-TEST Supplier list']);
    assert.deepEqual(r.meetings.map((x) => x.id), [m.id]);
    assert.deepEqual(r.folders.map((x) => x.name), ['QA-TEST Henry Schein invoices']);
    const short = await ok(call(PEOPLE.hygienist, 'search', { query: { q: 'h' } }));
    assert.deepEqual(short, { folders: [], meetings: [], items: [] });
    const odd = await ok(call(PEOPLE.hygienist, 'search', { query: { q: '100%_[x]' } }));
    assert.deepEqual(odd.items, [], 'wildcard characters are searched literally');
});

test('trash: put back, back to the top when its folder is gone, delete for good with the files', async () => {
    const f = await ok(call(PEOPLE.staff, 'folders', { method: 'POST', body: { name: 'QA-TEST Old' } }), 201);
    const sub = await ok(call(PEOPLE.staff, 'folders', { method: 'POST', body: { name: 'QA-TEST Older', parentId: f.id } }), 201);
    const up = await ok(call(PEOPLE.staff, 'upload', { method: 'POST', body: { fileName: 'old.pdf', size: 10, folderId: sub.id } }), 201);
    const name = store.items.find((i) => i.Id === up.item.id).BlobName;
    blobs.set(name, 10);
    await ok(call(PEOPLE.staff, 'upload', { method: 'POST', id: up.item.id }));
    const note = await ok(call(PEOPLE.staff, 'items', { method: 'POST', body: { title: 'QA-TEST note', body: 'x', folderId: f.id } }), 201);
    const theirs = await ok(call(PEOPLE.hygienist, 'items', { method: 'POST', body: { title: 'QA-TEST theirs', body: 'x' } }), 201);
    await ok(call(PEOPLE.staff, 'items', { method: 'DELETE', id: note.id }));
    await ok(call(PEOPLE.staff, 'folders', { method: 'DELETE', id: f.id }));
    await ok(call(PEOPLE.hygienist, 'items', { method: 'DELETE', id: theirs.id }));

    let t = await ok(call(PEOPLE.staff, 'trash'));
    assert.deepEqual(t.folders.map((x) => x.name), ['QA-TEST Old']);
    assert.deepEqual(t.items.map((x) => x.name), ['QA-TEST note'], 'only what you deleted or made');
    assert.equal(t.canEmpty, false);
    t = await ok(call(PEOPLE.manager, 'trash'));
    assert.equal(t.items.length, 2);
    assert.equal(t.canEmpty, true);
    const o = await ok(call(PEOPLE.staff, 'overview'));
    assert.deepEqual(o.folders.map((x) => x.name), [], 'a deleted folder hides what\'s inside');

    const back = await ok(call(PEOPLE.staff, 'trash', { method: 'PUT', body: { type: 'item', id: note.id } }));
    assert.equal(back.movedToTop, true, 'its folder is in the trash, so it comes back at the top');
    let r = await call(PEOPLE.staff, 'trash', { method: 'PUT', body: { type: 'item', id: theirs.id } });
    assert.equal(r.status, 403);
    r = await call(PEOPLE.staff, 'trash', { method: 'DELETE', query: { all: '1' } });
    assert.equal(r.status, 403);

    const gone = await ok(call(PEOPLE.staff, 'trash', { method: 'DELETE', query: { type: 'folder', id: String(f.id) } }));
    assert.deepEqual([gone.folders, gone.items, gone.files], [2, 1, 1], 'the folder, the one inside it, and the file');
    assert.ok(!blobs.has(name), 'the file is deleted from storage');
    assert.ok(store.items.some((i) => i.Id === note.id), 'the note that was put back stays');
    const emptied = await ok(call(PEOPLE.manager, 'trash', { method: 'DELETE', query: { all: '1' } }));
    assert.equal(emptied.items, 1);
    assert.ok(!store.items.some((i) => i.Id === theirs.id));
});

test('file names are made safe for storage', () => {
    assert.equal(handler._slug('Réunion du lundi (final).docx'), 'Reunion-du-lundi-final-.docx'.replace('-.docx', '.docx'));
    assert.equal(handler._slug('../../etc/passwd'), 'passwd');
    assert.equal(handler._slug('.hidden'), 'hidden');
    assert.equal(handler._slug('Recording.WEBM'), 'Recording.webm');
});

// ---------------- the calendar ----------------
const TZ = 'America/Chicago';
const utc = (s) => new Date(s + 'Z');
function calendar() {
    store.events.push(
        { Id: 501, Title: 'QA-TEST Staff meeting', StartDateTime: utc('2026-12-10T15:00:00'), EndDateTime: utc('2026-12-10T16:00:00'), Location: 'Break room', MeetingLink: 'https://zoom.us/j/555', EventType: 'meeting', ClinicId: 7, DashboardScope: 'office', OrganizerUserId: null },
        { Id: 502, Title: 'QA-TEST 1:1', StartDateTime: utc('2026-12-08T17:00:00'), EndDateTime: utc('2026-12-08T17:30:00'), Location: null, EventType: 'meeting', ClinicId: 7, DashboardScope: 'mine', OrganizerUserId: 15 },
        { Id: 503, Title: 'QA-TEST Time off', StartDateTime: utc('2026-12-09T06:00:00'), EndDateTime: utc('2026-12-10T06:00:00'), Location: null, EventType: 'pto', ClinicId: 7, DashboardScope: 'office', OrganizerUserId: null },
        { Id: 504, Title: 'QA-TEST Other office meeting', StartDateTime: utc('2026-12-09T15:00:00'), EndDateTime: utc('2026-12-09T16:00:00'), Location: null, EventType: 'meeting', ClinicId: 9, DashboardScope: 'office', OrganizerUserId: null },
        { Id: 505, Title: 'QA-TEST Next month', StartDateTime: utc('2027-01-20T15:00:00'), EndDateTime: utc('2027-01-20T16:00:00'), Location: null, EventType: 'meeting', ClinicId: 7, DashboardScope: 'office', OrganizerUserId: null },
        { Id: 506, Title: 'QA-TEST Training', StartDateTime: utc('2026-12-04T01:30:00'), EndDateTime: utc('2026-12-04T02:30:00'), Location: 'Room 2', EventType: 'training', ClinicId: 7, DashboardScope: 'office', OrganizerUserId: null },
        { Id: 507, Title: 'QA-TEST Huddle', StartDateTime: utc('2026-12-05T14:00:00'), EndDateTime: utc('2026-12-05T14:15:00'), Location: null, EventType: 'meeting', ClinicId: 7, DashboardScope: 'office', OrganizerUserId: null }
    );
    store.eventPeople.push({ EventId: 501, UserId: 14, DisplayName: null }, { EventId: 501, UserId: null, DisplayName: 'Dr. QA-TEST Visitor' }, { EventId: 501, UserId: 14, DisplayName: 'QA-TEST Staff' });
}

test('calendar: before part 2 of the SQL, the Library still works', async () => {
    calReady = false;
    calendar();
    let r = await call(PEOPLE.staff, 'calendar', { query: { from: '2026-12-03', tz: TZ } });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'LINK_MISSING');
    const o = await ok(call(PEOPLE.staff, 'overview', { query: { tz: TZ } }));
    assert.equal(o.calendar.ready, false);
    const m = await ok(call(PEOPLE.staff, 'meetings', { method: 'POST', body: { title: 'QA-TEST plain', startsAt: '2026-12-03T09:00' } }), 201);
    const got = await ok(call(PEOPLE.staff, 'meetings', { id: m.id, query: { tz: TZ } }));
    assert.equal(got.calendar, null);
    assert.equal(got.eventId, null);
    r = await call(PEOPLE.staff, 'meetings', { method: 'PUT', id: m.id, body: { eventId: 501 } });
    assert.equal(r.status, 503);
});

test('calendar: coming-up meetings, and opening their notes', async () => {
    calendar();
    let r = await call(PEOPLE.staff, 'calendar', { query: { from: '2026-12-03' } });
    assert.equal(r.status, 400, 'needs the time zone');
    let list = (await ok(call(PEOPLE.staff, 'calendar', { query: { from: '2026-12-03', tz: TZ } }))).events;
    assert.deepEqual(list.map((e) => [e.eventId, e.startsAt]), [[506, '2026-12-03T19:30'], [507, '2026-12-05T08:00'], [501, '2026-12-10T09:00']],
        'meetings and trainings in the next two weeks, in local time; not time off, other offices, other people\'s private events, or next month');
    list = (await ok(call(PEOPLE.hygienist, 'calendar', { query: { from: '2026-12-03', tz: TZ } }))).events;
    assert.ok(list.some((e) => e.eventId === 502), 'your own private meeting shows for you');

    const first = await ok(call(PEOPLE.staff, 'calendar', { method: 'POST', id: 501, query: { tz: TZ } }), 201);
    assert.equal(first.created, true);
    const m = await ok(call(PEOPLE.staff, 'meetings', { id: first.id, query: { tz: TZ } }));
    assert.equal(m.title, 'QA-TEST Staff meeting');
    assert.equal(m.startsAt, '2026-12-10T09:00');
    assert.equal(m.location, 'Break room');
    assert.deepEqual(m.attendees, [{ id: 14, name: 'QA-TEST Staff' }, { id: null, name: 'Dr. QA-TEST Visitor' }]);
    assert.equal(m.eventId, 501);
    assert.deepEqual(m.calendar, { eventId: 501, missing: false, visible: true, title: 'QA-TEST Staff meeting', startsAt: '2026-12-10T09:00', endsAt: '2026-12-10T10:00', location: 'Break room', link: 'https://zoom.us/j/555' });

    const again = await ok(call(PEOPLE.owner, 'calendar', { method: 'POST', id: 501, query: { tz: TZ } }));
    assert.deepEqual(again, { id: first.id, created: false }, 'everyone opens the same notes');
    list = (await ok(call(PEOPLE.staff, 'calendar', { query: { from: '2026-12-03', tz: TZ } }))).events;
    assert.ok(!list.some((e) => e.eventId === 501), 'a meeting with notes leaves the coming-up list');

    // The meeting moves on the calendar: the Library follows.
    Object.assign(store.events.find((e) => e.Id === 501), { StartDateTime: utc('2026-12-11T16:30:00'), EndDateTime: utc('2026-12-11T17:30:00'), Location: 'QA-TEST Zoom' });
    const o = await ok(call(PEOPLE.owner, 'overview', { query: { tz: TZ } }));
    assert.equal(o.calendar.ready, true);
    const row = o.meetings.find((x) => x.id === first.id);
    assert.equal(row.startsAt, '2026-12-11T10:30');
    assert.equal(row.location, 'QA-TEST Zoom');
    assert.equal(row.onCalendar, true);
    assert.equal(store.meetings.find((x) => x.Id === first.id).StartsAt.toISOString().slice(0, 16), '2026-12-11T10:30', 'saved, so the Library sorts and searches by the new time');

    // Who can't open them
    r = await call(PEOPLE.otherOwner, 'calendar', { method: 'POST', id: 501, query: { tz: TZ } });
    assert.equal(r.status, 404, 'another office\'s calendar');
    r = await call(PEOPLE.staff, 'calendar', { method: 'POST', id: 502, query: { tz: TZ } });
    assert.equal(r.status, 404, 'someone else\'s private event');
    await ok(call(PEOPLE.manager, 'meetings', { method: 'PUT', id: first.id, body: { restricted: true } }));
    r = await call(PEOPLE.staff, 'calendar', { method: 'POST', id: 501, query: { tz: TZ } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'RESTRICTED');
    lockdown(15, [{ CategoryKey: 'library', PermissionKey: 'view', AccessLevel: 'readonly' }]);
    r = await call(PEOPLE.hygienist, 'calendar', { method: 'POST', id: 507, query: { tz: TZ } });
    assert.equal(r.status, 403, 'read-only people can open notes but not start them');
    assert.deepEqual((await ok(call(PEOPLE.hygienist, 'calendar', { query: { from: '2026-12-03', tz: TZ } }))).events, []);

    // Taken off the calendar: the notes stay, marked as no longer on the calendar.
    store.events = store.events.filter((e) => e.Id !== 501);
    const gone = await ok(call(PEOPLE.manager, 'meetings', { id: first.id, query: { tz: TZ } }));
    assert.deepEqual(gone.calendar, { eventId: 501, missing: true });
    assert.equal(gone.startsAt, '2026-12-11T10:30', 'keeps the last time it had');
});

test('calendar: linking a Library meeting to an event, and the trash', async () => {
    calendar();
    const a = await ok(call(PEOPLE.owner, 'meetings', { method: 'POST', body: { title: 'QA-TEST Planning', startsAt: '2026-12-05T08:00' } }), 201);
    const b = await ok(call(PEOPLE.owner, 'meetings', { method: 'POST', body: { title: 'QA-TEST Second', startsAt: '2026-12-05T08:00' } }), 201);
    const linked = await ok(call(PEOPLE.owner, 'meetings', { method: 'PUT', id: a.id, body: { eventId: 507 } }));
    assert.equal(linked.eventId, 507);
    let r = await call(PEOPLE.owner, 'meetings', { method: 'PUT', id: b.id, body: { eventId: 507 } });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'ALREADY_LINKED');
    assert.equal(r.body.meetingId, a.id);
    r = await call(PEOPLE.owner, 'meetings', { method: 'PUT', id: b.id, body: { eventId: 502 } });
    assert.equal(r.status, 404, 'not someone else\'s private event');
    r = await call(PEOPLE.owner, 'meetings', { method: 'PUT', id: b.id, body: { eventId: 504 } });
    assert.equal(r.status, 404, 'not another office\'s event');
    const opened = await ok(call(PEOPLE.staff, 'calendar', { method: 'POST', id: 507, query: { tz: TZ } }));
    assert.deepEqual(opened, { id: a.id, created: false }, 'the calendar button finds the linked meeting');
    const unlinked = await ok(call(PEOPLE.owner, 'meetings', { method: 'PUT', id: a.id, body: { eventId: null } }));
    assert.equal(unlinked.eventId, null);

    // In the trash, then the event gets new notes, then the old meeting comes back: it loses the link.
    await ok(call(PEOPLE.owner, 'meetings', { method: 'PUT', id: a.id, body: { eventId: 507 } }));
    await ok(call(PEOPLE.owner, 'meetings', { method: 'DELETE', id: a.id }));
    const fresh = await ok(call(PEOPLE.staff, 'calendar', { method: 'POST', id: 507, query: { tz: TZ } }), 201);
    assert.notEqual(fresh.id, a.id);
    await ok(call(PEOPLE.owner, 'trash', { method: 'PUT', body: { type: 'meeting', id: a.id } }));
    assert.equal(store.meetings.find((m) => m.Id === a.id).EventId, null);
    assert.equal(store.meetings.find((m) => m.Id === fresh.id).EventId, 507);

    // Two people at the same moment: the index keeps one set of notes.
    store.meetings.push({ Id: 900, SubscriptionId: 3, Title: 'QA-TEST race', EventId: 506, IsDeleted: false, Restricted: false, CreatedBy: 13 });
    hideNotesOnce = true;
    const race = await ok(call(PEOPLE.staff, 'calendar', { method: 'POST', id: 506, query: { tz: TZ } }));
    assert.deepEqual(race, { id: 900, created: false });
    assert.equal(hideNotesOnce, false);
    assert.equal(store.meetings.filter((m) => m.EventId === 506).length, 1, 'no second set of notes');
});
