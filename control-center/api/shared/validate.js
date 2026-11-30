'use strict';

// Short names become the office's website and database names, so they stay simple.
const RESERVED_SLUGS = new Set(['admin', 'api', 'www', 'app', 'control', 'control-center', 'reform', 'reformdental', 'test',
    'gray-forest', 'black-sky', 'template', 'master', 'model', 'msdb', 'tempdb']);
const STATUSES = ['draft', 'setting_up', 'setup_failed', 'trial', 'active', 'past_due', 'suspended', 'cancelled'];

function str(v) { return v === undefined || v === null ? '' : String(v).trim(); }
function optional(v) { const s = str(v); return s ? s : null; }

function suggestSlug(name) {
    return str(name).toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .replace(/^[^a-z]+/, '')
        .slice(0, 30)
        .replace(/-+$/g, '');
}

function slugProblem(slug) {
    if (!slug) return 'Enter a short name.';
    if (slug.length < 3 || slug.length > 30) return 'Use 3 to 30 characters.';
    if (!/^[a-z][a-z0-9-]*[a-z0-9]$/.test(slug)) return 'Use lowercase letters, numbers and dashes; start with a letter and end with a letter or number.';
    if (slug.includes('--')) return 'Don’t use two dashes in a row.';
    if (RESERVED_SLUGS.has(slug)) return 'That short name is reserved. Pick another.';
    return '';
}

function wholeNumber(v, min, max) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : NaN;
}

function office(input, { partial = false } = {}) {
    const b = input || {};
    const errors = {};
    const value = {};
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
    const want = (k) => !partial || has(k);

    if (want('name')) {
        value.name = str(b.name);
        if (value.name.length < 2 || value.name.length > 150) errors.name = 'Enter the office name (2 to 150 characters).';
    }
    if (want('slug')) {
        value.slug = str(b.slug).toLowerCase();
        const p = slugProblem(value.slug);
        if (p) errors.slug = p;
    }
    if (want('ownerFirstName')) {
        value.ownerFirstName = str(b.ownerFirstName);
        if (!value.ownerFirstName || value.ownerFirstName.length > 80) errors.ownerFirstName = 'Enter the owner’s first name.';
    }
    if (want('ownerLastName')) {
        value.ownerLastName = str(b.ownerLastName);
        if (!value.ownerLastName || value.ownerLastName.length > 80) errors.ownerLastName = 'Enter the owner’s last name.';
    }
    if (want('ownerEmail')) {
        value.ownerEmail = str(b.ownerEmail).toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.ownerEmail) || value.ownerEmail.length > 254) errors.ownerEmail = 'Enter a valid email address.';
    }
    if (want('ownerPhone')) {
        value.ownerPhone = optional(b.ownerPhone);
        if (value.ownerPhone && (value.ownerPhone.length > 40 || !/^[0-9+().\-\s x]+$/i.test(value.ownerPhone))) errors.ownerPhone = 'Enter a valid phone number.';
    }
    if (want('city')) {
        value.city = optional(b.city);
        if (value.city && value.city.length > 80) errors.city = 'City is too long.';
    }
    if (want('state')) {
        value.state = optional(b.state);
        if (value.state && value.state.length > 40) errors.state = 'State is too long.';
    }
    if (want('planId')) {
        value.planId = wholeNumber(b.planId, 1, 2147483647);
        if (!value.planId) errors.planId = 'Choose a plan.';
    }
    if (want('trialDays')) {
        const t = wholeNumber(b.trialDays, 0, 90);
        value.trialDays = t === null ? 0 : t;
        if (Number.isNaN(t)) errors.trialDays = 'Trial days must be a whole number from 0 to 90.';
    }
    if (want('notes')) {
        value.notes = optional(b.notes);
        if (value.notes && value.notes.length > 2000) errors.notes = 'Notes are too long (2,000 characters max).';
    }
    return { value, errors, ok: Object.keys(errors).length === 0 };
}

function plan(input, { partial = false } = {}) {
    const b = input || {};
    const errors = {};
    const value = {};
    const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
    const want = (k) => !partial || has(k);

    if (want('name')) {
        value.name = str(b.name);
        if (value.name.length < 2 || value.name.length > 100) errors.name = 'Enter a plan name (2 to 100 characters).';
    }
    if (want('description')) {
        value.description = optional(b.description);
        if (value.description && value.description.length > 500) errors.description = 'Description is too long (500 characters max).';
    }
    if (want('monthlyPrice')) {
        const raw = str(b.monthlyPrice).replace(/[$,\s]/g, '');
        const n = Number(raw);
        if (raw === '' || !Number.isFinite(n) || n < 0 || n > 100000 || Math.round(n * 100) !== n * 100) errors.monthlyPrice = 'Enter a monthly price, e.g. 199 or 199.99.';
        else value.monthlyPrice = n;
    }
    if (want('trialDays')) {
        const t = wholeNumber(b.trialDays, 0, 90);
        value.trialDays = t === null ? 0 : t;
        if (Number.isNaN(t)) errors.trialDays = 'Trial days must be a whole number from 0 to 90.';
    }
    if (want('isActive')) value.isActive = b.isActive === undefined ? true : b.isActive === true || b.isActive === 'true' || b.isActive === 1;
    if (want('sortOrder')) {
        const s = wholeNumber(b.sortOrder, -1000, 1000);
        value.sortOrder = s === null ? 0 : s;
        if (Number.isNaN(s)) errors.sortOrder = 'Order must be a whole number.';
    }
    return { value, errors, ok: Object.keys(errors).length === 0 };
}

module.exports = { office, plan, suggestSlug, slugProblem, STATUSES, RESERVED_SLUGS };
