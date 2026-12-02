'use strict';

const { sql } = require('./database');

// A person's private details (SSN last 4, date of birth, home address, personal email and
// phone, emergency contact, pay, review and separation dates, documents). Used by the users
// API and by onboarding when an approved packet fills a new hire's profile.

async function getTableColumns(pool, tableName) {
    const result = await pool.request()
        .input('tableName', sql.NVarChar(128), tableName)
        .query('SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @tableName');
    return new Set((result.recordset || []).map((r) => String(r.COLUMN_NAME || '').toLowerCase()));
}
function hasColumn(columns, name) { return columns.has(String(name).toLowerCase()); }
function hasOwn(obj, key) { return Object.prototype.hasOwnProperty.call(obj || {}, key); }
function toNullableString(value) {
    if (value === undefined || value === null) return null;
    const normalized = String(value).trim();
    return normalized === '' ? null : normalized;
}
function toNullableNumber(value) {
    if (value === undefined || value === null || value === '') return null;
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
}
function toNullableDate(value) { return value ? value : null; }
function toJsonString(value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch (_) { return null; }
}

// Private details live in dbo.EmployeePrivateInfo once employee-hr-migration.sql has run
// (before that, in dbo.Users as always). SSNs keep only the last 4 digits either way.
const PRIVATE_STORE = [
    { col: 'SSN', store: 'SSNLast4', keys: ['ssn', 'SSN'], kind: 'ssn' },
    { col: 'DateOfBirth', keys: ['dateOfBirth', 'DateOfBirth'], kind: 'date' },
    { col: 'Gender', keys: ['gender', 'Gender'] },
    { col: 'Address', keys: ['address', 'Address'] },
    { col: 'City', keys: ['city', 'City'] },
    { col: 'State', keys: ['state', 'State'] },
    { col: 'ZipCode', keys: ['zipCode', 'ZipCode'] },
    { col: 'HomePhone', keys: ['homePhone', 'HomePhone'] },
    { col: 'PersonalEmail', keys: ['personalEmail', 'PersonalEmail'] },
    { col: 'EmergencyContactName', keys: ['emergencyContactName', 'EmergencyContactName'] },
    { col: 'EmergencyContactRelationship', keys: ['emergencyContactRelationship', 'EmergencyContactRelationship'] },
    { col: 'EmergencyContactPhone', keys: ['emergencyContactPhone', 'EmergencyContactPhone'] },
    { col: 'EmergencyContactEmail', keys: ['emergencyContactEmail', 'EmergencyContactEmail'] },
    { col: 'HourlyRate', keys: ['hourlyRate', 'HourlyRate'], kind: 'rate' },
    { col: 'Salary', keys: ['salary', 'Salary'], kind: 'salary' },
    { col: 'NextReviewDate', keys: ['nextReviewDate', 'NextReviewDate'], kind: 'date' },
    { col: 'SeparationDate', keys: ['separationDate', 'SeparationDate'], kind: 'date' },
    { col: 'SeparationReason', keys: ['separationReason', 'SeparationReason'], kind: 'max' },
    { col: 'Documents', keys: ['documents', 'Documents'], kind: 'json' }
];
const PRIVATE_STORE_BY_COL = new Map(PRIVATE_STORE.map((f) => [f.col.toLowerCase(), f]));

class InputProblem extends Error {}

function ssnLast4(raw) {
    if (raw === undefined || raw === null) return null;
    const digits = String(raw).replace(/\D/g, '');
    if (!digits) return null;
    if (digits.length < 4) throw new InputProblem('Enter the last 4 digits of the Social Security number.');
    return digits.slice(-4);
}

function maskSsnInRow(row) {
    if (!row || !Object.prototype.hasOwnProperty.call(row, 'SSN')) return row;
    const digits = String(row.SSN == null ? '' : row.SSN).replace(/\D/g, '');
    row.SSN = digits.length >= 4 ? digits.slice(-4) : null;
    return row;
}

function privateValue(field, raw) {
    switch (field.kind) {
        case 'ssn': return ssnLast4(raw);
        case 'date': return toNullableDate(raw);
        case 'rate':
        case 'salary': return toNullableNumber(raw);
        case 'json': return toJsonString(raw);
        default: return toNullableString(raw);
    }
}

// { present: Set of columns the body mentions, values: { Column: value } } (may throw InputProblem)
function readPrivateValues(body) {
    const present = new Set();
    const values = {};
    PRIVATE_STORE.forEach((field) => {
        const key = field.keys.find((k) => hasOwn(body || {}, k));
        if (key) present.add(field.col);
        values[field.col] = privateValue(field, key ? body[key] : null);
    });
    return { present, values };
}

async function hasPrivateStore(pool) {
    const columns = await getTableColumns(pool, 'EmployeePrivateInfo');
    return columns.size > 0 && hasColumn(columns, 'UserId');
}

function privateSqlType(field) {
    if (field.kind === 'ssn') return sql.Char(4);
    if (field.kind === 'date') return sql.Date;
    if (field.kind === 'rate') return sql.Decimal(10, 2);
    if (field.kind === 'salary') return sql.Decimal(12, 2);
    if (field.kind === 'json' || field.kind === 'max') return sql.NVarChar(sql.MAX);
    return sql.NVarChar(500);
}

// Saves private details. onlyPresent: change only what the body mentions (own-profile edits).
async function savePrivateInfo(requestFactory, userId, privateInput, actorId, onlyPresent) {
    const fields = PRIVATE_STORE.filter((f) => !onlyPresent || privateInput.present.has(f.col));
    if (!fields.length) return;
    const request = requestFactory()
        .input('pi_userId', sql.Int, Number(userId))
        .input('pi_by', sql.Int, actorId ? Number(actorId) : null);
    fields.forEach((f) => request.input(`pi_${f.col}`, privateSqlType(f), privateInput.values[f.col]));
    const column = (f) => `[${f.store || f.col}]`;
    await request.query(`
        MERGE dbo.EmployeePrivateInfo WITH (HOLDLOCK) AS t
        USING (SELECT @pi_userId AS UserId) AS s ON t.UserId = s.UserId
        WHEN MATCHED THEN UPDATE SET ${fields.map((f) => `${column(f)} = @pi_${f.col}`).join(', ')}, ModifiedDate = SYSUTCDATETIME(), ModifiedBy = @pi_by
        WHEN NOT MATCHED THEN INSERT (UserId, ${fields.map(column).join(', ')}, ModifiedBy)
            VALUES (@pi_userId, ${fields.map((f) => `@pi_${f.col}`).join(', ')}, @pi_by);`);
}


// ---- Onboarding: the profile fields an approved answer may fill ----
// field -> Users column; private ones are kept in the private table when it exists.
const PROFILE_FIELDS = {
    firstName: { column: 'FirstName', label: 'First name' },
    middleName: { column: 'MiddleName', label: 'Middle name' },
    lastName: { column: 'LastName', label: 'Last name' },
    cellPhone: { column: 'CellPhone', label: 'Cell phone' },
    dateOfBirth: { column: 'DateOfBirth', label: 'Date of birth', private: true },
    gender: { column: 'Gender', label: 'Gender', private: true },
    ssn: { column: 'SSN', label: 'SSN (last 4 digits)', private: true },
    homePhone: { column: 'HomePhone', label: 'Home phone', private: true },
    personalEmail: { column: 'PersonalEmail', label: 'Personal email', private: true },
    address: { column: 'Address', label: 'Street address', private: true },
    city: { column: 'City', label: 'City', private: true },
    state: { column: 'State', label: 'State', private: true },
    zipCode: { column: 'ZipCode', label: 'ZIP code', private: true },
    emergencyContactName: { column: 'EmergencyContactName', label: 'Emergency contact name', private: true },
    emergencyContactRelationship: { column: 'EmergencyContactRelationship', label: 'Emergency contact relationship', private: true },
    emergencyContactPhone: { column: 'EmergencyContactPhone', label: 'Emergency contact phone', private: true },
    emergencyContactEmail: { column: 'EmergencyContactEmail', label: 'Emergency contact email', private: true }
};

function cleanProfileValue(field, raw) {
    if (field === 'ssn') return ssnLast4(raw);
    if (field === 'dateOfBirth') {
        const v = toNullableString(raw);
        if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new InputProblem('Check the date of birth.');
        return v;
    }
    const v = toNullableString(raw);
    return v == null ? null : v.slice(0, 250);
}

// What's on file now for the profile fields (SSN as its last 4 digits).
async function readProfile(pool, userId) {
    const userColumns = await getTableColumns(pool, 'Users');
    const privateStore = await hasPrivateStore(pool);
    const picks = Object.keys(PROFILE_FIELDS).filter((f) => hasColumn(userColumns, PROFILE_FIELDS[f].column));
    if (!picks.length) return {};
    const select = picks.map((f) => {
        const col = PROFILE_FIELDS[f].column;
        const store = PRIVATE_STORE_BY_COL.get(col.toLowerCase());
        return privateStore && store
            ? `CASE WHEN epi.UserId IS NULL THEN u.[${col}] ELSE epi.[${store.store || store.col}] END AS [${f}]`
            : `u.[${col}] AS [${f}]`;
    }).join(', ');
    const result = await pool.request().input('uid', sql.Int, Number(userId)).query(
        `SELECT TOP 1 ${select} FROM Users u ${privateStore ? 'LEFT JOIN dbo.EmployeePrivateInfo epi ON epi.UserId = u.Id' : ''} WHERE u.Id = @uid`);
    const row = (result.recordset && result.recordset[0]) || null;
    if (!row) return null;
    const out = {};
    picks.forEach((f) => {
        let v = row[f];
        if (v instanceof Date) v = v.toISOString().slice(0, 10);
        if (f === 'ssn') { const d = String(v == null ? '' : v).replace(/\D/g, ''); v = d.length >= 4 ? d.slice(-4) : null; }
        out[f] = v == null ? null : v;
    });
    return out;
}

// Fill these profile fields for a person: { field: value }. Private ones go to the private
// table when it exists. (May throw InputProblem.)
async function applyProfile(pool, userId, values, actorId) {
    const fields = Object.keys(values || {}).filter((f) => PROFILE_FIELDS[f]);
    if (!fields.length) return [];
    const clean = {};
    fields.forEach((f) => { clean[f] = cleanProfileValue(f, values[f]); });
    const userColumns = await getTableColumns(pool, 'Users');
    const privateStore = await hasPrivateStore(pool);
    const request = pool.request().input('uid', sql.Int, Number(userId));
    const sets = [];
    const privatePresent = new Set();
    const privateValues = {};
    fields.forEach((f) => {
        const def = PROFILE_FIELDS[f];
        if (def.private && privateStore) {
            privatePresent.add(def.column);
            privateValues[def.column] = clean[f];
            return;
        }
        if (!hasColumn(userColumns, def.column)) return;
        request.input(`pf_${f}`, f === 'dateOfBirth' ? sql.Date : sql.NVarChar(250), clean[f]);
        sets.push(`[${def.column}] = @pf_${f}`);
    });
    if (sets.length) {
        if (hasColumn(userColumns, 'ModifiedDate')) sets.push('ModifiedDate = GETUTCDATE()');
        await request.query(`UPDATE Users SET ${sets.join(', ')} WHERE Id = @uid`);
    }
    if (privatePresent.size) {
        await savePrivateInfo(() => pool.request(), userId, { present: privatePresent, values: privateValues }, actorId, true);
    }
    return fields;
}

module.exports = {
    PRIVATE_STORE, PRIVATE_STORE_BY_COL, InputProblem, ssnLast4, maskSsnInRow, readPrivateValues, hasPrivateStore, savePrivateInfo,
    PROFILE_FIELDS, readProfile, applyProfile
};
