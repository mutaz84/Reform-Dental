const { sql, getPool } = require('../shared/database');
const { listScope } = require('../shared/office');

// Categories belong to one office: each office sees and edits only its own (see shared/office.js).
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
        const scope = await listScope(pool, req, 'Categories');
        const id = req.params.id;
        const notFound = () => { context.res = { status: 404, headers, body: { error: 'Category not found' } }; };

        if (req.method === 'GET') {
            // Optional query param: ?type=equipment|instruments|supplies
            const categoryType = req.query.type;
            if (id) {
                const result = await scope.bind(pool.request().input('id', sql.Int, id))
                    .query(`SELECT * FROM Categories WHERE Id = @id AND ${scope.where()}`);
                context.res = { status: 200, headers, body: result.recordset[0] || null };
            } else if (categoryType) {
                const result = await scope.bind(pool.request().input('categoryType', sql.NVarChar, categoryType))
                    .query(`SELECT * FROM Categories WHERE CategoryType = @categoryType AND IsActive = 1 AND ${scope.where()} ORDER BY SortOrder, Name`);
                context.res = { status: 200, headers, body: result.recordset };
            } else {
                const result = await scope.bind(pool.request())
                    .query(`SELECT * FROM Categories WHERE IsActive = 1 AND ${scope.where()} ORDER BY CategoryType, SortOrder, Name`);
                context.res = { status: 200, headers, body: result.recordset };
            }
            return;
        }

        if (!scope.canWrite) {
            context.res = { status: 403, headers, body: { error: 'Your account is not linked to an office yet.' } };
            return;
        }

        if (req.method === 'POST') {
            const body = req.body || {};
            const office = scope.insertValue();
            const request = pool.request()
                .input('name', sql.NVarChar, body.name)
                .input('categoryType', sql.NVarChar, body.categoryType)
                .input('description', sql.NVarChar, body.description || null)
                .input('sortOrder', sql.Int, body.sortOrder || 0);
            if (scope.enabled) request.input('subscriptionId', sql.Int, office);
            const result = await request.query(`INSERT INTO Categories (Name, CategoryType, Description, SortOrder${scope.enabled ? ', SubscriptionId' : ''})
                        OUTPUT INSERTED.Id VALUES (@name, @categoryType, @description, @sortOrder${scope.enabled ? ', @subscriptionId' : ''})`);
            context.res = { status: 201, headers, body: { id: result.recordset[0].Id } };
        } else if (req.method === 'PUT' && id) {
            const body = req.body || {};
            const result = await scope.bind(pool.request()
                .input('id', sql.Int, id)
                .input('name', sql.NVarChar, body.name)
                .input('categoryType', sql.NVarChar, body.categoryType)
                .input('description', sql.NVarChar, body.description || null)
                .input('sortOrder', sql.Int, body.sortOrder || 0)
                .input('isActive', sql.Bit, body.isActive !== false ? 1 : 0))
                .query(`UPDATE Categories SET Name=@name, CategoryType=@categoryType, Description=@description, SortOrder=@sortOrder, IsActive=@isActive, ModifiedDate=GETUTCDATE() WHERE Id=@id AND ${scope.where()}`);
            if (!result.rowsAffected[0]) return notFound();
            context.res = { status: 200, headers, body: { message: 'Category updated' } };
        } else if (req.method === 'DELETE' && id) {
            const result = await scope.bind(pool.request().input('id', sql.Int, id))
                .query(`UPDATE Categories SET IsActive = 0, ModifiedDate=GETUTCDATE() WHERE Id = @id AND ${scope.where()}`);
            if (!result.rowsAffected[0]) return notFound();
            context.res = { status: 200, headers, body: { message: 'Category deleted' } };
        } else {
            context.res = { status: 405, headers, body: { error: 'Method not allowed' } };
        }
    } catch (err) {
        context.log.error('Database error:', err);
        context.res = { status: 500, headers, body: { error: err.message } };
    }
};

module.exports = require('../shared/auth').withAuth(module.exports);
