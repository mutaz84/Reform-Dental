/* Onboarding new team members, from the Team page.
   Start onboarding -> adds the person if they're new (no sign-in yet) -> one private link with the
   office's onboarding forms -> they fill it in on their phone (details, emergency contact, photo ID,
   signatures) -> the office reviews it and picks which answers go on their profile.
   Server: /api/patient-form-requests (kind 'onboarding'), /api/patient-forms, /api/users, /api/form-files. */
(function () {
    'use strict';

    var root = window;
    var S = { packets: [], loaded: false, missing: '', denied: false, showAll: false, seq: 0 };
    var STANDARD_KEY = 'pf_new_hire';
    var STATUS_LABEL = {
        waiting: 'Not opened yet', opened: 'Opened, not sent back', submitted: 'Ready to review',
        reviewed: 'Reviewed', applied: 'Profile updated', expired: 'Link expired', cancelled: 'Cancelled'
    };

    // ---------------- small helpers ----------------
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function F() { return root.RDForms; }
    function notify(msg, type) { try { if (typeof root.showNotification === 'function') root.showNotification(msg, type || 'info'); } catch (_) {} }
    function can(category, perm, level) {
        try { return typeof root.hasPermission === 'function' && !!root.hasPermission(category, perm, level || 'full'); } catch (_) { return false; }
    }
    function canView() { return can('users', 'edit', 'readonly'); }
    function canSend() { return can('users', 'edit'); }
    function apiBase() {
        /* global API_BASE_URL */
        var base = (typeof API_BASE_URL !== 'undefined' && API_BASE_URL) ? String(API_BASE_URL) : '/api';
        return base.replace(/\/+$/, '');
    }
    function api(method, path, body) {
        return fetch(apiBase() + '/' + path, {
            method: method,
            cache: 'no-store',
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined
        }).then(function (res) {
            return res.json().catch(function () { return null; }).then(function (data) {
                if (!res.ok) {
                    var err = new Error((data && data.error) || ('The server answered ' + res.status + '.'));
                    err.status = res.status;
                    err.code = data && data.code;
                    throw err;
                }
                return data;
            });
        });
    }
    function fmtDate(d, withTime) {
        if (!d) return '';
        var x = new Date(d);
        if (isNaN(x.getTime())) return '';
        var day = x.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: x.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
        return withTime ? day + ', ' + x.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : day;
    }
    function storage(key) { try { return localStorage.getItem(key) || ''; } catch (_) { return ''; } }
    function usersDict() {
        try { if (typeof root.loadUsers === 'function') return root.loadUsers() || {}; } catch (_) {}
        try { return JSON.parse(storage('appUsers') || '{}') || {}; } catch (_) { return {}; }
    }
    function teamPeople() {
        var dict = usersDict();
        return Object.keys(dict).map(function (username) {
            var u = dict[username] || {};
            return {
                id: Number(u.id || u.dbId || 0),
                username: username,
                name: u.name || [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || username,
                onStaff: u.onStaff !== false
            };
        }).filter(function (p) { return p.id > 0 && p.onStaff && p.username.toLowerCase() !== 'admin'; })
            .sort(function (a, b) { return a.name.localeCompare(b.name); });
    }
    function btn(act, html, kind, extra) {
        return '<button type="button" class="rob-btn' + (kind ? ' ' + kind : '') + '" data-rob="' + act + '" data-rd-btn="skip"' + (extra || '') + '>' + html + '</button>';
    }
    function statusOf(p) {
        if (p.appliedAt) return 'applied';
        if (p.reviewedAt) return 'reviewed';
        if (p.submittedAt) return 'submitted';
        if (p.status === 'cancelled') return 'cancelled';
        if (p.expiresAt && new Date(p.expiresAt) < new Date()) return 'expired';
        if (p.openedAt) return 'opened';
        return 'waiting';
    }
    function isOpen(p) { var s = statusOf(p); return s !== 'applied' && s !== 'reviewed' && s !== 'cancelled'; }
    function linkFor(token) { return root.location.origin + '/form.html#' + token; }

    // ---------------- styles ----------------
    function ensureStyles() {
        if (document.getElementById('robStyles')) return;
        var st = document.createElement('style');
        st.id = 'robStyles';
        st.textContent = [
            '#usersOnboardingStrip[hidden]{display:none!important}',
            '.rob-strip{border:1px solid var(--border-color);border-radius:10px;background:var(--bg-secondary);margin-bottom:.8rem;overflow:hidden}',
            '.rob-strip-head{display:flex;align-items:center;gap:.55rem;padding:.6rem .85rem;font-size:.9rem;color:var(--text-primary)}',
            '.rob-strip-head i{color:var(--accent-primary,#0ea5e9)}',
            '.rob-rows{border-top:1px solid var(--border-color)}',
            '.rob-row{display:flex;align-items:center;gap:.75rem;padding:.55rem .85rem;border-bottom:1px solid var(--border-color);flex-wrap:wrap}',
            '.rob-row:last-child{border-bottom:0}',
            '.rob-who{flex:1 1 240px;min-width:0;display:flex;flex-direction:column;gap:.1rem;color:var(--text-primary);font-size:.88rem}',
            '.rob-sub{font-size:.76rem;color:var(--text-secondary)}',
            '.rob-spacer{flex:1}',
            '.rob-acts{display:flex;gap:.35rem;flex-wrap:wrap}',
            '.rob-chip{display:inline-block;border-radius:999px;padding:.15rem .6rem;font-size:.74rem;font-weight:700;white-space:nowrap}',
            '.rob-chip.waiting,.rob-chip.cancelled{background:#fff;color:#4b5563;box-shadow:inset 0 0 0 1px #d1d5db}',
            '.rob-chip.opened{background:#e0f2fe;color:#0369a1}',
            '.rob-chip.submitted{background:#fef3c7;color:#b45309}',
            '.rob-chip.reviewed,.rob-chip.applied{background:#dcfce7;color:#15803d}',
            '.rob-chip.expired{background:#fee2e2;color:#b91c1c}',
            '.rob-btn{border:1px solid var(--border-color);background:var(--card-bg,#fff);color:var(--text-primary);border-radius:7px;padding:.38rem .7rem;font-size:.8rem;cursor:pointer;white-space:nowrap;font-weight:600;display:inline-flex;align-items:center;gap:.35rem;text-decoration:none}',
            '.rob-btn.primary{background:#0ea5e9;border-color:#0ea5e9;color:#fff}',
            '.rob-btn.danger{color:#b91c1c}',
            '.rob-btn:disabled{opacity:.5;cursor:not-allowed}',
            '.rob-link{border:0;background:none;color:var(--accent-primary,#0284c7);font-size:.8rem;cursor:pointer;padding:0;font-weight:600}',
            '.rob-note{border:1px solid #fcd34d;background:#fffbeb;color:#92400e;border-radius:10px;padding:.6rem .85rem;font-size:.85rem;margin-bottom:.8rem}',
            '.rob-empty{padding:1rem;text-align:center;color:var(--text-secondary);font-size:.88rem}',
            '.equipment-badge.rob-badge{background:#fef3c7;color:#b45309;border-color:#fcd34d;cursor:pointer}',
            '.equipment-badge.rob-badge.waiting,.equipment-badge.rob-badge.opened,.equipment-badge.rob-badge.expired{background:#e0f2fe;color:#0369a1;border-color:#bae6fd}',
            '.equipment-badge.rob-badge i{margin-right:.3rem}',
            // dialogs
            '.rob-back{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:20050;display:flex;align-items:center;justify-content:center;padding:1rem}',
            '.rob-dialog{background:var(--card-bg,#fff);color:var(--text-primary);border-radius:14px;width:min(520px,96vw);max-height:92vh;display:flex;flex-direction:column;box-shadow:0 20px 50px rgba(0,0,0,.25);overflow:hidden}',
            '.rob-dialog.wide{width:min(1160px,97vw);height:92vh}',
            '.rob-head{display:flex;align-items:center;gap:.5rem;padding:.9rem 1.1rem;border-bottom:1px solid var(--border-color)}',
            '.rob-head h4{margin:0;font-size:1rem;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
            '.rob-x{border:0;background:none;font-size:1.5rem;line-height:1;cursor:pointer;color:var(--text-secondary);padding:0 .25rem}',
            '.rob-body{padding:1rem 1.1rem;overflow:auto;flex:1;min-height:0;display:grid;gap:.8rem;align-content:start}',
            '.rob-foot{display:flex;justify-content:flex-end;align-items:center;gap:.5rem;padding:.8rem 1.1rem;border-top:1px solid var(--border-color);flex-wrap:wrap}',
            '.rob-dialog label.rob-f{display:grid;gap:.3rem;font-size:.82rem;color:var(--text-secondary)}',
            '.rob-input{padding:.55rem .65rem!important;border:1px solid var(--border-color)!important;border-radius:8px!important;background:var(--bg-primary,#fff)!important;color:var(--text-primary)!important;font-size:.9rem!important;width:100%!important;box-sizing:border-box;height:auto!important}',
            '.rob-two{display:grid;grid-template-columns:1fr 1fr;gap:.7rem}',
            '@media(max-width:560px){.rob-two{grid-template-columns:1fr}}',
            '.rob-opt{color:var(--text-tertiary,#94a3b8);font-weight:400}',
            '.rob-seg{display:flex;gap:1.2rem;flex-wrap:wrap}',
            '.rob-check{display:flex!important;align-items:flex-start;gap:.5rem;color:var(--text-primary);font-size:.88rem;cursor:pointer;line-height:1.35}',
            '.rob-check input[type=checkbox],.rob-check input[type=radio]{-webkit-appearance:auto!important;appearance:auto!important;width:16px!important;height:16px!important;min-width:16px;margin:.1rem 0 0!important;padding:0!important;border:0!important;background:none!important;box-shadow:none!important;accent-color:#0ea5e9;flex:0 0 auto}',
            '.rob-forms{display:grid;gap:.55rem;border:1px solid var(--border-color);border-radius:10px;padding:.7rem .8rem}',
            '.rob-section{font-size:.74rem;text-transform:uppercase;letter-spacing:.05em;font-weight:700;color:var(--text-secondary);margin-top:.2rem}',
            '.rob-hint{font-size:.78rem;color:var(--text-secondary);margin:0}',
            '.rob-err{color:#b91c1c;font-size:.84rem;min-height:1em}',
            '.rob-ok{display:flex;gap:.6rem;border:1px solid #86efac;background:#f0fdf4;color:#166534;border-radius:10px;padding:.7rem .85rem;font-size:.88rem}',
            '.rob-linkrow{display:flex;gap:.5rem}',
            '.rob-qr{display:flex;gap:1rem;align-items:center;border:1px solid var(--border-color);border-radius:10px;padding:.7rem}',
            '.rob-qr svg{width:150px;height:150px;flex:0 0 auto;background:#fff}',
            // review
            '.rob-review{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(320px,1fr);gap:1rem;height:100%;min-height:0}',
            '@media(max-width:860px){.rob-review{grid-template-columns:1fr;height:auto}}',
            '.rob-paper{background:#e5e7eb;border-radius:10px;padding:18px;overflow:auto;min-height:0}',
            '.rob-paper .rdf-pages{transform-origin:top left}',
            '.rob-side{display:flex;flex-direction:column;gap:.7rem;overflow:auto;min-height:0}',
            '.rob-table{width:100%;border-collapse:collapse;font-size:.85rem}',
            '.rob-table th{text-align:left;font-size:.7rem;text-transform:uppercase;letter-spacing:.04em;color:var(--text-secondary);padding:.4rem .45rem;border-bottom:1px solid var(--border-color)}',
            '.rob-table td{padding:.45rem;border-bottom:1px solid var(--border-color);vertical-align:middle;color:var(--text-primary);word-break:break-word}',
            '.rob-table tr.same td{color:var(--text-secondary)}',
            '.rob-table input.rob-cb{-webkit-appearance:auto!important;appearance:auto!important;width:16px!important;height:16px!important;min-width:16px;margin:2px 0 0!important;padding:0!important;border:0!important;background:none!important;box-shadow:none!important;accent-color:#0ea5e9;cursor:pointer}',
            '.rob-files{display:flex;flex-direction:column;gap:.35rem}',
            '.rob-file{display:flex;align-items:center;gap:.5rem;border:1px solid var(--border-color);border-radius:8px;padding:.45rem .6rem;background:var(--bg-secondary);cursor:pointer;text-align:left;color:var(--text-primary);font-size:.85rem}',
            '.rob-file i{color:var(--accent-primary,#0ea5e9)}'
        ].join('\n');
        document.head.appendChild(st);
    }

    // ---------------- dialogs ----------------
    function dialog(title, bodyHtml, footHtml, size) {
        ensureStyles();
        var back = document.createElement('div');
        back.className = 'rob-back';
        back.innerHTML = '<div class="rob-dialog ' + (size || '') + '" role="dialog" aria-modal="true" aria-label="' + esc(title) + '">' +
            '<div class="rob-head"><h4>' + esc(title) + '</h4><button type="button" class="rob-x" data-rob-close aria-label="Close" data-rd-btn="skip">&times;</button></div>' +
            '<div class="rob-body">' + bodyHtml + '</div><div class="rob-foot"' + (footHtml ? '' : ' hidden') + '>' + (footHtml || '') + '</div></div>';
        document.body.appendChild(back);
        var onKey = function (e) {
            if (e.key !== 'Escape' || document.querySelector('.rdf-viewer')) return;
            var all = document.querySelectorAll('.rob-back');
            if (all[all.length - 1] !== back) return;
            e.stopPropagation();
            close();
        };
        function close() { document.removeEventListener('keydown', onKey, true); if (back.parentNode) back.parentNode.removeChild(back); }
        document.addEventListener('keydown', onKey, true);
        back.addEventListener('click', function (e) { if (e.target.closest && e.target.closest('[data-rob-close]')) close(); });
        var m = {
            el: back, close: close,
            q: function (sel) { return back.querySelector(sel); },
            body: back.querySelector('.rob-body'),
            setFoot: function (html) { var f = back.querySelector('.rob-foot'); f.innerHTML = html || ''; f.hidden = !html; }
        };
        return m;
    }
    function confirmBox(title, text, okLabel, danger) {
        return new Promise(function (resolve) {
            var m = dialog(title, '<p style="margin:0;font-size:.9rem;line-height:1.45">' + text + '</p>', btn('no', 'Keep it') + btn('yes', esc(okLabel), danger ? 'danger' : 'primary'));
            var done = false;
            var finish = function (v) { if (done) return; done = true; m.close(); resolve(v); };
            m.q('[data-rob="no"]').onclick = function () { finish(false); };
            m.q('[data-rob="yes"]').onclick = function () { finish(true); };
            m.q('[data-rob-close]').addEventListener('click', function () { finish(false); });
        });
    }

    // ---------------- the Team page: strip, card badges, button ----------------
    function syncButton() {
        var b = document.getElementById('usersOnboardBtn');
        if (!b) return;
        var add = document.getElementById('usersAddBtn');
        var creating = !!(add && add.dataset && add.dataset.rdHiddenForCreate === '1');
        b.style.display = canSend() && !creating ? 'inline-flex' : 'none';
    }

    function renderStrip() {
        var host = document.getElementById('usersOnboardingStrip');
        if (!host) return;
        ensureStyles();
        if (!canView() || S.denied) { host.innerHTML = ''; host.hidden = true; return; }
        if (S.missing) {
            host.hidden = !canSend();
            host.innerHTML = canSend()
                ? '<div class="rob-note"><b>Onboarding needs a one-time database update.</b> Run <b>database/' + esc(S.missing) + '</b> on the database, then reopen the Team page.</div>'
                : '';
            return;
        }
        if (!S.packets.length) { host.innerHTML = ''; host.hidden = true; return; }
        host.hidden = false;
        var open = S.packets.filter(isOpen);
        var shown = S.showAll ? S.packets : open;
        var ready = open.filter(function (p) { return statusOf(p) === 'submitted'; }).length;
        var waiting = open.length - ready;
        var parts = [];
        if (ready) parts.push(ready + ' ready to review');
        if (waiting) parts.push(waiting + ' waiting for forms');
        var finished = S.packets.length - open.length;
        host.innerHTML = '<div class="rob-strip">' +
            '<div class="rob-strip-head"><i class="fas fa-clipboard-list"></i><b>Onboarding</b><span class="rob-sub">' + esc(parts.join(' · ') || 'Nothing in progress') + '</span><span class="rob-spacer"></span>' +
            (finished ? '<button type="button" class="rob-link" data-rob="toggle-all" data-rd-btn="skip">' + (S.showAll ? 'Hide finished' : 'Show finished (' + finished + ')') + '</button>' : '') + '</div>' +
            (shown.length ? '<div class="rob-rows">' + shown.map(stripRow).join('') + '</div>' : '') +
            '</div>';
    }
    function stripRow(p) {
        var s = statusOf(p);
        var acts = [];
        if (p.submittedAt) acts.push(btn('review', s === 'submitted' ? '<i class="fas fa-eye"></i> Review' : 'Open', s === 'submitted' ? 'primary' : ''));
        if (canSend() && !p.submittedAt) acts.push(btn('newlink', 'New link'));
        if (canSend() && !p.submittedAt && s !== 'cancelled') acts.push(btn('cancel', 'Cancel'));
        if (canSend() && (s === 'cancelled' || s === 'expired' || s === 'applied' || s === 'reviewed')) acts.push(btn('delete', 'Delete', 'danger'));
        var when = p.submittedAt
            ? 'Sent back ' + fmtDate(p.submittedAt, true)
            : 'Sent ' + fmtDate(p.createdDate) + (s === 'expired' || s === 'cancelled' ? '' : ' · link works until ' + fmtDate(p.expiresAt));
        if (p.appliedAt) when += ' · profile updated' + (p.appliedByName ? ' by ' + p.appliedByName : '');
        return '<div class="rob-row" data-key="' + esc(p.key) + '"><div class="rob-who"><b>' + esc(p.patientName) + '</b><span class="rob-sub">' + esc(p.formName) + ' · ' + esc(when) + '</span></div>' +
            '<span class="rob-chip ' + s + '">' + STATUS_LABEL[s] + '</span><div class="rob-acts">' + acts.join('') + '</div></div>';
    }

    function decorateCards() {
        var list = document.getElementById('usersList');
        if (!list) return;
        Array.prototype.forEach.call(list.querySelectorAll('.rob-badge'), function (el) { el.parentNode.removeChild(el); });
        if (!canView()) return;
        var latest = {};
        S.packets.filter(isOpen).forEach(function (p) { if (p.userId && !latest[p.userId]) latest[p.userId] = p; });
        Object.keys(latest).forEach(function (id) {
            var card = list.querySelector('.equipment-card[data-user-id="' + String(Number(id)) + '"]');
            var meta = card && card.querySelector('.equipment-card-meta');
            if (!meta) return;
            var p = latest[id];
            var s = statusOf(p);
            var b = document.createElement('span');
            b.className = 'equipment-badge rob-badge ' + s;
            b.title = 'Onboarding: ' + STATUS_LABEL[s];
            b.innerHTML = '<i class="fas fa-clipboard-list"></i>' + (s === 'submitted' ? 'Onboarding: review' : 'Onboarding');
            b.addEventListener('click', function (e) {
                e.stopPropagation();
                if (p.submittedAt) review(p);
                else { var host = document.getElementById('usersOnboardingStrip'); if (host) host.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }
            });
            meta.appendChild(b);
        });
    }

    function refresh() {
        syncButton();
        if (!canView()) { S.packets = []; renderStrip(); decorateCards(); return Promise.resolve(); }
        var seq = ++S.seq;
        return api('GET', 'patient-form-requests?kind=onboarding').then(function (rows) {
            if (seq !== S.seq) return;
            S.packets = Array.isArray(rows) ? rows : [];
            S.missing = '';
            S.denied = false;
            S.loaded = true;
            renderStrip();
            decorateCards();
        }).catch(function (err) {
            if (seq !== S.seq) return;
            S.packets = [];
            if (err.status === 503 && err.code === 'PATIENT_FORMS_MISSING') S.missing = 'patient-forms-migration.sql';
            else if (err.status === 503 && err.code === 'ONBOARDING_MISSING') S.missing = 'onboarding-migration.sql';
            else if (err.status === 403) S.denied = true;
            renderStrip();
            decorateCards();
        });
    }
    function syncUsers() {
        var redraw = function () { try { if (typeof root.displayUsersList === 'function') root.displayUsersList(); else if (typeof root.renderUsersPageList === 'function') root.renderUsersPageList(); } catch (_) {} };
        try {
            if (typeof root.syncUsersFromAPI === 'function') {
                return Promise.resolve(root.syncUsersFromAPI()).then(redraw, redraw);
            }
        } catch (_) {}
        redraw();
        return Promise.resolve();
    }
    function findPacket(key) { return S.packets.filter(function (p) { return p.key === key; })[0] || null; }

    // ---------------- start onboarding ----------------
    function loadForms() {
        return api('GET', 'patient-forms').then(function (rows) {
            return (Array.isArray(rows) ? rows : []).filter(function (f) { return f && f.design && f.design.audience === 'employee'; });
        });
    }
    function start(userId) {
        if (!canSend()) { notify("You don't have permission to onboard team members. Ask an admin to turn on Users > Edit in Manage Permissions.", 'error'); return; }
        var m = dialog('Start onboarding', '<div class="rob-empty">Loading your onboarding forms…</div>', '');
        loadForms().then(function (forms) { fillStart(m, forms, userId); }, function (err) {
            if (err.status === 403) { fillStart(m, [], userId, true); return; }
            m.body.innerHTML = '<div class="rob-err">' + (err.status === 503 ? 'Patient forms aren’t set up on the server yet. Run database/patient-forms-migration.sql.' : 'Couldn’t load the forms: ' + esc(err.message)) + '</div>';
        });
    }
    function fillStart(m, forms, userId, noFormsAccess) {
        var people = teamPeople();
        var hasStandard = forms.some(function (f) { return f.key === STANDARD_KEY; });
        var mayAddStandard = !hasStandard && can('patient_forms', 'edit') && !!root.RDFormTemplates;
        var formRows = forms.map(function (f) {
            var pages = (f.design.pages || []).length;
            return '<label class="rob-check"><input type="checkbox" data-form="' + esc(f.key) + '" checked><span>' + esc(f.name) + ' <span class="rob-sub">' + pages + ' page' + (pages === 1 ? '' : 's') + '</span></span></label>';
        });
        if (mayAddStandard) {
            formRows.push('<label class="rob-check"><input type="checkbox" data-form="__standard"' + (forms.length ? '' : ' checked') + '><span>New Hire Information <span class="rob-sub">(standard form)</span><br>' +
                '<span class="rob-sub">Contact details, emergency contact, photo ID and documents, signature. It’s saved to Patient Forms, where you can change it.</span></span></label>');
        }
        var noForms = !formRows.length;
        var jobs = Array.from(new Set(Object.keys(usersDict()).map(function (u) { return String((usersDict()[u] || {}).jobTitle || '').trim(); }).filter(Boolean))).sort();
        m.body.innerHTML =
            '<div class="rob-seg" role="radiogroup" aria-label="Who is this for">' +
                '<label class="rob-check"><input type="radio" name="robWho" value="new" checked> Someone new</label>' +
                '<label class="rob-check"><input type="radio" name="robWho" value="team"' + (people.length ? '' : ' disabled') + '> Someone already on the team</label>' +
            '</div>' +
            '<div id="robNew" class="rob-two">' +
                '<label class="rob-f">First name<input id="robFirst" class="rob-input" maxlength="100" autocomplete="off"></label>' +
                '<label class="rob-f">Last name<input id="robLast" class="rob-input" maxlength="100" autocomplete="off"></label>' +
                '<label class="rob-f">Job title <span class="rob-opt">(optional)</span><input id="robJob" class="rob-input" maxlength="100" list="robJobs" autocomplete="off"></label>' +
                '<label class="rob-f">Start date <span class="rob-opt">(optional)</span><input id="robStart" type="date" class="rob-input"></label>' +
                '<datalist id="robJobs">' + jobs.map(function (j) { return '<option value="' + esc(j) + '">'; }).join('') + '</datalist>' +
            '</div>' +
            '<div id="robTeam" hidden><label class="rob-f">Team member<select id="robPerson" class="rob-input"><option value="">Choose…</option>' +
                people.map(function (p) { return '<option value="' + p.id + '">' + esc(p.name) + '</option>'; }).join('') + '</select></label></div>' +
            '<div class="rob-section">Forms to send</div>' +
            (noForms
                ? '<div class="rob-note" style="margin:0">' + (noFormsAccess
                    ? 'You need access to Patient Forms to pick onboarding forms. Ask an admin to turn it on in Manage Permissions.'
                    : 'There are no onboarding forms yet. In <b>Patient Forms</b>, choose <b>New form → New Hire Information</b>, or set <b>Who fills this in</b> to <b>New hires</b> on a form.') + '</div>'
                : '<div class="rob-forms">' + formRows.join('') + '</div><p class="rob-hint">They get one link with all the checked forms, one after another. To add or change onboarding forms, use Patient Forms and set <b>Who fills this in</b> to <b>New hires</b>.</p>') +
            '<label class="rob-f">The link works for<select id="robDays" class="rob-input" style="max-width:200px"><option value="7">7 days</option><option value="14" selected>14 days</option><option value="30">30 days</option></select></label>' +
            '<p class="rob-hint"><i class="fas fa-circle-info"></i> Someone new is added to the team without a sign-in. When they start, give them one in Logins &amp; Access.</p>' +
            '<div class="rob-err" id="robErr" role="alert"></div>';
        m.setFoot(btn('close', 'Cancel') + btn('send', '<i class="fas fa-paper-plane"></i> Make the link', 'primary', noForms ? ' disabled' : ''));
        m.q('[data-rob="close"]').onclick = m.close;
        var setWho = function (who) {
            m.q('#robNew').hidden = who !== 'new';
            m.q('#robTeam').hidden = who !== 'team';
            Array.prototype.forEach.call(m.el.querySelectorAll('input[name=robWho]'), function (r) { r.checked = r.value === who; });
        };
        Array.prototype.forEach.call(m.el.querySelectorAll('input[name=robWho]'), function (r) { r.onchange = function () { setWho(r.value); }; });
        if (userId && people.some(function (p) { return p.id === Number(userId); })) { setWho('team'); m.q('#robPerson').value = String(Number(userId)); }
        else setTimeout(function () { var f = m.q('#robFirst'); if (f) f.focus(); }, 30);

        var created = null; // someone added on an earlier try, so a retry doesn't add them twice
        m.q('[data-rob="send"]').onclick = function () {
            var sendBtn = this;
            var err = m.q('#robErr');
            err.textContent = '';
            var who = m.q('input[name=robWho]:checked').value;
            var keys = Array.prototype.map.call(m.el.querySelectorAll('[data-form]:checked'), function (c) { return c.getAttribute('data-form'); });
            if (!keys.length) { err.textContent = 'Choose at least one form.'; return; }
            var first = (m.q('#robFirst').value || '').trim();
            var last = (m.q('#robLast').value || '').trim();
            var personId = 0, personName = '';
            if (who === 'team') {
                personId = Number(m.q('#robPerson').value) || 0;
                if (!personId) { err.textContent = 'Choose the team member.'; return; }
                personName = (people.filter(function (p) { return p.id === personId; })[0] || {}).name || '';
            } else if (created) {
                personId = created.id; personName = created.name;
            } else if (!first || !last) { err.textContent = 'Enter their first and last name.'; return; }
            sendBtn.disabled = true;
            sendBtn.innerHTML = 'Making the link…';
            var chain = Promise.resolve();
            if (keys.indexOf('__standard') >= 0) {
                chain = chain.then(function () {
                    var office = typeof root.rdOfficeInfo === 'function' ? root.rdOfficeInfo() : {};
                    var d = root.RDFormTemplates.build('new-hire', office);
                    return api('PUT', 'patient-forms', { key: STANDARD_KEY, name: d.name || 'New Hire Information', design: d });
                }).then(function () { keys = keys.map(function (k) { return k === '__standard' ? STANDARD_KEY : k; }); });
            }
            if (who === 'new' && !created) {
                chain = chain.then(function () {
                    return api('POST', 'users', {
                        firstName: first, lastName: last, jobTitle: (m.q('#robJob').value || '').trim() || undefined,
                        hireDate: m.q('#robStart').value || undefined, role: 'user', employeeStatus: 'Active', canSignIn: false, onStaff: true
                    });
                }).then(function (res) {
                    created = { id: Number(res && res.id), name: first + ' ' + last };
                    personId = created.id; personName = created.name;
                    syncUsers();
                });
            }
            chain.then(function () {
                return api('POST', 'patient-form-requests', { kind: 'onboarding', userId: personId, formKeys: keys, expiresDays: Number(m.q('#robDays').value) || 14, packetName: 'New hire packet' });
            }).then(function (res) {
                m.close();
                showLink(res.token, res.expiresAt, personName);
                refresh();
            }).catch(function (e) {
                sendBtn.disabled = false;
                sendBtn.innerHTML = '<i class="fas fa-paper-plane"></i> Try again';
                var msg = e.status === 503 && e.code === 'ONBOARDING_MISSING' ? 'Onboarding needs a one-time database update: run database/onboarding-migration.sql.' : e.message;
                err.textContent = created ? personName + ' was added to the team, but the link wasn’t made: ' + msg : msg;
            });
        };
    }

    function showLink(token, expiresAt, name) {
        var url = linkFor(token);
        var qr = '';
        try { if (root.RDQr) qr = root.RDQr.svg(url, { size: 170 }); } catch (_) { qr = ''; }
        var first = String(name || '').split(' ')[0] || 'there';
        var message = 'Hi ' + first + ', welcome to the team! Please fill in your new hire forms here: ' + url;
        var m = dialog('Send this link to ' + (name || 'them'),
            '<div class="rob-ok"><i class="fas fa-circle-check" style="margin-top:2px"></i><div><b>Link ready for ' + esc(name) + '</b><br>It works until ' + esc(fmtDate(expiresAt, true)) + ', once.</div></div>' +
            '<label class="rob-f">Private link<div class="rob-linkrow"><input class="rob-input" id="robLink" readonly value="' + esc(url) + '">' + btn('copy', '<i class="fas fa-copy"></i> Copy', 'primary') + '</div></label>' +
            '<div class="rob-acts"><a class="rob-btn" href="mailto:?subject=' + encodeURIComponent('Your new hire forms') + '&body=' + encodeURIComponent(message) + '"><i class="fas fa-envelope"></i> Email it</a>' +
            '<a class="rob-btn" href="sms:?&body=' + encodeURIComponent(message) + '"><i class="fas fa-comment-sms"></i> Text it</a></div>' +
            (qr ? '<div class="rob-qr">' + qr + '<div><b>Or have them scan it</b><p class="rob-hint" style="margin-top:4px">If they’re at the office, they can scan this with their phone camera.</p></div></div>' : '') +
            '<p class="rob-hint">For privacy, this link is shown only now. If it gets lost, use <b>New link</b> under Onboarding on the Team page.</p>',
            btn('open', '<i class="fas fa-arrow-up-right-from-square"></i> Open it') + btn('done', 'Done', 'primary'));
        m.q('[data-rob="done"]').onclick = m.close;
        m.q('[data-rob="open"]').onclick = function () { root.open(url, '_blank', 'noopener'); };
        m.q('[data-rob="copy"]').onclick = function () {
            var input = m.q('#robLink'), b = this;
            var done = function () { b.innerHTML = '<i class="fas fa-check"></i> Copied'; setTimeout(function () { b.innerHTML = '<i class="fas fa-copy"></i> Copy'; }, 1800); };
            var fallback = function () { input.select(); try { document.execCommand('copy'); done(); } catch (_) {} };
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, fallback);
            else fallback();
        };
    }

    // ---------------- review ----------------
    function shownValue(field, v) {
        if (v == null || v === '') return '';
        if (field === 'dateOfBirth' && F() && F().formatDate) return F().formatDate(v);
        if (field === 'ssn') return 'Last 4: ' + v;
        return String(v);
    }
    function same(a, b) { return String(a == null ? '' : a).trim().toLowerCase() === String(b == null ? '' : b).trim().toLowerCase(); }
    function printPacket(design, values, title) {
        var frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
        document.body.appendChild(frame);
        var doc = frame.contentWindow.document;
        doc.open(); doc.write(F().printDocument(design, { values: values, title: title })); doc.close();
        var printed = false;
        var go = function () { if (printed) return; printed = true; try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch (_) {} setTimeout(function () { frame.remove(); }, 60000); };
        var fonts = doc.fonts && doc.fonts.ready;
        setTimeout(function () { (fonts ? fonts.then(go, go) : go()); }, 300);
        setTimeout(go, 2500);
    }
    function review(p) {
        if (!F()) { notify('The forms tools are still loading. Try again in a moment.', 'warning'); return; }
        var m = dialog(p.patientName + ' — ' + p.formName, '<div class="rob-empty">Loading…</div>', '', 'wide');
        api('GET', 'patient-form-requests/' + encodeURIComponent(p.key)).then(function (full) {
            var design = F().normalizeDesign(full.design);
            var values = full.answers || {};
            var profile = full.profile || {};
            var sent = full.fromAnswers || {};
            var labels = {};
            (F().PROFILE_FIELDS || []).forEach(function (pair) { labels[pair[0]] = pair[1]; });
            var fieldLabels = {};
            F().fields(design).forEach(function (el) { fieldLabels[F().keyOf(el)] = el.label || el.text || 'File'; });
            var editable = canSend();
            var fields = Object.keys(sent);
            var rows = fields.map(function (f) {
                var now = profile[f];
                var isSame = same(now, sent[f]);
                return '<tr class="' + (isSame ? 'same' : '') + '"><td style="width:28px"><input type="checkbox" class="rob-cb" title="Use this answer" data-field="' + esc(f) + '"' + (isSame ? '' : ' checked') + (editable ? '' : ' disabled') + ' aria-label="Use their ' + esc(labels[f] || f) + '"></td>' +
                    '<td>' + esc(labels[f] || f) + '</td><td>' + (now == null || now === '' ? '<span class="rob-sub">—</span>' : esc(shownValue(f, now))) + '</td>' +
                    '<td>' + esc(shownValue(f, sent[f])) + (isSame ? ' <span class="rob-sub">(same)</span>' : '') + '</td></tr>';
            }).join('');
            var files = (full.files || []).map(function (f) {
                return '<button type="button" class="rob-file" data-file="' + esc(f.key) + '" data-rd-btn="skip"><i class="fas ' + (f.type === 'application/pdf' ? 'fa-file-pdf' : 'fa-file-image') + '"></i><span style="flex:1;min-width:0"><b>' + esc(fieldLabels[f.field] || 'File') + '</b><br><span class="rob-sub">' + esc(f.name) + ' · ' + esc(F().fileSizeText(f.size)) + '</span></span><i class="fas fa-up-right-from-square"></i></button>';
            }).join('');
            var statusLine = 'Sent back ' + esc(fmtDate(full.submittedAt, true)) +
                (full.appliedAt ? ' · profile updated ' + esc(fmtDate(full.appliedAt)) + (full.appliedByName ? ' by ' + esc(full.appliedByName) : '')
                    : full.reviewedAt ? ' · reviewed ' + esc(fmtDate(full.reviewedAt)) + (full.reviewedByName ? ' by ' + esc(full.reviewedByName) : '') : '');
            m.body.style.display = 'block';
            m.body.innerHTML = '<div class="rob-review"><div class="rob-paper" id="robPaper"></div><div class="rob-side">' +
                '<div><span class="rob-chip ' + statusOf(full) + '">' + STATUS_LABEL[statusOf(full)] + '</span> <span class="rob-sub">' + statusLine + '</span></div>' +
                (files ? '<div class="rob-section">Files they sent</div><div class="rob-files">' + files + '</div>' : '') +
                '<div class="rob-section">Update their profile</div>' +
                (fields.length
                    ? '<table class="rob-table"><thead><tr><th></th><th>Field</th><th>On file now</th><th>They sent</th></tr></thead><tbody>' + rows + '</tbody></table>' +
                      '<p class="rob-hint">Checked answers replace what’s on file. Unchecked ones are left as they are. Pay, documents and sign-in aren’t changed here.</p>'
                    : '<p class="rob-hint">These forms don’t fill in any profile fields. To have a form fill the profile, open it in Patient Forms and set <b>Fills profile field</b> on its fields.</p>') +
                '<div class="rob-err" id="robErr" role="alert"></div></div></div>';
            var paper = m.q('#robPaper');
            F().ensureStyles();
            F().render(paper, design, { mode: 'view', layout: 'paper', values: values, onOpenFile: function (v) { F().openFile(v); } });
            var fit = function () {
                var pages = paper.querySelector('.rdf-pages');
                if (!pages) return;
                var w = paper.clientWidth - 36;
                pages.style.zoom = Math.min(1, Math.max(0.3, w / F().pageSize(design).w));
            };
            fit();
            setTimeout(fit, 60);
            Array.prototype.forEach.call(m.el.querySelectorAll('[data-file]'), function (b) {
                b.onclick = function () {
                    var f = (full.files || []).filter(function (x) { return x.key === b.getAttribute('data-file'); })[0];
                    if (f) F().openFile({ key: f.key, name: f.name, size: f.size, type: f.type });
                };
            });
            var count = function () { return m.el.querySelectorAll('[data-field]:checked').length; };
            var reviewed = !!full.reviewedAt;
            var applyLabel = function () { var n = count(); return '<i class="fas fa-user-check"></i> Update profile' + (n ? ' (' + n + ')' : ''); };
            m.setFoot(btn('print', '<i class="fas fa-print"></i> Print') + '<span class="rob-spacer"></span>' +
                (canView() ? btn('mark', reviewed ? 'Mark as not reviewed' : 'Mark reviewed') : '') +
                (editable && fields.length ? btn('apply', applyLabel(), 'primary', count() ? '' : ' disabled') : ''));
            m.q('[data-rob="print"]').onclick = function () { printPacket(design, values, p.patientName + ' — ' + p.formName); };
            var mark = m.q('[data-rob="mark"]');
            if (mark) mark.onclick = function () {
                mark.disabled = true;
                api('PUT', 'patient-form-requests/' + encodeURIComponent(p.key), { action: reviewed ? 'unreviewed' : 'reviewed' }).then(function () {
                    m.close();
                    notify(reviewed ? 'Marked as not reviewed.' : 'Marked reviewed.', 'success');
                    refresh();
                }).catch(function (e) { mark.disabled = false; m.q('#robErr').textContent = e.message; });
            };
            var apply = m.q('[data-rob="apply"]');
            if (apply) {
                m.el.addEventListener('change', function (e) {
                    if (!e.target.matches || !e.target.matches('[data-field]')) return;
                    apply.innerHTML = applyLabel();
                    apply.disabled = !count();
                });
                apply.onclick = function () {
                    var use = Array.prototype.map.call(m.el.querySelectorAll('[data-field]:checked'), function (c) { return c.getAttribute('data-field'); });
                    if (!use.length) return;
                    apply.disabled = true;
                    apply.innerHTML = 'Updating…';
                    api('PUT', 'patient-form-requests/' + encodeURIComponent(p.key), { action: 'apply', use: use }).then(function () {
                        m.close();
                        notify('Profile updated for ' + p.patientName + '.', 'success');
                        refresh();
                        syncUsers();
                    }).catch(function (e) {
                        apply.disabled = false;
                        apply.innerHTML = applyLabel();
                        m.q('#robErr').textContent = e.message;
                    });
                };
            }
        }).catch(function (err) {
            m.body.innerHTML = '<div class="rob-err">Couldn’t open the forms: ' + esc(err.message) + '</div>';
        });
    }

    // ---------------- strip actions ----------------
    function newLink(p) {
        api('PUT', 'patient-form-requests/' + encodeURIComponent(p.key), { action: 'newLink', expiresDays: 14 }).then(function (res) {
            showLink(res.token, res.expiresAt, p.patientName);
            refresh();
        }).catch(function (e) { notify('Couldn’t make a new link: ' + e.message, 'error'); });
    }
    function cancelPacket(p) {
        confirmBox('Cancel this link?', 'The link for <b>' + esc(p.patientName) + '</b> will stop working. You can make a new one later.', 'Cancel the link', true).then(function (ok) {
            if (!ok) return;
            api('PUT', 'patient-form-requests/' + encodeURIComponent(p.key), { action: 'cancel' }).then(function () { notify('Link cancelled.', 'success'); refresh(); })
                .catch(function (e) { notify('Couldn’t cancel it: ' + e.message, 'error'); });
        });
    }
    function deletePacket(p) {
        var text = p.submittedAt
            ? 'This deletes <b>' + esc(p.patientName) + '</b>’s onboarding answers and the files they sent. What was already copied to their profile stays.'
            : 'This deletes the onboarding link for <b>' + esc(p.patientName) + '</b>.';
        confirmBox('Delete onboarding?', text + ' This can’t be undone.', 'Delete', true).then(function (ok) {
            if (!ok) return;
            api('DELETE', 'patient-form-requests/' + encodeURIComponent(p.key)).then(function () { notify('Deleted.', 'success'); refresh(); })
                .catch(function (e) { notify('Couldn’t delete it: ' + e.message, 'error'); });
        });
    }

    document.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        var host = document.getElementById('usersOnboardingStrip');
        if (!host || !host.contains(t)) return;
        var b = t.closest('[data-rob]');
        if (!b) return;
        var act = b.getAttribute('data-rob');
        if (act === 'toggle-all') { S.showAll = !S.showAll; renderStrip(); return; }
        var row = b.closest('[data-key]');
        var p = row && findPacket(row.getAttribute('data-key'));
        if (!p) return;
        if (act === 'review') review(p);
        else if (act === 'newlink') newLink(p);
        else if (act === 'cancel') cancelPacket(p);
        else if (act === 'delete') deletePacket(p);
    });

    function init() {
        ensureStyles();
        syncButton();
        var list = document.getElementById('usersList');
        if (list && typeof MutationObserver === 'function') {
            var pending = false;
            new MutationObserver(function () {
                if (pending) return;
                pending = true;
                (root.requestAnimationFrame || setTimeout)(function () { pending = false; decorateCards(); syncButton(); });
            }).observe(list, { childList: true });
        }
    }
    if (document.readyState !== 'loading') init();
    else document.addEventListener('DOMContentLoaded', init);

    root.rdOnboarding = {
        start: start,
        refresh: refresh,
        review: function (key) { var p = findPacket(key); if (p) review(p); },
        syncButton: syncButton,
        _state: function () { return S; }
    };
})();
