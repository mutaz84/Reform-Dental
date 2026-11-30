'use strict';

// Which office (subscription) a signed-in person belongs to, and SQL filters that keep each
// office's lists to itself.
//
// - The "house" office is the original one: the subscription owned by the 'admin' account
//   (the same one api/shared/database.js links legacy data to). Its rows may have
//   SubscriptionId NULL (from before offices existed) or the house id, so nothing has to be
//   moved for it.
// - Every other office only sees rows with its own SubscriptionId, so a new office starts empty.
// - A person who can't be matched to any office (and isn't admin) sees nothing.
// - If a table has no SubscriptionId column yet (migration not run), lists work as before.
// - People (Users) use peopleScope, which also counts the clinics an office covers.

const { sql } = require('./database');
const { getRequestUserId } = require('./tenant');

const CACHE_MS = 5 * 60 * 1000;
let houseCache = { at: 0, id: null };
const columnCache = new Map();

async function houseSubscriptionId(pool) {
    if (Date.now() - houseCache.at < CACHE_MS) return houseCache.id;
    let id = null;
    try {
        const r = await pool.request().query(`
            IF OBJECT_ID('dbo.Subscriptions', 'U') IS NOT NULL
                SELECT TOP 1 s.Id AS Id
                  FROM dbo.Subscriptions s
                  JOIN dbo.Users u ON u.Id = s.OwnerUserId
                 WHERE LOWER(u.Username) = 'admin'
                 ORDER BY s.Id
            ELSE
                SELECT CAST(NULL AS INT) AS Id`);
        const value = r.recordset && r.recordset[0] ? r.recordset[0].Id : null;
        id = Number.isInteger(value) && value > 0 ? value : null;
    } catch (_) {
        id = null;
    }
    houseCache = { at: Date.now(), id };
    return id;
}

async function hasSubscriptionColumn(pool, table) {
    const cached = columnCache.get(table);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.has;
    let has = false;
    try {
        const r = await pool.request().input('t', sql.NVarChar(128), `dbo.${table}`)
            .query("SELECT CASE WHEN COL_LENGTH(@t, 'SubscriptionId') IS NULL THEN 0 ELSE 1 END AS Has");
        has = !!(r.recordset && r.recordset[0] && r.recordset[0].Has);
    } catch (_) {
        has = false;
    }
    columnCache.set(table, { at: Date.now(), has });
    return has;
}

// The person's office: their own SubscriptionId, else the subscription covering one of their clinics.
async function personSubscriptionId(pool, userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return { subscriptionId: null, username: '' };
    let username = '';
    let subscriptionId = null;
    try {
        const r = await pool.request().input('uid', sql.Int, id)
            .query('SELECT TOP 1 Username FROM dbo.Users WHERE Id = @uid');
        username = String((r.recordset[0] || {}).Username || '').toLowerCase();
    } catch (_) { /* fall through */ }
    if (await hasSubscriptionColumn(pool, 'Users')) {
        try {
            const r = await pool.request().input('uid', sql.Int, id)
                .query('SELECT TOP 1 SubscriptionId FROM dbo.Users WHERE Id = @uid');
            const v = (r.recordset[0] || {}).SubscriptionId;
            if (Number.isInteger(v) && v > 0) subscriptionId = v;
        } catch (_) { /* fall through */ }
    }
    if (!subscriptionId) {
        try {
            const r = await pool.request().input('uid', sql.Int, id).query(`
                IF OBJECT_ID('dbo.SubscriptionClinics', 'U') IS NOT NULL AND OBJECT_ID('dbo.UserClinics', 'U') IS NOT NULL
                    SELECT TOP 1 sc.SubscriptionId AS SubscriptionId
                      FROM dbo.UserClinics uc
                      JOIN dbo.SubscriptionClinics sc ON sc.ClinicId = uc.ClinicId
                     WHERE uc.UserId = @uid
                     ORDER BY sc.SubscriptionId
                ELSE
                    SELECT CAST(NULL AS INT) AS SubscriptionId`);
            const v = (r.recordset[0] || {}).SubscriptionId;
            if (Number.isInteger(v) && v > 0) subscriptionId = v;
        } catch (_) { /* fall through */ }
    }
    return { subscriptionId, username };
}

// { userId, subscriptionId, houseId, isHouse, key }
async function officeContext(pool, req) {
    return officeContextForUser(pool, getRequestUserId(req));
}

async function officeContextForUser(pool, userId) {
    const houseId = await houseSubscriptionId(pool);
    if (!houseId) {
        // No subscriptions set up: a single-office installation, everything is the house.
        return { userId, subscriptionId: null, houseId: null, isHouse: true, key: 'house' };
    }
    const { subscriptionId, username } = await personSubscriptionId(pool, userId);
    if (username === 'admin' || subscriptionId === houseId) {
        return { userId, subscriptionId: houseId, houseId, isHouse: true, key: 'house' };
    }
    if (subscriptionId) {
        return { userId, subscriptionId, houseId, isHouse: false, key: `office-${subscriptionId}` };
    }
    // Not linked to any office: show nothing rather than someone else's data.
    return { userId, subscriptionId: -1, houseId, isHouse: false, key: `none-${userId || 0}` };
}

// SQL filter for an office-owned table. Use: `WHERE ${scope.where('t')}` and scope.bind(request).
async function listScope(pool, req, table) {
    const ctx = await officeContext(pool, req);
    const enabled = await hasSubscriptionColumn(pool, table);
    const col = (alias) => `${alias ? `${alias}.` : ''}SubscriptionId`;
    return {
        ctx,
        enabled,
        // Someone not linked to any office can't add or change office lists.
        canWrite: ctx.subscriptionId !== -1,
        where(alias) {
            if (!enabled) return '1=1';
            if (ctx.isHouse) return ctx.houseId ? `(${col(alias)} IS NULL OR ${col(alias)} = @_officeSub)` : '1=1';
            return `${col(alias)} = @_officeSub`;
        },
        bind(request) {
            if (enabled && (ctx.houseId || !ctx.isHouse)) request.input('_officeSub', sql.Int, ctx.isHouse ? ctx.houseId : ctx.subscriptionId);
            return request;
        },
        // For INSERT: the column name and value to add, or null when the column doesn't exist.
        insertValue() {
            if (!enabled) return null;
            return ctx.isHouse ? ctx.houseId : ctx.subscriptionId;
        }
    };
}

let linkTablesCache = { at: 0, has: false };
async function hasClinicLinkTables(pool) {
    if (Date.now() - linkTablesCache.at < CACHE_MS) return linkTablesCache.has;
    let has = false;
    try {
        const r = await pool.request().query(`SELECT CASE WHEN OBJECT_ID('dbo.UserClinics', 'U') IS NOT NULL
                AND OBJECT_ID('dbo.SubscriptionClinics', 'U') IS NOT NULL THEN 1 ELSE 0 END AS Has`);
        has = !!(r.recordset && r.recordset[0] && r.recordset[0].Has);
    } catch (_) {
        has = false;
    }
    linkTablesCache = { at: Date.now(), has };
    return has;
}

// SQL filter for people (the Users table): someone belongs to an office through their own
// SubscriptionId, or, when that is empty, through a clinic the office covers. People with
// neither belong to the house (they're from before offices existed).
async function peopleScope(pool, req) {
    const ctx = await officeContext(pool, req);
    const enabled = await hasSubscriptionColumn(pool, 'Users');
    const linked = enabled && await hasClinicLinkTables(pool);
    return {
        ctx,
        where(alias = 'Users') {
            if (!enabled || (ctx.isHouse && !ctx.houseId)) return '1=1';
            const own = `${alias}.SubscriptionId`;
            if (!linked) return ctx.isHouse ? `(${own} IS NULL OR ${own} = @_officeSub)` : `${own} = @_officeSub`;
            const viaClinic = (cmp) => `EXISTS (SELECT 1 FROM dbo.UserClinics uc JOIN dbo.SubscriptionClinics sc ON sc.ClinicId = uc.ClinicId WHERE uc.UserId = ${alias}.Id AND sc.SubscriptionId ${cmp} @_officeSub)`;
            return ctx.isHouse
                ? `(${own} = @_officeSub OR (${own} IS NULL AND NOT ${viaClinic('<>')}))`
                : `(${own} = @_officeSub OR (${own} IS NULL AND ${viaClinic('=')}))`;
        },
        bind(request) {
            if (enabled && (ctx.houseId || !ctx.isHouse)) request.input('_officeSub', sql.Int, ctx.isHouse ? ctx.houseId : ctx.subscriptionId);
            return request;
        }
    };
}

function _resetCache() { houseCache = { at: 0, id: null }; columnCache.clear(); linkTablesCache = { at: 0, has: false }; }

module.exports = { officeContext, officeContextForUser, listScope, peopleScope, houseSubscriptionId, hasSubscriptionColumn, _resetCache };
