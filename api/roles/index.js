const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');

// Job roles (Manage Roles: name, duties, responsibilities, file) belong to one office.
// Each office sees and edits only its own (see shared/office.js).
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

    try {
        const pool = await getPool();
        const scope = await listScope(pool, req, 'Roles');
        const id = req.params.id;
        const notFound = () => { context.res = { status: 404, headers, body: { error: 'Role not found' } }; };

        if (req.method === 'GET') {
            if (id) {
                const result = await scope.bind(pool.request().input('id', sql.Int, id))
                    .query(`SELECT * FROM Roles WHERE Id = @id AND IsActive = 1 AND ${scope.where()}`);
                context.res = { status: 200, headers, body: result.recordset[0] || null };
            } else {
                const result = await scope.bind(pool.request())
                    .query(`SELECT * FROM Roles WHERE IsActive = 1 AND ${scope.where()} ORDER BY RoleName`);
                context.res = { status: 200, headers, body: result.recordset };
            }
            return;
        }

        if (!scope.canWrite) {
            context.res = { status: 403, headers, body: { error: 'Your account is not linked to an office yet.' } };
            return;
        }

        const body = req.body || {};
        const withFields = (request) => request
            .input('roleName', sql.NVarChar, body.roleName || '')
            .input('description', sql.NVarChar, body.description || '')
            .input('duties', sql.NVarChar, body.duties || '')
            .input('responsibilities', sql.NVarChar, body.responsibilities || '')
            .input('fileUrl', sql.NVarChar, body.fileUrl || '')
            .input('fileName', sql.NVarChar, body.fileName || '');

        if (req.method === 'POST') {
            const request = withFields(pool.request()).input('isActive', sql.Bit, 1);
            if (scope.enabled) request.input('subscriptionId', sql.Int, scope.insertValue());
            const result = await request.query(`INSERT INTO Roles (RoleName, Description, Duties, Responsibilities, FileUrl, FileName, IsActive, CreatedDate${scope.enabled ? ', SubscriptionId' : ''})
                OUTPUT INSERTED.Id VALUES (@roleName, @description, @duties, @responsibilities, @fileUrl, @fileName, @isActive, GETDATE()${scope.enabled ? ', @subscriptionId' : ''})`);
            context.res = { status: 201, headers, body: { id: result.recordset[0].Id, message: 'Role created successfully' } };
        } else if (req.method === 'PUT' && id) {
            const result = await scope.bind(withFields(pool.request().input('id', sql.Int, id)))
                .query(`UPDATE Roles SET RoleName=@roleName, Description=@description, Duties=@duties, Responsibilities=@responsibilities, FileUrl=@fileUrl, FileName=@fileName, ModifiedDate=GETDATE() WHERE Id=@id AND ${scope.where()}`);
            if (!result.rowsAffected[0]) return notFound();
            context.res = { status: 200, headers, body: { message: 'Role updated successfully' } };
        } else if (req.method === 'DELETE' && id) {
            const result = await scope.bind(pool.request().input('id', sql.Int, id))
                .query(`UPDATE Roles SET IsActive = 0, ModifiedDate = GETDATE() WHERE Id = @id AND ${scope.where()}`);
            if (!result.rowsAffected[0]) return notFound();
            context.res = { status: 200, headers, body: { message: 'Role deleted successfully' } };
        } else {
            context.res = { status: 405, headers, body: { error: 'Method not allowed' } };
        }
    } catch (err) {
        context.log.error('Database error:', err);
        context.res = { status: 500, headers, body: { error: err.message } };
    }
};

module.exports = require('../shared/auth').withAuth(require('../shared/permissions').guardMethods(module.exports, { POST: ['users', 'manage_permissions'], PUT: ['users', 'manage_permissions'], DELETE: ['users', 'manage_permissions'] }));
