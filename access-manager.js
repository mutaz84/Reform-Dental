/* Logins & Access: who can sign in, sign-in names, access levels, passwords, and who is on
   staff. This is the "Accounts" tab of the Logins & Access page; "Sign-in history" is the
   older login audit panel. Changes go to PUT /api/users/{id} with accessOnly: true. */
(function () {
    'use strict';

    var root = window;
    var S = { tab: 'accounts', filter: 'all', q: '', splitMissing: false, busy: {} };

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function notify(msg, type) { try { if (typeof root.showNotification === 'function') root.showNotification(msg, type || 'info'); } catch (_) {} }
    function can(category, perm, level) {
        try { return typeof root.hasPermission === 'function' && !!root.hasPermission(category, perm, level); } catch (_) { return false; }
    }
    function storage(key) { try { return localStorage.getItem(key) || ''; } catch (_) { return ''; } }
    function me() { return storage('loggedInUser').toLowerCase(); }
    function amAdmin() {
        var role = storage('userRole').toLowerCase();
        return me() === 'admin' || role === 'admin' || role === 'owner' || role === 'administrator';
    }
    function apiBase() {
        /* global API_BASE_URL */
        var base = (typeof API_BASE_URL !== 'undefined' && API_BASE_URL) ? String(API_BASE_URL) : '/api';
        return base.replace(/\/+$/, '');
    }
    function readJson(key) { try { return JSON.parse(storage(key) || '{}') || {}; } catch (_) { return {}; } }
    function usersDict() {
        try { if (typeof root.loadUsers === 'function') return root.loadUsers() || {}; } catch (_) {}
        return readJson('appUsers');
    }
    function saveDict(dict) {
        try { if (typeof root.saveUsers === 'function') { root.saveUsers(dict); return; } } catch (_) {}
        try { localStorage.setItem('appUsers', JSON.stringify(dict)); } catch (_) {}
    }
    function isOff(v) { return v === false || v === 0 || v === '0' || v === 'false'; }

    function people() {
        var dict = usersDict();
        var raw = readJson('appUsersRawFromAPI');
        return Object.keys(dict).map(function (username) {
            var u = dict[username] || {};
            var r = raw[username.toLowerCase()] || {};
            var name = u.name || [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || username;
            return {
                username: username,
                id: Number(u.id || u.dbId || r.Id || 0),
                name: name,
                job: u.jobTitle || r.JobTitle || '',
                role: String(u.role || r.Role || 'user').toLowerCase(),
                canSignIn: !isOff(u.canSignIn) && !isOff(r.CanSignIn),
                onStaff: !isOff(u.onStaff) && !isOff(r.OnStaff),
                lastSeen: u.lastSeen || r.LastSeen || '',
                failed: Number(u.failedLoginAttempts || r.FailedLoginAttempts || 0) || 0,
                photo: u.profileImage || u.photoData || '',
                color: u.color || '#0ea5e9',
                isAdminAccount: username.toLowerCase() === 'admin',
                isMe: username.toLowerCase() === me()
            };
        }).sort(function (a, b) { return a.name.localeCompare(b.name); });
    }

    function lastSeenText(value) {
        if (!value) return 'Never';
        var d = new Date(value);
        if (isNaN(d.getTime())) return 'Never';
        var mins = Math.round((Date.now() - d.getTime()) / 60000);
        if (mins < 2) return 'Just now';
        if (mins < 60) return mins + ' min ago';
        if (mins < 24 * 60) return Math.round(mins / 60) + ' h ago';
        return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    }

    function ensureStyles() {
        if (document.getElementById('rdaStyles')) return;
        var st = document.createElement('style');
        st.id = 'rdaStyles';
        st.textContent = [
            '.rda-tabs{display:flex;gap:.35rem;padding:.65rem .9rem 0;border-bottom:1px solid var(--border-color)}',
            '.rda-tab{border:0;background:none;padding:.6rem .95rem;font-weight:600;color:var(--text-secondary);border-bottom:2px solid transparent;cursor:pointer;font-size:.9rem}',
            '.rda-tab.on{color:var(--accent-primary,#0ea5e9);border-bottom-color:var(--accent-primary,#0ea5e9)}',
            '.rda{padding:.9rem;display:flex;flex-direction:column;gap:.75rem}',
            '.rda-intro{font-size:.85rem;color:var(--text-secondary)}',
            '.rda-bar{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}',
            '.rda-search{flex:1 1 220px;max-width:340px;padding:.55rem .7rem;border:1px solid var(--border-color);border-radius:8px;background:var(--card-bg);color:var(--text-primary)}',
            '.rda-chip{border:1px solid var(--border-color);background:var(--bg-secondary);color:var(--text-primary);border-radius:999px;padding:.35rem .75rem;font-size:.8rem;cursor:pointer}',
            '.rda-chip.on{border-color:var(--accent-primary,#0ea5e9);background:rgba(14,165,233,.1);color:var(--accent-primary,#0284c7);font-weight:600}',
            '.rda-note{border:1px solid #fcd34d;background:#fffbeb;color:#92400e;border-radius:8px;padding:.6rem .8rem;font-size:.85rem}',
            '.rda-table{width:100%;border-collapse:collapse;font-size:.88rem}',
            '.rda-table th{text-align:left;font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;color:var(--text-secondary);padding:.5rem .6rem;border-bottom:1px solid var(--border-color)}',
            '.rda-table td{padding:.55rem .6rem;border-bottom:1px solid var(--border-color);vertical-align:middle;color:var(--text-primary)}',
            '.rda-person{display:flex;align-items:center;gap:.6rem}',
            '.rda-avatar{width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;flex:0 0 auto;overflow:hidden}',
            '.rda-avatar img{width:100%;height:100%;object-fit:cover}',
            '.rda-sub{font-size:.75rem;color:var(--text-secondary)}',
            '.rda-pill{display:inline-block;border-radius:999px;padding:.12rem .55rem;font-size:.72rem;font-weight:700;text-transform:capitalize}',
            '.rda-pill.admin{background:#fee2e2;color:#b91c1c}.rda-pill.manager{background:#fef3c7;color:#b45309}.rda-pill.user{background:#dcfce7;color:#15803d}',
            '.rda-pill.off{background:#f3f4f6;color:#4b5563;text-transform:none}',
            '.rda-switch{position:relative;width:40px;height:22px;border-radius:999px;border:0;background:#cbd5e1;cursor:pointer;padding:0;vertical-align:middle}',
            '.rda-switch::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s}',
            '.rda-switch[aria-checked="true"]{background:#10b981}.rda-switch[aria-checked="true"]::after{left:21px}',
            '.rda-switch:disabled{opacity:.45;cursor:not-allowed}',
            '.rda-btn{border:1px solid var(--border-color);background:var(--card-bg);color:var(--text-primary);border-radius:7px;padding:.35rem .65rem;font-size:.8rem;cursor:pointer;white-space:nowrap}',
            '.rda-btn.primary{background:#0ea5e9;border-color:#0ea5e9;color:#fff;font-weight:600}',
            '.rda-btn:disabled{opacity:.5;cursor:not-allowed}',
            '.rda-actions{display:flex;gap:.35rem;justify-content:flex-end;flex-wrap:wrap}',
            '.rda-empty{padding:1.5rem;text-align:center;color:var(--text-secondary)}',
            '.rda-back{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:20050;display:flex;align-items:center;justify-content:center;padding:1rem}',
            '.rda-dialog{background:var(--card-bg,#fff);color:var(--text-primary);border-radius:14px;width:min(480px,96vw);box-shadow:0 20px 50px rgba(0,0,0,.25);overflow:hidden}',
            '.rda-dialog h4{margin:0;padding:1rem 1.1rem;border-bottom:1px solid var(--border-color);font-size:1rem}',
            '.rda-dialog .body{padding:1rem 1.1rem;display:grid;gap:.75rem}',
            '.rda-dialog label{display:grid;gap:.3rem;font-size:.82rem;color:var(--text-secondary)}',
            '.rda-dialog input[type=text],.rda-dialog input[type=password],.rda-dialog select{padding:.55rem .65rem;border:1px solid var(--border-color);border-radius:8px;background:var(--bg-primary,#fff);color:var(--text-primary);font-size:.9rem}',
            '.rda-dialog .check{display:flex;align-items:center;gap:.5rem;color:var(--text-primary);font-size:.88rem}',
            '.rda-dialog .check input[type=checkbox]{-webkit-appearance:checkbox!important;appearance:auto!important;width:16px!important;height:16px!important;min-width:16px;margin:0!important;padding:0!important;border:0!important;background:none!important;box-shadow:none!important;accent-color:#0ea5e9;flex:0 0 auto}',
            '.rda-dialog .foot{display:flex;justify-content:flex-end;gap:.5rem;padding:.8rem 1.1rem;border-top:1px solid var(--border-color)}',
            '.rda-dialog .err{color:#b91c1c;font-size:.83rem;min-height:1em}',
            '.rda-dialog .hint{font-size:.78rem;color:var(--text-tertiary,#64748b)}'
        ].join('\n');
        document.head.appendChild(st);
    }

    function pane() { return document.getElementById('rdAccessAccountsPane'); }

    function render() {
        var host = pane();
        if (!host) return;
        ensureStyles();
        var editable = can('users', 'edit');
        var list = people();
        var counts = {
            all: list.length,
            signin: list.filter(function (p) { return p.canSignIn; }).length,
            nosignin: list.filter(function (p) { return !p.canSignIn; }).length,
            notstaff: list.filter(function (p) { return !p.onStaff; }).length
        };
        var q = S.q.trim().toLowerCase();
        var shown = list.filter(function (p) {
            if (S.filter === 'signin' && !p.canSignIn) return false;
            if (S.filter === 'nosignin' && p.canSignIn) return false;
            if (S.filter === 'notstaff' && p.onStaff) return false;
            if (q && (p.name + ' ' + p.username + ' ' + p.job + ' ' + p.role).toLowerCase().indexOf(q) < 0) return false;
            return true;
        });
        var chip = function (key, label) {
            return '<button type="button" class="rda-chip' + (S.filter === key ? ' on' : '') + '" data-rda="filter" data-key="' + key + '" data-rd-btn="skip">' + label + ' (' + counts[key] + ')</button>';
        };
        var rows = shown.map(function (p) {
            var initial = esc((p.name.charAt(0) || '?').toUpperCase());
            var avatar = p.photo
                ? '<span class="rda-avatar"><img src="' + esc(p.photo) + '" alt=""></span>'
                : '<span class="rda-avatar" style="background:' + esc(p.color) + '">' + initial + '</span>';
            var lockSignIn = !editable || p.isMe || p.isAdminAccount || S.busy[p.username];
            var lockStaff = !editable || S.busy[p.username];
            var signInTitle = p.isMe ? "You can't turn off your own sign-in" : (p.isAdminAccount ? "The admin account always signs in" : (p.canSignIn ? 'Can sign in' : "Can't sign in"));
            var enc = esc(p.username);
            return '<tr data-user="' + enc + '">' +
                '<td><div class="rda-person">' + avatar + '<div><div>' + esc(p.name) + (p.isMe ? ' <span class="rda-sub">(you)</span>' : '') + '</div>' +
                    '<div class="rda-sub">' + esc(p.job || '—') + '</div></div></div></td>' +
                '<td>' + (p.canSignIn ? esc(p.username) : '<span class="rda-pill off">No sign-in</span>') +
                    (p.failed > 0 && p.canSignIn ? '<div class="rda-sub">' + p.failed + ' failed ' + (p.failed === 1 ? 'try' : 'tries') + '</div>' : '') + '</td>' +
                '<td>' + (p.canSignIn ? '<span class="rda-pill ' + esc(p.role) + '">' + esc(p.role) + '</span>' : '<span class="rda-sub">—</span>') + '</td>' +
                '<td><button type="button" class="rda-switch" role="switch" aria-checked="' + p.canSignIn + '" aria-label="Can sign in: ' + esc(p.name) + '" title="' + esc(signInTitle) + '" data-rda="toggle" data-field="canSignIn"' + (lockSignIn ? ' disabled' : '') + ' data-rd-btn="skip"></button></td>' +
                '<td><button type="button" class="rda-switch" role="switch" aria-checked="' + p.onStaff + '" aria-label="On staff: ' + esc(p.name) + '" title="' + (p.onStaff ? 'Shows on the Team page, schedules and attendance' : 'A login only: hidden from the Team page, schedules and attendance') + '" data-rda="toggle" data-field="onStaff"' + (lockStaff ? ' disabled' : '') + ' data-rd-btn="skip"></button></td>' +
                '<td>' + esc(lastSeenText(p.lastSeen)) + '</td>' +
                '<td><div class="rda-actions">' +
                    (editable && !p.isAdminAccount ? '<button type="button" class="rda-btn' + (p.canSignIn ? '' : ' primary') + '" data-rda="edit" data-rd-btn="skip">' + (p.canSignIn ? 'Edit sign-in' : 'Give a login') + '</button>' : '') +
                    (editable && p.isAdminAccount && p.isMe ? '<button type="button" class="rda-btn" data-rda="edit" data-rd-btn="skip">Change password</button>' : '') +
                    (can('users', 'manage_permissions') && p.canSignIn && !p.isAdminAccount ? '<button type="button" class="rda-btn" data-rda="perms" data-rd-btn="skip">Permissions</button>' : '') +
                '</div></td></tr>';
        }).join('');
        host.innerHTML = '<div class="rda" data-rd-keep-colors="1">' +
            '<div class="rda-intro">Who can sign in to ReformDental, their sign-in names and access levels. Turn off <b>On staff</b> for logins that aren\'t employees (an owner who doesn\'t work shifts, an accountant): they won\'t show on the Team page, schedules or attendance.</div>' +
            (S.splitMissing ? '<div class="rda-note">The <b>Can sign in</b> and <b>On staff</b> switches need one database update first: run <code>database/employee-hr-migration.sql</code>.</div>' : '') +
            (!editable ? '<div class="rda-note">You can look, but changing sign-in details needs Users &gt; Edit Users permission.</div>' : '') +
            '<div class="rda-bar"><input type="search" class="rda-search" placeholder="Search name, sign-in name or job" value="' + esc(S.q) + '" data-rda="search" aria-label="Search logins">' +
                chip('all', 'Everyone') + chip('signin', 'Can sign in') + chip('nosignin', 'No sign-in') + chip('notstaff', 'Not on staff') + '</div>' +
            (shown.length
                ? '<div style="overflow:auto"><table class="rda-table"><thead><tr><th>Person</th><th>Sign-in name</th><th>Access level</th><th>Can sign in</th><th>On staff</th><th>Last active</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>'
                : '<div class="rda-empty">' + (list.length ? 'Nobody matches.' : 'No people yet. Add them on the Team page.') + '</div>') +
            '</div>';
    }

    function findPerson(username) {
        var lower = String(username || '').toLowerCase();
        return people().filter(function (p) { return p.username.toLowerCase() === lower; })[0] || null;
    }

    function updateLocal(username, changes) {
        var dict = usersDict();
        var key = Object.keys(dict).filter(function (k) { return k.toLowerCase() === String(username).toLowerCase(); })[0];
        if (!key) return;
        var entry = dict[key];
        if (changes.username && changes.username !== key) {
            delete dict[key];
            entry.username = changes.username;
            key = changes.username;
        }
        if (changes.role) entry.role = changes.role;
        if (typeof changes.canSignIn === 'boolean') entry.canSignIn = changes.canSignIn;
        if (typeof changes.onStaff === 'boolean') entry.onStaff = changes.onStaff;
        if (changes.passwordChanged) entry.failedLoginAttempts = 0;
        dict[key] = entry;
        saveDict(dict);
    }

    function refreshFromServer() {
        try {
            if (typeof root.syncUsersFromAPI === 'function') {
                Promise.resolve(root.syncUsersFromAPI()).then(function () { render(); }).catch(function () {});
            }
        } catch (_) {}
        try { if (typeof root.displayUsersList === 'function') root.displayUsersList(); } catch (_) {}
    }

    function save(person, body) {
        if (!(person.id > 0)) return Promise.reject(new Error('This person has no database record yet. Refresh and try again.'));
        body.accessOnly = true;
        return fetch(apiBase() + '/users/' + encodeURIComponent(person.id), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
                if (res.ok) return data;
                if (data && data.code === 'EMPLOYEE_SPLIT_MISSING') { S.splitMissing = true; render(); }
                var err = new Error((data && data.error) || ('The change was not saved (' + res.status + ').'));
                err.status = res.status;
                throw err;
            });
        });
    }

    function toggle(username, field, on) {
        var person = findPerson(username);
        if (!person) return;
        S.busy[username] = true;
        render();
        var body = {};
        body[field] = on;
        save(person, body).then(function (data) {
            delete S.busy[username];
            var changes = {};
            changes[field] = on;
            updateLocal(username, changes);
            render();
            if (field === 'canSignIn') notify(on ? person.name + ' can sign in again.' : person.name + " can't sign in now" + (data && data.user && data.user.signedOut ? ' and was signed out.' : '.'), 'success');
            else notify(on ? person.name + ' is on staff.' : person.name + ' is now a login only (not on staff).', 'success');
            refreshFromServer();
        }).catch(function (err) {
            delete S.busy[username];
            render();
            notify(err.message, 'error');
        });
    }

    function openEditor(username) {
        var person = findPerson(username);
        if (!person) { notify('Person not found. Refresh and try again.', 'warning'); return; }
        ensureStyles();
        var giving = !person.canSignIn;
        // Added without a login: their sign-in name was made up for them and they have no password yet.
        var neverHadLogin = giving && /\.[0-9a-f]{6}$/.test(person.username);
        var roleOptions = ['user', 'manager'].concat(amAdmin() || person.role === 'admin' ? ['admin'] : []);
        var roleLabels = { user: 'User', manager: 'Manager', admin: 'Admin' };
        var canRole = can('users', 'manage_permissions') && !person.isMe && !person.isAdminAccount;
        var back = document.createElement('div');
        back.className = 'rda-back';
        back.setAttribute('data-rd-keep-colors', '1');
        back.innerHTML = '<div class="rda-dialog" role="dialog" aria-modal="true" aria-labelledby="rdaDlgTitle">' +
            '<h4 id="rdaDlgTitle">' + (giving ? 'Give ' + esc(person.name) + ' a login' : 'Sign-in for ' + esc(person.name)) + '</h4>' +
            '<div class="body">' +
                '<label>Sign-in name<input type="text" id="rdaUsername" value="' + esc(neverHadLogin ? '' : person.username) + '" autocomplete="off"' + (person.isAdminAccount ? ' disabled' : '') + ' placeholder="e.g. jane.smith"></label>' +
                '<label>Access level<select id="rdaRole"' + (canRole ? '' : ' disabled') + '>' + roleOptions.map(function (r) {
                    return '<option value="' + r + '"' + (r === person.role ? ' selected' : '') + '>' + roleLabels[r] + '</option>';
                }).join('') + '</select>' + (!canRole && !person.isMe ? '<span class="hint">Changing access levels needs Users &gt; Manage Permissions.</span>' : '') + '</label>' +
                '<label>' + (neverHadLogin ? 'Password' : 'New password') + '<input type="password" id="rdaPw1" autocomplete="new-password" placeholder="' + (neverHadLogin ? 'At least 6 characters' : 'Leave blank to keep the current one') + '"></label>' +
                '<label>Confirm password<input type="password" id="rdaPw2" autocomplete="new-password"></label>' +
                (person.isAdminAccount ? '' :
                    '<div class="check"><input type="checkbox" id="rdaCanSignIn"' + (giving || person.canSignIn ? ' checked' : '') + (person.isMe ? ' disabled' : '') + '><label for="rdaCanSignIn" style="display:inline">Can sign in</label></div>' +
                    '<div class="check"><input type="checkbox" id="rdaOnStaff"' + (person.onStaff ? ' checked' : '') + '><label for="rdaOnStaff" style="display:inline">On staff (shows on the Team page, schedules and attendance)</label></div>') +
                '<div class="hint">Share the password with them in person or by phone. They can change it after signing in.</div>' +
                '<div class="err" id="rdaErr" role="alert"></div>' +
            '</div>' +
            '<div class="foot"><button type="button" class="rda-btn" data-rda="cancel" data-rd-btn="skip">Cancel</button>' +
                '<button type="button" class="rda-btn primary" data-rda="save" data-rd-btn="skip">' + (giving ? 'Give login' : 'Save') + '</button></div>' +
            '</div>';
        document.body.appendChild(back);
        var $ = function (id) { return back.querySelector('#' + id); };
        var close = function () { back.remove(); document.removeEventListener('keydown', onKey, true); };
        var onKey = function (e) { if (e.key === 'Escape') close(); };
        document.addEventListener('keydown', onKey, true);
        back.addEventListener('click', function (e) {
            if (e.target === back || (e.target.closest && e.target.closest('[data-rda="cancel"]'))) { close(); return; }
            if (!(e.target.closest && e.target.closest('[data-rda="save"]'))) return;
            var err = $('rdaErr');
            var body = {};
            var wantedName = $('rdaUsername').value.trim();
            var pw1 = $('rdaPw1').value;
            var pw2 = $('rdaPw2').value;
            var wantsSignIn = $('rdaCanSignIn') ? $('rdaCanSignIn').checked : true;
            if (!person.isAdminAccount && wantedName !== person.username) {
                if (!/^[A-Za-z0-9._@+-]{3,50}$/.test(wantedName)) { err.textContent = 'Sign-in names are 3 to 50 letters, numbers, dots, dashes, underscores or @.'; return; }
                body.username = wantedName;
            }
            if (canRole && $('rdaRole').value !== person.role) body.role = $('rdaRole').value;
            if (pw1 || pw2) {
                if (pw1 !== pw2) { err.textContent = "The passwords don't match."; return; }
                body.newPassword = pw1;
            } else if (neverHadLogin && wantsSignIn) {
                err.textContent = 'Give them a password so they can sign in.';
                return;
            }
            if (neverHadLogin && wantsSignIn && !body.username) {
                err.textContent = 'Choose a sign-in name for them.';
                return;
            }
            if ($('rdaCanSignIn') && wantsSignIn !== person.canSignIn) body.canSignIn = wantsSignIn;
            if ($('rdaOnStaff') && $('rdaOnStaff').checked !== person.onStaff) body.onStaff = $('rdaOnStaff').checked;
            if (!Object.keys(body).length) { close(); return; }
            var btn = back.querySelector('[data-rda="save"]');
            btn.disabled = true;
            err.textContent = '';
            save(person, body).then(function (data) {
                updateLocal(person.username, {
                    username: body.username, role: body.role, canSignIn: body.canSignIn, onStaff: body.onStaff,
                    passwordChanged: !!body.newPassword
                });
                close();
                render();
                notify(giving && body.canSignIn ? person.name + ' can sign in now as "' + (body.username || person.username) + '".' : 'Sign-in details saved.', 'success');
                refreshFromServer();
                return data;
            }).catch(function (e2) {
                btn.disabled = false;
                err.textContent = e2.message;
            });
        });
        setTimeout(function () { var first = $('rdaUsername'); if (first && !first.disabled) first.focus(); }, 30);
    }

    function openPermissions(username) {
        try {
            if (typeof root.openPermissionsManagement === 'function') root.openPermissionsManagement();
            setTimeout(function () { try { if (typeof root.selectPermissionUser === 'function') root.selectPermissionUser(username); } catch (_) {} }, 80);
        } catch (_) {}
    }

    function show(tab) {
        S.tab = tab === 'history' ? 'history' : 'accounts';
        var a = document.getElementById('rdAccessAccountsPane');
        var h = document.getElementById('rdAccessHistoryPane');
        if (a) a.style.display = S.tab === 'accounts' ? '' : 'none';
        if (h) h.style.display = S.tab === 'history' ? '' : 'none';
        document.querySelectorAll('[data-rda-tab]').forEach(function (b) {
            var on = b.getAttribute('data-rda-tab') === S.tab;
            b.classList.toggle('on', on);
            b.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        ensureStyles();
        if (S.tab === 'accounts') render();
        else if (typeof root.renderLoginAuditPanel === 'function') { try { root.renderLoginAuditPanel(); } catch (_) {} }
    }

    document.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        var tabBtn = t.closest('[data-rda-tab]');
        if (tabBtn) { show(tabBtn.getAttribute('data-rda-tab')); return; }
        var host = pane();
        if (!host || !host.contains(t)) return;
        var btn = t.closest('[data-rda]');
        if (!btn) return;
        var act = btn.getAttribute('data-rda');
        var row = btn.closest('tr[data-user]');
        var username = row ? row.getAttribute('data-user') : '';
        if (act === 'filter') { S.filter = btn.getAttribute('data-key'); render(); return; }
        if (act === 'toggle' && !btn.disabled) {
            var field = btn.getAttribute('data-field');
            var turnOn = btn.getAttribute('aria-checked') !== 'true';
            // Turning sign-in on goes through the dialog, so they get a sign-in name and password.
            if (field === 'canSignIn' && turnOn) openEditor(username);
            else toggle(username, field, turnOn);
            return;
        }
        if (act === 'edit') { openEditor(username); return; }
        if (act === 'perms') { openPermissions(username); }
    });
    document.addEventListener('input', function (e) {
        var t = e.target;
        if (!t || !t.matches || !t.matches('[data-rda="search"]')) return;
        S.q = t.value;
        var pos = t.selectionStart;
        render();
        var again = document.querySelector('[data-rda="search"]');
        if (again) { again.focus(); try { again.setSelectionRange(pos, pos); } catch (_) {} }
    });

    if (document.readyState !== 'loading') ensureStyles();
    else document.addEventListener('DOMContentLoaded', ensureStyles);

    root.rdAccess = {
        show: show,
        render: render,
        openEditor: function (username) { show('accounts'); openEditor(username); },
        _state: function () { return S; }
    };
})();
