'use strict';

const crypto = require('crypto');
const { sql, getPool } = require('../shared/database');
const { CORS_HEADERS } = require('../shared/auth');
const N = require('../shared/notes');

// Photos on sticky notes (a broken part, a delivery slip).
//   POST   /api/note-photos         { noteId, name, data (base64) } -> { photo: { key, name, size, type } }
//   GET    /api/note-photos/{key}   -> the picture, for whoever can see the note
//   DELETE /api/note-photos/{key}   for whoever can change the note
// Photos only (JPEG, PNG, WebP), up to 5 MB each and 6 per note. The app shrinks big photos first.

const KEY = /^np_[A-Za-z0-9_-]{10,40}$/;
const MAX_FILE = 5 * 1024 * 1024;
const MAX_PER_NOTE = 6;

function sniff(buf) {
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.length >= 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
    return null;
}
function cleanName(name, type) {
    let n = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').trim().slice(0, 150);
    if (!n) n = 'photo';
    const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[type];
    if (!/\.[A-Za-z0-9]{2,5}$/.test(n)) n += ext;
    return n;
}
function parseBody(body) {
    if (body == null) return {};
    if (typeof body === 'string') { try { const p = JSON.parse(body); return p && typeof p === 'object' ? p : {}; } catch (_) { return {}; } }
    return typeof body === 'object' ? body : {};
}

module.exports = async function (context, req) {
    const headers = Object.assign({}, CORS_HEADERS, { 'Cache-Control': 'no-store' });
    const reply = (status, body) => { context.res = { status, headers, body }; };
    if (req.method === 'OPTIONS') { context.res = { status: 204, headers }; return; }

    try {
        const pool = await getPool();
        const { ready, hasFiles } = await N.notesReady(pool);
        if (!ready || !hasFiles) {
            reply(503, { error: 'Photos on notes need a one-time database update. Run database/sticky-notes-migration.sql.', code: 'NOTES_MISSING' });
            return;
        }
        const access = await N.notesAccess(pool, req);
        if (!access.me) { reply(401, { error: 'Please sign in again.' }); return; }
        const key = String((context.bindingData && context.bindingData.key) || (req.params && req.params.key) || '').trim();

        if (req.method === 'POST' && !key) {
            const body = parseBody(req.body);
            const noteId = Number.parseInt(body.noteId, 10);
            const row = noteId > 0 ? await N.loadNoteRow(pool, access, noteId) : null;
            if (!row || row.IsDeleted) { reply(404, { error: 'That note isn’t there anymore.' }); return; }
            if (!N.canEditRow(access, row)) { reply(403, { error: "You can't add photos to this note.", code: 'PERMISSION_DENIED' }); return; }
            const data = typeof body.data === 'string' ? body.data.replace(/^data:[^,]*,/, '') : '';
            if (!data || data.length > Math.ceil(MAX_FILE / 3) * 4 + 8) { reply(413, { error: 'That photo is too big. Photos can be up to 5 MB.' }); return; }
            const buf = Buffer.from(data, 'base64');
            if (!buf.length) { reply(400, { error: 'That photo couldn’t be read.' }); return; }
            if (buf.length > MAX_FILE) { reply(413, { error: 'That photo is too big. Photos can be up to 5 MB.' }); return; }
            const type = sniff(buf);
            if (!type) { reply(415, { error: 'Only photos (JPEG, PNG or WebP) can be added.' }); return; }
            const count = await pool.request().input('nid', sql.Int, noteId).query('SELECT COUNT(*) AS Total FROM dbo.StickyNoteFiles WHERE NoteId = @nid');
            if ((count.recordset && count.recordset[0] && count.recordset[0].Total) >= MAX_PER_NOTE) {
                reply(409, { error: `A note can have up to ${MAX_PER_NOTE} photos.` });
                return;
            }
            const fileKey = 'np_' + crypto.randomBytes(15).toString('base64url');
            const name = cleanName(body.name, type);
            await pool.request()
                .input('fk', sql.NVarChar(40), fileKey)
                .input('nid', sql.Int, noteId)
                .input('sub', sql.Int, row.SubscriptionId == null ? null : row.SubscriptionId)
                .input('name', sql.NVarChar(200), name)
                .input('type', sql.NVarChar(100), type)
                .input('size', sql.Int, buf.length)
                .input('content', sql.VarBinary(sql.MAX), buf)
                .input('me', sql.Int, access.me)
                .query(`INSERT INTO dbo.StickyNoteFiles (FileKey, NoteId, SubscriptionId, FileName, ContentType, SizeBytes, Content, CreatedBy)
                        VALUES (@fk, @nid, @sub, @name, @type, @size, @content, @me)`);
            await pool.request().input('nid', sql.Int, noteId).input('me', sql.Int, access.me)
                .query('UPDATE dbo.StickyNotes SET ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @nid');
            reply(200, { photo: { key: fileKey, name, size: buf.length, type } });
            return;
        }

        if (!KEY.test(key)) { reply(404, { error: 'Not found' }); return; }
        const found = await pool.request().input('fk', sql.NVarChar(40), key).query(
            'SELECT TOP 1 Id, NoteId, FileName, ContentType, SizeBytes FROM dbo.StickyNoteFiles WHERE FileKey = @fk');
        const file = found.recordset && found.recordset[0];
        const row = file ? await N.loadNoteRow(pool, access, file.NoteId) : null;
        if (!file || !row) { reply(404, { error: 'Not found' }); return; }

        if (req.method === 'GET') {
            const content = await pool.request().input('id', sql.Int, file.Id).query('SELECT Content FROM dbo.StickyNoteFiles WHERE Id = @id');
            const bytes = content.recordset && content.recordset[0] && content.recordset[0].Content;
            if (!bytes) { reply(404, { error: 'Not found' }); return; }
            const type = ['image/jpeg', 'image/png', 'image/webp'].includes(file.ContentType) ? file.ContentType : 'application/octet-stream';
            context.res = {
                status: 200,
                isRaw: true,
                headers: Object.assign({}, CORS_HEADERS, {
                    'Content-Type': type,
                    'Content-Length': String(bytes.length),
                    'Content-Disposition': `inline; filename="${String(file.FileName || 'photo').replace(/[^A-Za-z0-9._ -]/g, '_')}"`,
                    'X-Content-Type-Options': 'nosniff',
                    'Content-Security-Policy': "default-src 'none'; img-src 'self' data: blob:; sandbox",
                    'Cache-Control': 'private, max-age=86400'
                }),
                body: Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
            };
            return;
        }

        if (req.method === 'DELETE') {
            if (!N.canEditRow(access, row)) { reply(403, { error: "You can't remove photos from this note.", code: 'PERMISSION_DENIED' }); return; }
            await pool.request().input('id', sql.Int, file.Id).query('DELETE FROM dbo.StickyNoteFiles WHERE Id = @id');
            await pool.request().input('nid', sql.Int, file.NoteId).input('me', sql.Int, access.me)
                .query('UPDATE dbo.StickyNotes SET ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @me WHERE Id = @nid');
            reply(200, { ok: true });
            return;
        }

        reply(405, { error: 'Method not allowed' });
    } catch (err) {
        context.log.error('Note photos error:', err && err.message);
        reply(500, { error: 'Something went wrong with that photo. Please try again.' });
    }
};

module.exports = require('../shared/auth').withAuth(module.exports);
module.exports._sniff = sniff;
