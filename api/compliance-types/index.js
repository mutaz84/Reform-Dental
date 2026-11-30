const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');

// Compliance types belong to one office: each office sees and edits only its own
// (see shared/office.js). A new office starts with none.
async function getTableColumns(pool, tableName) {
    const result = await pool.request()
        .input('tableName', sql.NVarChar(128), tableName)
        .query(`
SELECT COLUMN_NAME
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_NAME = @tableName`);

    return new Set((result.recordset || []).map((row) => String(row.COLUMN_NAME || '').toLowerCase()));
}

function hasColumn(columns, name) {
    return columns.has(String(name).toLowerCase());
}

function normalizeTypeRecord(row) {
    if (!row || typeof row !== 'object') {
        return row;
    }

    return {
        ...row,
        id: row.id ?? row.Id,
        name: row.name ?? row.Name,
        sortOrder: row.sortOrder ?? row.SortOrder,
        isActive: row.isActive ?? row.IsActive
    };
}

module.exports = async function (context, req) {
    const headers = {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-User-Id'
    };

    if (req.method === 'OPTIONS') {
        context.res = { status: 204, headers };
        return;
    }

    let pool;
    try {
        pool = await getPool();

        const typeColumns = await getTableColumns(pool, 'ComplianceTypes');
        const hasTypesTable = typeColumns.size > 0;

        const id = req.params.id ? Number.parseInt(req.params.id, 10) : null;
        const scope = hasTypesTable ? await listScope(pool, req, 'ComplianceTypes') : null;
        if (scope && req.method !== 'GET' && !scope.canWrite) {
            context.res = { status: 403, headers, body: { error: 'Your account is not linked to an office yet.' } };
            return;
        }

        if (req.method === 'GET') {
            if (!hasTypesTable) {
                context.res = { status: 200, headers, body: [] };
                return;
            }

            const hasIsActive = hasColumn(typeColumns, 'IsActive');
            const whereActive = hasIsActive ? ' AND IsActive = 1' : '';

            if (id) {
                const result = await scope.bind(pool.request()
                    .input('id', sql.Int, id))
                    .query(`SELECT * FROM ComplianceTypes WHERE Id = @id${whereActive} AND ${scope.where()}`);

                context.res = {
                    status: result.recordset.length ? 200 : 404,
                    headers,
                    body: result.recordset.length ? normalizeTypeRecord(result.recordset[0]) : { error: 'Compliance type not found' }
                };
                return;
            }

            const result = await scope.bind(pool.request())
                .query(`SELECT * FROM ComplianceTypes WHERE ${hasIsActive ? 'IsActive = 1 AND ' : ''}${scope.where()} ORDER BY ${hasColumn(typeColumns, 'SortOrder') ? 'SortOrder, ' : ''}Name`);
            context.res = { status: 200, headers, body: (result.recordset || []).map(normalizeTypeRecord) };
            return;
        }

        if (req.method === 'POST') {
            if (!hasTypesTable) {
                context.res = { status: 501, headers, body: { error: 'ComplianceTypes table does not exist in database.' } };
                return;
            }
            const body = req.body || {};
            const request = pool.request()
                .input('name', sql.NVarChar(200), body.name || '')
                .input('sortOrder', sql.Int, Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0);

            if (hasColumn(typeColumns, 'Category')) {
                request.input('category', sql.NVarChar(100), body.category || 'General');
            }

            const insertColumns = ['Name'];
            const insertValues = ['@name'];
            if (hasColumn(typeColumns, 'Category')) {
                insertColumns.push('Category');
                insertValues.push('@category');
            }
            if (hasColumn(typeColumns, 'SortOrder')) {
                insertColumns.push('SortOrder');
                insertValues.push('@sortOrder');
            }
            if (scope.enabled) {
                request.input('subscriptionId', sql.Int, scope.insertValue());
                insertColumns.push('SubscriptionId');
                insertValues.push('@subscriptionId');
            }

            const result = await request.query(`
INSERT INTO ComplianceTypes (${insertColumns.join(', ')})
OUTPUT INSERTED.*
VALUES (${insertValues.join(', ')})`);

            context.res = { status: 201, headers, body: normalizeTypeRecord(result.recordset[0]) };
            return;
        }

        if (req.method === 'PUT' && id) {
            if (!hasTypesTable) {
                context.res = { status: 501, headers, body: { error: 'ComplianceTypes table does not exist in database.' } };
                return;
            }
            const body = req.body || {};
            const request = pool.request()
                .input('id', sql.Int, id)
                .input('name', sql.NVarChar(200), body.name || '');

            const updates = ['Name=@name'];
            if (hasColumn(typeColumns, 'Category')) {
                request.input('category', sql.NVarChar(100), body.category || 'General');
                updates.push('Category=@category');
            }
            if (hasColumn(typeColumns, 'SortOrder')) {
                request.input('sortOrder', sql.Int, Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0);
                updates.push('SortOrder=@sortOrder');
            }
            if (hasColumn(typeColumns, 'IsActive')) {
                request.input('isActive', sql.Bit, body.isActive === false ? 0 : 1);
                updates.push('IsActive=@isActive');
            }
            if (hasColumn(typeColumns, 'ModifiedDate')) {
                updates.push('ModifiedDate=SYSUTCDATETIME()');
            }

            const updated = await scope.bind(request).query(`UPDATE ComplianceTypes SET ${updates.join(', ')} WHERE Id=@id AND ${scope.where()}`);
            if (!updated.rowsAffected[0]) {
                context.res = { status: 404, headers, body: { error: 'Compliance type not found' } };
                return;
            }

            context.res = { status: 200, headers, body: { message: 'Compliance type updated' } };
            return;
        }

        if (req.method === 'DELETE' && id) {
            if (!hasTypesTable) {
                context.res = { status: 501, headers, body: { error: 'ComplianceTypes table does not exist in database.' } };
                return;
            }

            const request = scope.bind(pool.request().input('id', sql.Int, id));
            let removed;
            if (hasColumn(typeColumns, 'IsActive')) {
                const setParts = ['IsActive = 0'];
                if (hasColumn(typeColumns, 'ModifiedDate')) {
                    setParts.push('ModifiedDate = SYSUTCDATETIME()');
                }
                removed = await request.query(`UPDATE ComplianceTypes SET ${setParts.join(', ')} WHERE Id = @id AND ${scope.where()}`);
            } else {
                removed = await request.query(`DELETE FROM ComplianceTypes WHERE Id = @id AND ${scope.where()}`);
            }
            if (!removed.rowsAffected[0]) {
                context.res = { status: 404, headers, body: { error: 'Compliance type not found' } };
                return;
            }

            context.res = { status: 200, headers, body: { message: 'Compliance type deleted' } };
            return;
        }

        context.res = { status: 405, headers, body: { error: 'Method not allowed' } };
    } catch (err) {
        context.log.error('Compliance type API error:', err);
        context.res = { status: 500, headers, body: { error: err.message } };
    }
};

module.exports = require('../shared/auth').withAuth(module.exports);
