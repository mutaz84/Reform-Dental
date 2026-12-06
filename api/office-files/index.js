// Office files: building documents each office keeps (plumbing, electrical, HVAC,
// architectural, fire system plans...). Stored per office (house or office-<subscriptionId>).
//   GET    /api/office-files            -> list (no file data)
//   GET    /api/office-files/{fileId}   -> one file with data
//   POST   /api/office-files            -> { name, mimeType, data (data: URL), fileName } add a file
//   DELETE /api/office-files/{fileId}   -> remove a file
const crypto = require('crypto');
const { sql, getPool } = require('../shared/database');
const { officeContext } = require('../shared/office');

const MAX_DATA_CHARS = 2.8 * 1024 * 1024; // ~2 MB file as a data URL
const MANAGER_ROLES = new Set(['admin', 'owner', 'manager', 'administrator', 'superadmin']);

function clean(value, maxLen) {
    if (value == null) return '';
    return String(value).trim().slice(0, maxLen);
}

async function ensureTable(pool) {
    await pool.request().query(`
        IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='OfficeFiles' AND xtype='U')
        BEGIN
            CREATE TABLE OfficeFiles (
                Id INT IDENTITY(1,1) PRIMARY KEY,
                FileId NVARCHAR(64) NOT NULL,
                OfficeKey NVARCHAR(64) NOT NULL,
                Name NVARCHAR(200) NOT NULL,
                FileName NVARCHAR(300) NULL,
                MimeType NVARCHAR(100) NULL,
                SizeBytes INT NULL,
                Data NVARCHAR(MAX) NOT NULL,
                UploadedBy INT NULL,
                UploadedAt DATETIME2 DEFAULT GETUTCDATE(),
                CONSTRAINT UQ_OfficeFiles_FileId UNIQUE (FileId)
            );
            CREATE INDEX IX_OfficeFiles_OfficeKey ON OfficeFiles (OfficeKey);
        END
    `);
}

async function canManage(pool, userId) {
    if (!userId) return false;
    try {
        const r = await pool.request().input('id', sql.Int, userId)
            .query('SELECT TOP 1 Role FROM Users WHERE Id = @id');
        const role = String((r.recordset[0] || {}).Role || '').trim().toLowerCase();
        return MANAGER_ROLES.has(role);
    } catch (_) {
        return false;
    }
}

module.exports = async function (context, req) {
    const headers = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-User-Id, X-Auth-Token'
    };
    if (req.method === 'OPTIONS') { context.res = { status: 204, headers }; return; }

    try {
        const pool = await getPool();
        await ensureTable(pool);
        const office = await officeContext(pool, req);
        if (!office || office.subscriptionId === -1 || !office.key) {
            context.res = { status: 403, headers, body: { error: 'Your account is not linked to an office yet.' } };
            return;
        }
        const officeKey = office.key;
        const fileId = clean(req.params && req.params.fileId, 64);

        if (req.method === 'GET') {
            if (!fileId) {
                const r = await pool.request().input('office', sql.NVarChar(64), officeKey)
                    .query(`SELECT FileId, Name, FileName, MimeType, SizeBytes, UploadedAt
                              FROM OfficeFiles WHERE OfficeKey = @office ORDER BY Name, UploadedAt`);
                context.res = { status: 200, headers, body: r.recordset };
                return;
            }
            const r = await pool.request()
                .input('office', sql.NVarChar(64), officeKey)
                .input('fileId', sql.NVarChar(64), fileId)
                .query(`SELECT FileId, Name, FileName, MimeType, SizeBytes, UploadedAt, Data
                          FROM OfficeFiles WHERE OfficeKey = @office AND FileId = @fileId`);
            if (!r.recordset.length) { context.res = { status: 404, headers, body: { error: 'File not found.' } }; return; }
            context.res = { status: 200, headers, body: r.recordset[0] };
            return;
        }

        if (!(await canManage(pool, office.userId))) {
            context.res = { status: 403, headers, body: { error: 'Only managers and admins can change office files.' } };
            return;
        }

        if (req.method === 'POST') {
            const body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body) || {};
            const name = clean(body.name, 200);
            const fileName = clean(body.fileName, 300);
            const data = String(body.data || '').trim();
            const mimeMatch = /^data:([^;,]+)[;,]/i.exec(data);
            const mimeType = clean(body.mimeType || (mimeMatch && mimeMatch[1]) || '', 100).toLowerCase();
            if (!name) { context.res = { status: 400, headers, body: { error: 'Please give the file a name.' } }; return; }
            if (!/^data:(application\/pdf|image\/)/i.test(data)) {
                context.res = { status: 400, headers, body: { error: 'Please upload a PDF or an image.' } };
                return;
            }
            if (data.length > MAX_DATA_CHARS) {
                context.res = { status: 413, headers, body: { error: 'That file is too large. Please keep it under 2 MB.' } };
                return;
            }
            const sizeBytes = Math.round((data.length - data.indexOf(',') - 1) * 0.75);
            const newId = crypto.randomUUID();
            await pool.request()
                .input('fileId', sql.NVarChar(64), newId)
                .input('office', sql.NVarChar(64), officeKey)
                .input('name', sql.NVarChar(200), name)
                .input('fileName', sql.NVarChar(300), fileName || null)
                .input('mime', sql.NVarChar(100), mimeType || null)
                .input('size', sql.Int, sizeBytes)
                .input('data', sql.NVarChar(sql.MAX), data)
                .input('by', sql.Int, office.userId || null)
                .query(`INSERT INTO OfficeFiles (FileId, OfficeKey, Name, FileName, MimeType, SizeBytes, Data, UploadedBy)
                        VALUES (@fileId, @office, @name, @fileName, @mime, @size, @data, @by)`);
            context.res = { status: 200, headers, body: { success: true, fileId: newId } };
            return;
        }

        if (req.method === 'DELETE') {
            if (!fileId) { context.res = { status: 400, headers, body: { error: 'fileId is required.' } }; return; }
            const r = await pool.request()
                .input('office', sql.NVarChar(64), officeKey)
                .input('fileId', sql.NVarChar(64), fileId)
                .query('DELETE FROM OfficeFiles WHERE OfficeKey = @office AND FileId = @fileId; SELECT @@ROWCOUNT AS n');
            const n = (r.recordset && r.recordset[0] && r.recordset[0].n) || 0;
            context.res = { status: n ? 200 : 404, headers, body: n ? { success: true } : { error: 'File not found.' } };
            return;
        }

        context.res = { status: 405, headers, body: { error: 'Method not allowed.' } };
    } catch (error) {
        if (context.log) context.log.error('Office files API error:', error);
        context.res = { status: 500, headers, body: { error: error.message || 'Server error' } };
    }
};

module.exports = require('../shared/auth').withAuth(module.exports);
