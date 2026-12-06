/* Sticky notes: private notes for each person plus one shared board for the office.
   - The Sticky Notes page: a tidy wall (pinned first, drag to reorder), search and filters,
     done notes and a recycle bin.
   - A quick panel from the Notes button at the top of every page.
   - A "My notes" card on the dashboard.
   Notes can have a checklist, a due date (with a heads-up when it's due), someone it's for
   (office notes) and photos. Server: /api/notes and /api/note-photos. */
(function () {
    'use strict';

    var root = window;
    var COLORS = [
        ['yellow', '#FFF4A8', '#E9D96B'], ['pink', '#FFD6E5', '#F1A9C4'], ['blue', '#D3E9FF', '#9CC7F0'],
        ['green', '#D6F4DA', '#9FD8A9'], ['purple', '#E8DEFF', '#C3B0F2'], ['orange', '#FFE2BF', '#F2BC7C'], ['gray', '#ECEEF2', '#C9CED6']
    ];
    var COLOR_NAMES = { yellow: 'Yellow', pink: 'Pink', blue: 'Blue', green: 'Green', purple: 'Purple', orange: 'Orange', gray: 'Gray' };
    var S = {
        data: { personal: [], office: null }, access: 'hidden', manage: false, me: null, photosOn: true,
        team: null, loaded: false, missing: false, error: '', seq: 0, loading: null,
        tab: 'personal', view: 'active', filter: 'all', search: '',
        other: { done: null, deleted: null },
        panelOpen: false, panelTab: 'personal', editor: null
    };
    var photoUrls = {};

    // ---------------- helpers ----------------
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function notify(msg, type) { try { if (typeof root.showNotification === 'function') root.showNotification(msg, type || 'info'); } catch (_) {} }
    function can(category, perm, level) { try { return typeof root.hasPermission === 'function' && !!root.hasPermission(category, perm, level || 'full'); } catch (_) { return false; } }
    function apiBase() {
        /* global API_BASE_URL */
        var base = (typeof API_BASE_URL !== 'undefined' && API_BASE_URL) ? String(API_BASE_URL) : '/api';
        return base.replace(/\/+$/, '');
    }
    function api(method, path, body) {
        return fetch(apiBase() + '/' + path, {
            method: method, cache: 'no-store',
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined
        }).then(function (res) {
            return res.json().catch(function () { return null; }).then(function (data) {
                if (!res.ok) {
                    var err = new Error((data && data.error) || ('The server answered ' + res.status + '.'));
                    err.status = res.status; err.code = data && data.code;
                    throw err;
                }
                return data;
            });
        });
    }
    function btn(act, html, kind, extra) {
        return '<button type="button" class="rn-btn' + (kind ? ' ' + kind : '') + '" data-rn="' + act + '" data-rd-btn="skip"' + (extra || '') + '>' + html + '</button>';
    }
    function pad(n) { return String(n).padStart(2, '0'); }
    function todayIso() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
    function addDays(iso, n) { var d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
    function fmtTime(hhmm) {
        if (!hhmm) return '';
        var p = hhmm.split(':'); var d = new Date(2000, 0, 1, Number(p[0]), Number(p[1]));
        return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    }
    function fmtDay(iso) {
        if (!iso) return '';
        var t = todayIso();
        if (iso === t) return 'Today';
        if (iso === addDays(t, 1)) return 'Tomorrow';
        if (iso === addDays(t, -1)) return 'Yesterday';
        var d = new Date(iso + 'T12:00:00');
        return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    }
    function fmtWhen(v) {
        if (!v) return '';
        var d = new Date(v); if (isNaN(d.getTime())) return '';
        var sameYear = d.getFullYear() === new Date().getFullYear();
        return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric' }) + ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    }
    function dueState(n) {
        if (!n.dueDate || n.doneAt) return '';
        var t = todayIso();
        if (n.dueDate < t) return 'overdue';
        if (n.dueDate === t) {
            if (n.dueTime) { var now = new Date(); if (n.dueTime <= pad(now.getHours()) + ':' + pad(now.getMinutes())) return 'overdue'; }
            return 'today';
        }
        if (n.dueDate === addDays(t, 1)) return 'soon';
        return 'later';
    }
    function noteLabel(n) {
        var t = String(n.title || '').trim();
        if (t) return t;
        var first = String(n.text || '').trim().split('\n')[0];
        if (first) return first.length > 60 ? first.slice(0, 57) + '…' : first;
        var item = (n.checklist || [])[0];
        return item ? item.text : 'Note';
    }
    function initials(name) {
        var p = String(name || '').trim().split(/\s+/);
        return ((p[0] || '')[0] || '').toUpperCase() + ((p.length > 1 ? p[p.length - 1][0] : '') || '').toUpperCase();
    }
    function allNotes() { return (S.data.personal || []).concat(S.data.office || []); }
    function findNote(id) {
        id = Number(id);
        var lists = [S.data.personal || [], S.data.office || [], S.other.done ? S.other.done.personal.concat(S.other.done.office || []) : [], S.other.deleted ? S.other.deleted.personal.concat(S.other.deleted.office || []) : []];
        for (var i = 0; i < lists.length; i += 1) { var hit = lists[i].filter(function (n) { return n.id === id; })[0]; if (hit) return hit; }
        return null;
    }
    function isReminderMine(n) {
        if (!n.dueDate || n.doneAt) return false;
        if (n.scope === 'personal') return true;
        return n.assignedTo === S.me || (n.assignedTo == null && n.createdBy === S.me);
    }
    function dueCount() { return allNotes().filter(function (n) { var d = dueState(n); return isReminderMine(n) && (d === 'overdue' || d === 'today'); }).length; }
    function forMeCount() { return (S.data.office || []).filter(function (n) { return n.assignedTo === S.me; }).length; }

    // ---------------- styles ----------------
    function ensureStyles() {
        if (document.getElementById('rnStyles')) return;
        var css = [
            '#rdNotesPage{width:100%;min-width:0;box-sizing:border-box}',
            '.rn-page{padding:1.25rem 1.5rem 2rem;max-width:1500px;width:100%;min-width:0;box-sizing:border-box;margin:0 auto;color:var(--text-primary)}',
            '.rn-head{display:flex;align-items:center;gap:.75rem;flex-wrap:wrap;margin-bottom:.9rem}',
            '.rn-head h2{margin:0;font-size:1.35rem;display:flex;align-items:center;gap:.5rem}',
            '.rn-head h2 i{color:#d9a400}',
            '.rn-spacer{flex:1}',
            '.rn-tabs{display:inline-flex;background:var(--bg-secondary);border:1px solid var(--border-color);border-radius:10px;padding:3px;gap:2px}',
            '.rn-tab{border:0;background:none;padding:.42rem .85rem;border-radius:8px;font-weight:650;font-size:.85rem;color:var(--text-secondary);cursor:pointer;display:inline-flex;gap:.4rem;align-items:center;white-space:nowrap}',
            '.rn-tab.on{background:var(--card-bg,#fff);color:var(--text-primary);box-shadow:0 1px 3px rgba(15,23,42,.12)}',
            '.rn-count{font-size:.72rem;font-weight:700;background:var(--bg-secondary);border-radius:999px;padding:0 .45rem;color:var(--text-secondary)}',
            '.rn-tab.on .rn-count{background:#fef3c7;color:#92400e}',
            '.rn-btn{border:1px solid var(--border-color);background:var(--card-bg,#fff);color:var(--text-primary);border-radius:8px;padding:.45rem .8rem;font-size:.83rem;font-weight:650;cursor:pointer;display:inline-flex;align-items:center;gap:.4rem;white-space:nowrap;line-height:1.2;text-decoration:none}',
            '.rn-btn:hover{border-color:#0F5E75}',
            '.rn-btn.primary{background:#0F5E75;border-color:#0F5E75;color:#fff}',
            '.rn-btn.danger{color:#b91c1c}',
            '.rn-btn.ghost{border-color:transparent;background:none}',
            '.rn-btn:disabled{opacity:.5;cursor:not-allowed}',
            '.rn-icon{border:0;background:none;width:28px;height:28px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:rgba(0,0,0,.45);font-size:.85rem;flex:0 0 auto;padding:0}',
            '.rn-icon:hover{background:rgba(0,0,0,.07);color:rgba(0,0,0,.8)}',
            '.rn-icon.on{color:#b45309}',
            '.rn-tools{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap;margin-bottom:.9rem}',
            '.rn-search{position:relative;flex:1 1 220px;max-width:360px}',
            '.rn-search i{position:absolute;left:.7rem;top:50%;transform:translateY(-50%);color:var(--text-secondary);font-size:.8rem}',
            '.rn-input{width:100%!important;box-sizing:border-box;padding:.5rem .7rem!important;border:1px solid var(--border-color)!important;border-radius:8px!important;background:var(--card-bg,#fff)!important;color:var(--text-primary)!important;font-size:.88rem!important;height:auto!important;font-family:inherit}',
            '.rn-search .rn-input{padding-left:2rem!important}',
            '.rn-chip{border:1px solid var(--border-color);background:var(--card-bg,#fff);border-radius:999px;padding:.3rem .7rem;font-size:.78rem;font-weight:650;color:var(--text-secondary);cursor:pointer;display:inline-flex;gap:.35rem;align-items:center}',
            '.rn-chip.on{background:#0F5E75;border-color:#0F5E75;color:#fff}',
            '.rn-quick{display:flex;gap:.5rem;align-items:center;background:var(--card-bg,#fff);border:1px solid var(--border-color);border-radius:12px;padding:.5rem .6rem .5rem .9rem;margin-bottom:1rem;box-shadow:0 1px 3px rgba(15,23,42,.05)}',
            '.rn-quick input{flex:1;min-width:0;border:0!important;outline:none!important;background:none!important;font-size:.95rem!important;color:var(--text-primary)!important;padding:.35rem 0!important;box-shadow:none!important;height:auto!important}',
            '.rn-dots{display:inline-flex;gap:4px}',
            '.rn-dot{width:18px;height:18px;border-radius:50%;border:2px solid transparent;cursor:pointer;padding:0;box-shadow:inset 0 0 0 1px rgba(0,0,0,.12)}',
            '.rn-dot.on{border-color:#0F5E75}',
            '.rn-wall{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px;align-items:start}',
            '.rn-group{font-size:.72rem;letter-spacing:.06em;text-transform:uppercase;font-weight:750;color:var(--text-secondary);margin:.4rem 0 .5rem;display:flex;align-items:center;gap:.4rem}',
            '.rn-card{position:relative;border-radius:10px;padding:.55rem .75rem .6rem;box-shadow:0 1px 2px rgba(0,0,0,.08),0 4px 12px rgba(15,23,42,.06);cursor:pointer;color:#2b2a26;display:flex;flex-direction:column;gap:.4rem;min-height:96px;min-width:0;max-height:330px;overflow:hidden;border:1px solid rgba(0,0,0,.06);transition:box-shadow .15s,transform .15s}',
            '.rn-card:hover{box-shadow:0 2px 4px rgba(0,0,0,.1),0 8px 20px rgba(15,23,42,.1)}',
            '.rn-card:focus-visible{outline:2px solid #0F5E75;outline-offset:2px}',
            '.rn-card.overdue{box-shadow:0 0 0 2px #ef4444,0 4px 12px rgba(15,23,42,.06)}',
            '.rn-card.dragging{opacity:.35}',
            '.rn-ghost{position:fixed;z-index:20080;pointer-events:none;transform:rotate(2deg);box-shadow:0 12px 30px rgba(0,0,0,.25)!important;opacity:.95}',
            '.rn-card-top{display:flex;align-items:flex-start;gap:.2rem}',
            '.rn-grip{cursor:grab;touch-action:none;color:rgba(0,0,0,.3);margin-left:-.3rem}',
            '.rn-grip:active{cursor:grabbing}',
            '.rn-title{flex:1;min-width:0;font-weight:750;font-size:.93rem;line-height:1.3;padding-top:.25rem;overflow-wrap:anywhere}',
            '.rn-text{font-size:.86rem;line-height:1.42;white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:7;-webkit-box-orient:vertical;overflow:hidden}',
            '.rn-checks{list-style:none;margin:0;padding:0;display:grid;gap:.15rem;font-size:.85rem}',
            '.rn-checks label{display:flex!important;gap:.45rem;align-items:flex-start;cursor:pointer;line-height:1.3;margin:0!important;font-weight:400!important;color:inherit!important}',
            '.rn-checks li.done span{text-decoration:line-through;opacity:.55}',
            '.rn-cb{-webkit-appearance:auto!important;appearance:auto!important;width:15px!important;height:15px!important;min-width:15px;margin:.12rem 0 0!important;padding:0!important;border:0!important;background:none!important;box-shadow:none!important;accent-color:#0F5E75;flex:0 0 auto;cursor:pointer}',
            '.rn-more{font-size:.75rem;opacity:.65}',
            '.rn-thumbs{display:flex;gap:5px}',
            '.rn-thumb{width:56px;height:56px;border-radius:6px;object-fit:cover;background:rgba(0,0,0,.08);display:block}',
            '.rn-foot{display:flex;flex-wrap:wrap;gap:.3rem;align-items:center;margin-top:auto;font-size:.72rem;color:rgba(0,0,0,.6)}',
            '.rn-pill{display:inline-flex;align-items:center;gap:.25rem;border-radius:999px;padding:.12rem .45rem;background:rgba(255,255,255,.65);font-weight:650;font-size:.72rem;color:#3f3d37;white-space:nowrap}',
            '.rn-pill.overdue{background:#fee2e2;color:#b91c1c}',
            '.rn-pill.today{background:#fef3c7;color:#92400e}',
            '.rn-ava{width:18px;height:18px;border-radius:50%;background:#0F5E75;color:#fff;font-size:.58rem;display:inline-flex;align-items:center;justify-content:center;font-weight:800}',
            '.rn-by{margin-left:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}',
            '.rn-empty{border:2px dashed var(--border-color);border-radius:14px;padding:2.5rem 1rem;text-align:center;color:var(--text-secondary)}',
            '.rn-empty i{font-size:1.8rem;color:#e0b400;margin-bottom:.5rem;display:block}',
            '.rn-note{border:1px solid #fcd34d;background:#fffbeb;color:#92400e;border-radius:10px;padding:.7rem .9rem;font-size:.88rem;margin-bottom:1rem}',
            '.rn-list{display:grid;gap:.5rem}',
            '.rn-row{display:flex;gap:.7rem;align-items:center;border:1px solid var(--border-color);border-radius:10px;padding:.55rem .75rem;background:var(--card-bg,#fff)}',
            '.rn-swatch{width:12px;height:36px;border-radius:4px;flex:0 0 auto}',
            '.rn-row-main{flex:1;min-width:0}',
            '.rn-row-main b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
            '.rn-sub{font-size:.76rem;color:var(--text-secondary)}',
            // dialog
            '.rn-back{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:20050;display:flex;align-items:center;justify-content:center;padding:1rem}',
            '.rn-dialog{width:min(620px,96vw);max-height:92vh;border-radius:14px;box-shadow:0 24px 60px rgba(0,0,0,.3);display:flex;flex-direction:column;overflow:hidden;color:#2b2a26}',
            '.rn-dlg-head{display:flex;align-items:center;gap:.3rem;padding:.6rem .7rem .2rem 1rem}',
            '.rn-dlg-body{padding:.2rem 1rem 1rem;overflow:auto;display:grid;gap:.7rem;flex:1;min-height:0}',
            '.rn-dlg-title{flex:1;min-width:0;border:0!important;background:none!important;font-size:1.15rem!important;font-weight:750!important;color:#2b2a26!important;outline:none!important;padding:.35rem 0!important;box-shadow:none!important;height:auto!important}',
            '.rn-dlg-text{border:0!important;background:rgba(255,255,255,.45)!important;border-radius:8px!important;padding:.55rem .65rem!important;font-size:.92rem!important;line-height:1.45;color:#2b2a26!important;min-height:110px;resize:vertical;outline:none!important;box-shadow:none!important;width:100%!important;box-sizing:border-box;font-family:inherit}',
            '.rn-sec{font-size:.7rem;text-transform:uppercase;letter-spacing:.06em;font-weight:800;color:rgba(0,0,0,.5);display:flex;align-items:center;gap:.4rem}',
            '.rn-item{display:flex;align-items:center;gap:.4rem}',
            '.rn-item input[type=text]{flex:1;min-width:0;border:0!important;border-bottom:1px solid rgba(0,0,0,.12)!important;background:none!important;padding:.3rem .1rem!important;font-size:.9rem!important;color:#2b2a26!important;outline:none!important;border-radius:0!important;box-shadow:none!important;height:auto!important}',
            '.rn-item.done input[type=text]{text-decoration:line-through;opacity:.55}',
            '.rn-fields{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}',
            '@media(max-width:560px){.rn-fields{grid-template-columns:1fr}}',
            '.rn-f{display:grid;gap:.25rem;font-size:.78rem;font-weight:650;color:rgba(0,0,0,.6)}',
            '.rn-f .rn-input,.rn-f select{background:rgba(255,255,255,.7)!important;color:#2b2a26!important;border-color:rgba(0,0,0,.15)!important}',
            '.rn-row2{display:flex;gap:.4rem;align-items:center}',
            '.rn-photos{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}',
            '.rn-ph{position:relative}',
            '.rn-ph img{width:84px;height:84px;object-fit:cover;border-radius:8px;display:block;cursor:pointer;background:rgba(0,0,0,.08)}',
            '.rn-ph button{position:absolute;top:3px;right:3px;width:22px;height:22px;border-radius:50%;border:0;background:rgba(0,0,0,.6);color:#fff;font-size:.7rem;cursor:pointer;padding:0}',
            '.rn-addph{width:84px;height:84px;border:2px dashed rgba(0,0,0,.2);border-radius:8px;background:rgba(255,255,255,.4);display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:.2rem;font-size:.72rem;color:rgba(0,0,0,.55);cursor:pointer;padding:0}',
            '.rn-dlg-foot{display:flex;align-items:center;gap:.5rem;padding:.65rem 1rem;border-top:1px solid rgba(0,0,0,.08);background:rgba(255,255,255,.35);flex-wrap:wrap}',
            '.rn-saved{font-size:.78rem;color:rgba(0,0,0,.55)}',
            '.rn-meta{font-size:.74rem;color:rgba(0,0,0,.55)}',
            '.rn-err{color:#b91c1c;font-size:.82rem}',
            '.rn-seg{display:inline-flex;border:1px solid rgba(0,0,0,.15);border-radius:8px;overflow:hidden}',
            '.rn-seg button{border:0;background:rgba(255,255,255,.5);padding:.35rem .7rem;font-size:.8rem;font-weight:650;cursor:pointer;color:#3f3d37}',
            '.rn-seg button.on{background:#0F5E75;color:#fff}',
            '.rn-seg button:disabled{opacity:.5;cursor:not-allowed}',
            // panel
            '.rn-panel{position:fixed;top:0;right:0;bottom:0;width:min(400px,100vw);background:var(--card-bg,#fff);z-index:20040;box-shadow:-12px 0 40px rgba(15,23,42,.18);display:flex;flex-direction:column;transform:translateX(105%);transition:transform .2s ease;color:var(--text-primary)}',
            '.rn-panel.open{transform:none}',
            '.rn-panel-head{display:flex;align-items:center;gap:.5rem;padding:.8rem .9rem;border-bottom:1px solid var(--border-color)}',
            '.rn-panel-head h3{margin:0;font-size:1rem;flex:1;display:flex;gap:.45rem;align-items:center}',
            '.rn-panel-body{flex:1;overflow:auto;padding:.8rem .9rem;display:grid;grid-template-columns:minmax(0,1fr);gap:.6rem;align-content:start}',
            '.rn-panel .rn-dots{display:none}',
            '.rn-panel .rn-card{min-height:0;max-height:240px}',
            '.rn-panel .rn-quick{margin:0}',
            '.rn-panel-foot{padding:.6rem .9rem;border-top:1px solid var(--border-color);display:flex;justify-content:space-between;align-items:center}',
            // header badge and dashboard card
            '.rd-notes-badge{background:#ef4444;color:#fff;font-size:.58rem;min-width:15px;height:15px;padding:0 4px;box-sizing:border-box;border-radius:8px;display:inline-flex;align-items:center;justify-content:center;font-weight:700;line-height:1}',
            '.rd-notes-badge[hidden]{display:none!important}',
            '.rn-dash-row{display:flex;gap:8px;align-items:flex-start;padding:7px 0;border-bottom:1px solid #EEF0F2;cursor:pointer}',
            '.rn-dash-row:last-child{border-bottom:0}',
            '.rn-dash-row:hover{background:#F5F9FA}',
            '.rn-dash-sw{width:10px;height:22px;border-radius:3px;flex:0 0 auto;margin-top:1px;box-shadow:inset 0 0 0 1px rgba(0,0,0,.1)}',
            '.rn-dash-copy{flex:1;min-width:0;display:grid;gap:2px}',
            '.rn-dash-copy b{font-size:12px;line-height:1.25;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:700}',
            '.rn-dash-copy span{font-size:11px;color:#5F6670;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
            '.rn-dash-copy span.overdue{color:#A3261A;font-weight:700}',
            '.rn-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#1f2937;color:#fff;border-radius:10px;padding:.6rem .7rem .6rem 1rem;display:flex;gap:.8rem;align-items:center;z-index:20090;font-size:.88rem;box-shadow:0 10px 30px rgba(0,0,0,.25)}',
            '.rn-toast button{background:none;border:0;color:#93c5fd;font-weight:700;cursor:pointer;font-size:.88rem}',
            '@media(max-width:640px){.rn-page{padding:.9rem .8rem 1.5rem}.rn-wall{grid-template-columns:1fr 1fr;gap:10px}.rn-head h2{font-size:1.15rem}}',
            '@media(max-width:480px){.rn-quick .rn-dots{display:none}.rn-head .rn-btn .rn-lbl{display:none}}',
            '@media(max-width:420px){.rn-wall{grid-template-columns:minmax(0,1fr)}}',
            '.rn-wall{grid-template-columns:repeat(auto-fill,minmax(min(230px,100%),1fr))}',
            '.rn-title.rn-plain{font-weight:400;font-size:.88rem;padding-top:.3rem}'
        ];
        // The app styles every input with !important and long selectors; ids win over those.
        var IDS = ['#rdNotesPage', '#rnPanel', '#rnEditor', '#rnConfirm'];
        // Doubled ids: some app rules carry an id of their own (e.g. :not(#view-dashboard)).
        var within = function (sel) { return IDS.map(function (id) { return sel.split(',').map(function (part) { return id + id + ' ' + part.trim(); }).join(','); }).join(','); };
        css.push(within('input.rn-cb') + '{-webkit-appearance:auto!important;appearance:auto!important;width:15px!important;height:15px!important;min-width:15px!important;min-height:15px!important;max-width:15px!important;margin:.12rem 0 0!important;padding:0!important;border:0!important;background:none!important;box-shadow:none!important;display:inline-block!important;position:static!important;accent-color:#0F5E75;flex:0 0 auto}');
        css.push(within('input.rn-input,select.rn-input') + '{min-height:0!important;height:auto!important;padding:.5rem .7rem!important;border:1px solid var(--border-color)!important;border-radius:8px!important;background:var(--card-bg,#fff)!important;background-color:var(--card-bg,#fff)!important;color:var(--text-primary)!important;font-size:.88rem!important;line-height:1.3!important;width:100%!important}');
        css.push('#rdNotesPage#rdNotesPage .rn-search input.rn-input{padding-left:2rem!important}');
        css.push(within('input.rn-cb::before,input.rn-cb::after') + '{content:none!important;display:none!important}');
        css.push(within('.rn-quick input') + '{flex:1;min-width:0;min-height:0!important;height:auto!important;border:0!important;outline:none!important;background:none!important;background-color:transparent!important;font-size:.95rem!important;line-height:1.4!important;color:var(--text-primary)!important;padding:.35rem 0!important;box-shadow:none!important;width:auto!important}');
        css.push('#rnEditor#rnEditor input.rn-dlg-title{min-height:0!important;border:0!important;background:none!important;background-color:transparent!important;font-size:1.15rem!important;font-weight:750!important;color:#2b2a26!important;outline:none!important;padding:.35rem 0!important;box-shadow:none!important;height:auto!important;line-height:1.3!important;width:100%!important}');
        css.push('#rnEditor#rnEditor textarea.rn-dlg-text{min-height:110px!important;border:0!important;background:rgba(255,255,255,.5)!important;background-color:rgba(255,255,255,.5)!important;border-radius:8px!important;padding:.55rem .65rem!important;font-size:.92rem!important;line-height:1.45!important;color:#2b2a26!important;outline:none!important;box-shadow:none!important;width:100%!important}');
        css.push('#rnEditor#rnEditor .rn-item input[type=text]{min-height:0!important;height:auto!important;border:0!important;border-bottom:1px solid rgba(0,0,0,.12)!important;border-radius:0!important;background:none!important;background-color:transparent!important;padding:.3rem .1rem!important;font-size:.9rem!important;line-height:1.35!important;color:#2b2a26!important;outline:none!important;box-shadow:none!important;width:auto!important;flex:1;min-width:0}');
        css.push('#rnEditor#rnEditor .rn-item input[type=text]:focus{border-bottom-color:#0F5E75!important}');
        css.push('#rnEditor#rnEditor .rn-f input.rn-input,#rnEditor#rnEditor .rn-f select.rn-input{background:rgba(255,255,255,.75)!important;background-color:rgba(255,255,255,.75)!important;color:#2b2a26!important;border-color:rgba(0,0,0,.15)!important}');
        css.push('#rnEditor#rnEditor input:disabled,#rnEditor#rnEditor textarea:disabled,#rnEditor#rnEditor select:disabled{opacity:.75}');
        COLORS.forEach(function (c) { css.push('.rn-c-' + c[0] + '{background:' + c[1] + '}'); css.push('.rn-dot.rn-c-' + c[0] + '{background:' + c[1] + '}'); });
        var st = document.createElement('style');
        st.id = 'rnStyles';
        st.textContent = css.join('\n');
        document.head.appendChild(st);
    }

    // ---------------- loading ----------------
    function load(force) {
        if (S.loading && !force) return S.loading;
        var seq = ++S.seq;
        S.loading = api('GET', 'notes' + (S.team ? '' : '?team=1')).then(function (d) {
            if (seq !== S.seq) return;
            S.data = { personal: d.personal || [], office: d.office };
            S.access = d.officeAccess || 'hidden';
            S.manage = !!d.canManageOffice;
            S.me = d.me;
            S.photosOn = d.photos !== false;
            if (d.team) S.team = d.team;
            S.loaded = true; S.missing = false; S.error = '';
            if (S.access === 'hidden' && S.tab === 'office') S.tab = 'personal';
            mirrorForAssistant();
        }).catch(function (err) {
            if (seq !== S.seq) return;
            if (err.status === 503 && err.code === 'NOTES_MISSING') S.missing = true;
            else S.error = err.message;
        }).then(function () {
            S.loading = null;
            renderAll();
            checkReminders();
        });
        return S.loading;
    }
    function loadOther(view) {
        return api('GET', 'notes?view=' + view).then(function (d) {
            S.other[view] = { personal: d.personal || [], office: d.office || [] };
            renderPage();
        }).catch(function (err) { notify('Couldn’t load: ' + err.message, 'error'); });
    }
    // Replace one note everywhere after a change.
    function putNote(note) {
        if (!note || !note.id) return;
        var lists = ['personal', 'office'];
        lists.forEach(function (k) { if (S.data[k]) S.data[k] = S.data[k].filter(function (n) { return n.id !== note.id; }); });
        var active = !note.doneAt && !note.deletedAt;
        if (active) {
            var list = note.scope === 'office' ? (S.data.office = S.data.office || []) : S.data.personal;
            list.push(note);
            sortList(list);
        }
        ['done', 'deleted'].forEach(function (v) {
            if (!S.other[v]) return;
            ['personal', 'office'].forEach(function (k) { S.other[v][k] = (S.other[v][k] || []).filter(function (n) { return n.id !== note.id; }); });
        });
        if (note.doneAt && !note.deletedAt && S.other.done) (note.scope === 'office' ? S.other.done.office : S.other.done.personal).unshift(note);
        mirrorForAssistant();
    }
    function sortList(list) {
        list.sort(function (a, b) {
            if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
            var ao = a.sortOrder == null ? Infinity : a.sortOrder; var bo = b.sortOrder == null ? Infinity : b.sortOrder;
            if (ao !== bo) return ao - bo;
            return b.id - a.id;
        });
    }
    function dropNote(id) {
        ['personal', 'office'].forEach(function (k) { if (S.data[k]) S.data[k] = S.data[k].filter(function (n) { return n.id !== id; }); });
        ['done', 'deleted'].forEach(function (v) { if (S.other[v]) ['personal', 'office'].forEach(function (k) { S.other[v][k] = (S.other[v][k] || []).filter(function (n) { return n.id !== id; }); }); });
    }

    // DentaBrain reads notes from the old storage key; keep it informed.
    function mirrorForAssistant() {
        try {
            var key = typeof root.getStickyNotesStorageKey === 'function' ? root.getStickyNotesStorageKey() : null;
            if (!key) return;
            var rows = allNotes().map(function (n) {
                var parts = [n.title, n.text].concat((n.checklist || []).map(function (i) { return (i.done ? '[x] ' : '[ ] ') + i.text; })).filter(Boolean);
                return { id: n.id, dbId: n.id, text: (n.scope === 'office' ? '(Office board) ' : '') + parts.join('\n'), color: n.color, x: 0, y: 0 };
            });
            localStorage.setItem(key, JSON.stringify(rows.slice(0, 300)));
        } catch (_) {}
    }

    // ---------------- cards ----------------
    function visibleList(scope) {
        var list = scope === 'office' ? (S.data.office || []) : (S.data.personal || []);
        var q = S.search.trim().toLowerCase();
        return list.filter(function (n) {
            if (S.filter === 'due' && !n.dueDate) return false;
            if (S.filter === 'pinned' && !n.pinned) return false;
            if (S.filter === 'mine' && n.assignedTo !== S.me) return false;
            if (!q) return true;
            var hay = [n.title, n.text, n.assignedToName, n.createdByName].concat((n.checklist || []).map(function (i) { return i.text; })).join(' ').toLowerCase();
            return hay.indexOf(q) >= 0;
        });
    }
    function photoTag(p, cls) {
        var url = photoUrls[p.key];
        return '<img class="' + cls + '" alt="' + esc(p.name) + '" data-photo="' + esc(p.key) + '"' + (url ? ' src="' + url + '"' : '') + '>';
    }
    function cardHtml(n, opts) {
        opts = opts || {};
        var d = dueState(n);
        var items = n.checklist || [];
        var shownItems = items.slice(0, opts.compact ? 4 : 6);
        var title = String(n.title || '').trim();
        var foot = [];
        if (n.dueDate) foot.push('<span class="rn-pill ' + (d === 'overdue' || d === 'today' ? d : '') + '"><i class="far fa-clock"></i>' + esc(fmtDay(n.dueDate)) + (n.dueTime ? ' ' + esc(fmtTime(n.dueTime)) : '') + '</span>');
        if (n.assignedTo) foot.push('<span class="rn-pill" title="For ' + esc(n.assignedToName) + '"><span class="rn-ava">' + esc(initials(n.assignedToName)) + '</span>' + esc(n.assignedTo === S.me ? 'For you' : String(n.assignedToName).split(' ')[0]) + '</span>');
        if (items.length) foot.push('<span class="rn-pill"><i class="far fa-square-check"></i>' + items.filter(function (i) { return i.done; }).length + '/' + items.length + '</span>');
        if (n.photos && n.photos.length) foot.push('<span class="rn-pill"><i class="far fa-image"></i>' + n.photos.length + '</span>');
        var by = n.scope === 'office' && n.createdBy !== S.me ? 'by ' + String(n.createdByName || '').split(' ')[0] + ' · ' : '';
        foot.push('<span class="rn-by" title="Written ' + esc(fmtWhen(n.createdAt)) + '">' + esc(by) + esc(fmtWhen(n.createdAt).split(',')[0]) + '</span>');
        return '<article class="rn-card rn-c-' + esc(n.color) + (d === 'overdue' ? ' overdue' : '') + '" data-note="' + n.id + '" tabindex="0" aria-label="' + esc(noteLabel(n)) + '">' +
            '<div class="rn-card-top">' +
                (opts.drag && n.canEdit !== false ? '<span class="rn-icon rn-grip" data-grip title="Drag to move" aria-hidden="true"><i class="fas fa-grip-vertical"></i></span>' : '') +
                (title ? '<div class="rn-title">' + esc(title) + '</div>' : n.text ? '<div class="rn-title rn-plain"><div class="rn-text">' + esc(n.text) + '</div></div>' : '<div class="rn-title"></div>') +
                (n.canEdit ? '<button type="button" class="rn-icon' + (n.pinned ? ' on' : '') + '" data-pin title="' + (n.pinned ? 'Unpin' : 'Pin to top') + '" aria-label="' + (n.pinned ? 'Unpin' : 'Pin to top') + '" data-rd-btn="skip"><i class="fas fa-thumbtack"></i></button>' : (n.pinned ? '<span class="rn-icon on" title="Pinned"><i class="fas fa-thumbtack"></i></span>' : '')) +
            '</div>' +
            (title && n.text ? '<div class="rn-text">' + esc(n.text) + '</div>' : '') +
            (shownItems.length ? '<ul class="rn-checks">' + shownItems.map(function (i) {
                return '<li class="' + (i.done ? 'done' : '') + '"><label><input type="checkbox" class="rn-cb" data-tick="' + esc(i.id) + '"' + (i.done ? ' checked' : '') + (n.canEdit ? '' : ' disabled') + '><span>' + esc(i.text) + '</span></label></li>';
            }).join('') + (items.length > shownItems.length ? '<li class="rn-more">+' + (items.length - shownItems.length) + ' more</li>' : '') + '</ul>' : '') +
            (!opts.compact && n.photos && n.photos.length ? '<div class="rn-thumbs">' + n.photos.slice(0, 3).map(function (p) { return photoTag(p, 'rn-thumb'); }).join('') + '</div>' : '') +
            '<div class="rn-foot">' + foot.join('') + '</div>' +
        '</article>';
    }
    // Photos come from the API with the signed-in headers, so they are shown from blob addresses.
    function fillPhotos(scopeEl) {
        Array.prototype.forEach.call((scopeEl || document).querySelectorAll('img[data-photo]:not([src])'), function (img) {
            var key = img.getAttribute('data-photo');
            if (photoUrls[key]) { img.src = photoUrls[key]; return; }
            if (photoUrls[key] === false) return;
            photoUrls[key] = false;
            fetch(apiBase() + '/note-photos/' + encodeURIComponent(key), { cache: 'default' }).then(function (r) { if (!r.ok) throw new Error(); return r.blob(); })
                .then(function (b) {
                    photoUrls[key] = URL.createObjectURL(b);
                    Array.prototype.forEach.call(document.querySelectorAll('img[data-photo="' + key + '"]'), function (i) { i.src = photoUrls[key]; });
                }).catch(function () { delete photoUrls[key]; });
        });
    }

    // ---------------- the page ----------------
    function pageHost() { return document.getElementById('rdNotesPage'); }
    function pageVisible() {
        var v = document.getElementById('view-sticky-notes');
        return !!(v && v.classList.contains('active') && v.style.display !== 'none');
    }
    function renderPage() {
        var host = pageHost();
        if (!host) return;
        ensureStyles();
        if (S.missing) {
            host.innerHTML = '<div class="rn-page"><div class="rn-head"><h2><i class="fas fa-sticky-note"></i>Sticky Notes</h2></div><div class="rn-note">' +
                (can('users', 'manage_permissions') ? '<b>Sticky notes need a one-time database update.</b> Run <b>database/sticky-notes-migration.sql</b> on the database, then reopen this page.' : 'Sticky notes are being set up. Please check back soon.') + '</div></div>';
            return;
        }
        if (!S.loaded) {
            host.innerHTML = '<div class="rn-page"><div class="rn-empty">' + (S.error ? 'Couldn’t load your notes: ' + esc(S.error) + '<br><br>' + btn('retry', 'Try again') : 'Loading your notes…') + '</div></div>';
            return;
        }
        var officeOn = S.access !== 'hidden';
        var tab = S.tab === 'office' && officeOn ? 'office' : 'personal';
        var mayAdd = tab === 'personal' || S.access === 'full';
        var tabs = '<div class="rn-tabs" role="tablist">' +
            '<button type="button" class="rn-tab' + (tab === 'personal' ? ' on' : '') + '" data-rn="tab" data-tab="personal" role="tab" aria-selected="' + (tab === 'personal') + '" data-rd-btn="skip"><i class="fas fa-user"></i>My notes <span class="rn-count">' + (S.data.personal || []).length + '</span></button>' +
            (officeOn ? '<button type="button" class="rn-tab' + (tab === 'office' ? ' on' : '') + '" data-rn="tab" data-tab="office" role="tab" aria-selected="' + (tab === 'office') + '" data-rd-btn="skip"><i class="fas fa-people-group"></i>Office board <span class="rn-count">' + (S.data.office || []).length + '</span></button>' : '') +
        '</div>';
        var html = '<div class="rn-page">' +
            '<div class="rn-head"><h2><i class="fas fa-sticky-note"></i>Sticky Notes</h2>' + tabs + '<span class="rn-spacer"></span>' +
                btn('view-done', '<i class="fas fa-check-double"></i><span class="rn-lbl"> Done</span>', S.view === 'done' ? 'primary' : '', ' title="Done notes" aria-label="Done notes"') +
                btn('view-deleted', '<i class="fas fa-trash-can"></i><span class="rn-lbl"> Recycle bin</span>', S.view === 'deleted' ? 'primary' : '', ' title="Recycle bin" aria-label="Recycle bin"') +
                btn('print', '<i class="fas fa-print"></i>', '', ' title="Print" aria-label="Print"') +
                (mayAdd && S.view === 'active' ? btn('new', '<i class="fas fa-plus"></i> New note', 'primary') : '') +
            '</div>';
        if (S.view === 'active') {
            var chips = [['all', 'All'], ['due', 'With a due date'], ['pinned', 'Pinned']];
            if (tab === 'office') chips.push(['mine', 'For me' + (forMeCount() ? ' (' + forMeCount() + ')' : '')]);
            html += '<div class="rn-tools"><div class="rn-search"><i class="fas fa-search"></i><input class="rn-input" id="rnSearch" placeholder="Search notes" value="' + esc(S.search) + '" aria-label="Search notes"></div>' +
                chips.map(function (c) { return '<button type="button" class="rn-chip' + (S.filter === c[0] ? ' on' : '') + '" data-rn="filter" data-filter="' + c[0] + '" data-rd-btn="skip">' + esc(c[1]) + '</button>'; }).join('') + '</div>';
            if (mayAdd) html += quickAddHtml('rnQuickPage', tab === 'office' ? 'Add to the office board…' : 'Jot something down…');
            else if (tab === 'office') html += '<div class="rn-note" style="background:var(--bg-secondary);border-color:var(--border-color);color:var(--text-secondary)">You can read the office board. Ask an admin if you need to add notes to it.</div>';
            var list = visibleList(tab);
            if (!list.length) {
                html += '<div class="rn-empty"><i class="fas fa-sticky-note"></i>' + (S.search || S.filter !== 'all' ? 'No notes match.' : tab === 'office' ? 'The office board is empty. Notes here are seen by everyone in the office.' : 'No notes yet. Write one above — only you can see your notes.') + '</div>';
            } else {
                var pinned = list.filter(function (n) { return n.pinned; });
                var rest = list.filter(function (n) { return !n.pinned; });
                var drag = !S.search && S.filter === 'all' && (tab === 'personal' || S.access === 'full');
                if (pinned.length) html += '<div class="rn-group"><i class="fas fa-thumbtack"></i>Pinned</div><div class="rn-wall" data-wall="pinned">' + pinned.map(function (n) { return cardHtml(n, { drag: drag }); }).join('') + '</div>';
                if (rest.length) html += (pinned.length ? '<div class="rn-group" style="margin-top:1.1rem">Notes</div>' : '') + '<div class="rn-wall" data-wall="rest">' + rest.map(function (n) { return cardHtml(n, { drag: drag }); }).join('') + '</div>';
            }
        } else {
            var other = S.other[S.view];
            var rows = other ? (tab === 'office' ? other.office : other.personal) || [] : null;
            html += '<div class="rn-tools">' + btn('view-active', '<i class="fas fa-arrow-left"></i> Back to notes') +
                (S.view === 'deleted' && rows && rows.length ? '<span class="rn-spacer"></span>' + btn('empty-bin', '<i class="fas fa-trash"></i> Empty recycle bin', 'danger') : '') + '</div>';
            if (!rows) html += '<div class="rn-empty">Loading…</div>';
            else if (!rows.length) html += '<div class="rn-empty"><i class="fas ' + (S.view === 'done' ? 'fa-check-double' : 'fa-trash-can') + '"></i>' + (S.view === 'done' ? 'Nothing marked done yet.' : 'The recycle bin is empty.') + '</div>';
            else html += '<div class="rn-list">' + rows.map(function (n) {
                var sw = COLORS.filter(function (c) { return c[0] === n.color; })[0] || COLORS[0];
                var sub = S.view === 'done' ? 'Done ' + fmtWhen(n.doneAt) + (n.doneByName ? ' by ' + n.doneByName : '') : 'Deleted ' + fmtWhen(n.deletedAt);
                var acts = S.view === 'done'
                    ? (n.canEdit ? btn('undone', '<i class="fas fa-rotate-left"></i> Put back') : '')
                    : btn('restore', '<i class="fas fa-rotate-left"></i> Put back') + btn('purge', 'Delete forever', 'danger');
                return '<div class="rn-row" data-note="' + n.id + '"><span class="rn-swatch" style="background:' + sw[1] + '"></span><div class="rn-row-main"><b>' + esc(noteLabel(n)) + '</b><span class="rn-sub">' + esc(sub) + '</span></div>' + acts + '</div>';
            }).join('') + '</div>';
        }
        html += '</div>';
        var focused = document.activeElement && document.activeElement.id;
        var caret = focused === 'rnSearch' ? document.activeElement.selectionStart : null;
        host.innerHTML = html;
        if (focused === 'rnSearch') { var s = host.querySelector('#rnSearch'); if (s) { s.focus(); try { s.setSelectionRange(caret, caret); } catch (_) {} } }
        fillPhotos(host);
    }
    function quickAddHtml(id, placeholder) {
        return '<form class="rn-quick" data-quick="' + id + '" autocomplete="off"><i class="fas fa-pen" style="color:#c99700"></i>' +
            '<input id="' + id + '" maxlength="2000" placeholder="' + esc(placeholder) + '" aria-label="' + esc(placeholder) + '">' +
            '<span class="rn-dots" role="radiogroup" aria-label="Color">' + COLORS.slice(0, 6).map(function (c, i) {
                return '<button type="button" class="rn-dot rn-c-' + c[0] + (i === 0 ? ' on' : '') + '" data-qcolor="' + c[0] + '" aria-label="' + COLOR_NAMES[c[0]] + '" data-rd-btn="skip"></button>';
            }).join('') + '</span>' + btn('quick-add', 'Add', 'primary') + '</form>';
    }

    // ---------------- quick panel ----------------
    function panelEl() {
        var p = document.getElementById('rnPanel');
        if (p) return p;
        ensureStyles();
        p = document.createElement('aside');
        p.id = 'rnPanel';
        p.className = 'rn-panel';
        p.setAttribute('aria-label', 'Notes');
        p.setAttribute('aria-hidden', 'true');
        document.body.appendChild(p);
        return p;
    }
    function renderPanel() {
        var p = document.getElementById('rnPanel');
        if (!p || !S.panelOpen) return;
        var officeOn = S.access !== 'hidden';
        var tab = S.panelTab === 'office' && officeOn ? 'office' : 'personal';
        var body;
        if (S.missing) body = '<div class="rn-note">' + (can('users', 'manage_permissions') ? 'Sticky notes need a one-time database update: run <b>database/sticky-notes-migration.sql</b>.' : 'Sticky notes are being set up. Please check back soon.') + '</div>';
        else if (!S.loaded) body = '<div class="rn-empty">' + (S.error ? esc(S.error) : 'Loading…') + '</div>';
        else {
            var list = tab === 'office' ? (S.data.office || []) : (S.data.personal || []);
            var mayAdd = tab === 'personal' || S.access === 'full';
            body = (mayAdd ? quickAddHtml('rnQuickPanel', tab === 'office' ? 'Add to the office board…' : 'Jot something down…') : '') +
                (list.length ? list.slice(0, 40).map(function (n) { return cardHtml(n, { compact: true }); }).join('') : '<div class="rn-empty" style="padding:1.5rem 1rem">' + (tab === 'office' ? 'The office board is empty.' : 'No notes yet.') + '</div>');
        }
        p.innerHTML = '<div class="rn-panel-head"><h3><i class="fas fa-sticky-note" style="color:#d9a400"></i>Notes</h3>' +
            (officeOn ? '<div class="rn-tabs"><button type="button" class="rn-tab' + (tab === 'personal' ? ' on' : '') + '" data-rn="ptab" data-tab="personal" data-rd-btn="skip">Mine</button><button type="button" class="rn-tab' + (tab === 'office' ? ' on' : '') + '" data-rn="ptab" data-tab="office" data-rd-btn="skip">Office' + (forMeCount() ? ' <span class="rn-count">' + forMeCount() + '</span>' : '') + '</button></div>' : '') +
            '<button type="button" class="rn-icon" data-rn="close-panel" aria-label="Close notes" style="color:var(--text-secondary)" data-rd-btn="skip"><i class="fas fa-times"></i></button></div>' +
            '<div class="rn-panel-body">' + body + '</div>' +
            '<div class="rn-panel-foot">' + btn('open-page', '<i class="fas fa-up-right-from-square"></i> Open Sticky Notes', 'ghost') + '<span class="rn-sub">' + (dueCount() ? dueCount() + ' due' : '') + '</span></div>';
        fillPhotos(p);
    }
    function openPanel() {
        var p = panelEl();
        S.panelOpen = true;
        renderPanel();
        requestAnimationFrame(function () { p.classList.add('open'); p.setAttribute('aria-hidden', 'false'); var i = p.querySelector('#rnQuickPanel'); if (i) i.focus(); });
        var b = document.getElementById('rdNotesQuickBtn'); if (b) b.classList.add('is-active');
        load(true);
    }
    function closePanel() {
        var p = document.getElementById('rnPanel');
        S.panelOpen = false;
        if (p) { p.classList.remove('open'); p.setAttribute('aria-hidden', 'true'); }
        var b = document.getElementById('rdNotesQuickBtn'); if (b) b.classList.remove('is-active');
    }
    function togglePanel() { if (S.panelOpen) closePanel(); else openPanel(); }

    // ---------------- dashboard card ----------------
    function renderDashboard() {
        var host = document.getElementById('dashboardNotesPanel');
        if (!host) return;
        ensureStyles();
        host.setAttribute('data-rn-filled', '1');
        if (S.missing || (!S.loaded && !S.error)) { host.innerHTML = ''; return; }
        var mine = (S.data.personal || []).concat((S.data.office || []).filter(function (n) { return n.assignedTo === S.me; }));
        var rank = function (n) { var d = dueState(n); return d === 'overdue' ? 0 : d === 'today' ? 1 : n.pinned ? 2 : d === 'soon' ? 3 : 4; };
        mine = mine.slice().sort(function (a, b) { return rank(a) - rank(b) || (a.dueDate || '9').localeCompare(b.dueDate || '9'); });
        var rows = mine.slice(0, 5).map(function (n) {
            var sw = COLORS.filter(function (c) { return c[0] === n.color; })[0] || COLORS[0];
            var d = dueState(n);
            var sub = n.dueDate ? (d === 'overdue' ? 'Overdue · ' : '') + fmtDay(n.dueDate) + (n.dueTime ? ' ' + fmtTime(n.dueTime) : '') : (n.scope === 'office' ? 'Office board · for you' : (n.checklist && n.checklist.length ? n.checklist.filter(function (i) { return i.done; }).length + ' of ' + n.checklist.length + ' done' : fmtWhen(n.createdAt).split(',')[0]));
            return '<div class="rn-dash-row" data-note="' + n.id + '" role="button" tabindex="0"><span class="rn-dash-sw" style="background:' + sw[1] + '"></span><span class="rn-dash-copy"><b>' + (n.pinned ? '<i class="fas fa-thumbtack" style="color:#b45309;font-size:10px;margin-right:4px"></i>' : '') + esc(noteLabel(n)) + '</b><span class="' + (d === 'overdue' ? 'overdue' : '') + '">' + esc(sub) + '</span></span></div>';
        }).join('');
        host.innerHTML = '<section class="rd-ops-card" id="opsNotesSection"><div class="rd-ops-section-head"><i class="fas fa-sticky-note" style="color:#C99700;"></i><h3>My notes</h3><span class="rd-ops-count-pill">' + mine.length + '</span>' +
            '<a href="#" class="head-spacer" data-rn="open-page" style="font-size:12px;font-weight:800;color:#0F5E75;text-decoration:none;">Open</a>' +
            '<button type="button" class="rn-icon" data-rn="dash-new" title="New note" aria-label="New note" style="color:#0F5E75" data-rd-btn="skip"><i class="fas fa-plus"></i></button></div>' +
            '<div>' + (rows || '<div class="rd-ops-attendance-empty" style="padding:8px;font-size:11px;color:#5F6670">No notes yet. Use + to jot one down.</div>') + '</div></section>';
    }

    function renderBadge() {
        var b = document.getElementById('rdNotesQuickBtn');
        if (!b) return;
        var n = dueCount();
        var badge = b.querySelector('.rd-notes-badge');
        if (!badge) { badge = document.createElement('span'); badge.className = 'rd-notes-badge'; b.appendChild(badge); }
        // Only touch the DOM when something changed; otherwise the page-wide observer below loops forever.
        var text = n > 99 ? '99+' : String(n);
        if (badge.textContent !== text) badge.textContent = text;
        if (badge.hidden !== !n) badge.hidden = !n;
        var title = n ? 'Notes: ' + n + ' due' : 'Notes';
        if (b.title !== title) b.title = title;
    }
    function renderAll() { renderPage(); renderPanel(); renderDashboard(); renderBadge(); }

    // ---------------- reminders ----------------
    function remindedKey() { return 'rdNotesReminded:' + (S.me || 'me'); }
    function checkReminders() {
        if (!S.loaded) return;
        var seen = {};
        try { seen = JSON.parse(localStorage.getItem(remindedKey()) || '{}') || {}; } catch (_) { seen = {}; }
        var due = allNotes().filter(function (n) {
            var d = dueState(n);
            if (!isReminderMine(n) || !(d === 'overdue' || d === 'today')) return false;
            if (d === 'today' && n.dueTime) return false; // a timed note waits for its time (it turns "overdue" then)
            return seen[n.id] !== n.dueDate + ' ' + (n.dueTime || '');
        });
        if (!due.length) { renderBadge(); return; }
        due.forEach(function (n) { seen[n.id] = n.dueDate + ' ' + (n.dueTime || ''); });
        try {
            var keep = {}; allNotes().forEach(function (n) { if (seen[n.id]) keep[n.id] = seen[n.id]; });
            localStorage.setItem(remindedKey(), JSON.stringify(keep));
        } catch (_) {}
        var names = due.slice(0, 3).map(function (n) { return '“' + noteLabel(n) + '”'; }).join(', ') + (due.length > 3 ? ' and ' + (due.length - 3) + ' more' : '');
        notify((due.length === 1 ? 'Note due: ' : due.length + ' notes due: ') + names, 'warning');
        renderBadge();
    }

    // ---------------- actions ----------------
    function quickAdd(form) {
        var input = form.querySelector('input');
        var text = String(input.value || '').trim();
        if (!text) { input.focus(); return; }
        var dot = form.querySelector('.rn-dot.on');
        var inPanel = !!form.closest('#rnPanel');
        var scope = inPanel ? (S.panelTab === 'office' && S.access === 'full' ? 'office' : 'personal') : (S.tab === 'office' && S.access === 'full' ? 'office' : 'personal');
        input.disabled = true;
        // "Title: rest" isn't parsed; a first line becomes the text and stays readable on the card.
        api('POST', 'notes', { scope: scope, text: text, color: dot ? dot.getAttribute('data-qcolor') : 'yellow' }).then(function (note) {
            putNote(note);
            renderAll();
            var again = document.getElementById(inPanel ? 'rnQuickPanel' : 'rnQuickPage');
            if (again) again.focus();
        }).catch(function (err) {
            input.disabled = false;
            notify('Couldn’t add the note: ' + err.message, 'error');
        });
    }
    function togglePin(n) {
        api('PUT', 'notes/' + n.id, { pinned: !n.pinned }).then(function (note) { putNote(note); renderAll(); })
            .catch(function (err) { notify(err.message, 'error'); });
    }
    function tick(n, itemId, done) {
        (n.checklist || []).forEach(function (i) { if (i.id === itemId) i.done = done; });
        api('PUT', 'notes/' + n.id, { toggle: { item: itemId, done: done } }).then(function (note) { putNote(note); renderAll(); })
            .catch(function (err) { notify(err.message, 'error'); load(true); });
    }
    var toastTimer = null;
    function undoToast(text, undo) {
        var old = document.querySelector('.rn-toast'); if (old) old.remove();
        var t = document.createElement('div');
        t.className = 'rn-toast';
        t.setAttribute('role', 'status');
        t.innerHTML = '<span>' + esc(text) + '</span>' + (undo ? '<button type="button" data-rd-btn="skip">Undo</button>' : '');
        document.body.appendChild(t);
        if (undo) t.querySelector('button').onclick = function () { t.remove(); undo(); };
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.remove(); }, 6000);
    }
    function trash(n) {
        api('DELETE', 'notes/' + n.id).then(function () {
            dropNote(n.id); S.other.deleted = null; renderAll();
            undoToast('Note moved to the recycle bin.', function () {
                api('PUT', 'notes/' + n.id, { restore: true }).then(function (note) { putNote(note); renderAll(); }).catch(function (e) { notify(e.message, 'error'); });
            });
        }).catch(function (err) { notify('Couldn’t delete it: ' + err.message, 'error'); });
    }
    function markDone(n, done) {
        api('PUT', 'notes/' + n.id, { done: done }).then(function (note) {
            putNote(note); renderAll();
            if (done) undoToast('Marked done.', function () { api('PUT', 'notes/' + n.id, { done: false }).then(function (x) { putNote(x); renderAll(); }); });
        }).catch(function (err) { notify(err.message, 'error'); });
    }
    function confirmBox(title, text, ok) {
        return new Promise(function (resolve) {
            ensureStyles();
            var back = document.createElement('div');
            back.className = 'rn-back';
            back.id = 'rnConfirm';
            back.innerHTML = '<div class="rn-dialog rn-c-gray" role="alertdialog" aria-modal="true" aria-label="' + esc(title) + '" style="width:min(420px,94vw)"><div class="rn-dlg-body" style="padding-top:1rem"><b style="font-size:1rem">' + esc(title) + '</b><p style="margin:0;font-size:.9rem;line-height:1.45">' + text + '</p></div>' +
                '<div class="rn-dlg-foot" style="justify-content:flex-end">' + btn('no', 'Keep it') + btn('yes', esc(ok), 'danger') + '</div></div>';
            document.body.appendChild(back);
            var done = function (v) { back.remove(); document.removeEventListener('keydown', key, true); resolve(v); };
            var key = function (e) { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
            document.addEventListener('keydown', key, true);
            back.querySelector('[data-rn="no"]').onclick = function () { done(false); };
            back.querySelector('[data-rn="yes"]').onclick = function () { done(true); };
        });
    }
    function printWall() {
        var tab = S.tab === 'office' && S.access !== 'hidden' ? 'office' : 'personal';
        var list = visibleList(tab);
        var w = root.open('', '_blank');
        if (!w) { notify('Allow pop-ups to print.', 'warning'); return; }
        var cards = list.map(function (n) {
            var c = (COLORS.filter(function (x) { return x[0] === n.color; })[0] || COLORS[0])[1];
            return '<div class="c" style="background:' + c + '"><b>' + esc(n.title || '') + '</b><p>' + esc(n.text || '') + '</p>' +
                ((n.checklist || []).length ? '<ul>' + n.checklist.map(function (i) { return '<li>' + (i.done ? '&#9745; ' : '&#9744; ') + esc(i.text) + '</li>'; }).join('') + '</ul>' : '') +
                '<small>' + (n.dueDate ? 'Due ' + esc(fmtDay(n.dueDate)) + (n.dueTime ? ' ' + esc(fmtTime(n.dueTime)) : '') + ' · ' : '') + (n.assignedToName ? 'For ' + esc(n.assignedToName) + ' · ' : '') + esc(fmtWhen(n.createdAt)) + '</small></div>';
        }).join('');
        w.document.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + (tab === 'office' ? 'Office board' : 'My notes') + '</title><style>body{font-family:Inter,Arial,sans-serif;margin:24px;color:#222}h1{font-size:18px}.g{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.c{border-radius:8px;padding:10px 12px;break-inside:avoid;-webkit-print-color-adjust:exact;print-color-adjust:exact;border:1px solid rgba(0,0,0,.1)}.c b{display:block;margin-bottom:4px}.c p{margin:0 0 6px;white-space:pre-wrap;font-size:13px}.c ul{margin:0 0 6px;padding:0;list-style:none;font-size:13px}.c small{color:#555;font-size:11px}</style></head><body><h1>' + (tab === 'office' ? 'Office board' : 'My notes') + ' — ' + esc(new Date().toLocaleDateString()) + '</h1><div class="g">' + (cards || '<p>No notes.</p>') + '</div><script>setTimeout(function(){print()},300)<\/script></body></html>');
        w.document.close();
    }

    // ---------------- the editor ----------------
    function shrinkImage(file) {
        return new Promise(function (resolve, reject) {
            if (!/^image\//.test(file.type || '') && !/\.(jpe?g|png|webp|heic|heif)$/i.test(file.name || '')) { reject(new Error('Only photos can be added.')); return; }
            var url = URL.createObjectURL(file);
            var img = new Image();
            img.onload = function () {
                var max = 1600;
                var scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
                var c = document.createElement('canvas');
                c.width = Math.max(1, Math.round(img.naturalWidth * scale));
                c.height = Math.max(1, Math.round(img.naturalHeight * scale));
                c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
                URL.revokeObjectURL(url);
                var data = c.toDataURL('image/jpeg', 0.85);
                resolve({ name: String(file.name || 'photo').replace(/\.[A-Za-z0-9]+$/, '') + '.jpg', data: data.slice(data.indexOf(',') + 1) });
            };
            img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('That photo couldn’t be read here. Try a JPEG or PNG.')); };
            img.src = url;
        });
    }
    function openEditor(id, preset) {
        ensureStyles();
        var base = id ? findNote(id) : null;
        if (id && !base) { notify('That note isn’t there anymore.', 'warning'); return; }
        var n = base ? JSON.parse(JSON.stringify(base)) : Object.assign({ id: null, scope: 'personal', title: '', text: '', color: 'yellow', checklist: [], pinned: false, dueDate: null, dueTime: null, assignedTo: null, photos: [], canEdit: true, canDelete: true, createdBy: S.me }, preset || {});
        var editable = n.canEdit !== false && !n.deletedAt;
        var old = document.getElementById('rnEditor');
        if (old) old.remove();
        var back = document.createElement('div');
        back.className = 'rn-back';
        back.id = 'rnEditor';
        document.body.appendChild(back);
        var E = { n: n, back: back, pending: {}, timer: null, saving: false, closed: false, queued: false };
        S.editor = E;
        if (n.scope === 'office' && !S.team && S.access === 'full') load(true).then(function () { if (!E.closed) draw(); });

        function teamOptions() {
            var opts = '<option value="">Anyone</option>';
            (S.team || []).forEach(function (p) { opts += '<option value="' + p.id + '"' + (p.id === n.assignedTo ? ' selected' : '') + '>' + esc(p.name + (p.id === S.me ? ' (you)' : '')) + '</option>'; });
            if (n.assignedTo && !(S.team || []).some(function (p) { return p.id === n.assignedTo; })) opts += '<option value="' + n.assignedTo + '" selected>' + esc(n.assignedToName || 'Someone') + '</option>';
            return opts;
        }
        function draw() {
            var dis = editable ? '' : ' disabled';
            var mayMove = editable && n.createdBy === S.me && S.access === 'full';
            var meta = n.id ? 'Written ' + fmtWhen(n.createdAt) + (n.scope === 'office' && n.createdByName ? ' by ' + n.createdByName : '') + (n.modifiedAt && n.modifiedByName && String(n.modifiedAt) !== String(n.createdAt) ? ' · changed ' + fmtWhen(n.modifiedAt) + ' by ' + n.modifiedByName : '') : 'New note';
            back.innerHTML = '<div class="rn-dialog rn-c-' + esc(n.color) + '" role="dialog" aria-modal="true" aria-label="' + esc(n.id ? noteLabel(n) : 'New note') + '">' +
                '<div class="rn-dlg-head"><input class="rn-dlg-title" id="rnTitle" maxlength="200" placeholder="Title" value="' + esc(n.title) + '"' + dis + ' aria-label="Title">' +
                    (editable ? '<button type="button" class="rn-icon' + (n.pinned ? ' on' : '') + '" data-e="pin" title="' + (n.pinned ? 'Unpin' : 'Pin to top') + '" aria-label="Pin" data-rd-btn="skip"><i class="fas fa-thumbtack"></i></button>' : '') +
                    '<button type="button" class="rn-icon" data-e="close" title="Close" aria-label="Close" data-rd-btn="skip"><i class="fas fa-times"></i></button></div>' +
                '<div class="rn-dlg-body">' +
                    '<textarea class="rn-dlg-text" id="rnText" maxlength="10000" placeholder="Write a note…"' + dis + ' aria-label="Note">' + esc(n.text) + '</textarea>' +
                    '<div><div class="rn-sec"><i class="far fa-square-check"></i>Checklist</div><div id="rnItems">' +
                        (n.checklist || []).map(function (i) {
                            return '<div class="rn-item' + (i.done ? ' done' : '') + '" data-item="' + esc(i.id) + '"><input type="checkbox" class="rn-cb" data-e="item-done"' + (i.done ? ' checked' : '') + dis + ' aria-label="Done">' +
                                '<input type="text" data-e="item-text" value="' + esc(i.text) + '" maxlength="500"' + dis + ' aria-label="Checklist item">' +
                                (editable ? '<button type="button" class="rn-icon" data-e="item-remove" aria-label="Remove item" data-rd-btn="skip"><i class="fas fa-times"></i></button>' : '') + '</div>';
                        }).join('') + '</div>' +
                        (editable ? '<div class="rn-item"><i class="fas fa-plus" style="width:15px;color:rgba(0,0,0,.4);font-size:.75rem"></i><input type="text" id="rnNewItem" maxlength="500" placeholder="Add an item — press Enter" aria-label="Add a checklist item"></div>' : '') +
                    '</div>' +
                    '<div class="rn-fields">' +
                        '<label class="rn-f">Due<div class="rn-row2"><input type="date" class="rn-input" id="rnDue" value="' + esc(n.dueDate || '') + '"' + dis + '><input type="time" class="rn-input" id="rnTime" value="' + esc(n.dueTime || '') + '"' + dis + (n.dueDate ? '' : ' disabled') + ' style="max-width:130px"></div></label>' +
                        (n.scope === 'office'
                            ? '<label class="rn-f">For<select class="rn-input" id="rnAssign"' + dis + '>' + teamOptions() + '</select></label>'
                            : '<div class="rn-f">Reminder<span style="font-weight:400;font-size:.8rem;line-height:1.35">With a due date, you get a heads-up in the app when it’s due.</span></div>') +
                    '</div>' +
                    (n.id && S.photosOn ? '<div><div class="rn-sec"><i class="far fa-image"></i>Photos</div><div class="rn-photos" id="rnPhotos">' +
                        (n.photos || []).map(function (p) { return '<div class="rn-ph">' + photoTag(p, '') + (editable ? '<button type="button" data-e="photo-remove" data-key="' + esc(p.key) + '" aria-label="Remove photo" data-rd-btn="skip">&times;</button>' : '') + '</div>'; }).join('') +
                        (editable && (n.photos || []).length < 6 ? '<button type="button" class="rn-addph" data-e="photo-add" data-rd-btn="skip"><i class="fas fa-camera"></i>Add photo</button><input type="file" id="rnFile" accept="image/*" hidden>' : '') +
                    '</div></div>' : (!n.id && S.photosOn ? '<div class="rn-meta"><i class="far fa-image"></i> You can add photos once the note is saved.</div>' : '')) +
                    '<div class="rn-fields" style="align-items:end">' +
                        '<div class="rn-f">Color<span class="rn-dots">' + COLORS.map(function (c) { return '<button type="button" class="rn-dot rn-c-' + c[0] + (c[0] === n.color ? ' on' : '') + '" data-e="color" data-color="' + c[0] + '" aria-label="' + COLOR_NAMES[c[0]] + '"' + dis + ' data-rd-btn="skip"></button>'; }).join('') + '</span></div>' +
                        (S.access === 'full' || n.scope === 'office' ? '<div class="rn-f">Where<span class="rn-seg"><button type="button" data-e="scope" data-scope="personal" class="' + (n.scope === 'personal' ? 'on' : '') + '"' + (mayMove || !n.id ? '' : ' disabled') + ' data-rd-btn="skip">My notes</button><button type="button" data-e="scope" data-scope="office" class="' + (n.scope === 'office' ? 'on' : '') + '"' + ((mayMove || !n.id) && S.access === 'full' ? '' : ' disabled') + ' data-rd-btn="skip">Office board</button></span></div>' : '') +
                    '</div>' +
                    '<div class="rn-meta">' + esc(meta) + (editable ? '' : ' · You can read this note but not change it.') + '</div>' +
                    '<div class="rn-err" id="rnErr" role="alert"></div>' +
                '</div>' +
                '<div class="rn-dlg-foot">' +
                    (n.id && n.canDelete ? btn('e-delete', '<i class="fas fa-trash-can"></i>', 'ghost danger', ' title="Move to the recycle bin" aria-label="Delete"') : '') +
                    (n.id && editable ? btn('e-done', '<i class="fas fa-check"></i> ' + (n.doneAt ? 'Not done' : 'Mark done'), '') : '') +
                    '<span class="rn-spacer"></span><span class="rn-saved" id="rnSaved" aria-live="polite">' + (n.id ? 'Saved' : '') + '</span>' + btn('e-close', n.id ? 'Close' : 'Save', 'primary') +
                '</div></div>';
            fillPhotos(back);
            wire();
        }
        function setSaved(t) { var s = back.querySelector('#rnSaved'); if (s) s.textContent = t; }
        function setErr(t) { var e = back.querySelector('#rnErr'); if (e) e.textContent = t || ''; }
        function hasContent() { return String(n.title || '').trim() || String(n.text || '').trim() || (n.checklist || []).some(function (i) { return String(i.text || '').trim(); }); }
        function change(fields, now) {
            Object.keys(fields).forEach(function (k) { E.pending[k] = fields[k]; n[k] = fields[k]; });
            setSaved('Saving…');
            clearTimeout(E.timer);
            E.timer = setTimeout(flush, now ? 0 : 650);
        }
        function flush() {
            clearTimeout(E.timer);
            if (E.saving) { E.queued = true; return Promise.resolve(); }
            var fields = E.pending; E.pending = {};
            if (!Object.keys(fields).length) { if (n.id) setSaved('Saved'); return Promise.resolve(); }
            var req;
            if (!n.id) {
                if (!hasContent()) { setSaved(''); return Promise.resolve(); }
                req = api('POST', 'notes', { scope: n.scope, title: n.title, text: n.text, color: n.color, checklist: n.checklist, pinned: n.pinned, dueDate: n.dueDate, dueTime: n.dueTime, assignedTo: n.assignedTo });
            } else req = api('PUT', 'notes/' + n.id, fields);
            E.saving = true;
            return req.then(function (note) {
                var wasNew = !n.id;
                E.saving = false;
                if (!note || note.gone) { setErr('This note isn’t visible to you anymore.'); return; }
                // Keep what is being typed; take the server's ids, names and permissions.
                n.id = note.id; n.createdAt = note.createdAt; n.createdBy = note.createdBy; n.createdByName = note.createdByName;
                n.modifiedAt = note.modifiedAt; n.modifiedByName = note.modifiedByName; n.canEdit = note.canEdit; n.canDelete = note.canDelete;
                n.assignedToName = note.assignedToName; n.photos = note.photos; n.sortOrder = note.sortOrder;
                if (fields.checklist || wasNew) n.checklist = note.checklist.map(function (i, idx) { var mine = (n.checklist || [])[idx]; return mine && mine.text === i.text ? Object.assign(mine, { id: i.id }) : i; });
                putNote(Object.assign({}, note, { title: n.title, text: n.text, checklist: n.checklist }));
                renderAll();
                setErr('');
                setSaved('Saved');
                if (wasNew || fields.scope) draw();
                if (E.queued || Object.keys(E.pending).length) { E.queued = false; return flush(); }
            }).catch(function (err) {
                E.saving = false;
                Object.keys(fields).forEach(function (k) { if (!(k in E.pending)) E.pending[k] = fields[k]; });
                setSaved('Not saved');
                setErr(err.message);
            });
        }
        function close() {
            if (E.closed) return;
            var go = function () {
                E.closed = true;
                document.removeEventListener('keydown', onKey, true);
                back.remove();
                if (S.editor === E) S.editor = null;
            };
            if (Object.keys(E.pending).length || E.saving) {
                setSaved('Saving…');
                var wait = function () { if (E.saving) return setTimeout(wait, 120); flush().then(function () { if (!Object.keys(E.pending).length) go(); }); };
                wait();
            } else go();
        }
        function onKey(e) {
            var all = document.querySelectorAll('.rn-back');
            if (e.key !== 'Escape' || document.querySelector('.rdf-viewer') || all[all.length - 1] !== back) return;
            e.stopPropagation();
            close();
        }
        document.addEventListener('keydown', onKey, true);
        function items() {
            return Array.prototype.map.call(back.querySelectorAll('#rnItems [data-item]'), function (row) {
                return { id: row.getAttribute('data-item'), text: row.querySelector('[data-e="item-text"]').value, done: row.querySelector('[data-e="item-done"]').checked };
            });
        }
        function wire() {
            var q = function (s) { return back.querySelector(s); };
            if (!editable) return;
            q('#rnTitle').oninput = function () { change({ title: this.value }); };
            q('#rnText').oninput = function () { change({ text: this.value }); };
            var autosize = function () { var t = q('#rnText'); t.style.height = 'auto'; t.style.height = Math.min(Math.max(t.scrollHeight + 2, 110), 360) + 'px'; };
            autosize(); q('#rnText').addEventListener('input', autosize);
            var newItem = q('#rnNewItem');
            if (newItem) newItem.onkeydown = function (e) {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                var v = this.value.trim();
                if (!v) return;
                var list = items(); list.push({ id: 'n' + Date.now().toString(36), text: v, done: false });
                change({ checklist: list });
                draw();
                var again = back.querySelector('#rnNewItem'); if (again) again.focus();
            };
            Array.prototype.forEach.call(back.querySelectorAll('[data-e="item-text"]'), function (i) { i.oninput = function () { change({ checklist: items() }); }; });
            Array.prototype.forEach.call(back.querySelectorAll('[data-e="item-done"]'), function (i) { i.onchange = function () { this.closest('.rn-item').classList.toggle('done', this.checked); change({ checklist: items() }, true); }; });
            q('#rnDue').onchange = function () {
                var v = this.value || null;
                var t = q('#rnTime'); t.disabled = !v; if (!v) t.value = '';
                change(v ? { dueDate: v } : { dueDate: null, dueTime: null }, true);
            };
            q('#rnTime').onchange = function () { change({ dueTime: this.value || null }, true); };
            var assign = q('#rnAssign');
            if (assign) assign.onchange = function () { change({ assignedTo: this.value ? Number(this.value) : null }, true); };
            var file = q('#rnFile');
            if (file) file.onchange = function () {
                var f = this.files && this.files[0]; this.value = '';
                if (!f) return;
                var add = q('[data-e="photo-add"]'); if (add) { add.disabled = true; add.innerHTML = '<i class="fas fa-spinner fa-spin"></i>Adding…'; }
                setErr('');
                shrinkImage(f).then(function (img) { return api('POST', 'note-photos', { noteId: n.id, name: img.name, data: img.data }); })
                    .then(function (res) { n.photos = (n.photos || []).concat([res.photo]); putNote(Object.assign({}, findNote(n.id) || n, { photos: n.photos })); renderAll(); draw(); })
                    .catch(function (err) { setErr(err.message); draw(); setErr(err.message); });
            };
        }
        back.addEventListener('click', function (e) {
            var t = e.target.closest ? e.target.closest('[data-e],[data-rn],img[data-photo]') : null;
            if (!t) return;
            var a = t.getAttribute('data-e') || t.getAttribute('data-rn');
            if (t.matches('img[data-photo]')) {
                var p = (n.photos || []).filter(function (x) { return x.key === t.getAttribute('data-photo'); })[0];
                if (p) viewPhoto(p);
                return;
            }
            if (a === 'close' || a === 'e-close') { if (!n.id && hasContent()) { change({}, true); flush().then(close); } else close(); return; }
            if (!editable) return;
            if (a === 'pin') { change({ pinned: !n.pinned }, true); t.classList.toggle('on', n.pinned); return; }
            if (a === 'color') { change({ color: t.getAttribute('data-color') }, true); back.querySelector('.rn-dialog').className = 'rn-dialog rn-c-' + n.color; Array.prototype.forEach.call(back.querySelectorAll('[data-e="color"]'), function (d) { d.classList.toggle('on', d === t); }); return; }
            if (a === 'item-remove') { t.closest('.rn-item').remove(); change({ checklist: items() }, true); return; }
            if (a === 'scope') {
                var to = t.getAttribute('data-scope');
                if (to === n.scope) return;
                if (n.id) change(Object.assign({ scope: to }, to === 'personal' ? { assignedTo: null } : {}), true);
                else { n.scope = to; if (to === 'personal') n.assignedTo = null; }
                draw();
                return;
            }
            if (a === 'photo-add') { var f = back.querySelector('#rnFile'); if (f) f.click(); return; }
            if (a === 'photo-remove') {
                var key = t.getAttribute('data-key');
                api('DELETE', 'note-photos/' + encodeURIComponent(key)).then(function () {
                    n.photos = (n.photos || []).filter(function (x) { return x.key !== key; });
                    var cur = findNote(n.id); if (cur) putNote(Object.assign({}, cur, { photos: n.photos }));
                    renderAll(); draw();
                }).catch(function (err) { setErr(err.message); });
                return;
            }
            if (a === 'e-done') { flush().then(function () { markDone(n, !n.doneAt); close(); }); return; }
            if (a === 'e-delete') { flush().then(function () { trash(n); close(); }); return; }
        });
        draw();
        setTimeout(function () { var el = back.querySelector(n.id ? '#rnText' : (preset && preset.focus === 'title' ? '#rnTitle' : '#rnText')); if (el && editable) { el.focus(); try { var l = el.value.length; el.setSelectionRange(l, l); } catch (_) {} } }, 30);
        return E;
    }
    function viewPhoto(p) {
        if (root.RDForms && typeof root.RDForms.openFile === 'function') {
            // Reuse the forms file viewer, pointed at the note photo address.
            var back = document.createElement('div');
            back.className = 'rdf-viewer';
            back.setAttribute('role', 'dialog'); back.setAttribute('aria-modal', 'true');
            back.style.cssText = 'position:fixed;inset:0;z-index:100060;background:rgba(15,23,42,.8);display:flex;flex-direction:column;padding:16px;gap:10px';
            back.innerHTML = '<div style="display:flex;gap:8px;align-items:center;color:#fff"><b style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(p.name) + '</b><button type="button" data-x style="font:600 13px Inter,Arial;border:1px solid rgba(255,255,255,.5);background:rgba(255,255,255,.12);color:#fff;border-radius:8px;padding:7px 14px;cursor:pointer">Close</button></div>' +
                '<div style="flex:1;min-height:0;display:flex;align-items:center;justify-content:center"><img alt="" style="max-width:100%;max-height:100%;object-fit:contain;border-radius:8px" data-photo="' + esc(p.key) + '"' + (photoUrls[p.key] ? ' src="' + photoUrls[p.key] + '"' : '') + '></div>';
            document.body.appendChild(back);
            fillPhotos(back);
            var close = function () { back.remove(); document.removeEventListener('keydown', key, true); };
            var key = function (e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
            document.addEventListener('keydown', key, true);
            back.querySelector('[data-x]').onclick = close;
            back.addEventListener('click', function (e) { if (e.target === back) close(); });
        }
    }

    // ---------------- drag to reorder (page) ----------------
    function startDrag(e, grip) {
        var card = grip.closest('.rn-card');
        var wall = card && card.closest('.rn-wall');
        if (!card || !wall) return;
        e.preventDefault();
        var rect = card.getBoundingClientRect();
        var ghost = card.cloneNode(true);
        ghost.classList.add('rn-ghost');
        ghost.style.width = rect.width + 'px';
        ghost.style.left = rect.left + 'px';
        ghost.style.top = rect.top + 'px';
        document.body.appendChild(ghost);
        card.classList.add('dragging');
        var dx = e.clientX - rect.left, dy = e.clientY - rect.top;
        var moved = false;
        function move(ev) {
            moved = true;
            ghost.style.left = (ev.clientX - dx) + 'px';
            ghost.style.top = (ev.clientY - dy) + 'px';
            var cards = Array.prototype.filter.call(wall.querySelectorAll('.rn-card'), function (c) { return c !== card; });
            var target = null, before = true;
            cards.forEach(function (c) {
                var r = c.getBoundingClientRect();
                if (ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom) { target = c; before = ev.clientX < r.left + r.width / 2; }
            });
            if (target) wall.insertBefore(card, before ? target : target.nextSibling);
        }
        function up() {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            ghost.remove();
            card.classList.remove('dragging');
            if (!moved) return;
            var tab = S.tab === 'office' && S.access !== 'hidden' ? 'office' : 'personal';
            var ids = Array.prototype.map.call(pageHost().querySelectorAll('.rn-wall .rn-card'), function (c) { return Number(c.getAttribute('data-note')); });
            var list = tab === 'office' ? S.data.office : S.data.personal;
            ids.forEach(function (id, i) { var nn = list.filter(function (x) { return x.id === id; })[0]; if (nn) nn.sortOrder = i * 10; });
            sortList(list);
            renderAll();
            api('PUT', 'notes', { reorder: { scope: tab, ids: ids } }).catch(function (err) { notify('Couldn’t save the new order: ' + err.message, 'error'); load(true); });
        }
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
    }

    // ---------------- events ----------------
    document.addEventListener('pointerdown', function (e) {
        var grip = e.target.closest && e.target.closest('#rdNotesPage [data-grip]');
        if (grip) startDrag(e, grip);
    });
    document.addEventListener('submit', function (e) {
        var f = e.target.closest && e.target.closest('form[data-quick]');
        if (!f) return;
        e.preventDefault();
        quickAdd(f);
    });
    document.addEventListener('input', function (e) {
        if (e.target && e.target.id === 'rnSearch') { S.search = e.target.value; renderPage(); }
    });
    document.addEventListener('change', function (e) {
        var cb = e.target.closest && e.target.closest('.rn-card [data-tick]');
        if (!cb) return;
        var card = cb.closest('[data-note]');
        var n = findNote(card.getAttribute('data-note'));
        if (n) tick(n, cb.getAttribute('data-tick'), cb.checked);
    });
    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && S.panelOpen && !document.querySelector('.rn-back') && !document.querySelector('.rdf-viewer')) closePanel();
        if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.matches && e.target.matches('.rn-card[data-note], .rn-dash-row[data-note]')) { e.preventDefault(); openEditor(Number(e.target.getAttribute('data-note'))); }
    });
    document.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.closest) return;
        var inNotes = t.closest('#rdNotesPage, #rnPanel, #dashboardNotesPanel');
        if (!inNotes) {
            if (S.panelOpen && !t.closest('#rdNotesQuickBtn') && !t.closest('.rn-back') && !t.closest('.rdf-viewer') && !t.closest('.rn-toast')) closePanel();
            return;
        }
        var qc = t.closest('[data-qcolor]');
        if (qc) { Array.prototype.forEach.call(qc.parentNode.children, function (d) { d.classList.toggle('on', d === qc); }); return; }
        var b = t.closest('[data-rn]');
        var noteEl = t.closest('[data-note]');
        var n = noteEl ? findNote(noteEl.getAttribute('data-note')) : null;
        if (b) {
            var a = b.getAttribute('data-rn');
            if (a === 'quick-add') { e.preventDefault(); quickAdd(b.closest('form')); return; }
            if (a === 'tab') { S.tab = b.getAttribute('data-tab'); S.filter = 'all'; renderPage(); return; }
            if (a === 'ptab') { S.panelTab = b.getAttribute('data-tab'); renderPanel(); return; }
            if (a === 'filter') { S.filter = b.getAttribute('data-filter'); renderPage(); return; }
            if (a === 'new') { openEditor(null, { scope: S.tab === 'office' && S.access === 'full' ? 'office' : 'personal', focus: 'title' }); return; }
            if (a === 'dash-new') { openEditor(null, { scope: 'personal', focus: 'title' }); return; }
            if (a === 'retry') { load(true); return; }
            if (a === 'print') { printWall(); return; }
            if (a === 'view-done' || a === 'view-deleted') { var v = a.slice(5); S.view = S.view === v ? 'active' : v; if (S.view !== 'active') loadOther(S.view); renderPage(); return; }
            if (a === 'view-active') { S.view = 'active'; renderPage(); return; }
            if (a === 'close-panel') { closePanel(); return; }
            if (a === 'open-page') { e.preventDefault(); closePanel(); openPage(); return; }
            if (a === 'empty-bin') {
                confirmBox('Empty the recycle bin?', 'The notes in the recycle bin, and their photos, will be deleted for good. This can’t be undone.', 'Empty it').then(function (ok) {
                    if (!ok) return;
                    api('DELETE', 'notes?bin=1').then(function () { S.other.deleted = { personal: [], office: [] }; renderPage(); notify('Recycle bin emptied.', 'success'); }).catch(function (err) { notify(err.message, 'error'); });
                });
                return;
            }
            if (n && a === 'restore') { api('PUT', 'notes/' + n.id, { restore: true }).then(function (note) { putNote(note); renderAll(); notify('Note put back.', 'success'); }).catch(function (err) { notify(err.message, 'error'); }); return; }
            if (n && a === 'undone') { markDone(n, false); return; }
            if (n && a === 'purge') {
                confirmBox('Delete forever?', 'This note and its photos will be gone for good. This can’t be undone.', 'Delete forever').then(function (ok) {
                    if (!ok) return;
                    api('DELETE', 'notes/' + n.id + '?permanent=1').then(function () { dropNote(n.id); renderPage(); }).catch(function (err) { notify(err.message, 'error'); });
                });
                return;
            }
        }
        if (t.closest('[data-pin]') && n) { togglePin(n); return; }
        if (t.closest('[data-tick], label, [data-grip]')) return;
        if (n && t.closest('.rn-card, .rn-dash-row')) openEditor(n.id);
    });

    function openPage() {
        if (typeof root.switchContentView === 'function') root.switchContentView('sticky-notes', null, { force: true });
    }

    // ---------------- start ----------------
    function init() {
        ensureStyles();
        renderBadge();
        var view = document.getElementById('view-sticky-notes');
        if (view && typeof MutationObserver === 'function') {
            new MutationObserver(function () { if (pageVisible()) { renderPage(); load(); } }).observe(view, { attributes: true, attributeFilter: ['class', 'style'] });
        }
        // The dashboard redraws its side cards; fill the notes card whenever it appears.
        var pending = false;
        if (typeof MutationObserver === 'function') {
            new MutationObserver(function () {
                if (pending) return;
                pending = true;
                (root.requestAnimationFrame || setTimeout)(function () {
                    pending = false;
                    var dash = document.getElementById('dashboardNotesPanel');
                    if (dash && !dash.getAttribute('data-rn-filled')) { renderDashboard(); if (!S.loaded && !S.loading) load(); }
                    renderBadge();
                });
            }).observe(document.body, { childList: true, subtree: true });
        }
        // Signed in: load once, then keep up with the office board and due times.
        var started = false;
        var token = function () { try { return (root.rdAuth && typeof root.rdAuth.get === 'function' && root.rdAuth.get()) || ''; } catch (_) { return ''; } };
        var kick = function () {
            var t = token();
            if (started && t === S.token) return;
            if (started && t !== S.token) {
                // Signed out, or someone else signed in: forget the last person's notes.
                S.data = { personal: [], office: null }; S.team = null; S.loaded = false; S.other = { done: null, deleted: null }; S.me = null;
                closePanel(); renderAll();
            }
            S.token = t;
            started = !!t;
            if (t) load(true);
        };
        setTimeout(kick, 2500);
        setInterval(kick, 5000);
        setInterval(function () {
            if (!started) return;
            var watching = S.panelOpen || pageVisible() || document.getElementById('dashboardNotesPanel');
            if (watching && document.visibilityState !== 'hidden' && !S.editor) load(true);
            else { renderBadge(); checkReminders(); }
        }, 45000);
        setInterval(function () { if (started) { checkReminders(); renderBadge(); } }, 60000);
        window.addEventListener('focus', function () { if (started && !S.editor) load(true); });
    }
    if (document.readyState !== 'loading') init();
    else document.addEventListener('DOMContentLoaded', init);

    root.rdNotes = {
        togglePanel: togglePanel, openPanel: openPanel, closePanel: closePanel, openPage: openPage,
        refresh: function () { return load(true); },
        add: function (fields) { return api('POST', 'notes', fields).then(function (note) { putNote(note); renderAll(); return note; }); },
        open: function (id) { openEditor(id); },
        _state: function () { return S; }
    };
    // DentaBrain's "create a sticky note" action.
    root.createStickyNote = function (text, x, y, color) {
        var c = String(color || 'yellow').toLowerCase();
        root.rdNotes.add({ scope: 'personal', text: String(text || ''), color: COLOR_NAMES[c] ? c : 'yellow' }).catch(function (err) { notify('Couldn’t add the note: ' + err.message, 'error'); });
    };
})();
