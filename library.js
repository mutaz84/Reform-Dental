/* The Library: the office's folders, meetings, documents, notes and meeting recordings.
   - Folders (restricted ones only for people allowed to see them; locked ones only managers change)
   - Meetings: when, who, agenda, notes, decisions, action items, files and recordings
   - Uploads go straight to Azure storage in pieces, with progress; big videos are fine
   - Previews: PDF, pictures, audio and video, text, and Word/PowerPoint/Excel in Microsoft's viewer
   - Record a meeting in the app (microphone)
   - Calendar meetings: "Start notes" from the coming-up list or the calendar's Meeting notes button;
     a Library meeting can go on the calendar; linked meetings take their time and place from the calendar
   Server: /api/library/... (see api/library/index.js). The AI search comes in the next part. */
(function () {
    'use strict';

    var root = window;
    var S = {
        loaded: false, missing: false, error: '', denied: false,
        folders: [], meetings: [], recent: [], access: { view: 'hidden' }, storage: { configured: false, maxFileBytes: 0 },
        where: { type: 'recent' }, items: null, meeting: null, search: null, trash: null, openFolders: {}, query: '', seq: 0,
        calendarReady: false, upcoming: null
    };
    // The browser's time zone: calendar times are UTC, Library meeting times are local.
    var TZ = (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (_) { return ''; } })();
    var uploads = [];
    var recorder = null;

    // ---------------- helpers ----------------
    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
    }
    function notify(msg, type) { try { if (typeof root.showNotification === 'function') root.showNotification(msg, type || 'info'); } catch (_) {} }
    function apiBase() {
        /* global API_BASE_URL */
        var base = (typeof API_BASE_URL !== 'undefined' && API_BASE_URL) ? String(API_BASE_URL) : '/api';
        return base.replace(/\/+$/, '');
    }
    function api(method, path, body) {
        if (TZ) path += (path.indexOf('?') >= 0 ? '&' : '?') + 'tz=' + encodeURIComponent(TZ);
        return fetch(apiBase() + '/library/' + path, {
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
        return '<button type="button" class="rl-btn' + (kind ? ' ' + kind : '') + '" data-rl="' + act + '" data-rd-btn="skip"' + (extra || '') + '>' + html + '</button>';
    }
    function sizeText(n) {
        n = Number(n) || 0;
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
        if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
        return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
    }
    function durText(sec) {
        sec = Math.max(0, Math.round(Number(sec) || 0));
        var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
        return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
    }
    function fmtWhen(v) {
        if (!v) return '';
        var d = new Date(v); if (isNaN(d.getTime())) return '';
        return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
    }
    // Meeting times are the office's local time as entered ("2026-12-03T08:00").
    function fmtMeeting(v) {
        if (!v) return 'No date';
        var d = new Date(v);
        if (isNaN(d.getTime())) return v;
        var day = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
        return day + (/T00:00$/.test(v) ? '' : ', ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
    }
    function localNow() { var d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); }
    function localToday() { return localNow().slice(0, 10); }
    // Only plain web links are ever shown as links.
    function safeLink(url) {
        var v = String(url || '').trim();
        return /^https?:\/\/[^\s<>"'`]+$/i.test(v) ? v : '';
    }
    function fmtRange(start, end) {
        var out = fmtMeeting(start);
        if (end && start && end.slice(0, 10) === start.slice(0, 10) && !/T00:00$/.test(start)) {
            var e = new Date(end);
            if (!isNaN(e.getTime())) out += ' – ' + e.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        }
        return out;
    }
    function ext(name) { var m = String(name || '').toLowerCase().match(/\.([a-z0-9]{1,8})$/); return m ? m[1] : ''; }
    function iconFor(item) {
        if (item.kind === 'note') return ['fa-note-sticky', '#C99700'];
        if (item.kind === 'recording') return ['fa-microphone', '#B42318'];
        var e = ext(item.fileName), t = String(item.contentType || '');
        if (e === 'pdf') return ['fa-file-pdf', '#D92D20'];
        if (/^(docx?|rtf|odt)$/.test(e)) return ['fa-file-word', '#1D4ED8'];
        if (/^(pptx?|odp|key)$/.test(e)) return ['fa-file-powerpoint', '#C2410C'];
        if (/^(xlsx?|csv|ods)$/.test(e)) return ['fa-file-excel', '#15803D'];
        if (/^image\//.test(t) || /^(png|jpe?g|gif|webp|heic)$/.test(e)) return ['fa-file-image', '#7C3AED'];
        if (/^video\//.test(t) || /^(mp4|mov|webm|m4v|avi)$/.test(e)) return ['fa-file-video', '#0E7490'];
        if (/^audio\//.test(t) || /^(mp3|m4a|wav|ogg|aac)$/.test(e)) return ['fa-file-audio', '#0E7490'];
        if (/^(zip|rar|7z)$/.test(e)) return ['fa-file-zipper', '#475569'];
        if (/^(txt|md|log|json)$/.test(e)) return ['fa-file-lines', '#475569'];
        return ['fa-file', '#64748B'];
    }
    function kindText(item) {
        if (item.kind === 'note') return 'Note';
        if (item.kind === 'recording') return 'Recording' + (item.durationSec ? ' · ' + durText(item.durationSec) : '');
        return (ext(item.fileName) || 'file').toUpperCase() + (item.size ? ' · ' + sizeText(item.size) : '');
    }
    function folderById(id) { return S.folders.filter(function (f) { return f.id === Number(id); })[0] || null; }
    function folderPath(id) {
        var out = [], f = folderById(id), guard = 0;
        while (f && guard++ < 50) { out.unshift(f); f = f.parentId ? folderById(f.parentId) : null; }
        return out;
    }
    function people() {
        var dict = {};
        try { dict = (typeof root.loadUsers === 'function' ? root.loadUsers() : JSON.parse(localStorage.getItem('appUsers') || '{}')) || {}; } catch (_) { dict = {}; }
        return Object.keys(dict).map(function (u) {
            var p = dict[u] || {};
            return { id: Number(p.id || p.dbId || 0) || null, name: p.name || [p.firstName, p.lastName].filter(Boolean).join(' ').trim() || u, onStaff: p.onStaff !== false };
        }).filter(function (p) { return p.onStaff && p.name && p.name.toLowerCase() !== 'admin'; }).sort(function (a, b) { return a.name.localeCompare(b.name); });
    }
    var canFull = function () { return S.access.view === 'full'; };

    // ---------------- styles ----------------
    function ensureStyles() {
        if (document.getElementById('rlStyles')) return;
        var ids = ['#rdLibraryPage', '#rlDialog', '#rlUploads', '#rlRecorder'];
        var within = function (sel) { return ids.map(function (id) { return sel.split(',').map(function (p) { return id + id + ' ' + p.trim(); }).join(','); }).join(','); };
        var css = [
            '#rdLibraryPage{width:100%;min-width:0;box-sizing:border-box}',
            '.rl{display:grid;grid-template-columns:250px minmax(0,1fr);gap:0;min-height:calc(100vh - 110px);color:var(--text-primary)}',
            '.rl-side{border-right:1px solid var(--border-color);padding:1rem .75rem;display:flex;flex-direction:column;gap:.35rem;background:var(--bg-secondary);min-width:0}',
            '.rl-side h2{font-size:1.1rem;margin:.1rem .35rem .6rem;display:flex;gap:.5rem;align-items:center}',
            '.rl-side h2 i{color:#0F5E75}',
            '.rl-nav{border:0;background:none;text-align:left;display:flex;align-items:center;gap:.55rem;padding:.42rem .55rem;border-radius:8px;font-size:.86rem;color:var(--text-primary);cursor:pointer;width:100%;min-width:0}',
            '.rl-nav:hover{background:rgba(15,94,117,.07)}',
            '.rl-nav.on{background:rgba(15,94,117,.12);color:#0F5E75;font-weight:700}',
            '.rl-nav i{width:16px;text-align:center;color:var(--text-secondary);flex:0 0 auto}',
            '.rl-nav.on i{color:#0F5E75}',
            '.rl-nav span.rl-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
            '.rl-nav .rl-n{font-size:.72rem;color:var(--text-secondary)}',
            '.rl-tw{border:0;background:none;width:16px;padding:0;cursor:pointer;color:var(--text-secondary);font-size:.7rem;flex:0 0 auto}',
            '.rl-sec{font-size:.68rem;text-transform:uppercase;letter-spacing:.07em;font-weight:800;color:var(--text-secondary);margin:.8rem .55rem .2rem;display:flex;align-items:center}',
            '.rl-sec button{margin-left:auto;border:0;background:none;color:#0F5E75;cursor:pointer;font-size:.8rem;padding:0 .2rem}',
            '.rl-main{padding:1.1rem 1.4rem 2rem;min-width:0}',
            '.rl-head{display:flex;align-items:center;gap:.6rem;flex-wrap:wrap;margin-bottom:1rem}',
            '.rl-head h3{margin:0;font-size:1.25rem;flex:1 1 220px;min-width:0;overflow-wrap:anywhere}',
            '.rl-crumbs{font-size:.8rem;color:var(--text-secondary);margin-bottom:.25rem;display:flex;gap:.3rem;flex-wrap:wrap}',
            '.rl-crumbs a{color:#0F5E75;text-decoration:none;cursor:pointer}',
            '.rl-btn{border:1px solid var(--border-color);background:var(--card-bg,#fff);color:var(--text-primary);border-radius:8px;padding:.45rem .8rem;font-size:.83rem;font-weight:650;cursor:pointer;display:inline-flex;align-items:center;gap:.4rem;white-space:nowrap;line-height:1.2;text-decoration:none}',
            '.rl-btn:hover{border-color:#0F5E75}',
            '.rl-btn.primary{background:#0F5E75;border-color:#0F5E75;color:#fff}',
            '.rl-btn.rec{background:#B42318;border-color:#B42318;color:#fff}',
            '.rl-btn.danger{color:#b91c1c}',
            '.rl-btn.ghost{border-color:transparent;background:none}',
            '.rl-btn:disabled{opacity:.5;cursor:not-allowed}',
            '.rl-icon{border:0;background:none;width:30px;height:30px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:var(--text-secondary);padding:0;flex:0 0 auto}',
            '.rl-icon:hover{background:var(--bg-secondary);color:var(--text-primary)}',
            '.rl-list{border:1px solid var(--border-color);border-radius:12px;overflow:hidden;background:var(--card-bg,#fff)}',
            '.rl-row{display:grid;grid-template-columns:34px minmax(0,1fr) 150px 120px 110px;gap:.6rem;align-items:center;padding:.55rem .8rem;border-bottom:1px solid var(--border-color);cursor:pointer;font-size:.86rem}',
            '.rl-row:last-child{border-bottom:0}',
            '.rl-row:hover{background:var(--bg-secondary)}',
            '.rl-row.head{cursor:default;background:var(--bg-secondary);font-size:.7rem;text-transform:uppercase;letter-spacing:.05em;font-weight:750;color:var(--text-secondary);padding:.45rem .8rem}',
            '.rl-row .rl-ic{font-size:1.15rem;text-align:center}',
            '.rl-row .rl-t{min-width:0}',
            '.rl-row .rl-t b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:650}',
            '.rl-row .rl-t span,.rl-sub{font-size:.75rem;color:var(--text-secondary)}',
            '.rl-row .rl-acts{display:flex;justify-content:flex-end;gap:.1rem}',
            '.rl-muted{color:var(--text-secondary);font-size:.8rem}',
            '.rl-list.compact .rl-row{grid-template-columns:30px minmax(0,1fr) auto;padding:.5rem .65rem}',
            '.rl-list.compact .rl-row.head,.rl-list.compact .rl-who,.rl-list.compact .rl-when{display:none}',
            '.rl-chip{display:inline-flex;align-items:center;gap:.3rem;font-size:.7rem;font-weight:700;border-radius:999px;padding:.1rem .5rem;background:var(--bg-secondary);color:var(--text-secondary);white-space:nowrap}',
            '.rl-chip.warn{background:#FEF3C7;color:#92400E}',
            '.rl-chip.red{background:#FEE2E2;color:#B42318}',
            '.rl-empty{border:2px dashed var(--border-color);border-radius:14px;padding:2.2rem 1rem;text-align:center;color:var(--text-secondary);font-size:.9rem}',
            '.rl-empty i{display:block;font-size:1.7rem;color:#0F5E75;opacity:.6;margin-bottom:.5rem}',
            '.rl-note{border:1px solid #fcd34d;background:#fffbeb;color:#92400e;border-radius:10px;padding:.7rem .9rem;font-size:.86rem;margin-bottom:1rem}',
            '.rl-drop{outline:2px dashed #0F5E75;outline-offset:-6px;background:rgba(15,94,117,.04)}',
            '.rl-search{position:relative;margin:0 .1rem .4rem}',
            '.rl-search i{position:absolute;left:.65rem;top:50%;transform:translateY(-50%);color:var(--text-secondary);font-size:.78rem}',
            '.rl-mcard{display:grid;grid-template-columns:58px minmax(0,1fr) auto;gap:.8rem;align-items:center;padding:.7rem .9rem;border-bottom:1px solid var(--border-color);cursor:pointer}',
            '.rl-mcard:last-child{border-bottom:0}',
            '.rl-mcard:hover{background:var(--bg-secondary)}',
            '.rl-date{border:1px solid var(--border-color);border-radius:10px;text-align:center;padding:.25rem 0;background:var(--card-bg,#fff)}',
            '.rl-date b{display:block;font-size:1.15rem;line-height:1.1}',
            '.rl-date span{font-size:.65rem;text-transform:uppercase;color:#B42318;font-weight:800;letter-spacing:.05em}',
            // meeting page
            '.rl-meet{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(280px,1fr);gap:1.2rem;align-items:start}',
            '.rl-card{border:1px solid var(--border-color);border-radius:12px;background:var(--card-bg,#fff);padding:.9rem 1rem;display:grid;gap:.55rem;min-width:0}',
            '.rl-card h4{margin:0;font-size:.78rem;text-transform:uppercase;letter-spacing:.06em;color:var(--text-secondary);display:flex;align-items:center;gap:.45rem}',
            '.rl-card h4 .rl-btn,.rl-card h4 .rl-icon{margin-left:auto;text-transform:none;letter-spacing:0}',
            '.rl-fields{display:grid;grid-template-columns:1fr 1fr;gap:.6rem}',
            '.rl-f{display:grid;gap:.25rem;font-size:.76rem;font-weight:650;color:var(--text-secondary)}',
            '.rl-att{display:flex;flex-wrap:wrap;gap:.35rem;align-items:center}',
            '.rl-att .rl-chip{background:rgba(15,94,117,.1);color:#0F5E75;font-size:.76rem;padding:.2rem .55rem}',
            '.rl-att .rl-chip button{border:0;background:none;color:inherit;cursor:pointer;padding:0;font-size:.75rem}',
            '.rl-act{display:grid;grid-template-columns:20px minmax(0,1fr) 120px 130px 26px;gap:.4rem;align-items:center}',
            '.rl-act.done input[type=text]{text-decoration:line-through;opacity:.6}',
            '.rl-saved{font-size:.75rem;color:var(--text-secondary)}',
            '.rl-fixed{padding:.5rem .65rem;border:1px solid var(--border-color);border-radius:8px;background:var(--bg-secondary);color:var(--text-primary);font-size:.88rem;font-weight:500;min-height:1.2em}',
            '.rl-calnote{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap;font-size:.8rem;font-weight:600;color:#0F5E75;background:rgba(15,94,117,.07);border-radius:8px;padding:.35rem .6rem}',
            '.rl-calnote span{flex:1;min-width:180px}',
            '.rl-calnote .rl-btn{padding:.25rem .55rem;font-size:.78rem;color:inherit}',
            '.rl-calnote .rl-btn.primary{color:#fff}',
            '.rl-calnote.warn{color:#92400E;background:#FEF3C7}',
            '.rl-up .rl-btn{padding:.35rem .65rem;font-size:.8rem}',
            // dialogs
            '.rl-back{position:fixed;inset:0;background:rgba(15,23,42,.5);z-index:20050;display:flex;align-items:center;justify-content:center;padding:1rem}',
            '.rl-dialog{background:var(--card-bg,#fff);color:var(--text-primary);border-radius:14px;width:min(520px,96vw);max-height:92vh;display:flex;flex-direction:column;box-shadow:0 24px 60px rgba(0,0,0,.3);overflow:hidden}',
            '.rl-dialog.wide{width:min(1200px,97vw);height:92vh}',
            '.rl-dhead{display:flex;align-items:center;gap:.5rem;padding:.8rem 1rem;border-bottom:1px solid var(--border-color)}',
            '.rl-dhead h4{margin:0;font-size:1rem;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
            '.rl-dbody{padding:1rem;overflow:auto;flex:1;min-height:0;display:grid;gap:.75rem;align-content:start}',
            '.rl-dfoot{display:flex;justify-content:flex-end;align-items:center;gap:.5rem;padding:.75rem 1rem;border-top:1px solid var(--border-color);flex-wrap:wrap}',
            '.rl-view{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#1f2937;overflow:auto}',
            '.rl-view img{max-width:100%;max-height:100%;object-fit:contain}',
            '.rl-view video{max-width:100%;max-height:100%;background:#000}',
            '.rl-view iframe{width:100%;height:100%;border:0;background:#fff}',
            '.rl-view pre{margin:0;padding:1rem;white-space:pre-wrap;color:#e5e7eb;font-size:.85rem;width:100%;height:100%;box-sizing:border-box;overflow:auto}',
            '.rl-view .rl-msg{color:#e5e7eb;text-align:center;padding:2rem;font-size:.95rem;line-height:1.5}',
            '.rl-err{color:#b91c1c;font-size:.83rem;min-height:1em}',
            '.rl-check{display:flex!important;align-items:flex-start;gap:.5rem;font-size:.88rem;color:var(--text-primary);cursor:pointer;line-height:1.35}',
            // uploads + recorder
            '#rlUploads{position:fixed;right:16px;bottom:16px;width:min(360px,calc(100vw - 32px));z-index:20045;background:var(--card-bg,#fff);border:1px solid var(--border-color);border-radius:12px;box-shadow:0 12px 30px rgba(15,23,42,.2);overflow:hidden;color:var(--text-primary)}',
            '#rlUploads .rl-uh{display:flex;align-items:center;gap:.5rem;padding:.6rem .8rem;font-weight:700;font-size:.85rem;border-bottom:1px solid var(--border-color)}',
            '#rlUploads .rl-u{padding:.55rem .8rem;border-bottom:1px solid var(--border-color);font-size:.8rem;display:grid;gap:.3rem}',
            '#rlUploads .rl-u:last-child{border-bottom:0}',
            '.rl-bar{height:6px;border-radius:3px;background:var(--bg-secondary);overflow:hidden}',
            '.rl-bar i{display:block;height:100%;background:#0F5E75;width:0;transition:width .2s}',
            '.rl-u.failed .rl-bar i{background:#B42318}',
            '#rlRecorder{position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:20046;width:min(460px,calc(100vw - 24px))}',
            '#rlRecorder .rl-dialog{width:100%;box-shadow:0 14px 40px rgba(15,23,42,.35);border:1px solid var(--border-color)}',
            '#rlRecorder .rl-dhead{padding:.55rem .9rem}',
            '#rlRecorder .rl-dfoot{padding:.55rem .9rem}',
            '.rl-rec{display:grid;justify-items:center;gap:.5rem;padding:.7rem 1rem}',
            '.rl-rec .rl-time{font-size:1.9rem;font-variant-numeric:tabular-nums;font-weight:700;letter-spacing:.02em}',
            '.rl-rec .rl-dotrec{width:12px;height:12px;border-radius:50%;background:#B42318;display:inline-block;margin-right:.5rem;animation:rlpulse 1.2s infinite}',
            '.rl-rec.paused .rl-dotrec{animation:none;background:#9ca3af}',
            '@keyframes rlpulse{50%{opacity:.25}}',
            '.rl-meter{width:100%;height:10px;border-radius:5px;background:var(--bg-secondary);overflow:hidden}',
            '.rl-meter i{display:block;height:100%;background:linear-gradient(90deg,#16a34a,#eab308,#dc2626);width:0;transition:width .08s}',
            '@media(max-width:900px){.rl{grid-template-columns:1fr}.rl-side{border-right:0;border-bottom:1px solid var(--border-color)}.rl-meet{grid-template-columns:1fr}.rl-row{grid-template-columns:30px minmax(0,1fr) 92px}.rl-row .rl-who,.rl-row .rl-when{display:none}.rl-row.head{display:none}.rl-fields{grid-template-columns:1fr}.rl-act{grid-template-columns:20px minmax(0,1fr) 26px}.rl-act .rl-who-in,.rl-act .rl-due-in{display:none}.rl-main{padding:1rem .8rem 2rem}}',
            '@media(max-width:900px){.rl-side .rl-tree{max-height:180px;overflow:auto}}'
        ];
        css.push(within('input.rl-input,select.rl-input,textarea.rl-input') + '{min-height:0!important;height:auto!important;padding:.5rem .65rem!important;border:1px solid var(--border-color)!important;border-radius:8px!important;background:var(--card-bg,#fff)!important;background-color:var(--card-bg,#fff)!important;color:var(--text-primary)!important;font-size:.88rem!important;line-height:1.35!important;width:100%!important;box-shadow:none!important;font-family:inherit}');
        css.push(within('textarea.rl-input') + '{min-height:90px!important;resize:vertical}');
        css.push('#rdLibraryPage#rdLibraryPage .rl-search input.rl-input{padding-left:1.9rem!important}');
        css.push(within('input.rl-cb') + '{-webkit-appearance:auto!important;appearance:auto!important;width:16px!important;height:16px!important;min-width:16px!important;min-height:16px!important;margin:.1rem 0 0!important;padding:0!important;border:0!important;background:none!important;box-shadow:none!important;display:inline-block!important;position:static!important;accent-color:#0F5E75;flex:0 0 auto}');
        css.push(within('input.rl-cb::before,input.rl-cb::after') + '{content:none!important;display:none!important}');
        css.push(within('.rl-act input[type=text].rl-input,.rl-act input[type=date].rl-input') + '{padding:.3rem .45rem!important;font-size:.84rem!important}');
        var st = document.createElement('style');
        st.id = 'rlStyles';
        st.textContent = css.join('\n');
        document.head.appendChild(st);
    }

    // ---------------- loading ----------------
    function host() { return document.getElementById('rdLibraryPage'); }
    function visible() { var v = document.getElementById('view-library'); return !!(v && v.classList.contains('active') && v.style.display !== 'none'); }
    function load() {
        var seq = ++S.seq;
        return api('GET', 'overview').then(function (d) {
            if (seq !== S.seq) return;
            S.folders = d.folders || []; S.meetings = d.meetings || []; S.recent = d.recent || [];
            S.access = d.access || { view: 'readonly' }; S.storage = d.storage || {};
            S.calendarReady = !!(d.calendar && d.calendar.ready);
            S.loaded = true; S.missing = false; S.denied = false; S.error = '';
            if (S.where.type === 'meetings') loadUpcoming(S.where);
        }).catch(function (err) {
            if (seq !== S.seq) return;
            if (err.status === 503 && err.code === 'LIBRARY_MISSING') S.missing = true;
            else if (err.status === 403) S.denied = true;
            else S.error = err.message;
        }).then(render);
    }
    function go(where) {
        S.where = where;
        S.items = null; S.meeting = null; S.search = where.type === 'search' ? S.search : null; S.trash = null;
        render();
        if (where.type === 'folder') {
            api('GET', 'folder/' + (where.id || 'root')).then(function (d) { if (S.where === where) { S.items = d.items || []; render(); } })
                .catch(function (err) { notify(err.message, 'error'); go({ type: 'recent' }); });
        } else if (where.type === 'meeting') {
            api('GET', 'meetings/' + where.id).then(function (d) { if (S.where === where) { S.meeting = d; render(); } })
                .catch(function (err) { notify(err.message, 'error'); go({ type: 'meetings' }); });
        } else if (where.type === 'meetings') {
            loadUpcoming(where);
        } else if (where.type === 'trash') {
            api('GET', 'trash').then(function (d) { if (S.where === where) { S.trash = d; render(); } }).catch(function (err) { notify(err.message, 'error'); });
        }
    }
    // Calendar meetings in the next two weeks that don't have notes yet.
    function loadUpcoming(where) {
        if (!S.calendarReady || !canFull()) { S.upcoming = []; return; }
        api('GET', 'calendar?from=' + localToday()).then(function (d) {
            if (S.where === where) { S.upcoming = d.events || []; render(); }
        }).catch(function () { S.upcoming = []; });
    }
    function refreshHere() {
        return load().then(function () { if (S.where.type !== 'recent' && S.where.type !== 'meetings' && S.where.type !== 'search') go(S.where); });
    }

    // ---------------- rendering ----------------
    function render() {
        var h = host();
        if (!h) return;
        ensureStyles();
        if (S.missing) { h.innerHTML = page('<div class="rl-note"><b>The Library needs a one-time database update.</b> Run <b>database/library-migration.sql</b> on the database, then reopen this page.</div>'); return; }
        if (S.denied) { h.innerHTML = page('<div class="rl-empty"><i class="fas fa-lock"></i>You don’t have access to the Library. Ask an admin to turn it on in Manage Permissions.</div>'); return; }
        if (!S.loaded) { h.innerHTML = page('<div class="rl-empty">' + (S.error ? 'Couldn’t open the Library: ' + esc(S.error) + '<br><br>' + btn('retry', 'Try again') : 'Opening the Library…') + '</div>'); return; }
        var focus = document.activeElement && document.activeElement.id;
        h.innerHTML = '<div class="rl">' + side() + '<main class="rl-main" id="rlMain">' + main() + '</main></div>';
        if (focus === 'rlSearch') { var s = document.getElementById('rlSearch'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }
        wireMain();
    }
    function page(inner) { return '<div class="rl-main" style="max-width:900px;margin:0 auto">' + inner + '</div>'; }
    function navBtn(where, icon, label, count, extra) {
        var on = S.where.type === where.type && (where.id == null || String(S.where.id) === String(where.id));
        return '<button type="button" class="rl-nav' + (on ? ' on' : '') + '" data-go="' + esc(JSON.stringify(where)) + '" data-rd-btn="skip"' + (extra || '') + '><i class="fas ' + icon + '"></i><span class="rl-name">' + esc(label) + '</span>' + (count != null ? '<span class="rl-n">' + count + '</span>' : '') + '</button>';
    }
    function side() {
        var tree = function (parentId, depth) {
            return S.folders.filter(function (f) { return (f.parentId || null) === parentId; }).map(function (f) {
                var kids = S.folders.some(function (x) { return x.parentId === f.id; });
                var open = S.openFolders[f.id];
                var badges = (f.restricted ? ' <i class="fas fa-user-shield" title="Restricted" style="font-size:.7rem;color:#B45309"></i>' : '') + (f.locked ? ' <i class="fas fa-lock" title="Locked" style="font-size:.7rem;color:var(--text-secondary)"></i>' : '');
                return '<div style="padding-left:' + (depth * 14) + 'px;display:flex;align-items:center">' +
                    (kids ? '<button type="button" class="rl-tw" data-tw="' + f.id + '" aria-label="' + (open ? 'Collapse' : 'Expand') + '" data-rd-btn="skip"><i class="fas fa-chevron-' + (open ? 'down' : 'right') + '"></i></button>' : '<span style="width:16px;flex:0 0 auto"></span>') +
                    navBtn({ type: 'folder', id: f.id }, open ? 'fa-folder-open' : 'fa-folder', f.name, f.items || null).replace('</span>', '</span>' + badges) + '</div>' +
                    (kids && open ? tree(f.id, depth + 1) : '');
            }).join('');
        };
        return '<aside class="rl-side">' +
            '<h2><i class="fas fa-book-open"></i>Library</h2>' +
            '<div class="rl-search"><i class="fas fa-search"></i><input class="rl-input" id="rlSearch" placeholder="Search the Library" value="' + esc(S.query) + '" aria-label="Search the Library"></div>' +
            navBtn({ type: 'recent' }, 'fa-clock-rotate-left', 'Recent') +
            navBtn({ type: 'meetings' }, 'fa-people-group', 'Meetings', S.meetings.length) +
            navBtn({ type: 'folder', id: 'root' }, 'fa-inbox', 'Not in a folder') +
            '<div class="rl-sec">Folders' + (canFull() ? '<button type="button" data-rl="new-folder" title="New folder" aria-label="New folder" data-rd-btn="skip"><i class="fas fa-plus"></i></button>' : '') + '</div>' +
            '<div class="rl-tree">' + (S.folders.length ? tree(null, 0) : '<div class="rl-muted" style="padding:.3rem .55rem">No folders yet.</div>') + '</div>' +
            '<div style="margin-top:auto;padding-top:.8rem">' + navBtn({ type: 'trash' }, 'fa-trash-can', 'Trash') + '</div>' +
        '</aside>';
    }
    function storageNote() {
        if (S.storage.configured) return '';
        return '<div class="rl-note"><b>File storage isn’t connected yet.</b> Notes and meetings work now; to upload files and recordings, add the storage connection (<code>LIBRARY_STORAGE_CONNECTION_STRING</code>) in the Static Web App’s environment variables.</div>';
    }
    function itemRows(list, opts) {
        opts = opts || {};
        if (!list.length) return '';
        return '<div class="rl-list' + (opts.compact ? ' compact' : '') + '"><div class="rl-row head"><span></span><span>Name</span><span class="rl-who">Added by</span><span class="rl-when">Added</span><span></span></div>' +
            list.map(function (it) {
                var ic = iconFor(it);
                var where = opts.showPlace ? (it.meetingTitle ? ' · in “' + it.meetingTitle + '”' : it.folderId && folderById(it.folderId) ? ' · in ' + folderById(it.folderId).name : '') : '';
                var status = it.status === 'uploading' ? ' <span class="rl-chip warn">Didn’t finish uploading</span>' : '';
                return '<div class="rl-row" data-item="' + it.id + '" tabindex="0" role="button"><span class="rl-ic"><i class="fas ' + ic[0] + '" style="color:' + ic[1] + '"></i></span>' +
                    '<span class="rl-t"><b>' + esc(it.title) + '</b><span>' + esc(kindText(it) + where + (opts.compact && it.createdByName ? ' · ' + it.createdByName : '')) + '</span>' + status + '</span>' +
                    '<span class="rl-who rl-muted">' + esc(it.createdByName || '') + '</span><span class="rl-when rl-muted">' + esc(fmtWhen(it.createdAt)) + '</span>' +
                    '<span class="rl-acts">' + (it.status === 'uploading'
                        ? (it.createdBy === S.access.me ? '<button type="button" class="rl-icon" data-act="cancel-upload" title="Remove" aria-label="Remove" data-rd-btn="skip"><i class="fas fa-xmark"></i></button>' : '')
                        : (it.kind !== 'note' ? '<button type="button" class="rl-icon" data-act="download" title="Download" aria-label="Download" data-rd-btn="skip"><i class="fas fa-download"></i></button>' : '') +
                          (it.canEdit ? '<button type="button" class="rl-icon" data-act="menu" title="More" aria-label="More" data-rd-btn="skip"><i class="fas fa-ellipsis"></i></button>' : '')) + '</span></div>';
            }).join('') + '</div>';
    }
    function main() {
        var w = S.where;
        if (w.type === 'recent') {
            return '<div class="rl-head"><h3>Recent</h3>' + (canFull() ? btn('new-meeting', '<i class="fas fa-plus"></i> New meeting', '') + (S.access.record && S.storage.configured ? btn('record-new', '<i class="fas fa-microphone"></i> Record a meeting', 'rec') : '') : '') + '</div>' + storageNote() +
                (S.recent.length ? itemRows(S.recent, { showPlace: true }) : '<div class="rl-empty"><i class="fas fa-book-open"></i>Nothing here yet. Add a meeting, make a folder, or upload files.</div>');
        }
        if (w.type === 'meetings') {
            var cards = S.meetings.map(function (m) {
                var d = m.startsAt ? new Date(m.startsAt) : null;
                return '<div class="rl-mcard" data-meeting="' + m.id + '" tabindex="0" role="button"><div class="rl-date">' + (d ? '<span>' + esc(d.toLocaleDateString(undefined, { month: 'short' })) + '</span><b>' + d.getDate() + '</b>' : '<b>–</b>') + '</div>' +
                    '<div style="min-width:0"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(m.title) + (m.restricted ? ' <i class="fas fa-user-shield" title="Restricted" style="font-size:.75rem;color:#B45309"></i>' : '') + (m.onCalendar ? ' <i class="far fa-calendar-check" title="On the calendar" style="font-size:.75rem;color:#0F5E75"></i>' : '') + '</b>' +
                    '<span class="rl-sub">' + esc(fmtMeeting(m.startsAt)) + (m.location ? ' · ' + esc(m.location) : '') + '</span></div>' +
                    '<div class="rl-sub" style="text-align:right">' + (m.recordings ? '<span class="rl-chip red"><i class="fas fa-microphone"></i>' + m.recordings + '</span> ' : '') + (m.items ? '<span class="rl-chip"><i class="fas fa-paperclip"></i>' + m.items + '</span>' : '') + '</div></div>';
            }).join('');
            var up = (S.upcoming || []).map(function (e) {
                var d = new Date(e.startsAt);
                return '<div class="rl-mcard rl-up"><div class="rl-date">' + (!isNaN(d.getTime()) ? '<span>' + esc(d.toLocaleDateString(undefined, { month: 'short' })) + '</span><b>' + d.getDate() + '</b>' : '<b>–</b>') + '</div>' +
                    '<div style="min-width:0"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(e.title) + '</b>' +
                    '<span class="rl-sub">' + esc(fmtRange(e.startsAt, e.endsAt)) + (e.location ? ' · ' + esc(e.location) : '') + (safeLink(e.link) ? ' <i class="fas fa-video" title="Online meeting"></i>' : '') + '</span></div>' +
                    '<div>' + btn('start-notes', '<i class="fas fa-pen"></i> Start notes', '', ' data-event="' + esc(e.eventId) + '"') + '</div></div>';
            }).join('');
            var upHtml = up ? '<div class="rl-sec" style="margin-left:0"><i class="far fa-calendar" style="margin-right:.4rem"></i>Coming up on the calendar</div><div class="rl-list" style="margin-bottom:1.1rem">' + up + '</div>' +
                '<div class="rl-sec" style="margin-left:0"><i class="fas fa-book-open" style="margin-right:.4rem"></i>Meeting notes</div>' : '';
            return '<div class="rl-head"><h3>Meetings</h3>' + (canFull() ? btn('new-meeting', '<i class="fas fa-plus"></i> New meeting', 'primary') + (S.access.record && S.storage.configured ? btn('record-new', '<i class="fas fa-microphone"></i> Record a meeting', 'rec') : '') : '') + '</div>' +
                upHtml +
                (cards ? '<div class="rl-list">' + cards + '</div>' : '<div class="rl-empty"><i class="fas fa-people-group"></i>No meetings yet.' + (canFull() ? ' Add one to keep its agenda, notes, decisions, files and recording together.' : '') + '</div>');
        }
        if (w.type === 'folder') {
            var f = w.id === 'root' ? null : folderById(w.id);
            var canAdd = canFull() && (w.id === 'root' || (f && f.canAdd));
            var crumbs = f ? '<div class="rl-crumbs"><a data-go="' + esc(JSON.stringify({ type: 'recent' })) + '">Library</a>' + folderPath(f.id).slice(0, -1).map(function (p) { return ' / <a data-go="' + esc(JSON.stringify({ type: 'folder', id: p.id })) + '">' + esc(p.name) + '</a>'; }).join('') + '</div>' : '';
            var subs = S.folders.filter(function (x) { return (x.parentId || null) === (f ? f.id : -1); });
            var head = crumbs + '<div class="rl-head"><h3>' + (f ? esc(f.name) : 'Not in a folder') + (f && f.restricted ? ' <span class="rl-chip warn"><i class="fas fa-user-shield"></i>Restricted</span>' : '') + (f && (f.locked || f.lockedAbove) ? ' <span class="rl-chip"><i class="fas fa-lock"></i>Locked</span>' : '') + '</h3>' +
                (canAdd ? btn('upload', '<i class="fas fa-upload"></i> Upload', 'primary', S.storage.configured ? '' : ' disabled title="File storage isn’t connected yet"') + btn('new-note', '<i class="fas fa-note-sticky"></i> Note') + (f ? btn('new-folder-here', '<i class="fas fa-folder-plus"></i> Folder') : '') : '') +
                (f && f.canEdit ? '<button type="button" class="rl-icon" data-rl="folder-menu" title="Folder settings" aria-label="Folder settings" data-rd-btn="skip"><i class="fas fa-gear"></i></button>' : '') + '</div>';
            var subHtml = subs.length ? '<div class="rl-list" style="margin-bottom:.9rem">' + subs.map(function (x) {
                return '<div class="rl-row" data-go="' + esc(JSON.stringify({ type: 'folder', id: x.id })) + '" tabindex="0" role="button"><span class="rl-ic"><i class="fas fa-folder" style="color:#0F5E75"></i></span><span class="rl-t"><b>' + esc(x.name) + '</b><span>' + (x.items || 0) + ' item' + (x.items === 1 ? '' : 's') + '</span></span><span class="rl-who"></span><span class="rl-when"></span><span></span></div>';
            }).join('') + '</div>' : '';
            if (S.items == null) return head + '<div class="rl-empty">Loading…</div>';
            return head + (canAdd ? storageNote() : '') + subHtml + (S.items.length ? itemRows(S.items) : (subs.length ? '' : '<div class="rl-empty"><i class="fas fa-folder-open"></i>' + (canAdd ? 'Empty. Drag files here or use Upload.' : 'This folder is empty.') + '</div>')) +
                (canAdd ? '<input type="file" id="rlFiles" multiple hidden>' : '');
        }
        if (w.type === 'meeting') return meetingPage();
        if (w.type === 'search') {
            var r = S.search;
            if (!r) return '<div class="rl-head"><h3>Search</h3></div><div class="rl-empty">Searching…</div>';
            var total = r.folders.length + r.meetings.length + r.items.length;
            return '<div class="rl-head"><h3>Results for “' + esc(S.query) + '”</h3></div>' +
                (!total ? '<div class="rl-empty"><i class="fas fa-magnifying-glass"></i>Nothing matches. Try another word.</div>' : '') +
                (r.meetings.length ? '<div class="rl-sec" style="margin-left:0">Meetings</div><div class="rl-list" style="margin-bottom:.8rem">' + r.meetings.map(function (m) {
                    return '<div class="rl-row" data-meeting="' + m.id + '" tabindex="0" role="button"><span class="rl-ic"><i class="fas fa-people-group" style="color:#0F5E75"></i></span><span class="rl-t"><b>' + esc(m.title) + '</b><span>' + esc(fmtMeeting(m.startsAt)) + '</span></span><span class="rl-who"></span><span class="rl-when"></span><span></span></div>';
                }).join('') + '</div>' : '') +
                (r.folders.length ? '<div class="rl-sec" style="margin-left:0">Folders</div><div class="rl-list" style="margin-bottom:.8rem">' + r.folders.map(function (x) {
                    return '<div class="rl-row" data-go="' + esc(JSON.stringify({ type: 'folder', id: x.id })) + '" tabindex="0" role="button"><span class="rl-ic"><i class="fas fa-folder" style="color:#0F5E75"></i></span><span class="rl-t"><b>' + esc(x.name) + '</b></span><span class="rl-who"></span><span class="rl-when"></span><span></span></div>';
                }).join('') + '</div>' : '') +
                (r.items.length ? '<div class="rl-sec" style="margin-left:0">Files and notes</div>' + itemRows(r.items, { showPlace: true }) : '');
        }
        if (w.type === 'trash') {
            var t = S.trash;
            if (!t) return '<div class="rl-head"><h3>Trash</h3></div><div class="rl-empty">Loading…</div>';
            var all = t.folders.concat(t.meetings, t.items);
            return '<div class="rl-head"><h3>Trash</h3>' + (t.canEmpty && all.length ? btn('empty-trash', '<i class="fas fa-trash"></i> Empty the trash', 'danger') : '') + '</div>' +
                '<p class="rl-muted" style="margin-top:-.4rem">Things you deleted stay here until someone deletes them for good.</p>' +
                (all.length ? '<div class="rl-list">' + all.map(function (x) {
                    var ic = x.type === 'folder' ? ['fa-folder', '#0F5E75'] : x.type === 'meeting' ? ['fa-people-group', '#0F5E75'] : iconFor(x);
                    var what = x.type === 'folder' ? 'Folder (and everything in it)' : x.type === 'meeting' ? 'Meeting' + (x.startsAt ? ' · ' + fmtMeeting(x.startsAt) : '') : kindText(x);
                    return '<div class="rl-row" style="cursor:default" data-trash="' + x.type + ':' + x.id + '"><span class="rl-ic"><i class="fas ' + ic[0] + '" style="color:' + ic[1] + '"></i></span><span class="rl-t"><b>' + esc(x.name) + '</b><span>' + esc(what) + ' · deleted ' + esc(fmtWhen(x.deletedAt)) + '</span></span><span class="rl-who"></span>' +
                        '<span class="rl-when">' + (canFull() ? btn('restore', 'Put back') : '') + '</span><span class="rl-acts">' + (canFull() ? '<button type="button" class="rl-icon" data-rl="purge" title="Delete for good" aria-label="Delete for good" data-rd-btn="skip" style="color:#b91c1c"><i class="fas fa-trash"></i></button>' : '') + '</span></div>';
                }).join('') + '</div>' : '<div class="rl-empty"><i class="fas fa-trash-can"></i>The trash is empty.</div>');
        }
        return '';
    }

    // ---------------- meeting page ----------------
    function meetingPage() {
        var m = S.meeting;
        if (!m) return '<div class="rl-empty">Loading the meeting…</div>';
        var ed = m.canEdit;
        var dis = ed ? '' : ' disabled';
        var files = (m.items || []).filter(function (i) { return i.kind !== 'note'; });
        var notes = (m.items || []).filter(function (i) { return i.kind === 'note'; });
        var att = (m.attendees || []).map(function (a, i) { return '<span class="rl-chip">' + esc(a.name) + (ed ? ' <button type="button" data-att-remove="' + i + '" aria-label="Remove ' + esc(a.name) + '" data-rd-btn="skip">&times;</button>' : '') + '</span>'; }).join('');
        var acts = (m.actionItems || []).map(function (a) {
            return '<div class="rl-act' + (a.done ? ' done' : '') + '" data-action="' + esc(a.id) + '"><input type="checkbox" class="rl-cb" data-af="done"' + (a.done ? ' checked' : '') + dis + ' aria-label="Done">' +
                '<input type="text" class="rl-input" data-af="text" value="' + esc(a.text) + '"' + dis + ' aria-label="Action item">' +
                '<input type="text" class="rl-input rl-who-in" data-af="who" value="' + esc(a.who || '') + '" placeholder="Who" list="rlPeople"' + dis + ' aria-label="Who">' +
                '<input type="date" class="rl-input rl-due-in" data-af="due" value="' + esc(a.due || '') + '"' + dis + ' aria-label="Due">' +
                (ed ? '<button type="button" class="rl-icon" data-af-remove aria-label="Remove action item" data-rd-btn="skip"><i class="fas fa-xmark"></i></button>' : '<span></span>') + '</div>';
        }).join('');
        var ppl = people();
        var cal = m.calendar;
        var linked = !!(cal && !cal.missing);
        var whenWhere = linked
            ? '<div class="rl-f">When<div class="rl-fixed">' + esc(fmtRange(cal.startsAt || m.startsAt, cal.endsAt)) + '</div></div>' +
              '<div class="rl-f">Where<div class="rl-fixed">' + esc(cal.location || m.location || '—') + '</div></div>'
            : '<label class="rl-f">When<input type="datetime-local" class="rl-input" data-mf="startsAt" value="' + esc(m.startsAt || '') + '"' + dis + '></label>' +
              '<label class="rl-f">Where<input class="rl-input" data-mf="location" value="' + esc(m.location) + '" maxlength="200" placeholder="Break room, Zoom…"' + dis + '></label>';
        var calNote = linked
            ? '<div class="rl-calnote"><i class="far fa-calendar-check"></i><span>From the calendar. To change the time or place, change it on the calendar.</span>' +
              (safeLink(cal.link) ? '<a class="rl-btn primary" href="' + esc(safeLink(cal.link)) + '" target="_blank" rel="noopener noreferrer" data-rd-btn="skip"><i class="fas fa-video"></i> Join meeting</a>' : '') +
              (cal.visible ? btn('open-calendar', 'Open in calendar', 'ghost') : '') + '</div>'
            : (cal && cal.missing ? '<div class="rl-calnote warn"><i class="far fa-calendar-xmark"></i><span>This meeting was taken off the calendar. The notes are still here.</span>' + (ed ? btn('add-calendar', 'Put it back on the calendar', 'ghost') : '') + '</div>' : '');
        return '<div class="rl-crumbs"><a data-go="' + esc(JSON.stringify({ type: 'meetings' })) + '">Meetings</a></div>' +
            '<div class="rl-head"><h3 style="flex:1">' + (ed ? '<input class="rl-input" id="rlMTitle" value="' + esc(m.title) + '" maxlength="200" aria-label="Meeting title" style="font-size:1.15rem!important;font-weight:700!important">' : esc(m.title)) + '</h3>' +
                '<span class="rl-saved" id="rlMSaved"></span>' +
                (!cal && m.calendarReady && ed ? btn('add-calendar', '<i class="far fa-calendar-plus"></i> Add to calendar') : '') +
                (m.canDelete ? '<button type="button" class="rl-icon" data-rl="delete-meeting" title="Delete meeting" aria-label="Delete meeting" data-rd-btn="skip"><i class="fas fa-trash-can"></i></button>' : '') + '</div>' +
            '<div class="rl-meet"><div style="display:grid;gap:1rem;min-width:0">' +
                '<div class="rl-card"><div class="rl-fields">' + whenWhere + '</div>' + calNote +
                '<div class="rl-f">Who attended<div class="rl-att">' + att + (ed ? '<input class="rl-input" id="rlAttendeeInput" list="rlPeople" placeholder="Type a name, then Enter" style="max-width:240px">' : '') + '</div></div>' +
                (S.access.restricted && ed ? '<label class="rl-check"><input type="checkbox" class="rl-cb" data-mf="restricted"' + (m.restricted ? ' checked' : '') + '> Restricted — only people allowed to see restricted meetings</label>' : (m.restricted ? '<span class="rl-chip warn"><i class="fas fa-user-shield"></i>Restricted</span>' : '')) +
                '</div>' +
                ['agenda', 'notes', 'decisions'].map(function (k) {
                    var label = { agenda: ['Agenda', 'fa-list-ol', 'What you plan to talk about'], notes: ['Notes', 'fa-pen', 'What was said'], decisions: ['Decisions', 'fa-gavel', 'What was decided'] }[k];
                    return '<div class="rl-card"><h4><i class="fas ' + label[1] + '"></i>' + label[0] + '</h4><textarea class="rl-input" data-mf="' + k + '" placeholder="' + label[2] + '"' + dis + ' aria-label="' + label[0] + '">' + esc(m[k]) + '</textarea></div>';
                }).join('') +
                '<div class="rl-card"><h4><i class="fas fa-list-check"></i>Action items</h4>' + (acts || '<span class="rl-muted">No action items yet.</span>') +
                    (ed ? '<div class="rl-act"><i class="fas fa-plus" style="color:var(--text-secondary);font-size:.75rem;text-align:center"></i><input type="text" class="rl-input" id="rlActionInput" style="grid-column:2 / -1" placeholder="Type an action item, then Enter" aria-label="Action item to add"></div>' : '') + '</div>' +
            '</div><div style="display:grid;gap:1rem;min-width:0">' +
                '<div class="rl-card"><h4><i class="fas fa-paperclip"></i>Files and recordings' + (ed ? btn('upload', '<i class="fas fa-upload"></i> Upload', '', S.storage.configured ? '' : ' disabled title="File storage isn’t connected yet"') : '') + '</h4>' +
                    (S.access.record && ed && S.storage.configured ? btn('record', '<i class="fas fa-microphone"></i> Record this meeting', 'rec', ' style="justify-content:center"') : '') +
                    (files.length ? itemRows(files, { compact: true }) : '<span class="rl-muted">No files yet. Upload the slides, handouts or a Zoom recording.</span>') +
                    (ed ? '<input type="file" id="rlFiles" multiple hidden>' : '') + '</div>' +
                '<div class="rl-card"><h4><i class="fas fa-note-sticky"></i>Extra notes' + (ed ? btn('new-note', '<i class="fas fa-plus"></i> Note') : '') + '</h4>' + (notes.length ? itemRows(notes, { compact: true }) : '<span class="rl-muted">Handy for longer write-ups.</span>') + '</div>' +
                '<p class="rl-muted" style="margin:0">Added by ' + esc(m.createdByName || 'someone') + ' · ' + esc(fmtWhen(m.createdAt)) + (m.modifiedByName ? ' · last change by ' + esc(m.modifiedByName) : '') + '</p>' +
            '</div></div>' +
            '<datalist id="rlPeople">' + ppl.map(function (p) { return '<option value="' + esc(p.name) + '">'; }).join('') + '</datalist>';
    }
    var mTimer = null, mPending = {};
    function saveMeeting(fields, now) {
        var m = S.meeting; if (!m) return;
        Object.keys(fields).forEach(function (k) { mPending[k] = fields[k]; m[k] = fields[k]; });
        var s = document.getElementById('rlMSaved'); if (s) s.textContent = 'Saving…';
        clearTimeout(mTimer);
        mTimer = setTimeout(flushMeeting, now ? 0 : 700);
    }
    function flushMeeting() {
        clearTimeout(mTimer);
        var m = S.meeting; var body = mPending; mPending = {};
        if (!m || !Object.keys(body).length) return Promise.resolve();
        return api('PUT', 'meetings/' + m.id, body).then(function (fresh) {
            var s = document.getElementById('rlMSaved'); if (s) s.textContent = 'Saved';
            if (fresh && S.meeting && S.meeting.id === fresh.id) { S.meeting.modifiedByName = fresh.modifiedByName; S.meeting.actionItems = fresh.actionItems; }
            var row = S.meetings.filter(function (x) { return x.id === m.id; })[0];
            if (row) { row.title = m.title; row.startsAt = m.startsAt; row.location = m.location; row.restricted = m.restricted; }
        }).catch(function (err) {
            Object.keys(body).forEach(function (k) { if (!(k in mPending)) mPending[k] = body[k]; });
            var s = document.getElementById('rlMSaved'); if (s) s.textContent = 'Not saved: ' + err.message;
        });
    }
    function actionItemsFromDom() {
        return Array.prototype.map.call(document.querySelectorAll('#rlMain [data-action]'), function (row) {
            return { id: row.getAttribute('data-action'), text: row.querySelector('[data-af="text"]').value, who: row.querySelector('[data-af="who"]').value, due: row.querySelector('[data-af="due"]').value || null, done: row.querySelector('[data-af="done"]').checked };
        });
    }

    function wireMain() {
        var h = host(); if (!h) return;
        var main = document.getElementById('rlMain');
        // Drag and drop files into a folder or meeting.
        if (main && canFull() && S.storage.configured && (S.where.type === 'folder' || S.where.type === 'meeting')) {
            var f = S.where.type === 'folder' && S.where.id !== 'root' ? folderById(S.where.id) : null;
            if (S.where.type === 'meeting' || S.where.id === 'root' || (f && f.canAdd)) {
                main.ondragover = function (e) { if (e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) { e.preventDefault(); main.classList.add('rl-drop'); } };
                main.ondragleave = function (e) { if (e.target === main) main.classList.remove('rl-drop'); };
                main.ondrop = function (e) { e.preventDefault(); main.classList.remove('rl-drop'); startUploads(e.dataTransfer.files); };
            }
        }
        var files = document.getElementById('rlFiles');
        if (files) files.onchange = function () { startUploads(this.files); this.value = ''; };
        if (S.where.type === 'meeting' && S.meeting && S.meeting.canEdit) {
            var t = document.getElementById('rlMTitle');
            if (t) t.oninput = function () { if (this.value.trim()) saveMeeting({ title: this.value }); };
            Array.prototype.forEach.call(main.querySelectorAll('[data-mf]'), function (el) {
                var k = el.getAttribute('data-mf');
                var ev = el.type === 'checkbox' || el.type === 'datetime-local' ? 'change' : 'input';
                el.addEventListener(ev, function () { var o = {}; o[k] = el.type === 'checkbox' ? el.checked : (el.value || (k === 'startsAt' ? null : '')); saveMeeting(o, ev === 'change'); });
            });
            var att = document.getElementById('rlAttendeeInput');
            if (att) att.onkeydown = function (e) {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                var v = this.value.trim(); if (!v) return;
                var match = people().filter(function (p) { return p.name.toLowerCase() === v.toLowerCase(); })[0];
                var list = (S.meeting.attendees || []).slice();
                if (!list.some(function (a) { return a.name.toLowerCase() === v.toLowerCase(); })) list.push(match ? { id: match.id, name: match.name } : { name: v });
                saveMeeting({ attendees: list }, true); render();
                var again = document.getElementById('rlAttendeeInput'); if (again) again.focus();
            };
            var addAct = document.getElementById('rlActionInput');
            if (addAct) addAct.onkeydown = function (e) {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                var v = this.value.trim(); if (!v) return;
                var list = actionItemsFromDom(); list.push({ id: 'n' + Date.now().toString(36), text: v, who: '', due: null, done: false });
                S.meeting.actionItems = list;
                saveMeeting({ actionItems: list }, true); render();
                var again = document.getElementById('rlActionInput'); if (again) again.focus();
            };
            Array.prototype.forEach.call(main.querySelectorAll('[data-action] [data-af]'), function (el) {
                el.addEventListener(el.type === 'checkbox' || el.type === 'date' ? 'change' : 'input', function () {
                    if (el.type === 'checkbox') el.closest('.rl-act').classList.toggle('done', el.checked);
                    var list = actionItemsFromDom(); S.meeting.actionItems = list; saveMeeting({ actionItems: list }, el.type === 'checkbox');
                });
            });
        }
    }

    // ---------------- dialogs ----------------
    function dialog(title, bodyHtml, footHtml, size) {
        ensureStyles();
        var old = document.getElementById('rlDialog'); if (old) old.remove();
        var back = document.createElement('div');
        back.className = 'rl-back'; back.id = 'rlDialog';
        back.innerHTML = '<div class="rl-dialog ' + (size || '') + '" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><div class="rl-dhead"><h4>' + esc(title) + '</h4><button type="button" class="rl-icon" data-close aria-label="Close" data-rd-btn="skip"><i class="fas fa-xmark"></i></button></div>' +
            (size === 'wide' ? bodyHtml : '<div class="rl-dbody">' + bodyHtml + '</div>') + (footHtml ? '<div class="rl-dfoot">' + footHtml + '</div>' : '') + '</div>';
        document.body.appendChild(back);
        var onKey = function (e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
        var closers = [];
        function close() { document.removeEventListener('keydown', onKey, true); back.remove(); closers.forEach(function (fn) { try { fn(); } catch (_) {} }); }
        document.addEventListener('keydown', onKey, true);
        back.addEventListener('click', function (e) { if (e.target.closest('[data-close]')) close(); });
        return { el: back, close: close, q: function (s) { return back.querySelector(s); }, onClose: function (fn) { closers.push(fn); } };
    }
    function ask(title, label, value, okLabel) {
        return new Promise(function (resolve) {
            var d = dialog(title, '<label class="rl-f">' + esc(label) + '<input class="rl-input" id="rlAsk" maxlength="200" value="' + esc(value || '') + '"></label><div class="rl-err" id="rlAskErr"></div>', btn('cancel', 'Cancel') + btn('ok', esc(okLabel || 'Save'), 'primary'));
            var done = false;
            var finish = function (v) { if (done) return; done = true; d.close(); resolve(v); };
            d.onClose(function () { if (!done) { done = true; resolve(null); } });
            var input = d.q('#rlAsk'); input.focus(); input.select();
            input.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); d.q('[data-rl="ok"]').click(); } };
            d.q('[data-rl="cancel"]').onclick = function () { finish(null); };
            d.q('[data-rl="ok"]').onclick = function () { var v = input.value.trim(); if (!v) { d.q('#rlAskErr').textContent = 'Please type a name.'; return; } finish(v); };
        });
    }
    function confirmBox(title, text, okLabel) {
        return new Promise(function (resolve) {
            var d = dialog(title, '<p style="margin:0;line-height:1.5;font-size:.92rem">' + text + '</p>', btn('cancel', 'Keep it') + btn('ok', esc(okLabel), 'danger'));
            var done = false;
            var finish = function (v) { if (done) return; done = true; d.close(); resolve(v); };
            d.onClose(function () { if (!done) { done = true; resolve(false); } });
            d.q('[data-rl="cancel"]').onclick = function () { finish(false); };
            d.q('[data-rl="ok"]').onclick = function () { finish(true); };
        });
    }

    // ---------------- folders ----------------
    function newFolder(parentId) {
        ask(parentId ? 'New folder inside “' + (folderById(parentId) || {}).name + '”' : 'New folder', 'Folder name', '', 'Create').then(function (name) {
            if (!name) return;
            api('POST', 'folders', { name: name, parentId: parentId || null }).then(function (f) {
                if (parentId) S.openFolders[parentId] = true;
                return load().then(function () { go({ type: 'folder', id: f.id }); });
            }).catch(function (err) { notify(err.message, 'error'); });
        });
    }
    function folderMenu(f) {
        var mg = S.access.manage;
        var d = dialog('Folder: ' + f.name,
            '<label class="rl-f">Name<input class="rl-input" id="rlFName" maxlength="200" value="' + esc(f.name) + '"></label>' +
            '<label class="rl-f">Inside<select class="rl-input" id="rlFParent"><option value="">The Library (top level)</option>' +
                S.folders.filter(function (x) { return x.id !== f.id && folderPath(x.id).every(function (p) { return p.id !== f.id; }) && x.canAdd; })
                    .map(function (x) { return '<option value="' + x.id + '"' + (x.id === f.parentId ? ' selected' : '') + '>' + esc(folderPath(x.id).map(function (p) { return p.name; }).join(' / ')) + '</option>'; }).join('') + '</select></label>' +
            (mg ? '<label class="rl-check"><input type="checkbox" class="rl-cb" id="rlFLocked"' + (f.locked ? ' checked' : '') + '> <span><b>Locked</b><br><span class="rl-muted">Only people who manage the Library can add or change things inside.</span></span></label>' : '') +
            (mg && S.access.restricted ? '<label class="rl-check"><input type="checkbox" class="rl-cb" id="rlFRestricted"' + (f.restricted ? ' checked' : '') + '> <span><b>Restricted</b><br><span class="rl-muted">Only people allowed to see restricted folders can open it (set in Manage Permissions).</span></span></label>' : '') +
            '<div class="rl-err" id="rlFErr"></div>',
            btn('delete', '<i class="fas fa-trash-can"></i> Delete', 'danger') + '<span style="flex:1"></span>' + btn('cancel', 'Cancel') + btn('save', 'Save', 'primary'));
        d.q('[data-rl="cancel"]').onclick = d.close;
        d.q('[data-rl="save"]').onclick = function () {
            var body = { name: d.q('#rlFName').value.trim(), parentId: d.q('#rlFParent').value ? Number(d.q('#rlFParent').value) : null };
            var l = d.q('#rlFLocked'); if (l && l.checked !== f.locked) body.locked = l.checked;
            var r = d.q('#rlFRestricted'); if (r && r.checked !== f.restricted) body.restricted = r.checked;
            api('PUT', 'folders/' + f.id, body).then(function () { d.close(); return refreshHere(); }).catch(function (err) { d.q('#rlFErr').textContent = err.message; });
        };
        d.q('[data-rl="delete"]').onclick = function () {
            d.close();
            confirmBox('Delete “' + f.name + '”?', 'The folder and everything in it go to the Trash. You can put it back from there.', 'Move to Trash').then(function (ok) {
                if (!ok) return;
                api('DELETE', 'folders/' + f.id).then(function () { notify('Folder moved to the Trash.', 'success'); return load().then(function () { go({ type: 'recent' }); }); }).catch(function (err) { notify(err.message, 'error'); });
            });
        };
    }

    // ---------------- items ----------------
    function placeNow() {
        if (S.where.type === 'meeting' && S.meeting) return { meetingId: S.meeting.id };
        if (S.where.type === 'folder' && S.where.id !== 'root') return { folderId: Number(S.where.id) };
        return {};
    }
    function findItem(id) {
        id = Number(id);
        var pools = [S.items || [], S.recent || [], (S.meeting && S.meeting.items) || [], (S.search && S.search.items) || []];
        for (var i = 0; i < pools.length; i += 1) { var hit = pools[i].filter(function (x) { return x.id === id; })[0]; if (hit) return hit; }
        return null;
    }
    function noteEditor(item, place) {
        var editable = !item || item.canEdit;
        var d = dialog(item ? item.title : 'New note',
            '<input class="rl-input" id="rlNTitle" maxlength="300" placeholder="Title" value="' + esc(item ? item.title : '') + '"' + (editable ? '' : ' disabled') + ' style="font-weight:700!important">' +
            '<textarea class="rl-input" id="rlNBody" placeholder="Write the note…" style="min-height:260px!important"' + (editable ? '' : ' disabled') + '>' + esc(item ? item.body || '' : '') + '</textarea>' +
            (item ? '<span class="rl-muted">Added by ' + esc(item.createdByName) + ' · ' + esc(fmtWhen(item.createdAt)) + '</span>' : '') + '<div class="rl-err" id="rlNErr"></div>',
            editable ? btn('cancel', item ? 'Close' : 'Cancel') + btn('save', item ? 'Save' : 'Add note', 'primary') : btn('cancel', 'Close'));
        d.q('[data-rl="cancel"]').onclick = d.close;
        var save = d.q('[data-rl="save"]');
        if (save) save.onclick = function () {
            var body = { title: d.q('#rlNTitle').value.trim(), body: d.q('#rlNBody').value };
            save.disabled = true;
            (item ? api('PUT', 'items/' + item.id, body) : api('POST', 'items', Object.assign(body, place || placeNow()))).then(function () { d.close(); return refreshHere(); })
                .catch(function (err) { save.disabled = false; d.q('#rlNErr').textContent = err.message; });
        };
        setTimeout(function () { var t = d.q(item ? '#rlNBody' : '#rlNTitle'); if (t && editable) t.focus(); }, 30);
    }
    function itemMenu(item) {
        var opts = '<option value="">The Library (not in a folder)</option>' + S.folders.filter(function (f) { return f.canAdd; })
            .map(function (f) { return '<option value="f' + f.id + '"' + (item.folderId === f.id ? ' selected' : '') + '>' + esc(folderPath(f.id).map(function (p) { return p.name; }).join(' / ')) + '</option>'; }).join('') +
            S.meetings.map(function (m) { return '<option value="m' + m.id + '"' + (item.meetingId === m.id ? ' selected' : '') + '>Meeting: ' + esc(m.title) + '</option>'; }).join('');
        var d = dialog(item.title,
            '<label class="rl-f">Name<input class="rl-input" id="rlIName" maxlength="300" value="' + esc(item.title) + '"></label>' +
            '<label class="rl-f">Where it’s kept<select class="rl-input" id="rlIPlace">' + opts + '</select></label><div class="rl-err" id="rlIErr"></div>',
            btn('delete', '<i class="fas fa-trash-can"></i> Delete', 'danger') + '<span style="flex:1"></span>' + btn('cancel', 'Cancel') + btn('save', 'Save', 'primary'));
        d.q('[data-rl="cancel"]').onclick = d.close;
        d.q('[data-rl="save"]').onclick = function () {
            var p = d.q('#rlIPlace').value;
            var body = { title: d.q('#rlIName').value.trim() };
            var cur = item.folderId ? 'f' + item.folderId : item.meetingId ? 'm' + item.meetingId : '';
            if (p !== cur) { body.folderId = p[0] === 'f' ? Number(p.slice(1)) : null; body.meetingId = p[0] === 'm' ? Number(p.slice(1)) : null; }
            api('PUT', 'items/' + item.id, body).then(function () { d.close(); return refreshHere(); }).catch(function (err) { d.q('#rlIErr').textContent = err.message; });
        };
        d.q('[data-rl="delete"]').onclick = function () {
            api('DELETE', 'items/' + item.id).then(function () { d.close(); notify('Moved to the Trash.', 'success'); return refreshHere(); }).catch(function (err) { d.q('#rlIErr').textContent = err.message; });
        };
    }
    function download(item) {
        api('GET', 'file/' + item.id + '?download=1').then(function (l) {
            var a = document.createElement('a'); a.href = l.url; a.rel = 'noopener'; a.download = l.name || '';
            document.body.appendChild(a); a.click(); a.remove();
        }).catch(function (err) { notify('Couldn’t download it: ' + err.message, 'error'); });
    }
    function openItem(item) {
        if (item.status === 'uploading') { notify('This file didn’t finish uploading. Remove it and upload it again.', 'warning'); return; }
        if (item.kind === 'note') { noteEditor(item); return; }
        var d = dialog(item.title, '<div class="rl-view" id="rlView"><div class="rl-msg">Opening…</div></div>',
            '<span class="rl-muted" style="flex:1">' + esc(kindText(item)) + ' · added by ' + esc(item.createdByName) + ' · ' + esc(fmtWhen(item.createdAt)) + '</span>' + btn('dl', '<i class="fas fa-download"></i> Download') + btn('tab', '<i class="fas fa-up-right-from-square"></i> New tab'), 'wide');
        var view = d.q('#rlView');
        d.q('[data-rl="dl"]').onclick = function () { download(item); };
        api('GET', 'file/' + item.id).then(function (l) {
            d.q('[data-rl="tab"]').onclick = function () { root.open(l.url, '_blank', 'noopener'); };
            var e = ext(item.fileName), t = String(l.contentType || '');
            if (/^image\//.test(t) && l.inline) view.innerHTML = '<img alt="' + esc(item.title) + '" src="' + esc(l.url) + '">';
            else if ((/^video\//.test(t) || /^audio\//.test(t)) && l.inline) view.innerHTML = '<video controls preload="metadata" src="' + esc(l.url) + '"' + (/^audio\//.test(t) ? ' style="width:min(640px,90%);height:60px"' : '') + '></video>';
            else if (t === 'application/pdf' || t === 'text/plain') view.innerHTML = '<iframe title="' + esc(item.title) + '" src="' + esc(l.url) + '"></iframe>';
            else if (/^(docx?|pptx?|xlsx?)$/.test(e)) {
                view.innerHTML = '<div class="rl-msg"><i class="fas ' + iconFor(item)[0] + '" style="font-size:2.4rem;margin-bottom:.8rem;display:block"></i>Word, PowerPoint and Excel files open in Microsoft’s free online viewer.<br><br>' +
                    btn('office', 'Show the preview', 'primary') + ' ' + btn('dl2', 'Download instead') + '</div>';
                view.querySelector('[data-rl="office"]').onclick = function () { view.innerHTML = '<iframe title="' + esc(item.title) + '" src="https://view.officeapps.live.com/op/embed.aspx?src=' + encodeURIComponent(l.url) + '"></iframe>'; };
                view.querySelector('[data-rl="dl2"]').onclick = function () { download(item); };
            } else if (/^(csv|md|json|log|xml)$/.test(e) && (item.size || 0) < 2 * 1024 * 1024) {
                fetch(l.url).then(function (r) { return r.text(); }).then(function (txt) { view.innerHTML = '<pre></pre>'; view.querySelector('pre').textContent = txt; })
                    .catch(function () { view.innerHTML = '<div class="rl-msg">Couldn’t show this file here. Use Download.</div>'; });
            } else view.innerHTML = '<div class="rl-msg"><i class="fas ' + iconFor(item)[0] + '" style="font-size:2.4rem;margin-bottom:.8rem;display:block"></i>This kind of file can’t be shown here.<br><br>' + btn('dl3', '<i class="fas fa-download"></i> Download', 'primary') + '</div>';
            var d3 = view.querySelector('[data-rl="dl3"]'); if (d3) d3.onclick = function () { download(item); };
        }).catch(function (err) { view.innerHTML = '<div class="rl-msg">Couldn’t open it: ' + esc(err.message) + '</div>'; });
    }

    // ---------------- uploads ----------------
    function renderUploads() {
        var box = document.getElementById('rlUploads');
        var live = uploads.filter(function (u) { return !u.hidden; });
        if (!live.length) { if (box) box.remove(); return; }
        ensureStyles();
        if (!box) { box = document.createElement('div'); box.id = 'rlUploads'; box.setAttribute('role', 'status'); document.body.appendChild(box); }
        var busy = live.filter(function (u) { return u.state === 'uploading' || u.state === 'waiting' || u.state === 'saving'; }).length;
        box.innerHTML = '<div class="rl-uh"><i class="fas fa-cloud-arrow-up" style="color:#0F5E75"></i><span style="flex:1">' + (busy ? 'Uploading ' + busy + ' file' + (busy === 1 ? '' : 's') + '…' : 'Uploads finished') + '</span>' +
            (busy ? '' : '<button type="button" class="rl-icon" data-uclose aria-label="Close" data-rd-btn="skip"><i class="fas fa-xmark"></i></button>') + '</div>' +
            live.slice(-6).map(function (u) {
                var pct = Math.round(u.progress * 100);
                var line = u.state === 'done' ? 'Done' : u.state === 'failed' ? esc(u.error) : u.state === 'waiting' ? 'Waiting…' : u.state === 'saving' ? 'Finishing…' : pct + '% · ' + sizeText(u.file.size);
                return '<div class="rl-u ' + u.state + '"><div style="display:flex;gap:.5rem;align-items:center"><b style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(u.name) + '</b>' +
                    (u.state === 'uploading' || u.state === 'waiting' ? '<button type="button" class="rl-icon" data-ucancel="' + u.key + '" aria-label="Cancel" data-rd-btn="skip" style="width:22px;height:22px"><i class="fas fa-xmark"></i></button>' : '') +
                    (u.state === 'failed' && u.retry ? '<button type="button" class="rl-btn" data-uretry="' + u.key + '" data-rd-btn="skip" style="padding:.15rem .5rem">Try again</button>' : '') + '</div>' +
                    '<div class="rl-bar"><i style="width:' + (u.state === 'done' ? 100 : pct) + '%"></i></div><span class="rl-muted">' + line + '</span></div>';
            }).join('');
        clearTimeout(renderUploads.t);
        if (!busy && !live.some(function (u) { return u.state === 'failed'; })) renderUploads.t = setTimeout(function () { uploads.forEach(function (u) { if (u.state === 'done') u.hidden = true; }); renderUploads(); }, 6000);
        var c = box.querySelector('[data-uclose]'); if (c) c.onclick = function () { uploads.forEach(function (u) { if (u.state === 'done' || u.state === 'failed') u.hidden = true; }); renderUploads(); };
        Array.prototype.forEach.call(box.querySelectorAll('[data-ucancel]'), function (b) { b.onclick = function () { var u = uploads.filter(function (x) { return x.key === b.getAttribute('data-ucancel'); })[0]; if (u) cancelUpload(u); }; });
        Array.prototype.forEach.call(box.querySelectorAll('[data-uretry]'), function (b) { b.onclick = function () { var u = uploads.filter(function (x) { return x.key === b.getAttribute('data-uretry'); })[0]; if (u) { u.hidden = true; u.retry(); } }; });
    }
    function startUploads(fileList, extra) {
        if (!fileList || !fileList.length) return;
        if (!S.storage.configured) { notify('File storage isn’t connected yet.', 'warning'); return; }
        var max = S.storage.maxFileBytes || 2 * 1024 * 1024 * 1024;
        Array.prototype.forEach.call(fileList, function (file) {
            if (file.size > max) { notify('“' + file.name + '” is too big. Files can be up to ' + sizeText(max) + '.', 'warning'); return; }
            if (!file.size) { notify('“' + file.name + '” is empty.', 'warning'); return; }
            uploadOne(file, Object.assign({}, placeNow(), extra || {}));
        });
    }
    var queue = [];
    var active = 0;
    function uploadOne(file, opts) {
        var u = { key: 'u' + Math.random().toString(36).slice(2), file: file, name: opts.title || file.name, progress: 0, state: 'waiting', opts: opts, xhrs: [] };
        u.retry = function () { uploadOne(file, opts); };
        uploads.push(u);
        queue.push(u);
        renderUploads();
        pump();
        return u;
    }
    function pump() {
        while (active < 2 && queue.length) {
            var u = queue.shift();
            if (u.state !== 'waiting') continue;
            active += 1;
            runUpload(u).then(function () {}, function () {}).then(function () { active -= 1; pump(); });
        }
    }
    function runUpload(u) {
        u.state = 'uploading'; renderUploads();
        var body = Object.assign({ fileName: u.file.name, contentType: u.file.type || '', size: u.file.size, kind: u.opts.kind || 'file', title: u.opts.title, durationSec: u.opts.durationSec }, u.opts.folderId ? { folderId: u.opts.folderId } : {}, u.opts.meetingId ? { meetingId: u.opts.meetingId } : {});
        return api('POST', 'upload', body).then(function (start) {
            u.itemId = start.item.id;
            if (u.state === 'cancelled') throw new Error('cancelled');
            return putBlob(u, start.upload);
        }).then(function () {
            u.state = 'saving'; renderUploads();
            return api('POST', 'upload/' + u.itemId);
        }).then(function () {
            u.state = 'done'; u.progress = 1; renderUploads();
            if (u.opts.onDone) u.opts.onDone();
            refreshSoon();
        }).catch(function (err) {
            if (u.state === 'cancelled') return;
            u.state = 'failed';
            u.error = err && err.message === 'cancelled' ? 'Cancelled' : 'Didn’t upload: ' + (err && err.message || 'please try again');
            renderUploads();
            if (u.itemId) api('DELETE', 'upload/' + u.itemId).catch(function () {});
            if (u.opts.onFail) u.opts.onFail(err);
        });
    }
    function cancelUpload(u) {
        u.state = 'cancelled';
        u.xhrs.forEach(function (x) { try { x.abort(); } catch (_) {} });
        u.hidden = true;
        if (u.itemId) api('DELETE', 'upload/' + u.itemId).then(refreshSoon, function () {});
        renderUploads();
    }
    var refreshTimer = null;
    function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(function () { if (visible()) refreshHere(); else load(); }, 400); }
    function xhrPut(u, url, data, headers, onProgress) {
        return new Promise(function (resolve, reject) {
            var x = new XMLHttpRequest();
            u.xhrs.push(x);
            x.open('PUT', url);
            Object.keys(headers || {}).forEach(function (k) { x.setRequestHeader(k, headers[k]); });
            if (onProgress && x.upload) x.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded); };
            x.onload = function () { if (x.status >= 200 && x.status < 300) resolve(); else reject(new Error(x.status === 403 ? 'Storage refused the upload (check the storage CORS settings).' : 'Storage answered ' + x.status + '.')); };
            x.onerror = function () { reject(new Error('The upload was interrupted. Check the internet connection or the storage CORS settings.')); };
            x.onabort = function () { reject(new Error('cancelled')); };
            x.send(data);
        });
    }
    // Files up to 16 MB go in one piece; bigger ones in 8 MB blocks, 3 at a time, each retried.
    function putBlob(u, up) {
        var file = u.file, type = up.contentType || file.type || 'application/octet-stream';
        if (file.size <= 16 * 1024 * 1024) {
            return xhrPut(u, up.url, file, { 'x-ms-blob-type': 'BlockBlob', 'Content-Type': type }, function (n) { u.progress = n / file.size; renderUploads(); });
        }
        var size = up.blockSize || 8 * 1024 * 1024;
        var count = Math.ceil(file.size / size);
        var ids = [];
        for (var i = 0; i < count; i += 1) ids.push(btoa('block-' + String(i).padStart(6, '0')));
        var sent = new Array(count).fill(0);
        var next = 0;
        var report = function () { u.progress = sent.reduce(function (a, b) { return a + b; }, 0) / file.size; renderUploads(); };
        var worker = function () {
            if (u.state === 'cancelled') return Promise.reject(new Error('cancelled'));
            if (next >= count) return Promise.resolve();
            var idx = next++;
            var chunk = file.slice(idx * size, Math.min(file.size, (idx + 1) * size));
            var attempt = function (n) {
                return xhrPut(u, up.url + '&comp=block&blockid=' + encodeURIComponent(ids[idx]), chunk, {}, function (b) { sent[idx] = b; report(); })
                    .catch(function (err) { if (err.message === 'cancelled' || n >= 3) throw err; return new Promise(function (r) { setTimeout(r, 1000 * n); }).then(function () { return attempt(n + 1); }); });
            };
            return attempt(1).then(function () { sent[idx] = chunk.size; report(); return worker(); });
        };
        return Promise.all([worker(), worker(), worker()]).then(function () {
            var xml = '<?xml version="1.0" encoding="utf-8"?><BlockList>' + ids.map(function (id) { return '<Latest>' + id + '</Latest>'; }).join('') + '</BlockList>';
            return xhrPut(u, up.url + '&comp=blocklist', xml, { 'x-ms-blob-content-type': type, 'Content-Type': 'application/xml' });
        });
    }

    // ---------------- recording a meeting ----------------
    function pickMime() {
        var c = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
        if (typeof MediaRecorder === 'undefined') return null;
        for (var i = 0; i < c.length; i += 1) { try { if (MediaRecorder.isTypeSupported(c[i])) return c[i]; } catch (_) {} }
        return '';
    }
    function startRecording(meeting) {
        if (recorder) { notify('A recording is already running.', 'warning'); return; }
        var mime = pickMime();
        if (mime === null || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { notify('This browser can’t record audio. Try Chrome, Edge or Safari.', 'error'); return; }
        ensureStyles();
        var box = document.createElement('div');
        box.id = 'rlRecorder';
        box.innerHTML = '<div class="rl-dialog" role="region" aria-label="Recording"><div class="rl-dhead"><h4><i class="fas fa-microphone" style="color:#B42318"></i> Recording “' + esc(meeting.title) + '”</h4></div>' +
            '<div class="rl-rec" id="rlRecBody"><div class="rl-time"><span class="rl-dotrec"></span><span id="rlRecTime">0:00</span></div><div class="rl-meter" aria-hidden="true"><i id="rlRecLevel"></i></div>' +
            '<p class="rl-muted" style="text-align:center;margin:0" id="rlRecMsg">Asking to use the microphone…</p></div>' +
            '<div class="rl-dfoot">' + btn('rec-cancel', 'Discard', 'danger') + '<span style="flex:1"></span>' + btn('rec-pause', '<i class="fas fa-pause"></i> Pause') + btn('rec-stop', '<i class="fas fa-stop"></i> Stop and save', 'primary') + '</div></div>';
        document.body.appendChild(box);
        var R = { meeting: meeting, chunks: [], started: 0, elapsed: 0, paused: false, box: box, mime: mime };
        recorder = R;
        var leave = function (e) { e.preventDefault(); e.returnValue = 'A recording is in progress.'; return e.returnValue; };
        window.addEventListener('beforeunload', leave);
        var tick = setInterval(function () {
            var sec = R.elapsed + (R.paused || !R.started ? 0 : (Date.now() - R.started) / 1000);
            var t = box.querySelector('#rlRecTime'); if (t) t.textContent = durText(sec);
        }, 250);
        var stopAll = function () {
            clearInterval(tick);
            window.removeEventListener('beforeunload', leave);
            try { if (R.stream) R.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (_) {}
            try { if (R.audio) R.audio.close(); } catch (_) {}
            if (R.raf) cancelAnimationFrame(R.raf);
            box.remove();
            recorder = null;
        };
        navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then(function (stream) {
            R.stream = stream;
            var mr = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 48000 } : undefined);
            R.mr = mr;
            mr.ondataavailable = function (e) { if (e.data && e.data.size) R.chunks.push(e.data); };
            mr.start(1000);
            R.started = Date.now();
            box.querySelector('#rlRecMsg').textContent = 'Recording. Keep typing notes on the page; don’t close this tab until it’s saved.';
            try {
                var Ctx = window.AudioContext || window.webkitAudioContext;
                R.audio = new Ctx();
                var an = R.audio.createAnalyser(); an.fftSize = 512;
                R.audio.createMediaStreamSource(stream).connect(an);
                var data = new Uint8Array(an.fftSize);
                var draw = function () {
                    an.getByteTimeDomainData(data);
                    var peak = 0; for (var i = 0; i < data.length; i += 1) peak = Math.max(peak, Math.abs(data[i] - 128));
                    var lvl = box.querySelector('#rlRecLevel'); if (lvl) lvl.style.width = Math.min(100, Math.round(peak / 128 * 160)) + '%';
                    R.raf = requestAnimationFrame(draw);
                };
                draw();
            } catch (_) {}
        }).catch(function () {
            box.querySelector('#rlRecMsg').innerHTML = '<b style="color:#B42318">The microphone isn’t available.</b> Allow microphone access for this site in the browser, then try again.';
            box.querySelector('[data-rl="rec-pause"]').disabled = true;
            box.querySelector('[data-rl="rec-stop"]').disabled = true;
        });
        box.querySelector('[data-rl="rec-pause"]').onclick = function () {
            if (!R.mr) return;
            if (!R.paused) { R.mr.pause(); R.elapsed += (Date.now() - R.started) / 1000; R.paused = true; this.innerHTML = '<i class="fas fa-play"></i> Resume'; box.querySelector('#rlRecBody').classList.add('paused'); }
            else { R.mr.resume(); R.started = Date.now(); R.paused = false; this.innerHTML = '<i class="fas fa-pause"></i> Pause'; box.querySelector('#rlRecBody').classList.remove('paused'); }
        };
        box.querySelector('[data-rl="rec-cancel"]').onclick = function () {
            confirmBox('Discard this recording?', 'The recording will be thrown away and can’t be recovered.', 'Discard').then(function (ok) {
                if (!ok) return;
                try { if (R.mr && R.mr.state !== 'inactive') R.mr.stop(); } catch (_) {}
                stopAll();
            });
        };
        box.querySelector('[data-rl="rec-stop"]').onclick = function () {
            if (!R.mr) return;
            var seconds = R.elapsed + (R.paused ? 0 : (Date.now() - R.started) / 1000);
            R.mr.onstop = function () {
                var type = (R.mr.mimeType || mime || 'audio/webm').split(';')[0];
                var extn = type === 'audio/mp4' ? 'm4a' : type === 'audio/ogg' ? 'ogg' : 'webm';
                var stamp = new Date(); var name = 'Recording ' + stamp.getFullYear() + '-' + String(stamp.getMonth() + 1).padStart(2, '0') + '-' + String(stamp.getDate()).padStart(2, '0') + ' ' + String(stamp.getHours()).padStart(2, '0') + '-' + String(stamp.getMinutes()).padStart(2, '0') + '.' + extn;
                var file = new File(R.chunks, name, { type: R.mr.mimeType || type });
                stopAll();
                // Keep a copy until it is safely uploaded.
                var keep = file;
                var leaveUp = function (e) { e.preventDefault(); e.returnValue = 'The recording is still uploading.'; return e.returnValue; };
                window.addEventListener('beforeunload', leaveUp);
                uploadOne(keep, { kind: 'recording', meetingId: R.meeting.id, title: 'Recording — ' + R.meeting.title, durationSec: Math.round(seconds),
                    onDone: function () { window.removeEventListener('beforeunload', leaveUp); notify('Recording saved to “' + R.meeting.title + '”.', 'success'); },
                    onFail: function () {
                        window.removeEventListener('beforeunload', leaveUp);
                        // Don't lose it: offer the file to save on this computer.
                        var a = document.createElement('a'); a.href = URL.createObjectURL(keep); a.download = name; a.textContent = name;
                        var d = dialog('The recording didn’t upload', '<p style="margin:0;line-height:1.5">So it isn’t lost, save it on this computer now, and upload it to the meeting later.</p>', btn('save-local', '<i class="fas fa-download"></i> Save the recording', 'primary'));
                        d.q('[data-rl="save-local"]').onclick = function () { document.body.appendChild(a); a.click(); a.remove(); d.close(); };
                    } });
            };
            try { R.mr.stop(); } catch (_) { stopAll(); }
        };
    }
    function recordNew() {
        var title = 'Meeting ' + new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        api('POST', 'meetings', { title: title, startsAt: localNow() }).then(function (m) {
            S.meetings.unshift({ id: m.id, title: m.title, startsAt: m.startsAt, location: '', restricted: false, items: 0, recordings: 0 });
            go({ type: 'meeting', id: m.id });
            startRecording(m);
        }).catch(function (err) { notify(err.message, 'error'); });
    }

    // ---------------- the calendar ----------------
    // Open (or start) the notes for a calendar event, from the coming-up list or the calendar itself.
    function openNotesForEvent(eventId) {
        return api('POST', 'calendar/' + encodeURIComponent(eventId)).then(function (r) {
            if (!visible() && typeof root.switchContentView === 'function') root.switchContentView('library', null, { force: true });
            go({ type: 'meeting', id: r.id });
            if (r.created) notify('Notes started for this meeting. They’re saved in the Library.', 'success');
            return r;
        }).catch(function (err) {
            notify(err.message, err.status === 403 || err.status === 503 ? 'warning' : 'error');
        });
    }
    function refreshCalendar() {
        try {
            var p = typeof root.syncEventDatabaseFromApi === 'function' ? root.syncEventDatabaseFromApi({ silent: true }) : null;
            return Promise.resolve(p).catch(function () {}).then(function () {
                try { if (typeof root.refreshDashboardScheduleSurfaces === 'function') root.refreshDashboardScheduleSurfaces(); } catch (_) {}
            });
        } catch (_) { return Promise.resolve(); }
    }
    function safeCall(fn) { try { return fn(); } catch (_) { return null; } }
    // Put a Library meeting on the office calendar (the same kind of event the dashboard makes), then link them.
    function addToCalendar(m) {
        flushMeeting();
        var start = m.startsAt && !/T00:00$/.test(m.startsAt) ? m.startsAt : (function () { var d = new Date(); d.setMinutes(d.getMinutes() < 30 ? 30 : 60, 0, 0); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); })();
        var names = (m.attendees || []).map(function (a) { return a.name; });
        var places = root.rdEventPlaces && typeof root.rdEventPlaces.optionsHtml === 'function' ? root.rdEventPlaces : null;
        var placeNow = places ? (safeCall(function () { return places.valueFor({ location: m.location || '' }); }) || { value: '', text: '' }) : null;
        var d = dialog('Add “' + m.title + '” to the calendar',
            '<div class="rl-fields"><label class="rl-f">When<input type="datetime-local" class="rl-input" id="rlCalStart" value="' + esc(start) + '"></label>' +
            '<label class="rl-f">How long<select class="rl-input" id="rlCalLen">' + [[15, '15 minutes'], [30, '30 minutes'], [45, '45 minutes'], [60, '1 hour'], [90, '1½ hours'], [120, '2 hours'], [180, '3 hours']]
                .map(function (o) { return '<option value="' + o[0] + '"' + (o[0] === 60 ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select></label></div>' +
            (places
                ? '<label class="rl-f">Where<select class="rl-input" id="rlCalPlace">' + places.optionsHtml(placeNow.value) + '</select></label>' +
                  '<input class="rl-input" id="rlCalLoc" maxlength="200" value="' + esc(placeNow.text) + '" placeholder="Address or place name" aria-label="Address or place"' + (placeNow.value === '__other' ? '' : ' style="display:none"') + '>' +
                  '<input class="rl-input" id="rlCalLink" type="url" inputmode="url" maxlength="500" placeholder="Meeting link (Zoom, Teams, Google Meet)" aria-label="Meeting link"' + (placeNow.value === '__online' || placeNow.value === '__other' || /^vendor:/.test(placeNow.value) ? '' : ' style="display:none"') + '>'
                : '<label class="rl-f">Where<input class="rl-input" id="rlCalLoc" maxlength="200" value="' + esc(m.location || '') + '" placeholder="Break room, Zoom…"></label>') +
            '<p class="rl-muted" style="margin:0;line-height:1.45">' + (names.length ? 'It goes on the office calendar for: ' + esc(names.join(', ')) + '.' : 'It goes on the office calendar. Tip: add people under “Who attended” first so it shows on their calendars too.') +
            ' After this, the meeting’s time and place come from the calendar.</p><div class="rl-err" id="rlCalErr"></div>',
            btn('cancel', 'Cancel') + btn('save', '<i class="far fa-calendar-plus"></i> Add to calendar', 'primary'));
        d.q('[data-rl="cancel"]').onclick = d.close;
        var placeSel = d.q('#rlCalPlace');
        if (placeSel) placeSel.onchange = function () {
            var v = placeSel.value;
            d.q('#rlCalLoc').style.display = v === '__other' ? '' : 'none';
            d.q('#rlCalLink').style.display = v === '__online' || v === '__other' || /^vendor:/.test(v) ? '' : 'none';
            if (v === '__online') d.q('#rlCalLink').focus(); else if (v === '__other') d.q('#rlCalLoc').focus();
        };
        var save = d.q('[data-rl="save"]');
        save.onclick = function () {
            var err = d.q('#rlCalErr');
            var when = d.q('#rlCalStart').value;
            var loc = d.q('#rlCalLoc').value.trim();
            var link = '';
            var roomId = null;
            if (placeSel) {
                var choice = places.fromValue(placeSel.value) || { kind: 'none', location: '' };
                link = ['online', 'other', 'vendor'].indexOf(choice.kind) >= 0 ? places.normalizeLink(d.q('#rlCalLink').value) : '';
                if (link === null) { err.textContent = 'That meeting link doesn’t look right. Paste the whole link, starting with https://'; return; }
                if (choice.kind === 'online' && !link) { err.textContent = 'Paste the meeting link for an online meeting.'; return; }
                if (choice.kind === 'other' && !loc) { err.textContent = 'Type the address or place.'; return; }
                if (choice.kind !== 'other') loc = choice.location || '';
                roomId = choice.roomId || null;
            }
            var begin = new Date(when);
            if (!when || isNaN(begin.getTime())) { err.textContent = 'Choose when the meeting is.'; return; }
            if (typeof root.createEventViaApi !== 'function') { err.textContent = 'The calendar isn’t available on this page.'; return; }
            var end = new Date(begin.getTime() + Number(d.q('#rlCalLen').value || 60) * 60000);
            var creator = safeCall(function () { return root.getDashboardCurrentCreator(); }) || {};
            var clinic = safeCall(function () { return root.getSelectedClinicMetadata(); }) || {};
            var cfg = safeCall(function () { return root.getCalendarEventTypeConfig('meeting'); }) || {};
            var attendees = (m.attendees || []).map(function (a) { return { userId: a.id ? String(a.id) : null, displayName: a.name, email: null, status: 'invited' }; });
            var record = {
                id: 'library-meeting-' + m.id + '-' + Date.now(), title: m.title, description: String(m.agenda || '').slice(0, 2000),
                start: begin.toISOString(), end: end.toISOString(), location: loc, roomId: roomId, meetingLink: link || '',
                createdBy: creator.id || null, createdByName: creator.name || '', organizerUserId: null, organizerName: creator.name || '', organizerUsername: creator.username || '',
                attendees: attendees, attendeesText: names.join(', '), requiresAttendance: attendees.length > 0,
                clinicId: clinic.selectedClinicId || null, clinicName: clinic.selectedClinicName || '',
                type: 'meeting', eventType: 'meeting', dateMode: cfg.dateMode || 'single_timed', scopeType: 'team', availabilityImpact: cfg.availabilityImpact || 'busy',
                status: 'scheduled', priority: 'medium', eventCategory: cfg.category || 'general', dashboardScope: 'office',
                calendarLayoutId: null, calendarColumnId: null, allDay: false, color: cfg.color || '#6366f1', backgroundColor: cfg.color || '#6366f1'
            };
            save.disabled = true; err.textContent = '';
            Promise.resolve().then(function () { return root.createEventViaApi(record); }).then(function (eid) {
                if (eid == null || !/^\d+$/.test(String(eid))) throw new Error('The calendar didn’t save the meeting. Please try again.');
                var body = { eventId: Number(eid) };
                if (when !== m.startsAt) body.startsAt = when;
                if (loc !== (m.location || '')) body.location = loc;
                return api('PUT', 'meetings/' + m.id, body);
            }).then(function () {
                d.close();
                notify('“' + m.title + '” is on the calendar.', 'success');
                refreshCalendar();
                return load().then(function () { if (S.where.type === 'meeting' && S.where.id === m.id) go({ type: 'meeting', id: m.id }); });
            }).catch(function (e) {
                save.disabled = false;
                err.textContent = e.status === 409 ? 'That calendar event already has its own notes in the Library.' : (e.message || 'Couldn’t add it to the calendar.');
            });
        };
    }
    // Show the meeting on the dashboard calendar, with its details open.
    function openInCalendar(cal) {
        if (!cal || !cal.startsAt) return;
        var d = new Date(cal.startsAt);
        var day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
        if (typeof root.switchContentView === 'function') root.switchContentView('dashboard', null, { force: true });
        refreshCalendar().then(function () {
            /* global dashboardCalendarDate:writable */
            try { dashboardCalendarDate = day; } catch (_) {}
            var entry = safeCall(function () {
                return root.getDashboardCalendarEntries(day).filter(function (e) { return String(e.id) === String(cal.eventId); })[0];
            });
            safeCall(function () {
                if (entry && typeof root.setDashboardCalendarScope === 'function') root.setDashboardCalendarScope(entry.isOffice ? 'office' : 'mine');
                else if (typeof root.refreshDashboardScheduleSurfaces === 'function') root.refreshDashboardScheduleSurfaces();
            });
            if (entry && typeof root.openDashboardItemDetails === 'function') safeCall(function () { root.openDashboardItemDetails(entry); });
            else notify('The calendar is showing ' + day.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }) + '.', 'info');
        });
    }

    // ---------------- events ----------------
    var searchTimer = null;
    document.addEventListener('input', function (e) {
        if (!e.target || e.target.id !== 'rlSearch') return;
        S.query = e.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () {
            var q = S.query.trim();
            if (q.length < 2) { if (S.where.type === 'search') go({ type: 'recent' }); return; }
            S.where = { type: 'search' }; S.search = null; render();
            api('GET', 'search?q=' + encodeURIComponent(q)).then(function (r) { if (S.where.type === 'search' && S.query.trim() === q) { S.search = r; render(); } }).catch(function (err) { notify(err.message, 'error'); });
        }, 300);
    });
    document.addEventListener('keydown', function (e) {
        if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.closest && e.target.closest('#rdLibraryPage') && e.target.matches('[role="button"]')) { e.preventDefault(); e.target.click(); }
    });
    document.addEventListener('click', function (e) {
        var t = e.target;
        if (!t || !t.closest || !t.closest('#rdLibraryPage')) return;
        var tw = t.closest('[data-tw]');
        if (tw) { var fid = tw.getAttribute('data-tw'); S.openFolders[fid] = !S.openFolders[fid]; render(); return; }
        var goEl = t.closest('[data-go]');
        if (goEl && !t.closest('[data-act]')) {
            var where = JSON.parse(goEl.getAttribute('data-go'));
            if (where.type === 'folder' && where.id !== 'root') folderPath(where.id).forEach(function (p) { if (p.id !== where.id) S.openFolders[p.id] = true; });
            if (S.where.type === 'meeting') flushMeeting();
            go(where); return;
        }
        var mEl = t.closest('[data-meeting]');
        if (mEl) { go({ type: 'meeting', id: Number(mEl.getAttribute('data-meeting')) }); return; }
        var attRm = t.closest('[data-att-remove]');
        if (attRm && S.meeting) { var list = (S.meeting.attendees || []).slice(); list.splice(Number(attRm.getAttribute('data-att-remove')), 1); saveMeeting({ attendees: list }, true); render(); return; }
        if (t.closest('[data-af-remove]') && S.meeting) { t.closest('.rl-act').remove(); var acts = actionItemsFromDom(); S.meeting.actionItems = acts; saveMeeting({ actionItems: acts }, true); return; }
        var act = t.closest('[data-act]');
        var row = t.closest('[data-item]');
        var item = row ? findItem(row.getAttribute('data-item')) : null;
        if (act && item) {
            var a = act.getAttribute('data-act');
            if (a === 'download') download(item);
            if (a === 'menu') itemMenu(item);
            if (a === 'cancel-upload') api('DELETE', 'upload/' + item.id).then(refreshHere).catch(function (err) { notify(err.message, 'error'); });
            return;
        }
        var b = t.closest('[data-rl]');
        if (b) {
            var k = b.getAttribute('data-rl');
            if (k === 'retry') { load(); return; }
            if (k === 'new-folder') { newFolder(null); return; }
            if (k === 'new-folder-here') { newFolder(Number(S.where.id)); return; }
            if (k === 'folder-menu') { var f = folderById(S.where.id); if (f) folderMenu(f); return; }
            if (k === 'new-note') { noteEditor(null); return; }
            if (k === 'upload') { var inp = document.getElementById('rlFiles'); if (inp) inp.click(); return; }
            if (k === 'new-meeting') {
                api('POST', 'meetings', { title: 'New meeting', startsAt: localNow() }).then(function (m) {
                    S.meetings.unshift({ id: m.id, title: m.title, startsAt: m.startsAt, location: '', restricted: false, items: 0, recordings: 0 });
                    go({ type: 'meeting', id: m.id });
                    setTimeout(function () { var ti = document.getElementById('rlMTitle'); if (ti) { ti.focus(); ti.select(); } }, 400);
                }).catch(function (err) { notify(err.message, 'error'); });
                return;
            }
            if (k === 'record-new') { recordNew(); return; }
            if (k === 'start-notes') { b.disabled = true; openNotesForEvent(b.getAttribute('data-event')).then(function () { b.disabled = false; }); return; }
            if (k === 'add-calendar' && S.meeting) { addToCalendar(S.meeting); return; }
            if (k === 'open-calendar' && S.meeting) { flushMeeting(); openInCalendar(S.meeting.calendar); return; }
            if (k === 'record' && S.meeting) { flushMeeting(); startRecording(S.meeting); return; }
            if (k === 'delete-meeting' && S.meeting) {
                var mm = S.meeting;
                confirmBox('Delete “' + mm.title + '”?', 'The meeting, its notes and its files go to the Trash. You can put it back from there.', 'Move to Trash').then(function (ok) {
                    if (!ok) return;
                    api('DELETE', 'meetings/' + mm.id).then(function () { notify('Meeting moved to the Trash.', 'success'); return load().then(function () { go({ type: 'meetings' }); }); }).catch(function (err) { notify(err.message, 'error'); });
                });
                return;
            }
            if (k === 'empty-trash') {
                confirmBox('Empty the trash?', 'Everything in the Trash, including files and recordings, will be deleted for good. This can’t be undone.', 'Empty it').then(function (ok) {
                    if (!ok) return;
                    api('DELETE', 'trash?all=1').then(function () { notify('Trash emptied.', 'success'); go({ type: 'trash' }); }).catch(function (err) { notify(err.message, 'error'); });
                });
                return;
            }
            var tr = b.closest('[data-trash]');
            if (tr && (k === 'restore' || k === 'purge')) {
                var parts = tr.getAttribute('data-trash').split(':');
                if (k === 'restore') {
                    api('PUT', 'trash', { type: parts[0], id: Number(parts[1]) }).then(function (r) { notify(r.movedToTop ? 'Put back. Its folder or meeting is gone, so it’s now under “Not in a folder”.' : 'Put back.', 'success'); return load().then(function () { go({ type: 'trash' }); }); })
                        .catch(function (err) { notify(err.message, 'error'); });
                } else {
                    confirmBox('Delete for good?', 'This can’t be undone' + (parts[0] === 'folder' ? ', and it deletes everything inside the folder too' : '') + '.', 'Delete for good').then(function (ok) {
                        if (!ok) return;
                        api('DELETE', 'trash?type=' + parts[0] + '&id=' + parts[1]).then(function () { go({ type: 'trash' }); }).catch(function (err) { notify(err.message, 'error'); });
                    });
                }
                return;
            }
        }
        if (item && row && !t.closest('button')) openItem(item);
    });

    function init() {
        ensureStyles();
        var view = document.getElementById('view-library');
        if (view && typeof MutationObserver === 'function') {
            new MutationObserver(function () { if (visible()) { if (!S.loaded) render(); load(); } else if (S.where.type === 'meeting') flushMeeting(); })
                .observe(view, { attributes: true, attributeFilter: ['class', 'style'] });
        }
        window.addEventListener('beforeunload', function () { if (Object.keys(mPending).length) flushMeeting(); });
    }
    if (document.readyState !== 'loading') init();
    else document.addEventListener('DOMContentLoaded', init);

    root.rdLibrary = {
        open: function () { if (typeof root.switchContentView === 'function') root.switchContentView('library', null, { force: true }); },
        refresh: load,
        // From the calendar's Meeting notes button.
        openForEvent: openNotesForEvent,
        canOpen: function () {
            try { if (typeof root.hasPermission === 'function') return !!root.hasPermission('library', 'view', 'readonly'); } catch (_) {}
            return true;
        },
        _state: function () { return S; }
    };
})();
