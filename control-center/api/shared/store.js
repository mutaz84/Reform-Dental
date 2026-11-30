'use strict';

// Data access for the Control Center. Two versions with the same functions:
// SQL (production, CONTROL_DB_CONNECTION is a connection string) and in-memory
// (CONTROL_DB_CONNECTION=memory, for local runs and tests only).

const OFFICE_COLUMNS = ['Name', 'Slug', 'OwnerFirstName', 'OwnerLastName', 'OwnerEmail', 'OwnerPhone', 'City', 'State', 'PlanId', 'TrialDays', 'Notes'];
const FIELD_TO_COLUMN = {
    name: 'Name', slug: 'Slug', ownerFirstName: 'OwnerFirstName', ownerLastName: 'OwnerLastName', ownerEmail: 'OwnerEmail',
    ownerPhone: 'OwnerPhone', city: 'City', state: 'State', planId: 'PlanId', trialDays: 'TrialDays', notes: 'Notes'
};
const PLAN_FIELD_TO_COLUMN = { name: 'Name', description: 'Description', monthlyPrice: 'MonthlyPrice', trialDays: 'TrialDays', isActive: 'IsActive', sortOrder: 'SortOrder' };

function iso(v) { return v ? new Date(v).toISOString() : null; }
function officeFromRow(r) {
    if (!r) return null;
    return {
        id: r.Id, name: r.Name, slug: r.Slug, ownerFirstName: r.OwnerFirstName, ownerLastName: r.OwnerLastName, ownerEmail: r.OwnerEmail,
        ownerPhone: r.OwnerPhone || null, city: r.City || null, state: r.State || null, planId: r.PlanId, planName: r.PlanName || null,
        trialDays: r.TrialDays, status: r.Status, notes: r.Notes || null, siteUrl: r.SiteUrl || null, siteName: r.SiteName || null,
        databaseName: r.DatabaseName || null, trialEndsAt: iso(r.TrialEndsAt), createdAt: iso(r.CreatedAt), createdBy: r.CreatedBy || null, updatedAt: iso(r.UpdatedAt)
    };
}
function planFromRow(r) {
    if (!r) return null;
    return {
        id: r.Id, name: r.Name, description: r.Description || null, monthlyPrice: Number(r.MonthlyPrice), trialDays: r.TrialDays,
        stripePriceId: r.StripePriceId || null, isActive: !!r.IsActive, sortOrder: r.SortOrder, officeCount: r.OfficeCount || 0,
        createdAt: iso(r.CreatedAt), updatedAt: iso(r.UpdatedAt)
    };
}
function eventFromRow(r) { return { id: r.Id, at: iso(r.At), actor: r.Actor || null, type: r.Type, message: r.Message }; }

// ---------------------------------------------------------------- SQL
function sqlStore(connectionString) {
    const sql = require('mssql');
    let poolPromise = null;
    const pool = () => {
        if (!poolPromise) {
            poolPromise = new sql.ConnectionPool(connectionString).connect().catch((err) => { poolPromise = null; throw err; });
        }
        return poolPromise;
    };
    const TYPES = {
        Name: sql.NVarChar(150), Slug: sql.NVarChar(30), OwnerFirstName: sql.NVarChar(80), OwnerLastName: sql.NVarChar(80), OwnerEmail: sql.NVarChar(254),
        OwnerPhone: sql.NVarChar(40), City: sql.NVarChar(80), State: sql.NVarChar(40), PlanId: sql.Int, TrialDays: sql.Int, Notes: sql.NVarChar(2000),
        Description: sql.NVarChar(500), MonthlyPrice: sql.Decimal(10, 2), IsActive: sql.Bit, SortOrder: sql.Int
    };

    const OFFICE_SELECT = `SELECT o.*, p.Name AS PlanName FROM dbo.Offices o JOIN dbo.Plans p ON p.Id = o.PlanId`;

    return {
        kind: 'sql',
        async listPlans() {
            const r = await (await pool()).request().query(`SELECT p.*, (SELECT COUNT(*) FROM dbo.Offices o WHERE o.PlanId = p.Id) AS OfficeCount FROM dbo.Plans p ORDER BY p.SortOrder, p.Name`);
            return r.recordset.map(planFromRow);
        },
        async getPlan(id) {
            const r = await (await pool()).request().input('id', sql.Int, id).query('SELECT * FROM dbo.Plans WHERE Id = @id');
            return planFromRow(r.recordset[0]);
        },
        async planNameTaken(name, exceptId) {
            const r = await (await pool()).request().input('name', sql.NVarChar(100), name).input('except', sql.Int, exceptId || 0)
                .query('SELECT COUNT(*) AS N FROM dbo.Plans WHERE Name = @name AND Id <> @except');
            return r.recordset[0].N > 0;
        },
        async createPlan(v) {
            const r = await (await pool()).request()
                .input('Name', TYPES.Name, v.name).input('Description', TYPES.Description, v.description)
                .input('MonthlyPrice', TYPES.MonthlyPrice, v.monthlyPrice).input('TrialDays', TYPES.TrialDays, v.trialDays)
                .input('IsActive', TYPES.IsActive, v.isActive).input('SortOrder', TYPES.SortOrder, v.sortOrder)
                .query(`INSERT INTO dbo.Plans (Name, Description, MonthlyPrice, TrialDays, IsActive, SortOrder)
                        OUTPUT INSERTED.Id VALUES (@Name, @Description, @MonthlyPrice, @TrialDays, @IsActive, @SortOrder)`);
            return this.getPlan(r.recordset[0].Id);
        },
        async updatePlan(id, v) {
            const sets = [];
            const req = (await pool()).request().input('id', sql.Int, id);
            Object.entries(PLAN_FIELD_TO_COLUMN).forEach(([field, col]) => {
                if (Object.prototype.hasOwnProperty.call(v, field)) { sets.push(`${col} = @${col}`); req.input(col, TYPES[col], v[field]); }
            });
            if (sets.length) await req.query(`UPDATE dbo.Plans SET ${sets.join(', ')}, UpdatedAt = SYSUTCDATETIME() WHERE Id = @id`);
            return this.getPlan(id);
        },

        async listOffices() {
            const r = await (await pool()).request().query(`${OFFICE_SELECT} ORDER BY o.CreatedAt DESC, o.Id DESC`);
            return r.recordset.map(officeFromRow);
        },
        async getOffice(id) {
            const p = await pool();
            const r = await p.request().input('id', sql.Int, id).query(`${OFFICE_SELECT} WHERE o.Id = @id`);
            const office = officeFromRow(r.recordset[0]);
            if (!office) return null;
            const e = await p.request().input('id', sql.Int, id).query('SELECT TOP 100 * FROM dbo.OfficeEvents WHERE OfficeId = @id ORDER BY At DESC, Id DESC');
            office.events = e.recordset.map(eventFromRow);
            return office;
        },
        async slugTaken(slug, exceptId) {
            const r = await (await pool()).request().input('slug', TYPES.Slug, slug).input('except', sql.Int, exceptId || 0)
                .query('SELECT COUNT(*) AS N FROM dbo.Offices WHERE Slug = @slug AND Id <> @except');
            return r.recordset[0].N > 0;
        },
        async createOffice(v, actor) {
            const p = await pool();
            const tx = new sql.Transaction(p);
            await tx.begin();
            try {
                const req = new sql.Request(tx);
                OFFICE_COLUMNS.forEach((col) => {
                    const field = Object.keys(FIELD_TO_COLUMN).find((f) => FIELD_TO_COLUMN[f] === col);
                    req.input(col, TYPES[col], v[field] === undefined ? null : v[field]);
                });
                req.input('CreatedBy', sql.NVarChar(254), actor || null);
                const r = await req.query(`INSERT INTO dbo.Offices (${OFFICE_COLUMNS.join(', ')}, Status, CreatedBy)
                    OUTPUT INSERTED.Id VALUES (${OFFICE_COLUMNS.map((c) => `@${c}`).join(', ')}, 'draft', @CreatedBy)`);
                const id = r.recordset[0].Id;
                await new sql.Request(tx).input('id', sql.Int, id).input('actor', sql.NVarChar(254), actor || null)
                    .input('msg', sql.NVarChar(1000), 'Office added. Not set up yet.')
                    .query(`INSERT INTO dbo.OfficeEvents (OfficeId, Actor, Type, Message) VALUES (@id, @actor, 'created', @msg)`);
                await tx.commit();
                return this.getOffice(id);
            } catch (err) {
                try { await tx.rollback(); } catch (_) { /* already rolled back */ }
                throw err;
            }
        },
        async updateOffice(id, v, actor, message) {
            const p = await pool();
            const sets = [];
            const req = p.request().input('id', sql.Int, id);
            Object.entries(FIELD_TO_COLUMN).forEach(([field, col]) => {
                if (Object.prototype.hasOwnProperty.call(v, field)) { sets.push(`${col} = @${col}`); req.input(col, TYPES[col], v[field]); }
            });
            if (sets.length) {
                await req.query(`UPDATE dbo.Offices SET ${sets.join(', ')}, UpdatedAt = SYSUTCDATETIME() WHERE Id = @id`);
                await this.addEvent(id, actor, 'updated', message || 'Details changed.');
            }
            return this.getOffice(id);
        },
        async deleteOffice(id) {
            const r = await (await pool()).request().input('id', sql.Int, id).query(`DELETE FROM dbo.Offices WHERE Id = @id AND Status = 'draft'`);
            return r.rowsAffected[0] > 0;
        },
        async addEvent(officeId, actor, type, message) {
            await (await pool()).request().input('id', sql.Int, officeId).input('actor', sql.NVarChar(254), actor || null)
                .input('type', sql.NVarChar(40), type).input('msg', sql.NVarChar(1000), String(message).slice(0, 1000))
                .query('INSERT INTO dbo.OfficeEvents (OfficeId, Actor, Type, Message) VALUES (@id, @actor, @type, @msg)');
        }
    };
}

// ---------------------------------------------------------------- in-memory (local runs and tests)
function memoryStore() {
    const db = { plans: [], offices: [], events: [], ids: { plan: 0, office: 0, event: 0 } };
    const now = () => new Date().toISOString();
    const planName = (id) => (db.plans.find((p) => p.Id === id) || {}).Name || null;
    return {
        kind: 'memory',
        _db: db,
        async listPlans() {
            return db.plans.slice().sort((a, b) => a.SortOrder - b.SortOrder || a.Name.localeCompare(b.Name))
                .map((p) => planFromRow({ ...p, OfficeCount: db.offices.filter((o) => o.PlanId === p.Id).length }));
        },
        async getPlan(id) { return planFromRow(db.plans.find((p) => p.Id === id)); },
        async planNameTaken(name, exceptId) { return db.plans.some((p) => p.Name.toLowerCase() === name.toLowerCase() && p.Id !== (exceptId || 0)); },
        async createPlan(v) {
            const row = { Id: ++db.ids.plan, Name: v.name, Description: v.description, MonthlyPrice: v.monthlyPrice, TrialDays: v.trialDays, StripePriceId: null,
                IsActive: v.isActive, SortOrder: v.sortOrder, CreatedAt: now(), UpdatedAt: null };
            db.plans.push(row);
            return planFromRow(row);
        },
        async updatePlan(id, v) {
            const row = db.plans.find((p) => p.Id === id);
            if (!row) return null;
            Object.entries(PLAN_FIELD_TO_COLUMN).forEach(([field, col]) => { if (Object.prototype.hasOwnProperty.call(v, field)) row[col] = v[field]; });
            row.UpdatedAt = now();
            return planFromRow(row);
        },
        async listOffices() {
            return db.offices.slice().sort((a, b) => b.CreatedAt.localeCompare(a.CreatedAt) || b.Id - a.Id).map((o) => officeFromRow({ ...o, PlanName: planName(o.PlanId) }));
        },
        async getOffice(id) {
            const o = db.offices.find((x) => x.Id === id);
            if (!o) return null;
            const office = officeFromRow({ ...o, PlanName: planName(o.PlanId) });
            office.events = db.events.filter((e) => e.OfficeId === id).sort((a, b) => b.At.localeCompare(a.At) || b.Id - a.Id).slice(0, 100).map(eventFromRow);
            return office;
        },
        async slugTaken(slug, exceptId) { return db.offices.some((o) => o.Slug === slug && o.Id !== (exceptId || 0)); },
        async createOffice(v, actor) {
            if (db.offices.some((o) => o.Slug === v.slug)) { const e = new Error('duplicate'); e.number = 2601; throw e; }
            const row = { Id: ++db.ids.office, Status: 'draft', SiteUrl: null, SiteName: null, DatabaseName: null, TrialEndsAt: null, CreatedAt: now(), CreatedBy: actor || null, UpdatedAt: null };
            Object.entries(FIELD_TO_COLUMN).forEach(([field, col]) => { row[col] = v[field] === undefined ? null : v[field]; });
            db.offices.push(row);
            await this.addEvent(row.Id, actor, 'created', 'Office added. Not set up yet.');
            return this.getOffice(row.Id);
        },
        async updateOffice(id, v, actor, message) {
            const row = db.offices.find((o) => o.Id === id);
            if (!row) return null;
            let changed = false;
            Object.entries(FIELD_TO_COLUMN).forEach(([field, col]) => { if (Object.prototype.hasOwnProperty.call(v, field)) { row[col] = v[field]; changed = true; } });
            if (changed) { row.UpdatedAt = now(); await this.addEvent(id, actor, 'updated', message || 'Details changed.'); }
            return this.getOffice(id);
        },
        async deleteOffice(id) {
            const i = db.offices.findIndex((o) => o.Id === id && o.Status === 'draft');
            if (i < 0) return false;
            db.offices.splice(i, 1);
            db.events = db.events.filter((e) => e.OfficeId !== id);
            return true;
        },
        async addEvent(officeId, actor, type, message) {
            db.events.push({ Id: ++db.ids.event, OfficeId: officeId, At: now(), Actor: actor || null, Type: type, Message: String(message).slice(0, 1000) });
        }
    };
}

let current = null;
function getStore() {
    if (current) return current;
    const conn = String(process.env.CONTROL_DB_CONNECTION || '').trim();
    if (!conn) {
        const err = new Error('The Control Center database is not connected yet. Add CONTROL_DB_CONNECTION in the site’s Azure settings.');
        err.status = 503;
        throw err;
    }
    current = conn === 'memory' ? memoryStore() : sqlStore(conn);
    return current;
}
function _setStore(s) { current = s; }

module.exports = { getStore, memoryStore, sqlStore, _setStore, FIELD_TO_COLUMN };
