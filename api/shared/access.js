'use strict';

// What an office may do, based on its subscription:
//
//   full      - paid (no trial date), or the original "house" office. Everything works.
//   trial     - free trial still running. Everything works; the app shows the days left.
//   readonly  - trial ended, cancelled, paused or waiting for approval. People can look at
//               everything but nothing can be added, changed or deleted.
//   locked    - READ_ONLY_DAYS after a trial ended or a cancellation. Only the "locked" screen.
//
// The house office, people not linked to any office, and installations without
// subscriptions are always "full". If anything goes wrong working this out, the office is
// treated as "full" so a database hiccup never locks anyone out.

const { sql } = require('./database');
const { officeContextForUser } = require('./office');

const READ_ONLY_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = 60 * 1000;
const cache = new Map();

const FULL = Object.freeze({ state: 'full', reason: null, trialEndsAt: null, readOnlyUntil: null, daysLeft: null });

function toDate(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

// Pure rule, kept separate so it is easy to test: subscription row + now -> access.
function accessFromSubscription(sub, now = new Date()) {
    if (!sub) return { ...FULL };
    const status = String(sub.Status || '').toLowerCase();
    const trialEndsAt = toDate(sub.TrialEndsAt);
    const cancelledAt = toDate(sub.CancelledAt) || toDate(sub.ModifiedDate);
    const result = (state, reason, extra = {}) => ({
        state,
        reason,
        trialEndsAt: trialEndsAt ? trialEndsAt.toISOString() : null,
        readOnlyUntil: null,
        daysLeft: null,
        ...extra
    });
    const afterGrace = (start, reason) => {
        const until = new Date(start.getTime() + READ_ONLY_DAYS * DAY_MS);
        return now < until
            ? result('readonly', reason, { readOnlyUntil: until.toISOString() })
            : result('locked', reason, { readOnlyUntil: until.toISOString() });
    };

    if (status === 'rejected') return result('locked', 'rejected');
    if (status === 'cancelled') return cancelledAt ? afterGrace(cancelledAt, 'cancelled') : result('locked', 'cancelled');
    if (status === 'paused') return result('readonly', 'paused');
    if (status === 'pending') return result('readonly', 'pending');
    if (status === 'active' || status === 'cancellation_requested') {
        if (!trialEndsAt) return result('full', null);
        if (now < trialEndsAt) {
            return result('trial', 'trial', { daysLeft: Math.max(1, Math.ceil((trialEndsAt.getTime() - now.getTime()) / DAY_MS)) });
        }
        return afterGrace(trialEndsAt, 'trial_ended');
    }
    return { ...FULL };
}

async function loadSubscription(pool, subscriptionId) {
    const r = await pool.request().input('sid', sql.Int, subscriptionId).query(`
        SELECT TOP 1 *
          FROM dbo.Subscriptions
         WHERE Id = @sid`);
    return (r.recordset && r.recordset[0]) || null;
}

async function officeAccessForUser(pool, userId, now = new Date()) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return { ...FULL };
    const hit = cache.get(id);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.access;
    let access = { ...FULL };
    try {
        const ctx = await officeContextForUser(pool, id);
        if (!ctx.isHouse && ctx.subscriptionId && ctx.subscriptionId > 0) {
            access = accessFromSubscription(await loadSubscription(pool, ctx.subscriptionId), now);
        }
    } catch (_) {
        access = { ...FULL };
    }
    cache.set(id, { at: Date.now(), access });
    return access;
}

function clearAccessCache() { cache.clear(); }

const MESSAGES = {
    readonly: 'This office is read-only right now, so changes can\'t be saved.',
    locked: 'This office\'s access has ended. Your data is kept.'
};

module.exports = { READ_ONLY_DAYS, accessFromSubscription, officeAccessForUser, clearAccessCache, MESSAGES };
