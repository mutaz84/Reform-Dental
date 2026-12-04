'use strict';

const crypto = require('crypto');
const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');
const { getRequestUserId } = require('../shared/tenant');
const permissions = require('../shared/permissions');
const { CORS_HEADERS } = require('../shared/auth');
const blob = require('../shared/blob');
const libCal = require('../shared/library-calendar');

// The Library: folders, meetings, files, notes and meeting recordings for the office.
// Files live in Azure Blob Storage; the browser uploads and opens them with short-lived links.
//
//   GET    /api/library/overview               folders, meetings, recent items, what you may do
//   GET    /api/library/folder/{id|root}        items in a folder
//   GET    /api/library/meetings/{id}           a meeting with its files, notes and recordings
//   GET    /api/library/search?q=               folders, meetings and items whose name or text matches
//   POST   /api/library/folders                 { name, parentId, restricted, locked }
//   PUT    /api/library/folders/{id}            { name, parentId, restricted, locked }
//   POST   /api/library/meetings                { title, startsAt, location, attendees, agenda, notes, decisions, actionItems, restricted }
//   PUT    /api/library/meetings/{id}           any of those
//   POST   /api/library/items                   a note: { title, body, folderId | meetingId }
//   PUT    /api/library/items/{id}              { title, body, folderId, meetingId }
//   DELETE /api/library/{folders|meetings|items}/{id}   to the trash
//   POST   /api/library/upload                  start: { kind, fileName, contentType, size, folderId | meetingId, durationSec }
//   POST   /api/library/upload/{id}             finished uploading
//   DELETE /api/library/upload/{id}             give up on an unfinished upload
//   GET    /api/library/file/{id}[?download=1]  a short-lived link to open or download the file
//   GET    /api/library/trash                   what you can put back
//   PUT    /api/library/trash                   { type, id } put it back
//   DELETE /api/library/trash?type=&id=         delete for good;  ?all=1 empties the trash (managers)
//   GET    /api/library/calendar?from=&tz=      upcoming calendar meetings that don't have notes yet
//   POST   /api/library/calendar/{eventId}?tz=  open the notes for a calendar event (made the first time)
//   PUT    /api/library/meetings/{id}           { eventId } links a meeting to a calendar event (null unlinks)
//
// Linked meetings take their time and place from the calendar (see shared/library-calendar.js).
// Pass ?tz= (the browser's time zone) on overview and meeting reads so those stay in step.
//
// Permissions (Manage Permissions > Library):
//   view        read only = browse and open; full = add files, notes and meetings, change your own
//   record      record meetings in the app
//   restricted  see folders and meetings marked Restricted
//   manage      folders, locking, anyone's items, the trash

const MAX_FILE = 2 * 1024 * 1024 * 1024;      // 2 GB a file
const MAX_TEXT = 200000;
const MAX_NAME = 200;
const MAX_TITLE = 300;
const MAX_ITEMS = 200;
const UPLOAD_MINUTES = 6 * 60;
const BLOCK_SIZE = 8 * 1024 * 1024;
const SECTIONS = ['overview', 'folder', 'folders', 'meetings', 'items', 'search', 'upload', 'file', 'trash', 'calendar'];
const INLINE_TYPES = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', webm: null, mp4: 'video/mp4', mov: 'video/quicktime', txt: 'text/plain' };
const NAME_SQL = (a) => `COALESCE(NULLIF(LTRIM(RTRIM(CONCAT(${a}.FirstName, ' ', ${a}.LastName))), ''), ${a}.Username)`;

class Problem extends Error { constructor(message, status = 400, code) { super(message); this.status = status; this.code = code; } }
const has = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
function parseBody(body) {
    if (body == null) return {};
    if (typeof body === 'string') { try { const p = JSON.parse(body); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; } }
    return typeof body === 'object' ? body : {};
}
function parseJson(t) { try { return t ? JSON.parse(t) : null; } catch (_) { return null; } }
function cleanText(v, max) { return v == null ? null : String(v).slice(0, max); }
function cleanName(v, max = MAX_NAME) {
    const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    return s;
}
function cleanFileName(v) {
    const s = String(v || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').trim().slice(0, MAX_TITLE);
    return s || 'file';
}
function extOf(name) { const m = String(name || '').toLowerCase().match(/\.([a-z0-9]{1,8})$/); return m ? m[1] : ''; }
function slug(raw) {
    const name = String(raw || 'file').split(/[\\/]/).pop().replace(/^\.+/, '') || 'file';
    const ext = extOf(name);
    const base = (ext ? name.slice(0, -(ext.length + 1)) : name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'file';
    return ext ? `${base}.${ext}` : base;
}
function toId(v) { const n = Number.parseInt(v, 10); return n > 0 ? n : null; }
function dt(v) {
    if (v == null || v === '') return null;
    const s = String(v).trim();
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/.test(s)) throw new Problem('The meeting time must look like 2026-12-03T14:30.');
    const d = new Date(s.length === 10 ? s + 'T00:00:00Z' : s + (s.length === 16 ? ':00' : '') + 'Z');
    if (isNaN(d.getTime())) throw new Problem('That meeting time isn’t a real date.');
    return d;
}
// Meeting times are kept as the office's local time, so they come back the way they were entered.
function localIso(d) { return d instanceof Date ? d.toISOString().slice(0, 16) : (d ? String(d).slice(0, 16) : null); }
function cleanAttendees(raw) {
    if (raw == null) return null;
    if (!Array.isArray(raw)) throw new Problem('Attendees must be a list.');
    const list = raw.slice(0, 100).map((a) => ({ id: toId(a && a.id), name: cleanName(a && a.name, 120) })).filter((a) => a.id || a.name);
    return list.length ? list : null;
}
function cleanActions(raw) {
    if (raw == null) return null;
    if (!Array.isArray(raw)) throw new Problem('Action items must be a list.');
    if (raw.length > MAX_ITEMS) throw new Problem(`A meeting can have up to ${MAX_ITEMS} action items.`);
    const seen = new Set();
    const list = raw.map((a) => {
        let id = String((a && a.id) || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || ('a' + crypto.randomBytes(4).toString('hex'));
        while (seen.has(id)) id = 'a' + crypto.randomBytes(4).toString('hex');
        seen.add(id);
        const due = a && a.due && /^\d{4}-\d{2}-\d{2}$/.test(String(a.due)) ? String(a.due) : null;
        return { id, text: String((a && a.text) || '').slice(0, 1000), who: cleanName(a && a.who, 120) || null, whoId: toId(a && a.whoId), due, done: !!(a && a.done) };
    }).filter((a) => a.text.trim());
    return list.length ? list : null;
}

async function access(pool, req) {
    const me = getRequestUserId(req) || null;
    const scope = await listScope(pool, req, 'LibraryItems');
    const full = await permissions.can(pool, req, 'library', 'view');
    const look = full || await permissions.can(pool, req, 'library', 'view', 'readonly');
    return {
        me, scope,
        view: !look ? 'hidden' : (full && scope.canWrite ? 'full' : 'readonly'),
        record: full && scope.canWrite && await permissions.can(pool, req, 'library', 'record'),
        restricted: look && await permissions.can(pool, req, 'library', 'restricted', 'readonly'),
        manage: full && scope.canWrite && await permissions.can(pool, req, 'library', 'manage')
    };
}

// ---------------- folders ----------------
async function loadFolders(pool, a, includeDeleted) {
    const r = await a.scope.bind(pool.request()).query(`SELECT f.Id, f.ParentId, f.Name, f.Restricted, f.Locked, f.CreatedBy, f.IsDeleted, f.DeletedAt
          FROM dbo.LibraryFolders f WHERE ${includeDeleted ? '1 = 1' : 'f.IsDeleted = 0'} AND ${a.scope.where('f')}`);
    return r.recordset || [];
}
// Folder id -> { row, visible, locked } (a folder is hidden or locked when any folder above it is).
function folderMap(rows, a) {
    const byId = new Map(rows.map((f) => [f.Id, f]));
    const memo = new Map();
    const walk = (id, depth = 0) => {
        if (memo.has(id)) return memo.get(id);
        const f = byId.get(id);
        let out;
        if (!f || depth > 50) out = { row: f || null, visible: false, locked: false, deleted: true };
        else {
            const up = f.ParentId ? walk(f.ParentId, depth + 1) : { visible: true, locked: false, deleted: false };
            const deleted = !!f.IsDeleted || up.deleted;
            out = { row: f, visible: up.visible && !deleted && (!f.Restricted || a.restricted), locked: up.locked || !!f.Locked, deleted, restricted: up.restricted || !!f.Restricted };
        }
        memo.set(id, out);
        return out;
    };
    return { get: (id) => (id ? walk(id) : { row: null, visible: true, locked: false, deleted: false }), all: () => rows.map((f) => walk(f.Id)) };
}
function canAddIn(a, folderInfo) { return a.view === 'full' && folderInfo.visible && (!folderInfo.locked || a.manage); }

// ---------------- shapes ----------------
function shapeItem(row, a, fm, meetingVisible) {
    const fi = fm.get(row.FolderId);
    const lockedHere = row.FolderId ? fi.locked : false;
    const mine = row.CreatedBy === a.me;
    return {
        id: row.Id, kind: row.Kind, title: row.Title, body: row.Kind === 'note' ? (row.Body || '') : undefined,
        fileName: row.FileName || null, contentType: row.ContentType || null, size: row.SizeBytes == null ? null : Number(row.SizeBytes),
        durationSec: row.DurationSec == null ? null : row.DurationSec, status: row.Status,
        folderId: row.FolderId || null, meetingId: row.MeetingId || null, meetingTitle: row.MeetingTitle || null,
        createdBy: row.CreatedBy, createdByName: row.CreatedByName || '', createdAt: row.CreatedDate, modifiedAt: row.ModifiedDate,
        deletedAt: row.IsDeleted ? row.DeletedAt : null,
        canEdit: a.view === 'full' && (a.manage || (mine && !lockedHere)) && meetingVisible !== false
    };
}
function shapeMeeting(row, a, counts) {
    return {
        id: row.Id, title: row.Title, startsAt: localIso(row.StartsAt), location: row.Location || '',
        attendees: parseJson(row.Attendees) || [], agenda: row.Agenda || '', notes: row.Notes || '', decisions: row.Decisions || '',
        actionItems: parseJson(row.ActionItems) || [], restricted: !!row.Restricted, eventId: row.EventId || null,
        createdBy: row.CreatedBy, createdByName: row.CreatedByName || '', createdAt: row.CreatedDate, modifiedAt: row.ModifiedDate, modifiedByName: row.ModifiedByName || '',
        deletedAt: row.IsDeleted ? row.DeletedAt : null,
        counts: counts || undefined,
        canEdit: a.view === 'full', canDelete: a.view === 'full' && (a.manage || row.CreatedBy === a.me)
    };
}
function shapeFolder(info, a, counts) {
    const f = info.row;
    return {
        id: f.Id, parentId: f.ParentId || null, name: f.Name, restricted: !!f.Restricted, locked: !!f.Locked,
        lockedAbove: info.locked && !f.Locked, items: counts ? (counts.get(f.Id) || 0) : undefined,
        canAdd: canAddIn(a, info), canEdit: a.view === 'full' && (a.manage || (f.CreatedBy === a.me && !info.locked)),
        deletedAt: f.IsDeleted ? f.DeletedAt : null
    };
}

const ITEM_SELECT = `SELECT i.Id, i.FolderId, i.MeetingId, i.Kind, i.Title, i.Body, i.FileName, i.ContentType, i.SizeBytes, i.BlobName, i.Status, i.DurationSec,
        i.CreatedBy, i.CreatedDate, i.ModifiedDate, i.IsDeleted, i.DeletedAt, m.Title AS MeetingTitle, m.Restricted AS MeetingRestricted, m.IsDeleted AS MeetingDeleted,
        ${NAME_SQL('cu')} AS CreatedByName
   FROM dbo.LibraryItems i
   LEFT JOIN dbo.Meetings m ON m.Id = i.MeetingId
   LEFT JOIN Users cu ON cu.Id = i.CreatedBy`;
const MEETING_SELECT = `SELECT m.Id, m.Title, m.StartsAt, m.Location, m.Attendees, m.Agenda, m.Notes, m.Decisions, m.ActionItems, m.Restricted,{EVENT}
        m.CreatedBy, m.CreatedDate, m.ModifiedDate, m.IsDeleted, m.DeletedAt, ${NAME_SQL('cu')} AS CreatedByName, ${NAME_SQL('mu')} AS ModifiedByName
   FROM dbo.Meetings m
   LEFT JOIN Users cu ON cu.Id = m.CreatedBy
   LEFT JOIN Users mu ON mu.Id = m.ModifiedBy`;

// Items you can see: folder visible, meeting visible, and finished uploading (or your own upload in progress).
function itemVisible(row, a, fm) {
    if (row.FolderId && !fm.get(row.FolderId).visible) return false;
    if (row.MeetingId && (row.MeetingDeleted || (row.MeetingRestricted && !a.restricted))) return false;
    if (row.Status !== 'ready' && row.CreatedBy !== a.me) return false;
    return true;
}

async function loadItem(pool, a, id) {
    const r = await a.scope.bind(pool.request().input('id', sql.Int, id)).query(`${ITEM_SELECT} WHERE i.Id = @id AND ${a.scope.where('i')}`);
    return (r.recordset && r.recordset[0]) || null;
}
async function loadMeeting(pool, a, id) {
    const select = MEETING_SELECT.replace('{EVENT}', a.cal && a.cal.linkReady ? ' m.EventId,' : '');
    const r = await a.scope.bind(pool.request().input('id', sql.Int, id)).query(`${select} WHERE m.Id = @id AND ${a.scope.where('m')}`);
    const row = (r.recordset && r.recordset[0]) || null;
    if (row && row.Restricted && !a.restricted) return null;
    return row;
}

// Where a new or moved item goes: a folder you can add to, or a meeting you can see.
async function placeFor(pool, a, fm, body) {
    const folderId = toId(body.folderId);
    const meetingId = toId(body.meetingId);
    if (folderId && meetingId) throw new Problem('Choose a folder or a meeting, not both.');
    if (folderId) {
        const fi = fm.get(folderId);
        if (!fi.row || !fi.visible) throw new Problem('That folder wasn’t found.', 404);
        if (!canAddIn(a, fi)) throw new Problem('That folder is locked. Only people who manage the Library can add to it.', 403, 'FOLDER_LOCKED');
        return { folderId, meetingId: null };
    }
    if (meetingId) {
        const m = await loadMeeting(pool, a, meetingId);
        if (!m || m.IsDeleted) throw new Problem('That meeting wasn’t found.', 404);
        return { folderId: null, meetingId };
    }
    return { folderId: null, meetingId: null };
}

// A linked meeting takes its time and place from the calendar. Returns the columns that changed.
async function followCalendar(pool, a, m, ev) {
    if (!ev || !a.tz) return null;
    const startsAt = libCal.localFromUtc(ev.StartDateTime, a.tz);
    const loc = cleanName(ev.Location) || null;
    const change = {};
    if (startsAt && startsAt !== localIso(m.StartsAt)) change.StartsAt = dt(startsAt);
    if (loc && loc !== (m.Location || null)) change.Location = loc;
    if (!Object.keys(change).length) return null;
    const r = pool.request().input('id', sql.Int, m.Id);
    const sets = [];
    if (change.StartsAt) { sets.push('StartsAt = @starts'); r.input('starts', sql.DateTime2, change.StartsAt); }
    if (change.Location) { sets.push('Location = @loc'); r.input('loc', sql.NVarChar(MAX_NAME), change.Location); }
    await r.query(`UPDATE dbo.Meetings SET ${sets.join(', ')} WHERE Id = @id`);
    Object.assign(m, change);
    return change;
}
function calendarInfo(a, m, ev) {
    if (!m.EventId) return null;
    if (!ev) return { eventId: m.EventId, missing: true };
    return {
        eventId: m.EventId, missing: false, visible: ev.Visible, title: ev.Visible ? (ev.Title || '') : '',
        startsAt: a.tz ? libCal.localFromUtc(ev.StartDateTime, a.tz) : localIso(m.StartsAt),
        endsAt: a.tz ? libCal.localFromUtc(ev.EndDateTime, a.tz) : null,
        location: ev.Location || '',
        link: ev.Visible ? (ev.MeetingLink || '') : ''
    };
}

async function deleteBlobs(names, log) {
    for (const n of names.filter(Boolean)) {
        try { await blob.remove(n); } catch (e) { if (log) log.warn('Library: could not delete a file from storage:', e.message); }
    }
}

module.exports = async function (context, req) {
    const headers = Object.assign({}, CORS_HEADERS, { 'Cache-Control': 'no-store' });
    const reply = (status, body) => { context.res = { status, headers, body }; };
    if (req.method === 'OPTIONS') { context.res = { status: 204, headers }; return; }
    const method = String(req.method || 'GET').toUpperCase();
    const bd = context.bindingData || {};
    const section = String(bd.section || (req.params && req.params.section) || '').toLowerCase();
    const rawId = String(bd.id || (req.params && req.params.id) || '').trim();
    const q = req.query || {};
    const body = parseBody(req.body);

    try {
        if (!SECTIONS.includes(section)) { reply(404, { error: 'Not found' }); return; }
        const pool = await getPool();
        const ready = await pool.request().query(`SELECT CASE WHEN OBJECT_ID('dbo.LibraryItems', 'U') IS NOT NULL AND OBJECT_ID('dbo.Meetings', 'U') IS NOT NULL
               AND COL_LENGTH('dbo.LibraryFolders', 'Locked') IS NOT NULL THEN 1 ELSE 0 END AS Ready`);
        if (!(ready.recordset && ready.recordset[0] && ready.recordset[0].Ready)) {
            reply(503, { error: 'The Library needs a one-time database update. Run database/library-migration.sql.', code: 'LIBRARY_MISSING' });
            return;
        }
        const a = await access(pool, req);
        if (!a.me) { reply(401, { error: 'Please sign in again.' }); return; }
        if (a.view === 'hidden') { reply(403, { error: "You don't have access to the Library. Ask an admin to turn it on in Manage Permissions.", code: 'PERMISSION_DENIED', permission: 'library.view' }); return; }
        a.cal = await libCal.info(pool);
        a.tz = libCal.zoneOf(q.tz);
        const needLink = () => { if (!a.cal.ready) throw new Problem('To connect the Library to the calendar, run database/library-migration.sql again.', 503, 'LINK_MISSING'); };
        const needFull = () => { if (a.view !== 'full') throw new Problem("You can look at the Library but not add or change things. Ask an admin if you need to.", 403, 'PERMISSION_DENIED'); };
        const id = rawId && /^\d+$/.test(rawId) ? Number(rawId) : null;
        const folders = await loadFolders(pool, a, section === 'trash');
        const fm = folderMap(folders, a);

        // ---------------- overview ----------------
        if (section === 'overview' && method === 'GET') {
            const counts = await a.scope.bind(pool.request()).query(`SELECT i.FolderId, COUNT(*) AS N FROM dbo.LibraryItems i
                WHERE i.IsDeleted = 0 AND i.Status = 'ready' AND i.FolderId IS NOT NULL AND ${a.scope.where('i')} GROUP BY i.FolderId`);
            const countMap = new Map((counts.recordset || []).map((r) => [r.FolderId, r.N]));
            const linkCols = a.cal.ready ? `, m.EventId, ev.Id AS EvId, ev.StartDateTime AS EvStart, ${a.cal.location ? 'ev.Location' : 'CAST(NULL AS NVARCHAR(255))'} AS EvLoc`
                : (a.cal.linkReady ? ', m.EventId' : '');
            const meetings = await a.scope.bind(pool.request()).query(`SELECT TOP 500 m.Id, m.Title, m.StartsAt, m.Location, m.Restricted, m.CreatedBy, m.CreatedDate${linkCols},
                    (SELECT COUNT(*) FROM dbo.LibraryItems i WHERE i.MeetingId = m.Id AND i.IsDeleted = 0 AND i.Status = 'ready') AS Items,
                    (SELECT COUNT(*) FROM dbo.LibraryItems i WHERE i.MeetingId = m.Id AND i.IsDeleted = 0 AND i.Status = 'ready' AND (i.Kind = 'recording' OR i.ContentType LIKE 'audio/%' OR i.ContentType LIKE 'video/%')) AS Recordings
                  FROM dbo.Meetings m${a.cal.ready ? ' LEFT JOIN dbo.Events ev ON ev.Id = m.EventId' : ''} WHERE m.IsDeleted = 0 AND ${a.scope.where('m')}
                 ORDER BY CASE WHEN m.StartsAt IS NULL THEN 1 ELSE 0 END, m.StartsAt DESC, m.Id DESC`);
            const meetingRows = meetings.recordset || [];
            let moved = false;
            for (const m of meetingRows) {
                if (m.EvId && await followCalendar(pool, a, m, { StartDateTime: m.EvStart, Location: m.EvLoc })) moved = true;
            }
            if (moved) meetingRows.sort((x, y) => (x.StartsAt ? 0 : 1) - (y.StartsAt ? 0 : 1) || (y.StartsAt || 0) - (x.StartsAt || 0) || y.Id - x.Id);
            const recent = await a.scope.bind(pool.request()).query(`${ITEM_SELECT} WHERE i.IsDeleted = 0 AND ${a.scope.where('i')} ORDER BY i.CreatedDate DESC, i.Id DESC
                OFFSET 0 ROWS FETCH NEXT 60 ROWS ONLY`);
            reply(200, {
                folders: fm.all().filter((f) => f.visible).map((f) => shapeFolder(f, a, countMap)).sort((x, y) => x.name.localeCompare(y.name)),
                meetings: meetingRows.filter((m) => !m.Restricted || a.restricted).map((m) => ({
                    id: m.Id, title: m.Title, startsAt: localIso(m.StartsAt), location: m.Location || '', restricted: !!m.Restricted, items: m.Items, recordings: m.Recordings,
                    eventId: m.EventId || null, onCalendar: !!m.EvId
                })),
                recent: (recent.recordset || []).filter((r) => r.Status === 'ready' && itemVisible(r, a, fm)).slice(0, 20).map((r) => shapeItem(r, a, fm)),
                access: { view: a.view, record: a.record, restricted: a.restricted, manage: a.manage, me: a.me },
                storage: { configured: blob.configured(), maxFileBytes: MAX_FILE },
                calendar: { ready: a.cal.ready }
            });
            return;
        }

        // ---------------- a folder's items ----------------
        if (section === 'folder' && method === 'GET') {
            const root = rawId === 'root' || !rawId;
            const fid = root ? null : id;
            if (!root) { const fi = fm.get(fid); if (!fi.row || !fi.visible) { reply(404, { error: 'That folder wasn’t found.' }); return; } }
            const r = await a.scope.bind(pool.request().input('fid', sql.Int, fid)).query(`${ITEM_SELECT}
                WHERE i.IsDeleted = 0 AND ${root ? 'i.FolderId IS NULL AND i.MeetingId IS NULL' : 'i.FolderId = @fid'} AND ${a.scope.where('i')}
                ORDER BY i.Title`);
            reply(200, { items: (r.recordset || []).filter((row) => itemVisible(row, a, fm)).map((row) => shapeItem(row, a, fm)) });
            return;
        }

        // ---------------- search by name and text ----------------
        if (section === 'search' && method === 'GET') {
            const term = String(q.q || '').trim().slice(0, 100);
            if (term.length < 2) { reply(200, { folders: [], meetings: [], items: [] }); return; }
            const like = '%' + term.replace(/[[\]%_]/g, (c) => `[${c}]`) + '%';
            const items = await a.scope.bind(pool.request().input('like', sql.NVarChar(120), like)).query(`${ITEM_SELECT}
                WHERE i.IsDeleted = 0 AND i.Status = 'ready' AND (i.Title LIKE @like OR i.FileName LIKE @like OR i.Body LIKE @like) AND ${a.scope.where('i')}
                ORDER BY i.ModifiedDate DESC OFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY`);
            const meetings = await a.scope.bind(pool.request().input('like', sql.NVarChar(120), like)).query(`SELECT TOP 50 m.Id, m.Title, m.StartsAt, m.Restricted
                  FROM dbo.Meetings m WHERE m.IsDeleted = 0 AND (m.Title LIKE @like OR m.Agenda LIKE @like OR m.Notes LIKE @like OR m.Decisions LIKE @like OR m.ActionItems LIKE @like OR m.Location LIKE @like)
                   AND ${a.scope.where('m')} ORDER BY m.StartsAt DESC`);
            const low = term.toLowerCase();
            reply(200, {
                folders: fm.all().filter((f) => f.visible && f.row.Name.toLowerCase().includes(low)).slice(0, 30).map((f) => shapeFolder(f, a)),
                meetings: (meetings.recordset || []).filter((m) => !m.Restricted || a.restricted).map((m) => ({ id: m.Id, title: m.Title, startsAt: localIso(m.StartsAt), restricted: !!m.Restricted })),
                items: (items.recordset || []).filter((row) => itemVisible(row, a, fm)).slice(0, 60).map((row) => shapeItem(row, a, fm))
            });
            return;
        }

        // ---------------- folders ----------------
        if (section === 'folders') {
            if (method === 'POST' && !id) {
                needFull();
                const name = cleanName(body.name);
                if (!name) throw new Problem('Give the folder a name.');
                const parentId = toId(body.parentId);
                if (parentId) {
                    const pi = fm.get(parentId);
                    if (!pi.row || !pi.visible) throw new Problem('That folder wasn’t found.', 404);
                    if (!canAddIn(a, pi)) throw new Problem('That folder is locked. Only people who manage the Library can add to it.', 403, 'FOLDER_LOCKED');
                }
                if ((body.locked) && !a.manage) throw new Problem('Only people who manage the Library can lock folders.', 403, 'PERMISSION_DENIED');
                if (body.restricted && !(a.restricted && (a.manage || a.view === 'full'))) throw new Problem('Only people who can see restricted folders can make one.', 403, 'PERMISSION_DENIED');
                const sub = a.scope.insertValue();
                const ins = await pool.request().input('sub', sql.Int, sub == null ? null : sub).input('pid', sql.Int, parentId).input('name', sql.NVarChar(MAX_NAME), name)
                    .input('r', sql.Bit, body.restricted ? 1 : 0).input('l', sql.Bit, body.locked ? 1 : 0).input('me', sql.Int, a.me)
                    .query(`INSERT INTO dbo.LibraryFolders (SubscriptionId, ParentId, Name, Restricted, Locked, CreatedBy, ModifiedBy) OUTPUT INSERTED.Id
                            VALUES (@sub, @pid, @name, @r, @l, @me, @me)`);
                const newId = ins.recordset[0].Id;
                const fresh = folderMap(await loadFolders(pool, a), a);
                reply(201, shapeFolder(fresh.get(newId), a));
                return;
            }
            if (!id) { reply(404, { error: 'Not found' }); return; }
            const fi = fm.get(id);
            if (!fi.row || !fi.visible) { reply(404, { error: 'That folder wasn’t found.' }); return; }
            const f = fi.row;
            const mayEdit = a.view === 'full' && (a.manage || (f.CreatedBy === a.me && !fi.locked));
            if (method === 'PUT') {
                needFull();
                if (!mayEdit && (has(body, 'name') || has(body, 'parentId'))) throw new Problem('Only the person who made this folder, or someone who manages the Library, can change it.', 403, 'PERMISSION_DENIED');
                const sets = [];
                const r = pool.request().input('id', sql.Int, id).input('me', sql.Int, a.me);
                if (has(body, 'name')) { const n = cleanName(body.name); if (!n) throw new Problem('Give the folder a name.'); sets.push('Name = @name'); r.input('name', sql.NVarChar(MAX_NAME), n); }
                if (has(body, 'parentId')) {
                    const pid = toId(body.parentId);
                    if (pid) {
                        // Not into itself or a folder inside it.
                        let cur = pid, guard = 0;
                        while (cur && guard++ < 60) { if (cur === id) throw new Problem('A folder can’t go inside itself.'); cur = (fm.get(cur).row || {}).ParentId; }
                        const pi = fm.get(pid);
                        if (!pi.row || !pi.visible) throw new Problem('That folder wasn’t found.', 404);
                        if (!canAddIn(a, pi)) throw new Problem('That folder is locked.', 403, 'FOLDER_LOCKED');
                    }
                    sets.push('ParentId = @pid'); r.input('pid', sql.Int, pid);
                }
                if (has(body, 'locked')) {
                    if (!a.manage) throw new Problem('Only people who manage the Library can lock or unlock folders.', 403, 'PERMISSION_DENIED');
                    sets.push('Locked = @l'); r.input('l', sql.Bit, body.locked ? 1 : 0);
                }
                if (has(body, 'restricted')) {
                    if (!(a.manage && a.restricted)) throw new Problem('Only people who manage the Library and can see restricted folders can change this.', 403, 'PERMISSION_DENIED');
                    sets.push('Restricted = @rs'); r.input('rs', sql.Bit, body.restricted ? 1 : 0);
                }
                if (sets.length) await r.query(`UPDATE dbo.LibraryFolders SET ${sets.join(', ')}, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @id`);
                const fresh = folderMap(await loadFolders(pool, a), a);
                reply(200, shapeFolder(fresh.get(id), a));
                return;
            }
            if (method === 'DELETE') {
                needFull();
                if (!mayEdit) throw new Problem('Only the person who made this folder, or someone who manages the Library, can delete it.', 403, 'PERMISSION_DENIED');
                await pool.request().input('id', sql.Int, id).input('me', sql.Int, a.me).query(
                    'UPDATE dbo.LibraryFolders SET IsDeleted = 1, DeletedAt = SYSUTCDATETIME(), DeletedBy = @me WHERE Id = @id');
                reply(200, { ok: true });
                return;
            }
        }

        // ---------------- meetings ----------------
        if (section === 'meetings') {
            const fields = (r, src) => {
                const sets = [];
                if (has(src, 'title')) { const t = cleanName(src.title); if (!t) throw new Problem('Give the meeting a title.'); sets.push('Title = @title'); r.input('title', sql.NVarChar(MAX_NAME), t); }
                if (has(src, 'startsAt')) { sets.push('StartsAt = @starts'); r.input('starts', sql.DateTime2, dt(src.startsAt)); }
                if (has(src, 'location')) { sets.push('Location = @loc'); r.input('loc', sql.NVarChar(MAX_NAME), cleanName(src.location) || null); }
                if (has(src, 'attendees')) { const v = cleanAttendees(src.attendees); sets.push('Attendees = @att'); r.input('att', sql.NVarChar(sql.MAX), v ? JSON.stringify(v) : null); }
                ['agenda', 'notes', 'decisions'].forEach((k) => {
                    if (has(src, k)) { const col = k[0].toUpperCase() + k.slice(1); sets.push(`${col} = @${k}`); r.input(k, sql.NVarChar(sql.MAX), cleanText(src[k], MAX_TEXT) || null); }
                });
                if (has(src, 'actionItems')) { const v = cleanActions(src.actionItems); sets.push('ActionItems = @acts'); r.input('acts', sql.NVarChar(sql.MAX), v ? JSON.stringify(v) : null); }
                if (has(src, 'restricted')) {
                    if (!a.restricted) throw new Problem('Only people who can see restricted meetings can change this.', 403, 'PERMISSION_DENIED');
                    sets.push('Restricted = @rs'); r.input('rs', sql.Bit, src.restricted ? 1 : 0);
                }
                return sets;
            };
            if (method === 'GET' && id) {
                const m = await loadMeeting(pool, a, id);
                if (!m || m.IsDeleted) { reply(404, { error: 'That meeting wasn’t found.' }); return; }
                const ev = a.cal.ready && m.EventId ? await libCal.loadEvent(pool, a.cal, a.me, m.EventId) : null;
                if (ev) await followCalendar(pool, a, m, ev);
                const items = await a.scope.bind(pool.request().input('mid', sql.Int, id)).query(`${ITEM_SELECT} WHERE i.MeetingId = @mid AND i.IsDeleted = 0 AND ${a.scope.where('i')} ORDER BY i.CreatedDate`);
                reply(200, Object.assign(shapeMeeting(m, a), {
                    items: (items.recordset || []).filter((row) => itemVisible(row, a, fm)).map((row) => shapeItem(row, a, fm)),
                    calendar: a.cal.ready ? calendarInfo(a, m, ev) : null,
                    calendarReady: a.cal.ready
                }));
                return;
            }
            if (method === 'POST' && !id) {
                needFull();
                const r = pool.request();
                const sets = fields(r, Object.assign({ title: body.title || '' }, body));
                const cols = sets.map((s) => s.split(' = ')[0]);
                const vals = sets.map((s) => s.split(' = ')[1]);
                const sub = a.scope.insertValue();
                r.input('sub', sql.Int, sub == null ? null : sub).input('me', sql.Int, a.me);
                const ins = await r.query(`INSERT INTO dbo.Meetings (SubscriptionId, ${cols.join(', ')}, CreatedBy, ModifiedBy) OUTPUT INSERTED.Id VALUES (@sub, ${vals.join(', ')}, @me, @me)`);
                const m = await loadMeeting(pool, a, ins.recordset[0].Id);
                reply(201, Object.assign(shapeMeeting(m, a), { items: [] }));
                return;
            }
            if (!id) { reply(404, { error: 'Not found' }); return; }
            const m = await loadMeeting(pool, a, id);
            if (!m || m.IsDeleted) { reply(404, { error: 'That meeting wasn’t found.' }); return; }
            if (method === 'PUT') {
                needFull();
                const r = pool.request().input('id', sql.Int, id).input('me', sql.Int, a.me);
                const sets = fields(r, body);
                if (has(body, 'eventId')) {
                    needLink();
                    const eid = toId(body.eventId);
                    if (eid) {
                        const ev = await libCal.loadEvent(pool, a.cal, a.me, eid);
                        if (!ev || !ev.Visible) throw new Problem('That calendar event wasn’t found on your calendar.', 404);
                        const other = await a.scope.bind(pool.request().input('eid', sql.Int, eid).input('id', sql.Int, id)).query(
                            `SELECT TOP 1 m.Id FROM dbo.Meetings m WHERE m.EventId = @eid AND m.Id <> @id AND m.IsDeleted = 0 AND ${a.scope.where('m')}`);
                        const taken = other.recordset && other.recordset[0];
                        if (taken) { reply(409, { error: 'That calendar event already has its own notes in the Library.', code: 'ALREADY_LINKED', meetingId: taken.Id }); return; }
                    }
                    sets.push('EventId = @eid'); r.input('eid', sql.Int, eid);
                }
                if (sets.length) {
                    try { await r.query(`UPDATE dbo.Meetings SET ${sets.join(', ')}, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @id`); }
                    catch (e) { if (libCal.isDuplicate(e)) throw new Problem('That calendar event already has its own notes in the Library.', 409, 'ALREADY_LINKED'); throw e; }
                }
                const fresh = await loadMeeting(pool, a, id);
                reply(200, fresh ? shapeMeeting(fresh, a) : { id, gone: true });
                return;
            }
            if (method === 'DELETE') {
                needFull();
                if (!(a.manage || m.CreatedBy === a.me)) throw new Problem('Only the person who made this meeting, or someone who manages the Library, can delete it.', 403, 'PERMISSION_DENIED');
                await pool.request().input('id', sql.Int, id).input('me', sql.Int, a.me).query(
                    'UPDATE dbo.Meetings SET IsDeleted = 1, DeletedAt = SYSUTCDATETIME(), DeletedBy = @me WHERE Id = @id');
                reply(200, { ok: true });
                return;
            }
        }

        // ---------------- items (notes; changes to any item) ----------------
        if (section === 'items') {
            if (method === 'POST' && !id) {
                needFull();
                const place = await placeFor(pool, a, fm, body);
                const title = cleanName(body.title, MAX_TITLE);
                const text = cleanText(body.body, MAX_TEXT) || '';
                if (!title && !text.trim()) throw new Problem('Write something first.');
                const sub = a.scope.insertValue();
                const ins = await pool.request().input('sub', sql.Int, sub == null ? null : sub).input('fid', sql.Int, place.folderId).input('mid', sql.Int, place.meetingId)
                    .input('title', sql.NVarChar(MAX_TITLE), title || text.trim().split('\n')[0].slice(0, 80)).input('body', sql.NVarChar(sql.MAX), text).input('me', sql.Int, a.me)
                    .query(`INSERT INTO dbo.LibraryItems (SubscriptionId, FolderId, MeetingId, Kind, Title, Body, Status, CreatedBy, ModifiedBy) OUTPUT INSERTED.Id
                            VALUES (@sub, @fid, @mid, 'note', @title, @body, 'ready', @me, @me)`);
                reply(201, shapeItem(await loadItem(pool, a, ins.recordset[0].Id), a, fm));
                return;
            }
            if (!id) { reply(404, { error: 'Not found' }); return; }
            const row = await loadItem(pool, a, id);
            if (!row || row.IsDeleted || !itemVisible(row, a, fm)) { reply(404, { error: 'That item wasn’t found.' }); return; }
            const item = shapeItem(row, a, fm);
            if (method === 'GET') { reply(200, item); return; }
            needFull();
            if (!item.canEdit) throw new Problem('Only the person who added this, or someone who manages the Library, can change it.', 403, 'PERMISSION_DENIED');
            if (method === 'PUT') {
                const sets = [];
                const r = pool.request().input('id', sql.Int, id).input('me', sql.Int, a.me);
                if (has(body, 'title')) { const t = cleanName(body.title, MAX_TITLE); if (!t) throw new Problem('Give it a name.'); sets.push('Title = @title'); r.input('title', sql.NVarChar(MAX_TITLE), t); }
                if (has(body, 'body') && row.Kind === 'note') { sets.push('Body = @body'); r.input('body', sql.NVarChar(sql.MAX), cleanText(body.body, MAX_TEXT) || ''); }
                if (has(body, 'folderId') || has(body, 'meetingId')) {
                    const place = await placeFor(pool, a, fm, { folderId: body.folderId, meetingId: body.meetingId });
                    sets.push('FolderId = @fid', 'MeetingId = @mid'); r.input('fid', sql.Int, place.folderId).input('mid', sql.Int, place.meetingId);
                }
                if (sets.length) await r.query(`UPDATE dbo.LibraryItems SET ${sets.join(', ')}, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @id`);
                const fresh = await loadItem(pool, a, id);
                reply(200, shapeItem(fresh, a, fm));
                return;
            }
            if (method === 'DELETE') {
                await pool.request().input('id', sql.Int, id).input('me', sql.Int, a.me).query(
                    'UPDATE dbo.LibraryItems SET IsDeleted = 1, DeletedAt = SYSUTCDATETIME(), DeletedBy = @me WHERE Id = @id');
                reply(200, { ok: true });
                return;
            }
        }

        // ---------------- uploads ----------------
        if (section === 'upload') {
            needFull();
            if (!blob.configured()) throw new Problem('File storage isn’t set up yet. An admin needs to add the storage connection (LIBRARY_STORAGE_CONNECTION_STRING).', 503, 'STORAGE_MISSING');
            if (method === 'POST' && !id) {
                const kind = body.kind === 'recording' ? 'recording' : 'file';
                if (kind === 'recording' && !a.record) throw new Problem("You don't have permission to record meetings in the app.", 403, 'PERMISSION_DENIED');
                const fileName = cleanFileName(body.fileName);
                const size = Number(body.size);
                if (!(size > 0)) throw new Problem('That file is empty.');
                if (size > MAX_FILE) throw new Problem('That file is too big. Files can be up to 2 GB.', 413);
                const place = await placeFor(pool, a, fm, body);
                const contentType = String(body.contentType || '').slice(0, 150).replace(/[^\w.+/;= -]/g, '').trim() || 'application/octet-stream';
                const sub = a.scope.insertValue();
                const now = new Date();
                const blobName = `${sub == null ? 'shared' : 'office-' + sub}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomBytes(12).toString('hex')}-${slug(fileName)}`;
                const title = cleanName(body.title, MAX_TITLE) || fileName;
                const dur = body.durationSec == null ? null : Math.max(0, Math.min(24 * 3600, Math.round(Number(body.durationSec) || 0)));
                const ins = await pool.request().input('sub', sql.Int, sub == null ? null : sub).input('fid', sql.Int, place.folderId).input('mid', sql.Int, place.meetingId)
                    .input('kind', sql.NVarChar(20), kind).input('title', sql.NVarChar(MAX_TITLE), title).input('fn', sql.NVarChar(MAX_TITLE), fileName)
                    .input('ct', sql.NVarChar(150), contentType).input('size', sql.BigInt, size).input('blob', sql.NVarChar(400), blobName).input('dur', sql.Int, dur).input('me', sql.Int, a.me)
                    .query(`INSERT INTO dbo.LibraryItems (SubscriptionId, FolderId, MeetingId, Kind, Title, FileName, ContentType, SizeBytes, BlobName, Status, DurationSec, CreatedBy, ModifiedBy)
                            OUTPUT INSERTED.Id VALUES (@sub, @fid, @mid, @kind, @title, @fn, @ct, @size, @blob, 'uploading', @dur, @me, @me)`);
                const newId = ins.recordset[0].Id;
                reply(201, {
                    item: shapeItem(await loadItem(pool, a, newId), a, fm),
                    upload: { url: blob.sasUrl(blobName, { permissions: 'cw', minutes: UPLOAD_MINUTES }), blockSize: BLOCK_SIZE, contentType }
                });
                return;
            }
            if (!id) { reply(404, { error: 'Not found' }); return; }
            const row = await loadItem(pool, a, id);
            if (!row || row.CreatedBy !== a.me || row.IsDeleted) { reply(404, { error: 'That upload wasn’t found.' }); return; }
            if (method === 'POST') {
                if (row.Status === 'ready') { reply(200, shapeItem(row, a, fm)); return; }
                const h = await blob.head(row.BlobName);
                if (!h.exists) throw new Problem('The file didn’t reach storage. Please try the upload again.', 409, 'NOT_UPLOADED');
                await pool.request().input('id', sql.Int, id).input('size', sql.BigInt, h.size).query(
                    "UPDATE dbo.LibraryItems SET Status = 'ready', SizeBytes = @size, ModifiedDate = SYSUTCDATETIME() WHERE Id = @id");
                reply(200, shapeItem(await loadItem(pool, a, id), a, fm));
                return;
            }
            if (method === 'DELETE') {
                if (row.Status === 'ready') throw new Problem('That file finished uploading. Delete it instead.', 409);
                await deleteBlobs([row.BlobName], context.log);
                await pool.request().input('id', sql.Int, id).query("DELETE FROM dbo.LibraryItems WHERE Id = @id AND Status = 'uploading'");
                reply(200, { ok: true });
                return;
            }
        }

        // ---------------- a link to open or download a file ----------------
        if (section === 'file' && method === 'GET') {
            if (!blob.configured()) throw new Problem('File storage isn’t set up yet.', 503, 'STORAGE_MISSING');
            const row = id ? await loadItem(pool, a, id) : null;
            if (!row || row.IsDeleted || !row.BlobName || row.Status !== 'ready' || !itemVisible(row, a, fm)) { reply(404, { error: 'That file wasn’t found.' }); return; }
            const download = String(q.download) === '1';
            const ext = extOf(row.FileName);
            let inlineType = has(INLINE_TYPES, ext) ? (INLINE_TYPES[ext] || (String(row.ContentType).startsWith('video/') ? 'video/webm' : 'audio/webm')) : null;
            if (!inlineType && /^(audio|video)\//.test(String(row.ContentType || ''))) inlineType = String(row.ContentType).split(';')[0];
            const inline = !download && !!inlineType;
            const url = blob.sasUrl(row.BlobName, {
                permissions: 'r', minutes: 120,
                contentDisposition: blob.disposition(row.FileName, !inline),
                contentType: inline ? inlineType : (download ? 'application/octet-stream' : undefined)
            });
            reply(200, { url, name: row.FileName, contentType: inline ? inlineType : row.ContentType, size: row.SizeBytes == null ? null : Number(row.SizeBytes), inline, expiresInMinutes: 120 });
            return;
        }

        // ---------------- the calendar ----------------
        if (section === 'calendar') {
            needLink();
            if (method === 'GET' && !rawId) {
                const from = String(q.from || '');
                if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !a.tz) throw new Problem('Send today’s date (from=YYYY-MM-DD) and the time zone (tz).');
                const events = a.view === 'full' ? await libCal.upcoming(pool, a.cal, a.me, a.scope, { from, tz: a.tz }) : [];
                reply(200, { events });
                return;
            }
            if (method === 'POST' && id) {
                const ev = await libCal.loadEvent(pool, a.cal, a.me, id);
                if (!ev || !ev.Visible) throw new Problem('That calendar event wasn’t found on your calendar.', 404);
                const findNotes = async () => {
                    const r = await a.scope.bind(pool.request().input('eid', sql.Int, id)).query(
                        `SELECT TOP 1 m.Id, m.Restricted FROM dbo.Meetings m WHERE m.EventId = @eid AND m.IsDeleted = 0 AND ${a.scope.where('m')} ORDER BY m.Id`);
                    return (r.recordset && r.recordset[0]) || null;
                };
                const opened = (row) => {
                    if (row.Restricted && !a.restricted) throw new Problem('The notes for this meeting are restricted. Ask a manager if you need them.', 403, 'RESTRICTED');
                    reply(200, { id: row.Id, created: false });
                };
                const found = await findNotes();
                if (found) { opened(found); return; }
                needFull();
                const people = await libCal.eventPeople(pool, a.cal, id);
                const sub = a.scope.insertValue();
                const startsAt = a.tz ? libCal.localFromUtc(ev.StartDateTime, a.tz) : localIso(ev.StartDateTime);
                try {
                    const ins = await pool.request().input('sub', sql.Int, sub == null ? null : sub).input('title', sql.NVarChar(MAX_NAME), cleanName(ev.Title) || 'Meeting')
                        .input('starts', sql.DateTime2, startsAt ? dt(startsAt) : null).input('loc', sql.NVarChar(MAX_NAME), cleanName(ev.Location) || null)
                        .input('att', sql.NVarChar(sql.MAX), people.length ? JSON.stringify(people) : null).input('eid', sql.Int, id).input('me', sql.Int, a.me)
                        .query(`INSERT INTO dbo.Meetings (SubscriptionId, Title, StartsAt, Location, Attendees, EventId, CreatedBy, ModifiedBy) OUTPUT INSERTED.Id
                                VALUES (@sub, @title, @starts, @loc, @att, @eid, @me, @me)`);
                    reply(201, { id: ins.recordset[0].Id, created: true });
                } catch (e) {
                    // Someone else opened the notes at the same moment: use theirs.
                    if (!libCal.isDuplicate(e)) throw e;
                    const again = await findNotes();
                    if (!again) throw e;
                    opened(again);
                }
                return;
            }
        }

        // ---------------- trash ----------------
        if (section === 'trash') {
            const mineOrManage = (createdBy, deletedBy) => a.manage || createdBy === a.me || deletedBy === a.me;
            if (method === 'GET') {
                const items = await a.scope.bind(pool.request()).query(`${ITEM_SELECT.replace('i.DeletedAt,', 'i.DeletedAt, i.DeletedBy,')}
                    WHERE i.IsDeleted = 1 AND ${a.scope.where('i')} ORDER BY i.DeletedAt DESC OFFSET 0 ROWS FETCH NEXT 300 ROWS ONLY`);
                const meetings = await a.scope.bind(pool.request()).query(`SELECT TOP 200 m.Id, m.Title, m.StartsAt, m.Restricted, m.CreatedBy, m.DeletedBy, m.DeletedAt
                      FROM dbo.Meetings m WHERE m.IsDeleted = 1 AND ${a.scope.where('m')} ORDER BY m.DeletedAt DESC`);
                const deletedFolders = folders.filter((f) => f.IsDeleted && (!f.Restricted || a.restricted));
                reply(200, {
                    folders: deletedFolders.filter((f) => mineOrManage(f.CreatedBy)).map((f) => ({ type: 'folder', id: f.Id, name: f.Name, deletedAt: f.DeletedAt })),
                    meetings: (meetings.recordset || []).filter((m) => (!m.Restricted || a.restricted) && mineOrManage(m.CreatedBy, m.DeletedBy))
                        .map((m) => ({ type: 'meeting', id: m.Id, name: m.Title, startsAt: localIso(m.StartsAt), deletedAt: m.DeletedAt })),
                    items: (items.recordset || []).filter((r) => (!r.MeetingRestricted || a.restricted) && mineOrManage(r.CreatedBy, r.DeletedBy))
                        .filter((r) => !r.FolderId || !fm.get(r.FolderId).row || !fm.get(r.FolderId).row.Restricted || a.restricted)
                        .map((r) => ({ type: 'item', id: r.Id, name: r.Title, kind: r.Kind, fileName: r.FileName, size: r.SizeBytes == null ? null : Number(r.SizeBytes), deletedAt: r.DeletedAt })),
                    canEmpty: a.manage
                });
                return;
            }
            needFull();
            const type = String(body.type || q.type || '');
            const tid = toId(body.id || q.id);
            const table = { item: 'LibraryItems', meeting: 'Meetings', folder: 'LibraryFolders' }[type];
            async function findDeleted() {
                if (!table || !tid) throw new Problem('Choose what to put back or delete.');
                const r = await a.scope.bind(pool.request().input('id', sql.Int, tid)).query(
                    `SELECT TOP 1 t.Id, t.CreatedBy, t.DeletedBy, t.Restricted AS R${type === 'item' ? ', t.BlobName, t.FolderId, t.MeetingId' : type === 'folder' ? ', t.ParentId' : ''}
                       FROM dbo.${table} t WHERE t.Id = @id AND t.IsDeleted = 1 AND ${a.scope.where('t')}`.replace('t.Restricted AS R', type === 'item' ? 'CAST(0 AS BIT) AS R' : 't.Restricted AS R'));
                const row = r.recordset && r.recordset[0];
                if (!row || (row.R && !a.restricted)) throw new Problem('That isn’t in the trash.', 404);
                if (!mineOrManage(row.CreatedBy, row.DeletedBy)) throw new Problem('Only the person who deleted it, or someone who manages the Library, can do that.', 403, 'PERMISSION_DENIED');
                return row;
            }
            if (method === 'PUT') {
                const row = await findDeleted();
                const r = pool.request().input('id', sql.Int, tid);
                let extra = '';
                // If its folder or meeting is gone, it comes back to the top of the Library.
                if (type === 'item') {
                    const folderGone = row.FolderId && (!fm.get(row.FolderId).row || fm.get(row.FolderId).deleted);
                    let meetingGone = false;
                    if (row.MeetingId) { const m = await loadMeeting(pool, a, row.MeetingId); meetingGone = !m || m.IsDeleted; }
                    if (folderGone || meetingGone) extra = ', FolderId = NULL, MeetingId = NULL';
                }
                if (type === 'folder' && row.ParentId && fm.get(row.ParentId).deleted) extra = ', ParentId = NULL';
                if (type === 'meeting' && a.cal.linkReady) {
                    // If that calendar event got new notes meanwhile, this one comes back without the link.
                    await pool.request().input('id', sql.Int, tid).query(`UPDATE t SET EventId = NULL FROM dbo.Meetings t WHERE t.Id = @id AND t.EventId IS NOT NULL
                        AND EXISTS (SELECT 1 FROM dbo.Meetings m WHERE m.EventId = t.EventId AND m.Id <> t.Id AND m.IsDeleted = 0
                            AND (m.SubscriptionId = t.SubscriptionId OR (m.SubscriptionId IS NULL AND t.SubscriptionId IS NULL)))`);
                }
                await r.query(`UPDATE dbo.${table} SET IsDeleted = 0, DeletedAt = NULL, DeletedBy = NULL${extra} WHERE Id = @id`);
                reply(200, { ok: true, movedToTop: !!extra });
                return;
            }
            if (method === 'DELETE') {
                if (String(q.all) === '1') {
                    if (!a.manage) throw new Problem('Only people who manage the Library can empty the trash.', 403, 'PERMISSION_DENIED');
                    const it = await a.scope.bind(pool.request()).query(`SELECT i.Id, i.BlobName FROM dbo.LibraryItems i WHERE i.IsDeleted = 1 AND ${a.scope.where('i')}`);
                    const ids = (it.recordset || []).map((r) => r.Id);
                    const gone = await purge(pool, a, folders, { items: ids, meetings: null, folders: null, all: true }, context.log);
                    reply(200, Object.assign({ ok: true }, gone));
                    return;
                }
                const row = await findDeleted();
                const gone = await purge(pool, a, folders, { [type + 's']: [tid] }, context.log);
                reply(200, Object.assign({ ok: true }, gone, { id: row.Id }));
                return;
            }
        }

        reply(405, { error: 'Method not allowed' });
    } catch (err) {
        if (err instanceof Problem) { reply(err.status, { error: err.message, code: err.code }); return; }
        context.log.error('Library error:', err);
        reply(500, { error: 'Something went wrong in the Library. Please try again.' });
    }
};

// Delete for good: items (and their files), meetings with their items, folders with everything inside.
async function purge(pool, a, folders, what, log) {
    const folderIds = new Set();
    if (what.all) folders.filter((f) => f.IsDeleted).forEach((f) => folderIds.add(f.Id));
    (what.folders || []).forEach((id) => folderIds.add(id));
    // Everything inside those folders, at any depth.
    let grew = true;
    while (grew) {
        grew = false;
        folders.forEach((f) => { if (f.ParentId && folderIds.has(f.ParentId) && !folderIds.has(f.Id)) { folderIds.add(f.Id); grew = true; } });
    }
    const meetingIds = new Set(what.meetings || []);
    if (what.all) {
        const m = await a.scope.bind(pool.request()).query(`SELECT m.Id FROM dbo.Meetings m WHERE m.IsDeleted = 1 AND ${a.scope.where('m')}`);
        (m.recordset || []).forEach((r) => meetingIds.add(r.Id));
    }
    const itemIds = new Set(what.items || []);
    const scopeParams = (r) => a.scope.bind(r);
    if (folderIds.size || meetingIds.size) {
        const r = scopeParams(pool.request());
        const fIds = Array.from(folderIds), mIds = Array.from(meetingIds);
        fIds.forEach((v, i) => r.input(`pf${i}`, sql.Int, v));
        mIds.forEach((v, i) => r.input(`pm${i}`, sql.Int, v));
        const conds = [];
        if (fIds.length) conds.push(`i.FolderId IN (${fIds.map((_, i) => `@pf${i}`).join(', ')})`);
        if (mIds.length) conds.push(`i.MeetingId IN (${mIds.map((_, i) => `@pm${i}`).join(', ')})`);
        const inside = await r.query(`SELECT i.Id FROM dbo.LibraryItems i WHERE (${conds.join(' OR ')}) AND ${a.scope.where('i')}`);
        (inside.recordset || []).forEach((row) => itemIds.add(row.Id));
    }
    const items = Array.from(itemIds);
    let files = 0;
    for (let i = 0; i < items.length; i += 200) {
        const chunk = items.slice(i, i + 200);
        const r = pool.request();
        chunk.forEach((v, j) => r.input(`d${j}`, sql.Int, v));
        const list = `(${chunk.map((_, j) => `@d${j}`).join(', ')})`;
        const rows = await r.query(`SELECT BlobName FROM dbo.LibraryItems WHERE Id IN ${list}`);
        const names = (rows.recordset || []).map((x) => x.BlobName).filter(Boolean);
        await deleteBlobs(names, log);
        files += names.length;
        const d = pool.request();
        chunk.forEach((v, j) => d.input(`d${j}`, sql.Int, v));
        await d.query(`DELETE FROM dbo.LibraryItems WHERE Id IN ${list}`);
    }
    for (const mid of meetingIds) await pool.request().input('id', sql.Int, mid).query('DELETE FROM dbo.Meetings WHERE Id = @id');
    // Deepest folders first.
    const depth = (id) => { let d = 0; let f = folders.find((x) => x.Id === id); while (f && f.ParentId && d < 60) { d += 1; f = folders.find((x) => x.Id === f.ParentId); } return d; };
    for (const fid of Array.from(folderIds).sort((x, y) => depth(y) - depth(x))) await pool.request().input('id', sql.Int, fid).query('DELETE FROM dbo.LibraryFolders WHERE Id = @id');
    return { items: items.length, files, meetings: meetingIds.size, folders: folderIds.size };
}

module.exports = require('../shared/auth').withAuth(module.exports);
module.exports._slug = slug;
