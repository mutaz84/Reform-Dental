/*
 * ReformDental patient forms builder: design forms, send them to patients, see the answers.
 * Mounted by the app into the Patient Forms page: RDFormsBuilder.mount(hostElement, options)
 *   options.can     { view, edit, send, answers, del }   what this person may do
 *   options.office  () => { name, line }                    used by the starter templates
 *   options.notify  (message, type)
 *   options.legacy  () => Promise<[old Stationary templates]>  copied in once when there are no forms yet
 *   options.officeKey  string, keeps the one-time copy per office
 * Needs forms-render.js, forms-templates.js and forms-qr.js.
 */
(function (root) {
    'use strict';
    var F = root.RDForms, T = root.RDFormTemplates, Q = root.RDQr;
    var GRID = 4, SNAP = 6, HISTORY_MAX = 80;
    var SWATCHES = ['#1C1D1F', '#4b5563', '#9ca3af', '#ffffff', '#0F5E75', '#2563eb', '#16a34a', '#d97706', '#dc2626', '#7c3aed', '#E7F1F4', '#F4F3EF'];
    var PALETTE = [
        ['Text', [['heading', 'fa-heading'], ['text', 'fa-align-left']]],
        ['Answers', [['shortText', 'fa-i-cursor'], ['longText', 'fa-paragraph'], ['date', 'fa-calendar-day'], ['number', 'fa-hashtag'], ['phone', 'fa-phone'], ['email', 'fa-at']]],
        ['Choices', [['checkbox', 'fa-square-check'], ['checkboxes', 'fa-list-check'], ['radio', 'fa-circle-dot'], ['dropdown', 'fa-caret-square-down'], ['yesno', 'fa-toggle-on']]],
        ['Sign & attach', [['signature', 'fa-signature'], ['initials', 'fa-pen-nib'], ['file', 'fa-paperclip']]],
        ['Layout', [['line', 'fa-minus'], ['box', 'fa-square'], ['image', 'fa-image']]]
    ];

    var S = null;   // builder state (one builder per page)

    function esc(s) { return F.esc(s); }
    function $(sel, el) { return (el || S.host).querySelector(sel); }
    function $$(sel, el) { return Array.prototype.slice.call((el || S.host).querySelectorAll(sel)); }
    function notify(msg, type) {
        try { if (S && S.opts.notify) S.opts.notify(msg, type || 'info'); else if (typeof root.showNotification === 'function') root.showNotification(msg, type || 'info'); } catch (_) {}
    }
    function clone(o) { return JSON.parse(JSON.stringify(o)); }
    function hex6(c) {
        c = String(c || '').trim();
        if (/^#[0-9a-f]{3}$/i.test(c)) return '#' + c[1] + c[1] + c[2] + c[2] + c[3] + c[3];
        return /^#[0-9a-f]{6}$/i.test(c) ? c : '#ffffff';
    }
    function fmtDate(d) {
        if (!d) return '';
        var x = new Date(d);
        if (isNaN(x)) return '';
        return x.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' + x.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    }

    // ---------------- server ----------------
    function api(method, path, body) {
        return fetch('/api/' + path, {
            method: method,
            cache: 'no-store',
            headers: body ? { 'Content-Type': 'application/json' } : undefined,
            body: body ? JSON.stringify(body) : undefined
        }).then(function (res) {
            return res.json().catch(function () { return null; }).then(function (data) {
                if (!res.ok) {
                    var err = new Error((data && (data.error || data.detail)) || ('The server answered ' + res.status + '.'));
                    err.status = res.status; err.code = data && data.code;
                    throw err;
                }
                return data;
            });
        });
    }

    // ---------------- mounting ----------------
    function mount(host, opts) {
        if (S && S.host === host && host.querySelector('.rfb')) { refreshPermissions(opts); if (S.loaded) loadRequests(true); return S; }
        F.ensureStyles();
        S = {
            host: host, opts: opts || {}, can: Object.assign({ view: true, edit: true, send: true, answers: true, del: true }, (opts && opts.can) || {}),
            forms: [], formKey: '', design: null, sel: [], page: 0, zoom: 1, history: [], future: [],
            clipboard: null, saveTimer: null, saving: false, saveFailed: false, pendingSave: false, editing: '', propSession: '',
            tab: 'design', requests: [], loaded: false, filter: 'all', search: ''
        };
        host.innerHTML = shellHtml();
        bindShell();
        loadForms();
        return S;
    }
    function refreshPermissions(opts) {
        if (opts && opts.can) S.can = Object.assign(S.can, opts.can);
        applyPermissions();
    }

    function shellHtml() {
        var tiles = PALETTE.map(function (g) {
            return '<h4>' + g[0] + '</h4><div class="rfb-tiles">' + g[1].map(function (t) {
                return '<div class="rfb-tile" data-add="' + t[0] + '" title="Click or drag onto the page"><i class="fas ' + t[1] + '"></i>' + esc(F.TYPE_LABELS[t[0]]) + '</div>';
            }).join('') + '</div>';
        }).join('');
        return '<div class="rfb" data-rd-keep-colors="1">' +
            '<div class="rfb-top">' +
                '<div class="rfb-title"><i class="fas fa-file-signature"></i> Patient Forms</div>' +
                '<div class="rfb-tabs"><button class="rfb-tab on" data-tab="design" type="button" data-rd-btn="skip"><i class="fas fa-pen-ruler"></i> Forms</button>' +
                '<button class="rfb-tab" data-tab="sent" type="button" data-rd-btn="skip"><i class="fas fa-inbox"></i> Sent to patients <span class="rfb-badge" id="rfbBadge"></span></button></div>' +
                '<span class="rfb-spacer"></span>' +
                '<button class="rfb-btn primary" type="button" data-act="send" data-rd-btn="skip"><i class="fas fa-paper-plane"></i> Send to patient</button>' +
            '</div>' +
            '<div class="rfb-pane on" data-pane="design">' +
                '<div class="rfb-bar">' +
                    '<select class="rfb-select" id="rfbFormPick" style="width:220px" aria-label="Form"></select>' +
                    '<input class="rfb-input rfb-name" id="rfbFormName" aria-label="Form name" placeholder="Form name">' +
                    '<div class="rfb-group">' +
                        btn('new', 'fa-plus', 'New form', 'New') + btn('duplicate', 'fa-copy', 'Duplicate this form', '') + btn('delete-form', 'fa-trash', 'Delete this form', '', 'danger') +
                    '</div><span class="rfb-sep"></span>' +
                    '<div class="rfb-group">' + btn('undo', 'fa-rotate-left', 'Undo (Ctrl+Z)', '') + btn('redo', 'fa-rotate-right', 'Redo (Ctrl+Y)', '') + '</div><span class="rfb-sep"></span>' +
                    '<div class="rfb-group">' + btn('zoom-out', 'fa-minus', 'Zoom out', '') + '<span class="rfb-status" id="rfbZoom" style="min-width:42px;text-align:center">100%</span>' + btn('zoom-in', 'fa-plus', 'Zoom in', '') + btn('zoom-fit', 'fa-expand', 'Fit to width', '') + '</div>' +
                    '<span class="rfb-spacer"></span><span class="rfb-status" id="rfbSave"></span>' +
                    btn('preview', 'fa-mobile-screen', 'See it as the patient will', 'Preview') + btn('print', 'fa-print', 'Print a blank copy', 'Print') +
                '</div>' +
                '<div class="rfb-main">' +
                    '<aside class="rfb-palette" id="rfbPalette">' + tiles + '</aside>' +
                    '<div class="rfb-canvas-wrap" id="rfbWrap" tabindex="-1"><div class="rfb-canvas" id="rfbCanvas"></div></div>' +
                    '<aside class="rfb-props" id="rfbProps"></aside>' +
                '</div>' +
            '</div>' +
            '<div class="rfb-pane" data-pane="sent"><div class="rfb-inbox" id="rfbInbox"></div></div>' +
        '</div>';
    }
    function btn(act, icon, title, label, cls) {
        return '<button class="rfb-btn' + (label ? '' : ' icon') + (cls ? ' ' + cls : '') + '" type="button" data-act="' + act + '" title="' + esc(title) + '" aria-label="' + esc(title) + '" data-rd-btn="skip"><i class="fas ' + icon + '"></i>' + (label ? ' ' + esc(label) : '') + '</button>';
    }

    function bindShell() {
        S.host.addEventListener('click', onClick);
        $('#rfbFormPick').addEventListener('change', function (e) { openForm(e.target.value); });
        var name = $('#rfbFormName');
        name.addEventListener('focus', function () { S.propSession = ''; });
        name.addEventListener('input', function () {
            if (!S.design) return;
            beginSession('form-name');
            S.design.name = name.value.slice(0, 200);
            var opt = $('#rfbFormPick option[value="' + cssq(S.formKey) + '"]');
            if (opt) opt.textContent = S.design.name || 'Untitled form';
            dirty();
        });
        bindCanvas();
        bindPalette();
        bindProps();
        document.addEventListener('keydown', onKey);
        root.addEventListener('beforeunload', function (e) {
            if (S && (S.pendingSave || S.saving) && S.host.isConnected) { e.preventDefault(); e.returnValue = ''; }
        });
    }
    function cssq(s) { return String(s).replace(/["\\]/g, '\\$&'); }

    function applyPermissions() {
        var rb = $('.rfb');
        if (!rb) return;
        rb.classList.toggle('rfb-readonly', !S.can.edit);
        $$('[data-act="new"],[data-act="duplicate"],[data-act="delete-form"],[data-act="undo"],[data-act="redo"]').forEach(function (b) { b.style.display = S.can.edit ? '' : 'none'; });
        $('#rfbFormName').readOnly = !S.can.edit;
        var send = $('[data-act="send"]');
        if (send) send.style.display = S.can.send ? '' : 'none';
        var sentTab = $('.rfb-tab[data-tab="sent"]');
        if (sentTab) sentTab.style.display = (S.can.send || S.can.answers) ? '' : 'none';
    }

    // ---------------- forms ----------------
    function loadForms() {
        setSave('Loading…');
        applyPermissions();
        api('GET', 'patient-forms').then(function (rows) {
            S.forms = (Array.isArray(rows) ? rows : []).map(function (r) { return { key: r.key, name: r.name, design: F.normalizeDesign(r.design), modifiedDate: r.modifiedDate }; });
            S.loaded = true;
            if (!S.forms.length && S.can.edit) return copyLegacy().then(afterLoad);
            afterLoad();
        }).catch(function (err) {
            setSave(err.status === 503 ? 'Not set up yet' : 'Couldn’t load', true);
            $('#rfbCanvas').innerHTML = '<div class="rfb-err" style="max-width:520px">' +
                (err.status === 503 ? 'Patient forms aren’t set up on the server yet. Run <b>database/patient-forms-migration.sql</b> on the database, then reload.' : 'Couldn’t load your forms: ' + esc(err.message)) + '</div>';
        });
        loadRequests(true);
    }
    function afterLoad() {
        renderPicker();
        if (S.forms.length) openForm(S.forms[0].key);
        else emptyState();
        setSave('');
    }
    function emptyState() {
        S.formKey = ''; S.design = null; S.sel = [];
        $('#rfbFormName').value = '';
        $('#rfbCanvas').innerHTML = '<div class="rfb-card" style="max-width:420px;cursor:default;margin-top:40px">' +
            '<i class="fas fa-file-signature"></i><strong>No forms yet</strong><span>Start from a dental template (registration, medical history, consent…) or a blank page.</span>' +
            (S.can.edit ? '<div style="margin-top:8px">' + btn('new', 'fa-plus', 'New form', 'Create a form', 'primary') + '</div>' : '') + '</div>';
        renderProps();
    }
    function renderPicker() {
        var pick = $('#rfbFormPick');
        pick.innerHTML = S.forms.map(function (f) { return '<option value="' + esc(f.key) + '">' + esc(f.design.name || f.name || 'Untitled form') + (f.design.audience === 'employee' ? ' (new hires)' : '') + '</option>'; }).join('');
        pick.value = S.formKey;
        pick.disabled = !S.forms.length;
    }
    function current() { return S.forms.filter(function (f) { return f.key === S.formKey; })[0] || null; }
    function openForm(key) {
        flushSave();
        var f = S.forms.filter(function (x) { return x.key === key; })[0];
        if (!f) return;
        S.formKey = key;
        S.design = f.design;
        S.sel = []; S.page = 0; S.history = []; S.future = []; S.editing = '';
        $('#rfbFormName').value = S.design.name || '';
        renderPicker();
        renderCanvas();
        renderProps();
        fitZoom();
    }
    function newKey() { return 'pf_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
    function addForm(design, select) {
        var f = { key: newKey(), name: design.name, design: F.normalizeDesign(design) };
        S.forms.unshift(f);
        renderPicker();
        if (select !== false) openForm(f.key);
        return saveForm(f);
    }
    function saveForm(f) {
        return api('PUT', 'patient-forms', { key: f.key, name: f.design.name || 'Untitled form', design: f.design }).then(function (r) {
            f.modifiedDate = r && r.modifiedDate;
            return true;
        });
    }

    // Old Stationary designs come across once, the first time an office opens this page.
    function copyLegacy() {
        var flag = 'rdPatientFormsCopied:' + (S.opts.officeKey || 'house');
        try { if (localStorage.getItem(flag) === '1') return Promise.resolve(); } catch (_) {}
        var get = typeof S.opts.legacy === 'function' ? S.opts.legacy() : Promise.resolve([]);
        return Promise.resolve(get).catch(function () { return []; }).then(function (list) {
            var seen = {}, designs = (Array.isArray(list) ? list : []).map(convertLegacy).filter(function (d) {
                if (!d) return false;
                var sig = JSON.stringify(d.pages);
                if (seen[sig]) return false;
                seen[sig] = 1;
                return true;
            });
            return designs.reduce(function (p, d) { return p.then(function () { return addForm(d, false); }); }, Promise.resolve()).then(function () {
                try { localStorage.setItem(flag, '1'); } catch (_) {}
                if (designs.length) notify(designs.length + ' form' + (designs.length === 1 ? '' : 's') + ' from the old Stationary page ' + (designs.length === 1 ? 'was' : 'were') + ' copied here.', 'success');
            });
        });
    }
    function plain(html) {
        var d = document.createElement('div');
        d.innerHTML = String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(div|p)>/gi, '\n');
        return (d.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    }
    function convertLegacy(t) {
        if (!t || !Array.isArray(t.elements)) return null;
        var d = F.blankDesign('a4');
        d.name = String(t.name || 'Form').slice(0, 200);
        var els = [];
        var fontName = function (stack) {
            var s = String(stack || '').toLowerCase();
            return Object.keys(F.FONTS).filter(function (n) { return s.indexOf(n.toLowerCase()) !== -1; })[0] || 'Arial';
        };
        if (t.headerLine1) els.push({ id: F.uid('el'), type: 'heading', x: 30, y: 26, w: 734, h: 28, text: t.headerLine1, style: { fontSize: 20, bold: true, align: 'center' } });
        if (t.headerLine2) els.push({ id: F.uid('el'), type: 'text', x: 30, y: 54, w: 734, h: 18, text: t.headerLine2, style: { fontSize: 12, align: 'center', color: '#4b5563' } });
        els.push({ id: F.uid('el'), type: 'line', x: 0, y: 76, w: 794, h: 6, style: { borderColor: '#d1d5db', borderWidth: 1 } });
        t.elements.forEach(function (e) {
            var style = { fontFamily: fontName(e.fontFamily), fontSize: Number(e.fontSize) || 14, color: e.color || '#1f2937', bold: !!e.bold, italic: !!e.italic, underline: !!e.underline, align: e.align || 'left' };
            var base = { id: F.uid('el'), x: (Number(e.x) || 0) + 20, y: (Number(e.y) || 0) + 94, w: Number(e.width) || 240, h: Number(e.height) || 60, style: style };
            if (e.type === 'signature') els.push(Object.assign(base, { type: 'signature', label: plain(e.text) || 'Signature' }));
            else els.push(Object.assign(base, { type: 'text', text: plain(e.text) }));
        });
        if (t.footerText) els.push({ id: F.uid('el'), type: 'text', x: 20, y: 1123 - 34, w: 754, h: 18, repeat: true, text: t.footerText, style: { fontSize: 11, color: '#6b7280' } });
        d.pages = [{ id: F.uid('pg'), elements: els }];
        return F.normalizeDesign(d);
    }

    // ---------------- saving ----------------
    function setSave(text, bad) {
        var el = $('#rfbSave');
        if (!el) return;
        el.textContent = text || '';
        el.classList.toggle('bad', !!bad);
    }
    function dirty(rerender) {
        S.pendingSave = true;
        setSave('Unsaved');
        clearTimeout(S.saveTimer);
        S.saveTimer = setTimeout(doSave, 900);
        if (rerender !== false) { renderCanvas(); }
    }
    function doSave() {
        var f = current();
        if (!f || !S.can.edit) return;
        if (S.saving) { S.saveTimer = setTimeout(doSave, 400); return; }
        S.saving = true; S.pendingSave = false;
        setSave('Saving…');
        saveForm(f).then(function () {
            S.saving = false;
            if (!S.pendingSave) setSave('Saved');
            S.saveFailed = false;
        }).catch(function (err) {
            S.saving = false; S.pendingSave = true; S.saveFailed = true;
            setSave(err.status === 403 ? 'Not saved' : 'Not saved – retrying', true);
            if (err.status === 403) notify(err.message, 'error');
            else S.saveTimer = setTimeout(doSave, 5000);
        });
    }
    function flushSave() { if (S.pendingSave && !S.saving) { clearTimeout(S.saveTimer); doSave(); } }

    // ---------------- history ----------------
    function snapshot() { return JSON.stringify(S.design); }
    function push() {
        S.history.push(snapshot());
        if (S.history.length > HISTORY_MAX) S.history.shift();
        S.future = [];
    }
    function beginSession(key) { if (S.propSession !== key) { push(); S.propSession = key; } }
    function restore(json) {
        var d = F.normalizeDesign(JSON.parse(json));
        var f = current();
        S.design = d; if (f) f.design = d;
        S.sel = S.sel.filter(function (id) { return !!find(id); });
        if (S.page >= d.pages.length) S.page = d.pages.length - 1;
        $('#rfbFormName').value = d.name;
        renderPicker();
        dirty();
        renderProps();
    }
    function undo() { if (!S.history.length) return; S.future.push(snapshot()); restore(S.history.pop()); S.propSession = ''; }
    function redo() { if (!S.future.length) return; S.history.push(snapshot()); restore(S.future.pop()); S.propSession = ''; }
    function change(fn, keepProps) {
        if (!S.design || !S.can.edit) return;
        push(); S.propSession = '';
        fn();
        dirty();
        if (!keepProps) renderProps();
    }

    // ---------------- lookup ----------------
    function find(id) {
        if (!S.design) return null;
        for (var p = 0; p < S.design.pages.length; p++) {
            var list = S.design.pages[p].elements;
            for (var i = 0; i < list.length; i++) if (list[i].id === id) return { el: list[i], page: p, index: i };
        }
        return null;
    }
    function selected() { return S.sel.map(find).filter(Boolean); }
    function pageSize() { return F.pageSize(S.design); }

    // ---------------- canvas ----------------
    function renderCanvas() {
        var canvas = $('#rfbCanvas');
        if (!S.design) return;
        var html = S.design.pages.map(function (pg, i) {
            return '<div class="rfb-pagewrap' + (i === S.page ? ' active' : '') + '" data-page="' + i + '"><div class="rfb-pagelabel">Page ' + (i + 1) + ' of ' + S.design.pages.length + '</div>' +
                F.renderPaperPage(S.design, i, 'design', {}, { showMargins: true }) + '<div class="rfb-overlay"></div></div>';
        }).join('');
        canvas.innerHTML = html;
        canvas.style.zoom = S.zoom;
        S.design.pages.forEach(function (pg) { pg.elements.forEach(function (el) { if (el.locked) { var n = elNode(el.id); if (n) n.classList.add('locked'); } }); });
        renderOverlay();
        var z = $('#rfbZoom'); if (z) z.textContent = Math.round(S.zoom * 100) + '%';
    }
    function elNode(id) { return $('.rdf-el[data-rdf-id="' + cssq(id) + '"]:not(.rdf-repeated)', $('#rfbCanvas')); }
    function overlayFor(page) { return $('.rfb-pagewrap[data-page="' + page + '"] .rfb-overlay', $('#rfbCanvas')); }
    function renderOverlay(guides) {
        $$('.rfb-overlay', $('#rfbCanvas')).forEach(function (o) { o.innerHTML = ''; });
        var list = selected();
        list.forEach(function (x) {
            var o = overlayFor(x.page);
            if (!o) return;
            var e = x.el;
            var handles = list.length === 1 && !e.locked && S.can.edit ? ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map(function (h) { return '<div class="rfb-h" data-h="' + h + '"></div>'; }).join('') : '';
            o.insertAdjacentHTML('beforeend', '<div class="rfb-sel' + (list.length > 1 ? ' multi' : '') + '" data-sel="' + esc(e.id) + '" style="left:' + e.x + 'px;top:' + e.y + 'px;width:' + e.w + 'px;height:' + e.h + 'px">' + handles + '</div>');
        });
        if (guides && guides.page != null) {
            var o2 = overlayFor(guides.page);
            if (o2) (guides.lines || []).forEach(function (g) {
                o2.insertAdjacentHTML('beforeend', g.v ? '<div class="rfb-guide v" style="left:' + g.v + 'px"></div>' : '<div class="rfb-guide h" style="top:' + g.h + 'px"></div>');
            });
            if (guides.tip) o2.insertAdjacentHTML('beforeend', '<div class="rfb-size-tip" style="left:' + guides.tip.x + 'px;top:' + guides.tip.y + 'px">' + esc(guides.tip.text) + '</div>');
            if (guides.marquee) { var m = guides.marquee; o2.insertAdjacentHTML('beforeend', '<div class="rfb-marquee" style="left:' + m.x + 'px;top:' + m.y + 'px;width:' + m.w + 'px;height:' + m.h + 'px"></div>'); }
        }
    }
    function setActivePage(i) {
        if (i === S.page) return;
        S.page = i;
        $$('.rfb-pagewrap', $('#rfbCanvas')).forEach(function (w) { w.classList.toggle('active', Number(w.getAttribute('data-page')) === i); });
        if (!S.sel.length) renderProps();
    }
    function select(ids, keepProps) {
        S.sel = ids.slice();
        if (ids.length) { var f = find(ids[0]); if (f) setActivePage(f.page); }
        renderOverlay();
        if (!keepProps) renderProps();
    }
    function pagePoint(e, page) {
        var node = $('.rfb-pagewrap[data-page="' + page + '"] .rdf-page', $('#rfbCanvas'));
        var r = node.getBoundingClientRect();
        // getBoundingClientRect is in screen pixels; the page is drawn at the zoom level.
        var z = r.width / pageSize().w || 1;
        return { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z, z: z };
    }

    function bindCanvas() {
        var wrap = $('#rfbWrap');
        wrap.addEventListener('pointerdown', onCanvasDown);
        wrap.addEventListener('dblclick', onCanvasDbl);
        wrap.addEventListener('wheel', function (e) {
            if (!(e.ctrlKey || e.metaKey) || !S.design) return;
            e.preventDefault();
            setZoom(S.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
        }, { passive: false });
    }

    function onCanvasDown(e) {
        if (!S.design || e.button !== 0) return;
        if (S.editing && e.target.closest('.rdf-el.editing')) return;
        if (S.editing) finishEditing();
        var wrapEl = e.target.closest('.rfb-pagewrap');
        var handle = e.target.closest('.rfb-h');
        if (handle && S.sel.length === 1) return startResize(e, handle.getAttribute('data-h'));
        var node = e.target.closest('.rdf-el');
        if (node && wrapEl && !node.classList.contains('rdf-repeated')) {
            var id = node.getAttribute('data-rdf-id');
            var multiKey = e.shiftKey || e.ctrlKey || e.metaKey;
            if (multiKey) {
                var at = S.sel.indexOf(id);
                if (at === -1) S.sel.push(id); else S.sel.splice(at, 1);
                select(S.sel);
                return;
            }
            if (S.sel.indexOf(id) === -1) select([id]);
            if (S.can.edit) startMove(e);
            return;
        }
        if (wrapEl) {
            var page = Number(wrapEl.getAttribute('data-page'));
            if (!(e.shiftKey || e.ctrlKey || e.metaKey)) S.sel = [];
            setActivePage(page);
            startMarquee(e, page);
            return;
        }
        if (S.sel.length) select([]);
    }

    // Drag tracking lives on window: the overlay (and its handles) is rebuilt
    // on every move, so listeners on the pressed element would be lost.
    function track(e, move, up) {
        var pid = e.pointerId;
        function mv(ev) { if (pid == null || ev.pointerId === pid) move(ev); }
        var finished = false;
        function done(ev) {
            if (finished) return;
            if (pid != null && ev && ev.type !== 'blur' && ev.pointerId !== pid) return;
            finished = true;
            window.removeEventListener('pointermove', mv, true);
            window.removeEventListener('pointerup', done, true);
            window.removeEventListener('pointercancel', done, true);
            window.removeEventListener('blur', done);
            up(ev);
        }
        window.addEventListener('pointermove', mv, true);
        window.addEventListener('pointerup', done, true);
        window.addEventListener('pointercancel', done, true);
        window.addEventListener('blur', done);
    }

    function startMove(e) {
        var list = selected().filter(function (x) { return !x.el.locked; });
        if (!list.length) return;
        var page = list[0].page;
        list = list.filter(function (x) { return x.page === page; });
        var start = pagePoint(e, page);
        var orig = list.map(function (x) { return { el: x.el, x: x.el.x, y: x.el.y }; });
        var box = bounds(list.map(function (x) { return x.el; }));
        var moved = false;
        function move(ev) {
            var p = pagePoint(ev, page);
            var dx = p.x - start.x, dy = p.y - start.y;
            if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
            if (!moved) { moved = true; push(); S.propSession = ''; }
            var snap = ev.altKey ? { dx: dx, dy: dy, lines: [] } : snapMove(page, list.map(function (x) { return x.el.id; }), box, dx, dy);
            orig.forEach(function (o) {
                o.el.x = Math.round(o.x + snap.dx); o.el.y = Math.round(o.y + snap.dy);
                var n = elNode(o.el.id);
                if (n) { n.style.left = o.el.x + 'px'; n.style.top = o.el.y + 'px'; }
            });
            renderOverlay({ page: page, lines: snap.lines, tip: { x: box.x + snap.dx, y: box.y + snap.dy - 22, text: Math.round(box.x + snap.dx) + ', ' + Math.round(box.y + snap.dy) } });
        }
        function up() {
            if (moved) { dirty(); renderProps(); } else renderOverlay();
        }
        track(e, move, up);
    }
    function bounds(els) {
        var x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
        els.forEach(function (el) { x1 = Math.min(x1, el.x); y1 = Math.min(y1, el.y); x2 = Math.max(x2, el.x + el.w); y2 = Math.max(y2, el.y + el.h); });
        return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }
    function snapMove(page, ids, box, dx, dy) {
        var size = pageSize(), m = S.design.page.margin;
        var xs = [m, size.w / 2, size.w - m], ys = [m, size.h / 2, size.h - m];
        S.design.pages[page].elements.forEach(function (el) {
            if (ids.indexOf(el.id) !== -1) return;
            xs.push(el.x, el.x + el.w / 2, el.x + el.w);
            ys.push(el.y, el.y + el.h / 2, el.y + el.h);
        });
        var lines = [];
        function best(cands, targets) {
            var pick = null;
            cands.forEach(function (c) { targets.forEach(function (t) { var d = t - c; if (Math.abs(d) <= SNAP && (!pick || Math.abs(d) < Math.abs(pick.d))) pick = { d: d, t: t }; }); });
            return pick;
        }
        var nx = box.x + dx, ny = box.y + dy;
        var bx = best([nx, nx + box.w / 2, nx + box.w], xs);
        var by = best([ny, ny + box.h / 2, ny + box.h], ys);
        if (bx) { dx += bx.d; lines.push({ v: bx.t }); } else dx = Math.round(nx / GRID) * GRID - box.x;
        if (by) { dy += by.d; lines.push({ h: by.t }); } else dy = Math.round(ny / GRID) * GRID - box.y;
        return { dx: dx, dy: dy, lines: lines };
    }

    function startResize(e, dir) {
        var x = selected()[0];
        if (!x || x.el.locked || !S.can.edit) return;
        var el = x.el, page = x.page, start = pagePoint(e, page);
        var o = { x: el.x, y: el.y, w: el.w, h: el.h }, moved = false;
        e.stopPropagation();
        function move(ev) {
            var p = pagePoint(ev, page), dx = p.x - start.x, dy = p.y - start.y;
            if (!moved) { moved = true; push(); S.propSession = ''; }
            var nx = o.x, ny = o.y, nw = o.w, nh = o.h;
            if (dir.indexOf('e') !== -1) nw = o.w + dx;
            if (dir.indexOf('s') !== -1) nh = o.h + dy;
            if (dir.indexOf('w') !== -1) { nw = o.w - dx; nx = o.x + dx; }
            if (dir.indexOf('n') !== -1) { nh = o.h - dy; ny = o.y + dy; }
            if (!ev.altKey) {
                var gx = function (v) { return Math.round(v / GRID) * GRID; };
                if (dir.indexOf('w') !== -1) { var r = nx + nw; nx = gx(nx); nw = r - nx; } else if (dir.indexOf('e') !== -1) nw = gx(nx + nw) - nx;
                if (dir.indexOf('n') !== -1) { var b = ny + nh; ny = gx(ny); nh = b - ny; } else if (dir.indexOf('s') !== -1) nh = gx(ny + nh) - ny;
            }
            if (ev.shiftKey && dir.length === 2) { var ratio = o.w / o.h; if (nw / nh > ratio) nw = nh * ratio; else nh = nw / ratio; }
            if (nw < 8) { if (dir.indexOf('w') !== -1) nx -= 8 - nw; nw = 8; }
            if (nh < 6) { if (dir.indexOf('n') !== -1) ny -= 6 - nh; nh = 6; }
            el.x = Math.round(nx); el.y = Math.round(ny); el.w = Math.round(nw); el.h = Math.round(nh);
            var n = elNode(el.id);
            if (n) { n.style.left = el.x + 'px'; n.style.top = el.y + 'px'; n.style.width = el.w + 'px'; n.style.height = el.h + 'px'; }
            renderOverlay({ page: page, lines: [], tip: { x: el.x + el.w + 6, y: el.y + el.h + 4, text: el.w + ' × ' + el.h } });
        }
        function up() {
            if (moved) { dirty(); renderProps(); } else renderOverlay();
        }
        track(e, move, up);
    }

    function startMarquee(e, page) {
        var start = pagePoint(e, page), base = S.sel.slice(), moved = false;
        function move(ev) {
            var p = pagePoint(ev, page);
            var r = { x: Math.min(p.x, start.x), y: Math.min(p.y, start.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
            if (!moved && r.w < 4 && r.h < 4) return;
            moved = true;
            var hit = S.design.pages[page].elements.filter(function (el) { return el.x < r.x + r.w && el.x + el.w > r.x && el.y < r.y + r.h && el.y + el.h > r.y; }).map(function (el) { return el.id; });
            S.sel = base.concat(hit.filter(function (id) { return base.indexOf(id) === -1; }));
            renderOverlay({ page: page, marquee: r });
        }
        function up() {
            renderOverlay();
            renderProps();
        }
        track(e, move, up);
    }

    // Double-click a heading or text block to type in it on the page.
    function onCanvasDbl(e) {
        if (!S.can.edit) return;
        var node = e.target.closest('.rdf-el');
        if (!node || node.classList.contains('rdf-repeated')) return;
        var x = find(node.getAttribute('data-rdf-id'));
        if (!x || (x.el.type !== 'heading' && x.el.type !== 'text') || x.el.locked) return;
        var txt = node.querySelector('.rdf-text');
        if (!txt) return;
        push(); S.propSession = '';
        S.editing = x.el.id;
        node.classList.add('editing');
        txt.setAttribute('contenteditable', 'plaintext-only');
        if (txt.contentEditable !== 'plaintext-only') txt.setAttribute('contenteditable', 'true');
        txt.focus();
        var range = document.createRange(); range.selectNodeContents(txt);
        var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
        txt.addEventListener('blur', finishEditing, { once: true });
        txt.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey))) { ev.preventDefault(); txt.blur(); }
            ev.stopPropagation();
        });
    }
    function finishEditing() {
        if (!S.editing) return;
        var x = find(S.editing), node = elNode(S.editing);
        S.editing = '';
        if (x && node) {
            var txt = node.querySelector('.rdf-text');
            x.el.text = (txt ? txt.innerText : x.el.text).replace(/\u00a0/g, ' ').replace(/\n$/, '');
        }
        dirty();
        renderProps();
    }

    // ---------------- adding elements ----------------
    function bindPalette() {
        $('#rfbPalette').addEventListener('pointerdown', function (e) {
            var tile = e.target.closest('[data-add]');
            if (!tile || !S.design || !S.can.edit || e.button !== 0) return;
            var type = tile.getAttribute('data-add'), sx = e.clientX, sy = e.clientY, ghost = null;
            e.preventDefault();
            function move(ev) {
                if (!ghost && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 6) {
                    ghost = document.createElement('div');
                    ghost.className = 'rfb-ghost';
                    ghost.textContent = F.TYPE_LABELS[type];
                    document.body.appendChild(ghost);
                }
                if (ghost) { ghost.style.left = (ev.clientX + 12) + 'px'; ghost.style.top = (ev.clientY + 12) + 'px'; }
            }
            function up(ev) {
                document.removeEventListener('pointermove', move);
                document.removeEventListener('pointerup', up);
                if (ghost) {
                    ghost.remove();
                    var under = document.elementFromPoint(ev.clientX, ev.clientY);
                    var wrapEl = under && under.closest && under.closest('.rfb-pagewrap');
                    if (wrapEl && S.host.contains(wrapEl)) {
                        var page = Number(wrapEl.getAttribute('data-page'));
                        var p = pagePoint(ev, page);
                        addElement(type, page, p.x, p.y);
                    }
                } else addElement(type, S.page);
            }
            document.addEventListener('pointermove', move);
            document.addEventListener('pointerup', up);
        });
    }
    function addElement(type, page, x, y) {
        var d = F.defaultsFor(type), size = pageSize(), m = S.design.page.margin;
        var el = F.normalizeElement(Object.assign(d, { id: F.uid('el') }));
        var maxW = size.w - m * 2;
        if (el.w > maxW) el.w = maxW;
        if (type === 'line') { el.x = m; el.w = maxW; }
        if (x == null) {
            // Below the lowest thing on the page, or near the top of an empty page.
            var bottom = S.design.pages[page].elements.reduce(function (b, e) { return Math.max(b, e.y + e.h); }, m - 12);
            el.x = type === 'line' ? m : m;
            el.y = Math.min(bottom + 12, size.h - m - el.h);
        } else {
            el.x = Math.round((x - el.w / 2) / GRID) * GRID;
            el.y = Math.round((y - el.h / 2) / GRID) * GRID;
        }
        el.x = Math.max(0, Math.min(size.w - el.w, el.x));
        el.y = Math.max(0, Math.min(size.h - el.h, el.y));
        change(function () { S.design.pages[page].elements.push(el); });
        S.page = page;
        select([el.id]);
        if (type === 'image') setTimeout(function () { pickImage(el.id); }, 30);
    }

    // ---------------- toolbar & clicks ----------------
    function onClick(e) {
        var t = e.target.closest('[data-act],[data-tab]');
        if (!t || !S.host.contains(t)) return;
        if (t.hasAttribute('data-tab')) return switchTab(t.getAttribute('data-tab'));
        var act = t.getAttribute('data-act');
        switch (act) {
            case 'new': return newFormDialog();
            case 'duplicate': return duplicateForm();
            case 'delete-form': return deleteFormDialog();
            case 'undo': return undo();
            case 'redo': return redo();
            case 'zoom-in': return setZoom(S.zoom * 1.15);
            case 'zoom-out': return setZoom(S.zoom / 1.15);
            case 'zoom-fit': return fitZoom();
            case 'preview': return previewDialog();
            case 'print': return printDesign(S.design);
            case 'send': return sendDialog();
            default: return propAction(act, t);
        }
    }
    function setZoom(z) {
        S.zoom = Math.max(0.3, Math.min(2.5, Math.round(z * 100) / 100));
        var c = $('#rfbCanvas');
        if (c) c.style.zoom = S.zoom;
        var zl = $('#rfbZoom'); if (zl) zl.textContent = Math.round(S.zoom * 100) + '%';
    }
    function fitZoom() {
        if (!S.design) return;
        var wrap = $('#rfbWrap');
        var avail = (wrap.clientWidth || 900) - 64;
        setZoom(Math.min(1, avail / pageSize().w));
    }
    function switchTab(tab) {
        S.tab = tab;
        $$('.rfb-tab').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === tab); });
        $$('.rfb-pane').forEach(function (p) { p.classList.toggle('on', p.getAttribute('data-pane') === tab); });
        if (tab === 'sent') { renderInbox(); loadRequests(); }
    }

    function onKey(e) {
        if (!S || !S.design || S.tab !== 'design' || !S.host.isConnected || S.host.offsetParent === null) return;
        if (document.querySelector('.rfb-modal-back')) return;
        var t = e.target, tag = (t.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable) return;
        var mod = e.ctrlKey || e.metaKey, k = e.key;
        if (mod && (k === 'z' || k === 'Z')) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
        if (mod && (k === 'y' || k === 'Y')) { e.preventDefault(); redo(); return; }
        if (!S.can.edit) return;
        if (mod && (k === 'd' || k === 'D')) { e.preventDefault(); duplicateSelection(); return; }
        if (mod && (k === 'c' || k === 'C')) { if (S.sel.length) { S.clipboard = selected().map(function (x) { return clone(x.el); }); e.preventDefault(); } return; }
        if (mod && (k === 'v' || k === 'V')) { if (S.clipboard) { e.preventDefault(); pasteClipboard(); } return; }
        if (mod && (k === 'a' || k === 'A')) { e.preventDefault(); select(S.design.pages[S.page].elements.map(function (x) { return x.id; })); return; }
        if (k === 'Escape') { if (S.sel.length) { select([]); e.preventDefault(); } return; }
        if ((k === 'Delete' || k === 'Backspace') && S.sel.length) { e.preventDefault(); deleteSelection(); return; }
        var arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
        if (arrows[k] && S.sel.length) {
            e.preventDefault();
            var step = e.shiftKey ? 10 : 1;
            beginSession('nudge');
            selected().forEach(function (x) { if (!x.el.locked) { x.el.x += arrows[k][0] * step; x.el.y += arrows[k][1] * step; } });
            dirty();
            renderProps();
        }
    }
    function duplicateSelection() {
        var list = selected();
        if (!list.length) return;
        var ids = [];
        change(function () {
            list.forEach(function (x) {
                var c = clone(x.el); c.id = F.uid('el'); delete c.key; c.x += 16; c.y += 16; c.locked = false;
                S.design.pages[x.page].elements.push(F.normalizeElement(c));
                ids.push(c.id);
            });
        });
        select(ids);
    }
    function pasteClipboard() {
        var ids = [];
        change(function () {
            S.clipboard.forEach(function (src) {
                var c = clone(src); c.id = F.uid('el'); delete c.key; c.x += 16; c.y += 16;
                S.design.pages[S.page].elements.push(F.normalizeElement(c));
                ids.push(c.id);
            });
        });
        S.clipboard = S.clipboard.map(function (c) { var n = clone(c); n.x += 16; n.y += 16; return n; });
        select(ids);
    }
    function deleteSelection() {
        var ids = S.sel.slice();
        change(function () {
            S.design.pages.forEach(function (pg) { pg.elements = pg.elements.filter(function (el) { return ids.indexOf(el.id) === -1; }); });
        });
        select([]);
    }

    // ---------------- properties panel ----------------
    function renderProps() {
        var box = $('#rfbProps');
        if (!box) return;
        if (!S.design) { box.innerHTML = '<div class="rfb-empty">Create or choose a form.</div>'; return; }
        var list = selected();
        if (!list.length) box.innerHTML = formPropsHtml();
        else if (list.length === 1) box.innerHTML = elementPropsHtml(list[0]);
        else box.innerHTML = multiPropsHtml(list);
        S.propSession = '';
    }
    function f(label, input) { return '<div class="rfb-f"><label>' + esc(label) + '</label>' + input + '</div>'; }
    function inp(prop, value, attrs) { return '<input class="rfb-input" data-prop="' + prop + '" value="' + esc(value == null ? '' : value) + '"' + (attrs || '') + '>'; }
    function num(prop, value, min, max, step) { return inp(prop, value, ' type="number"' + (min != null ? ' min="' + min + '"' : '') + (max != null ? ' max="' + max + '"' : '') + ' step="' + (step || 1) + '"'); }
    function sel(prop, value, options) {
        return '<select class="rfb-select" data-prop="' + prop + '">' + options.map(function (o) {
            var v = Array.isArray(o) ? o[0] : o, l = Array.isArray(o) ? o[1] : o;
            return '<option value="' + esc(v) + '"' + (String(v) === String(value) ? ' selected' : '') + '>' + esc(l) + '</option>';
        }).join('') + '</select>';
    }
    function color(prop, value, allowNone) {
        var sw = SWATCHES.map(function (c) { return '<button type="button" class="rfb-sw" data-act="swatch" data-prop="' + prop + '" data-val="' + c + '" style="background:' + c + '" title="' + c + '" data-rd-btn="skip"></button>'; }).join('');
        if (allowNone) sw = '<button type="button" class="rfb-sw none" data-act="swatch" data-prop="' + prop + '" data-val="" title="None" data-rd-btn="skip"></button>' + sw;
        return '<div class="rfb-color"><input type="color" data-prop="' + prop + '" value="' + hex6(value) + '"><input class="rfb-input" data-prop="' + prop + '" value="' + esc(value || '') + '" placeholder="' + (allowNone ? 'none' : '') + '"></div><div class="rfb-swatches">' + sw + '</div>';
    }
    function toggle(prop, on, icon, title) {
        return '<button type="button" class="rfb-btn icon' + (on ? ' on' : '') + '" data-act="toggle" data-prop="' + prop + '" title="' + esc(title) + '" aria-pressed="' + (on ? 'true' : 'false') + '" data-rd-btn="skip"><i class="fas ' + icon + '"></i></button>';
    }
    function fontOptions() { return Object.keys(F.FONTS); }

    function formPropsHtml() {
        var d = S.design, p = d.page;
        var pages = d.pages.map(function (pg, i) {
            return '<div class="rfb-page-item' + (i === S.page ? ' on' : '') + '" data-act="go-page" data-page="' + i + '"><span>Page ' + (i + 1) + '</span><small class="rfb-sub">' + pg.elements.length + ' item' + (pg.elements.length === 1 ? '' : 's') + '</small></div>';
        }).join('');
        var forStaff = d.audience === 'employee';
        return '<div class="rfb-props-head"><strong>Form & page</strong></div>' +
            '<div class="rfb-sec always"><h5>Who fills this in</h5>' +
                f('Filled in by', sel('design.audience', forStaff ? 'employee' : 'patient', [['patient', 'Patients'], ['employee', 'New employees (onboarding)']])) +
                (forStaff ? '<p class="rfb-note">Send it from Team › Start onboarding. Click a field and choose “Fills profile field” so its answer can fill the new hire\'s profile when you approve it.</p>' : '') +
            '</div>' +
            '<div class="rfb-sec"><h5>Online form</h5>' +
                f('Note at the top of the online form', '<textarea class="rfb-textarea" data-prop="design.intro" rows="3" placeholder="e.g. Please fill this in before your visit.">' + esc(d.intro) + '</textarea>') +
                f('Message after sending', '<textarea class="rfb-textarea" data-prop="design.thankYou" rows="2">' + esc(d.thankYou) + '</textarea>') +
            '</div>' +
            '<div class="rfb-sec"><h5>Page</h5>' +
                f('Paper size', sel('page.size', p.size, Object.keys(F.PAGE_SIZES).map(function (k) { return [k, F.PAGE_SIZES[k].label]; }))) +
                f('Page color', color('page.background', p.background)) +
                '<div class="rfb-row">' + f('Margin guide', num('page.margin', p.margin, 0, 160)) + '<div></div></div>' +
            '</div>' +
            '<div class="rfb-sec"><h5>Default text</h5>' +
                f('Font', sel('page.fontFamily', p.fontFamily, fontOptions())) +
                '<div class="rfb-row">' + f('Size', num('page.fontSize', p.fontSize, 8, 40)) + '<div></div></div>' +
                f('Text color', color('page.color', p.color)) +
                f('Accent (checks, focus)', color('page.accent', p.accent)) +
            '</div>' +
            '<div class="rfb-sec always"><h5>Pages</h5><div class="rfb-pages-list">' + pages + '</div>' +
                (S.can.edit ? '<div class="rfb-toggles" style="margin-top:8px">' + btn('add-page', 'fa-plus', 'Add a page', 'Add') + btn('dup-page', 'fa-copy', 'Duplicate this page', '') +
                btn('page-up', 'fa-arrow-up', 'Move page up', '') + btn('page-down', 'fa-arrow-down', 'Move page down', '') + btn('del-page', 'fa-trash', 'Delete this page', '', 'danger') + '</div>' : '') +
            '</div>' +
            '<div class="rfb-sec always"><p class="rfb-note">Click an item on the page to change it. Drag items from the left onto the page. Shift-click or drag on the page to select several. Ctrl+Z undoes.</p></div>';
    }

    function textSection(st, design) {
        var align = ['left', 'center', 'right', 'justify'].map(function (a) {
            return '<button type="button" class="rfb-btn icon' + ((st.align || 'left') === a ? ' on' : '') + '" data-act="set" data-prop="style.align" data-val="' + a + '" title="Align ' + a + '" data-rd-btn="skip"><i class="fas fa-align-' + a + '"></i></button>';
        }).join('');
        return '<div class="rfb-sec"><h5>Text</h5>' +
            f('Font', sel('style.fontFamily', st.fontFamily || '', [['', 'Form default (' + design.page.fontFamily + ')']].concat(fontOptions()))) +
            '<div class="rfb-row">' + f('Size', num('style.fontSize', st.fontSize || design.page.fontSize, 6, 120)) + f('Line height', num('style.lineHeight', st.lineHeight || 1.35, 0.8, 3, 0.05)) + '</div>' +
            '<div class="rfb-f"><span class="rfb-lab">Style</span><div class="rfb-toggles">' +
                toggle('style.bold', st.bold, 'fa-bold', 'Bold') + toggle('style.italic', st.italic, 'fa-italic', 'Italic') + toggle('style.underline', st.underline, 'fa-underline', 'Underline') +
                toggle('style.uppercase', st.uppercase, 'fa-font', 'All capitals') + '<span class="rfb-sep"></span>' + align + '</div></div>' +
            '<div class="rfb-row">' + f('Letter spacing', num('style.letterSpacing', st.letterSpacing || 0, -3, 20, 0.5)) + '<div></div></div>' +
            f('Text color', color('style.color', st.color || design.page.color)) +
        '</div>';
    }
    function boxSection(st, isLine) {
        if (isLine) {
            return '<div class="rfb-sec"><h5>Line</h5>' +
                '<div class="rfb-row">' + f('Thickness', num('style.borderWidth', st.borderWidth || 1, 1, 20)) + f('Style', sel('style.borderStyle', st.borderStyle || 'solid', ['solid', 'dashed', 'dotted', 'double'])) + '</div>' +
                f('Color', color('style.borderColor', st.borderColor || '#9ca3af')) + '</div>';
        }
        return '<div class="rfb-sec"><h5>Fill & border</h5>' +
            f('Background', color('style.background', st.background || '', true)) +
            '<div class="rfb-row">' + f('Border', num('style.borderWidth', st.borderWidth || 0, 0, 20)) + f('Style', sel('style.borderStyle', st.borderStyle || 'solid', ['solid', 'dashed', 'dotted', 'double'])) + '</div>' +
            f('Border color', color('style.borderColor', st.borderColor || '#9ca3af')) +
            '<div class="rfb-row three">' + f('Corners', num('style.radius', st.radius || 0, 0, 200)) + f('Padding', num('style.padding', st.padding || 0, 0, 80)) + f('Opacity', num('style.opacity', st.opacity == null || st.opacity === '' ? 1 : st.opacity, 0.05, 1, 0.05)) + '</div>' +
        '</div>';
    }

    function elementPropsHtml(x) {
        var el = x.el, st = el.style || {}, d = S.design, type = el.type, html = '';
        html += '<div class="rfb-props-head"><strong>' + esc(F.TYPE_LABELS[type]) + '</strong><div class="rfb-toggles">' +
            btn('dup', 'fa-copy', 'Duplicate (Ctrl+D)', '') + btn('lock', el.locked ? 'fa-lock' : 'fa-lock-open', el.locked ? 'Unlock' : 'Lock in place', '') + btn('del', 'fa-trash', 'Delete', '', 'danger') + '</div></div>';
        // content
        var c = '';
        if (type === 'heading' || type === 'text') c += f('Text', '<textarea class="rfb-textarea" data-prop="text" rows="4">' + esc(el.text) + '</textarea>') + '<p class="rfb-note">Tip: double-click it on the page to type there.</p>';
        if (F.isField(type) && type !== 'checkbox') c += f(type === 'yesno' ? 'Question' : 'Label', inp('label', el.label));
        if (type === 'checkbox') c += f('Text next to the box', '<textarea class="rfb-textarea" data-prop="text" rows="2">' + esc(el.text) + '</textarea>');
        if (['shortText', 'longText', 'number', 'phone', 'email', 'dropdown'].indexOf(type) !== -1) c += f(type === 'dropdown' ? 'Prompt' : 'Hint inside the box', inp('placeholder', el.placeholder));
        if (type === 'checkboxes' || type === 'radio' || type === 'dropdown') {
            c += f('Choices (one per line)', '<textarea class="rfb-textarea" data-prop="options" rows="5">' + esc((el.options || []).join('\n')) + '</textarea>');
            if (type !== 'dropdown') c += '<div class="rfb-row">' + f('Columns on paper', sel('columns', el.columns || 1, [1, 2, 3, 4, 5, 6])) + '<div></div></div>';
        }
        if (F.isField(type)) {
            c += f('Help shown online', inp('help', el.help));
            c += '<label class="rfb-check"><input type="checkbox" data-prop="required"' + (el.required ? ' checked' : '') + '> Must be answered</label>';
        }
        if (type === 'file') c += '<p class="rfb-note">They can choose a photo or PDF (up to 5 MB) or take a picture with their phone. The file is kept with their answers.</p>';
        if (d.audience === 'employee' && F.canFillProfile(type)) {
            c += f('Fills profile field', sel('profileField', el.profileField || '', [['', '— Not linked —']].concat(F.PROFILE_FIELDS)));
        }
        if (type === 'image') {
            c += '<div class="rfb-f"><div class="rfb-toggles">' + btn('pick-image', 'fa-upload', 'Choose an image', el.src ? 'Replace image' : 'Choose image') + (el.src ? btn('clear-image', 'fa-xmark', 'Remove image', '') : '') + '</div></div>';
            c += f('Fit', sel('fit', el.fit, [['contain', 'Show all of it'], ['cover', 'Fill the box (crop)']]));
        }
        if (c) html += '<div class="rfb-sec"><h5>Content</h5>' + c + '</div>';
        if (type !== 'line' && type !== 'box' && type !== 'image') html += textSection(st, d);
        if (F.isField(type)) {
            html += '<div class="rfb-sec"><h5>Answer area</h5>' +
                '<div class="rfb-row">' + f('Look', sel('style.fieldStyle', st.fieldStyle || 'line', [['line', 'Underline'], ['box', 'Box']])) + '<div></div></div>' +
                f('Line color', color('style.inputColor', st.inputColor || '#6b7280')) + '</div>';
        }
        if (type === 'heading' || type === 'text') {
            html += '<div class="rfb-sec"><h5>Placement of text</h5><div class="rfb-toggles">' +
                ['top', 'middle', 'bottom'].map(function (v) { return '<button type="button" class="rfb-btn' + ((st.valign || 'top') === v ? ' on' : '') + '" data-act="set" data-prop="style.valign" data-val="' + v + '" data-rd-btn="skip">' + v[0].toUpperCase() + v.slice(1) + '</button>'; }).join('') + '</div></div>';
        }
        html += boxSection(st, type === 'line');
        html += '<div class="rfb-sec"><h5>Position & size</h5>' +
            '<div class="rfb-row four">' + f('X', num('x', el.x)) + f('Y', num('y', el.y)) + f('W', num('w', el.w, 8)) + f('H', num('h', el.h, 6)) + '</div>' +
            '<div class="rfb-toggles">' + btn('front', 'fa-angles-up', 'Bring to front', '') + btn('forward', 'fa-angle-up', 'Bring forward', '') + btn('backward', 'fa-angle-down', 'Send backward', '') + btn('back', 'fa-angles-down', 'Send to back', '') +
            '<span class="rfb-sep"></span>' + btn('center-h', 'fa-arrows-left-right-to-line', 'Center on page', '') + btn('full-width', 'fa-left-right', 'Full width between margins', '') + '</div>' +
            (x.page === 0 ? '<label class="rfb-check" style="margin-top:10px"><input type="checkbox" data-prop="repeat"' + (el.repeat ? ' checked' : '') + '> Show on every page (header / footer)</label>' : '') +
            (d.pages.length > 1 ? '<div class="rfb-f" style="margin-top:10px"><label>Page</label>' + sel('page-move', x.page, d.pages.map(function (_, i) { return [i, 'Page ' + (i + 1)]; })) + '</div>' : '') +
        '</div>';
        return html;
    }

    function multiPropsHtml(list) {
        var first = list[0].el.style || {};
        var hasText = list.some(function (x) { return ['line', 'box', 'image'].indexOf(x.el.type) === -1; });
        var aligns = [['align-left', 'fa-align-left', 'Align left edges'], ['align-center', 'fa-align-center', 'Align centers'], ['align-right', 'fa-align-right', 'Align right edges'],
            ['align-top', 'fa-arrow-up-long', 'Align tops'], ['align-middle', 'fa-grip-lines', 'Align middles'], ['align-bottom', 'fa-arrow-down-long', 'Align bottoms']];
        return '<div class="rfb-props-head"><strong>' + list.length + ' items</strong><div class="rfb-toggles">' + btn('dup', 'fa-copy', 'Duplicate (Ctrl+D)', '') + btn('del', 'fa-trash', 'Delete', '', 'danger') + '</div></div>' +
            '<div class="rfb-sec"><h5>Line up</h5><div class="rfb-toggles">' + aligns.map(function (a) { return btn(a[0], a[1], a[2], ''); }).join('') + '</div>' +
            '<div class="rfb-toggles" style="margin-top:6px">' + btn('dist-h', 'fa-arrows-left-right', 'Space evenly across', 'Space across') + btn('dist-v', 'fa-arrows-up-down', 'Space evenly down', 'Space down') + '</div>' +
            '<div class="rfb-toggles" style="margin-top:6px">' + btn('same-w', 'fa-text-width', 'Same width as the first', 'Same width') + btn('same-h', 'fa-text-height', 'Same height as the first', 'Same height') + '</div></div>' +
            (hasText ? textSection(first, S.design) : '') + boxSection(first, false);
    }

    function setPath(obj, path, value) {
        var parts = path.split('.'), o = obj;
        for (var i = 0; i < parts.length - 1; i++) { if (!o[parts[i]] || typeof o[parts[i]] !== 'object') o[parts[i]] = {}; o = o[parts[i]]; }
        o[parts[parts.length - 1]] = value;
    }
    function getPath(obj, path) { return path.split('.').reduce(function (o, k) { return o == null ? undefined : o[k]; }, obj); }

    function readInput(t) {
        if (t.type === 'checkbox') return t.checked;
        if (t.type === 'number') { var n = parseFloat(t.value); return isFinite(n) ? n : null; }
        return t.value;
    }
    function applyProp(prop, value, live) {
        var list = selected();
        if (prop.indexOf('design.') === 0 || prop.indexOf('page.') === 0) {
            beginSession(prop);
            if (prop.indexOf('design.') === 0) S.design[prop.slice(7)] = value;
            else {
                if (prop === 'page.size' && F.PAGE_SIZES[value]) S.design.page.size = value;
                else if (prop === 'page.margin' || prop === 'page.fontSize') { if (value != null) S.design.page[prop.slice(5)] = value; }
                else if (prop === 'page.fontFamily') S.design.page.fontFamily = value;
                else S.design.page[prop.slice(5)] = F.safeColor(value, S.design.page[prop.slice(5)]);
            }
            dirty(!(live && prop.indexOf('design.') === 0));
            return;
        }
        if (prop === 'page-move') {
            var target = Number(value), ids = S.sel.slice();
            change(function () {
                list.forEach(function (x) {
                    S.design.pages[x.page].elements.splice(S.design.pages[x.page].elements.indexOf(x.el), 1);
                    S.design.pages[target].elements.push(x.el);
                });
            });
            S.page = target;
            select(ids);
            return;
        }
        if (!list.length) return;
        beginSession(S.sel.join(',') + '|' + prop);
        list.forEach(function (x) {
            var el = x.el;
            if (prop === 'options') el.options = String(value).split('\n').map(function (s) { return s.trim(); }).filter(Boolean).slice(0, 60);
            else if (prop === 'columns') el.columns = Number(value) || 1;
            else if (prop === 'x' || prop === 'y' || prop === 'w' || prop === 'h') { if (value != null) el[prop] = Math.round(prop === 'w' ? Math.max(8, value) : prop === 'h' ? Math.max(6, value) : value); }
            else if (prop.indexOf('style.') === 0) {
                var k = prop.slice(6);
                if (/color|background/i.test(k)) value = value === '' ? '' : F.safeColor(value, getPath(el, prop));
                if (value === null) return;
                setPath(el, prop, value);
            } else el[prop] = value;
        });
        dirty();
    }

    function bindProps() {
        var box = $('#rfbProps');
        box.addEventListener('input', function (e) {
            var t = e.target, prop = t.getAttribute('data-prop');
            if (!prop || !S.can.edit) return;
            if (t.tagName === 'SELECT') return;
            var v = readInput(t);
            if (t.type === 'color') { var mate = t.parentNode.querySelector('.rfb-input[data-prop="' + prop + '"]'); if (mate) mate.value = v; }
            else if (t.closest('.rfb-color')) { var pick = t.parentNode.querySelector('input[type=color]'); if (pick && /^#[0-9a-f]{3,6}$/i.test(v)) pick.value = hex6(v); }
            if (t.type === 'checkbox') return;
            applyProp(prop, v, true);
        });
        box.addEventListener('change', function (e) {
            var t = e.target, prop = t.getAttribute('data-prop');
            if (!prop || !S.can.edit) return;
            if (t.tagName === 'SELECT' || t.type === 'checkbox') {
                applyProp(prop, t.tagName === 'SELECT' ? (t.type === 'select-one' && /^(columns)$/.test(prop) ? Number(t.value) : t.value) : t.checked, false);
                S.propSession = '';
                if (prop === 'page.size' || prop === 'repeat' || prop === 'page-move' || prop === 'design.audience') renderProps();
                if (prop === 'design.audience') renderPicker();
                if (prop === 'page.size') fitZoom();
            }
        });
        box.addEventListener('focusout', function () { S.propSession = ''; });
    }

    function propAction(act, t) {
        var list = selected();
        var prop = t.getAttribute('data-prop');
        switch (act) {
            case 'toggle':
                if (!list.length) return;
                var on = !getPath(list[0].el, prop);
                change(function () { list.forEach(function (x) { setPath(x.el, prop, on); }); });
                return;
            case 'set':
                change(function () { list.forEach(function (x) { setPath(x.el, prop, t.getAttribute('data-val')); }); });
                return;
            case 'swatch':
                var val = t.getAttribute('data-val');
                if (prop.indexOf('page.') === 0) change(function () { S.design.page[prop.slice(5)] = val; });
                else change(function () { list.forEach(function (x) { setPath(x.el, prop, val); }); });
                return;
            case 'dup': return duplicateSelection();
            case 'del': return deleteSelection();
            case 'lock': change(function () { list.forEach(function (x) { x.el.locked = !x.el.locked; }); }); renderOverlay(); return;
            case 'front': case 'back': case 'forward': case 'backward': return reorder(act);
            case 'center-h': change(function () { list.forEach(function (x) { x.el.x = Math.round((pageSize().w - x.el.w) / 2); }); }); return;
            case 'full-width': change(function () { var m = S.design.page.margin; list.forEach(function (x) { x.el.x = m; x.el.w = pageSize().w - m * 2; }); }); return;
            case 'pick-image': return pickImage(list[0] && list[0].el.id);
            case 'clear-image': change(function () { list[0].el.src = ''; }); return;
            case 'go-page': S.page = Number(t.getAttribute('data-page')); renderCanvas(); renderProps(); scrollToPage(S.page); return;
            case 'add-page': change(function () { S.design.pages.splice(S.page + 1, 0, { id: F.uid('pg'), elements: [] }); }); S.page += 1; renderCanvas(); renderProps(); scrollToPage(S.page); return;
            case 'dup-page':
                change(function () {
                    var copy = clone(S.design.pages[S.page]); copy.id = F.uid('pg');
                    copy.elements.forEach(function (el) { el.id = F.uid('el'); delete el.key; el.repeat = false; });
                    S.design.pages.splice(S.page + 1, 0, copy);
                });
                S.page += 1; renderCanvas(); renderProps(); scrollToPage(S.page); return;
            case 'page-up': case 'page-down':
                var to = S.page + (act === 'page-up' ? -1 : 1);
                if (to < 0 || to >= S.design.pages.length) return;
                change(function () { var pg = S.design.pages.splice(S.page, 1)[0]; S.design.pages.splice(to, 0, pg); });
                S.page = to; renderCanvas(); renderProps(); return;
            case 'del-page':
                if (S.design.pages.length < 2) return notify('A form needs at least one page.', 'warning');
                var count = S.design.pages[S.page].elements.length;
                var go = function () { change(function () { S.design.pages.splice(S.page, 1); }); S.page = Math.max(0, S.page - 1); S.sel = []; renderCanvas(); renderProps(); };
                if (!count) return go();
                return confirmDialog('Delete page ' + (S.page + 1) + '?', 'It has ' + count + ' item' + (count === 1 ? '' : 's') + ' on it. You can undo this.', 'Delete page', go);
            case 'align-left': case 'align-center': case 'align-right': case 'align-top': case 'align-middle': case 'align-bottom':
                return alignSelection(act.slice(6));
            case 'dist-h': case 'dist-v': return distribute(act === 'dist-h');
            case 'same-w': case 'same-h':
                var k = act === 'same-w' ? 'w' : 'h', v = list[0].el[k];
                change(function () { list.forEach(function (x) { x.el[k] = v; }); }); return;
        }
    }
    function reorder(how) {
        var x = selected()[0];
        if (!x) return;
        change(function () {
            var arr = S.design.pages[x.page].elements, i = arr.indexOf(x.el);
            arr.splice(i, 1);
            var to = how === 'front' ? arr.length : how === 'back' ? 0 : how === 'forward' ? Math.min(arr.length, i + 1) : Math.max(0, i - 1);
            arr.splice(to, 0, x.el);
        }, true);
        renderOverlay();
    }
    function alignSelection(side) {
        var list = selected().filter(function (x) { return !x.el.locked; });
        if (list.length < 2) return;
        var b = bounds(list.map(function (x) { return x.el; }));
        change(function () {
            list.forEach(function (x) {
                var e = x.el;
                if (side === 'left') e.x = b.x;
                if (side === 'right') e.x = b.x + b.w - e.w;
                if (side === 'center') e.x = Math.round(b.x + b.w / 2 - e.w / 2);
                if (side === 'top') e.y = b.y;
                if (side === 'bottom') e.y = b.y + b.h - e.h;
                if (side === 'middle') e.y = Math.round(b.y + b.h / 2 - e.h / 2);
            });
        }, true);
        renderOverlay();
    }
    function distribute(horizontal) {
        var list = selected().filter(function (x) { return !x.el.locked; }).map(function (x) { return x.el; });
        if (list.length < 3) return notify('Select three or more items to space them evenly.', 'info');
        var k = horizontal ? 'x' : 'y', s = horizontal ? 'w' : 'h';
        list.sort(function (a, b) { return a[k] - b[k]; });
        var first = list[0], last = list[list.length - 1];
        var total = list.reduce(function (t, e) { return t + e[s]; }, 0);
        var gap = (last[k] + last[s] - first[k] - total) / (list.length - 1);
        change(function () {
            var pos = first[k];
            list.forEach(function (e) { e[k] = Math.round(pos); pos += e[s] + gap; });
        }, true);
        renderOverlay();
    }
    function scrollToPage(i) {
        var w = $('.rfb-pagewrap[data-page="' + i + '"]', $('#rfbCanvas'));
        if (w) w.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }

    // Images are shrunk to at most 1200px and kept in the form.
    function pickImage(id) {
        if (!id) return;
        var input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/png,image/jpeg,image/gif,image/webp';
        input.onchange = function () {
            var file = input.files && input.files[0];
            if (!file) return;
            if (file.size > 8 * 1024 * 1024) return notify('That image is larger than 8 MB. Please pick a smaller one.', 'warning');
            var reader = new FileReader();
            reader.onload = function () {
                var img = new Image();
                img.onload = function () {
                    var max = 1200, scale = Math.min(1, max / Math.max(img.width, img.height));
                    var c = document.createElement('canvas');
                    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
                    var ctx = c.getContext('2d');
                    ctx.drawImage(img, 0, 0, c.width, c.height);
                    var png = c.toDataURL('image/png'), jpg = c.toDataURL('image/jpeg', 0.86);
                    var src = png.length <= jpg.length * 1.3 ? png : jpg;
                    if (src.length > 700000) src = c.toDataURL('image/jpeg', 0.7);
                    var x = find(id);
                    if (!x) return;
                    change(function () {
                        x.el.src = src;
                        // Keep the image's shape inside the box the person drew.
                        var ratio = c.width / c.height;
                        if (x.el.w / x.el.h > ratio) x.el.w = Math.round(x.el.h * ratio); else x.el.h = Math.round(x.el.w / ratio);
                    });
                };
                img.onerror = function () { notify('That file couldn’t be read as an image.', 'warning'); };
                img.src = reader.result;
            };
            reader.readAsDataURL(file);
        };
        input.click();
    }

    // ---------------- dialogs ----------------
    function modal(title, body, foot, cls) {
        var back = document.createElement('div');
        back.className = 'rfb-modal-back';
        back.setAttribute('data-rd-keep-colors', '1');
        back.innerHTML = '<div class="rfb-modal ' + (cls || '') + '" role="dialog" aria-modal="true" aria-label="' + esc(title) + '"><div class="rfb-modal-head"><h3>' + esc(title) + '</h3><button class="rfb-x" type="button" data-close aria-label="Close" data-rd-btn="skip"><i class="fas fa-xmark"></i></button></div>' +
            '<div class="rfb-modal-body">' + body + '</div>' + (foot ? '<div class="rfb-modal-foot">' + foot + '</div>' : '') + '</div>';
        document.body.appendChild(back);
        function close() { back.remove(); document.removeEventListener('keydown', onEsc, true); }
        function onEsc(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }
        document.addEventListener('keydown', onEsc, true);
        back.addEventListener('mousedown', function (e) { if (e.target === back) close(); });
        back.addEventListener('click', function (e) { if (e.target.closest('[data-close]')) close(); });
        return { el: back, close: close, q: function (s) { return back.querySelector(s); } };
    }
    function mbtn(id, label, cls) { return '<button type="button" class="rfb-btn ' + (cls || '') + '" data-m="' + id + '" data-rd-btn="skip">' + label + '</button>'; }
    function confirmDialog(title, text, okLabel, onOk) {
        var m = modal(title, '<p style="margin:0">' + esc(text) + '</p>', mbtn('cancel', 'Cancel') + mbtn('ok', esc(okLabel), 'danger'));
        m.q('[data-m="cancel"]').onclick = m.close;
        m.q('[data-m="ok"]').onclick = function () { m.close(); onOk(); };
    }

    function newFormDialog() {
        var office = typeof S.opts.office === 'function' ? S.opts.office() : {};
        var cards = T.list.map(function (t) { return '<button type="button" class="rfb-card" data-tpl="' + t.id + '" data-rd-btn="skip"><i class="fas ' + t.icon + '"></i><strong>' + esc(t.name) + (t.audience === 'employee' ? ' <span class="rfb-tag">Onboarding</span>' : '') + '</strong><span>' + esc(t.description) + '</span></button>'; }).join('');
        var m = modal('New form', '<p class="rfb-note" style="margin:0 0 12px">Start from a dental template and change anything you like. The wording is a starting point — have consent and privacy wording checked for your office.</p><div class="rfb-gallery">' + cards + '</div>', '', 'wide');
        m.el.addEventListener('click', function (e) {
            var c = e.target.closest('[data-tpl]');
            if (!c) return;
            m.close();
            var d = T.build(c.getAttribute('data-tpl'), office);
            addForm(d).then(function () { setSave('Saved'); }).catch(function (err) { setSave('Not saved', true); notify('Couldn’t save the new form: ' + err.message, 'error'); });
        });
    }
    function duplicateForm() {
        if (!S.design) return;
        flushSave();
        var d = clone(S.design);
        d.name = (d.name || 'Form') + ' (copy)';
        addForm(d).catch(function (err) { notify('Couldn’t save the copy: ' + err.message, 'error'); });
    }
    function deleteFormDialog() {
        var cur = current();
        if (!cur) return;
        confirmDialog('Delete “' + (cur.design.name || 'this form') + '”?', 'Forms already sent to patients are kept, with their answers, under Sent to patients.', 'Delete form', function () {
            api('DELETE', 'patient-forms?key=' + encodeURIComponent(cur.key)).then(function () {
                S.forms = S.forms.filter(function (x) { return x.key !== cur.key; });
                S.pendingSave = false; clearTimeout(S.saveTimer);
                renderPicker();
                if (S.forms.length) openForm(S.forms[0].key); else emptyState();
                notify('Form deleted.', 'success');
            }).catch(function (err) { notify('Couldn’t delete it: ' + err.message, 'error'); });
        });
    }

    function previewDialog(design) {
        design = design || S.design;
        if (!design) return;
        var values = {};
        var m = modal('Preview: ' + (design.name || 'Form'), '<div class="rfb-preview-tools"><div class="rfb-tabs"><button class="rfb-tab on" data-view="flow" type="button" data-rd-btn="skip"><i class="fas fa-mobile-screen"></i> Phone</button><button class="rfb-tab" data-view="paper" type="button" data-rd-btn="skip"><i class="fas fa-file"></i> Paper</button></div>' +
            '<span class="rfb-note">Try filling it in. Nothing is saved or sent.</span><span class="rfb-spacer"></span>' + mbtn('check', '<i class="fas fa-check"></i> Check answers') + '</div><div id="rfbPrevMsg"></div><div class="rfb-preview flow" id="rfbPrev"></div>', '', 'full');
        var view = 'flow';
        function draw() {
            var box = m.q('#rfbPrev');
            box.className = 'rfb-preview ' + view;
            box.innerHTML = '<div class="' + (view === 'flow' ? 'rfb-phone' : '') + '"></div>';
            var inner = box.firstChild;
            F.render(inner, design, { mode: 'fill', layout: view, values: values });
            if (view === 'flow' && design.intro) inner.querySelector('.rdf-flow').insertAdjacentHTML('afterbegin', '<div class="rfb-note" style="font-size:14px">' + esc(design.intro) + '</div>');
        }
        m.el.addEventListener('click', function (e) {
            var v = e.target.closest('[data-view]');
            if (v) { view = v.getAttribute('data-view'); m.el.querySelectorAll('[data-view]').forEach(function (b) { b.classList.toggle('on', b === v); }); draw(); }
            if (e.target.closest('[data-m="check"]')) {
                var problems = F.validate(design, values);
                m.q('#rfbPrevMsg').innerHTML = problems.length ? '<div class="rfb-warn"><b>' + problems.length + ' to fix:</b><br>' + problems.slice(0, 8).map(function (p) { return esc(p.message); }).join('<br>') + (problems.length > 8 ? '<br>…' : '') + '</div>' : '<div class="rfb-ok"><i class="fas fa-check"></i> Everything needed is filled in.</div>';
            }
        });
        draw();
    }

    function printDesign(design, values, title) {
        if (!design) return;
        var frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
        document.body.appendChild(frame);
        var doc = frame.contentWindow.document;
        doc.open(); doc.write(F.printDocument(design, { values: values, title: title })); doc.close();
        var printed = false;
        function go() {
            if (printed) return;
            printed = true;
            try { frame.contentWindow.focus(); frame.contentWindow.print(); } catch (_) {}
            setTimeout(function () { frame.remove(); }, 60000);
        }
        var fonts = doc.fonts && doc.fonts.ready;
        setTimeout(function () { (fonts ? fonts.then(go, go) : go()); }, 300);
        setTimeout(go, 2500);
    }

    // ---------------- sending ----------------
    function linkFor(token) { return root.location.origin + '/form.html#' + token; }
    function sendDialog(prefill) {
        if (!S.can.send) return;
        var patientForms = S.forms.filter(function (f) { return f.design.audience !== 'employee'; });
        if (!patientForms.length) return notify(S.forms.length ? 'Your forms are all for new employees. Send those from Team › Start onboarding.' : 'Create a form first.', 'info');
        if (!prefill && S.design && S.design.audience === 'employee') notify('This form is for new employees: send it from Team › Start onboarding. Choose a patient form here.', 'info');
        flushSave();
        var opts = patientForms.map(function (f) { return '<option value="' + esc(f.key) + '"' + (f.key === (prefill && prefill.formKey || S.formKey) ? ' selected' : '') + '>' + esc(f.design.name || 'Untitled form') + '</option>'; }).join('');
        var body = '<div class="rfb-f"><label>Form</label><select class="rfb-select" id="rfbSendForm">' + opts + '</select></div>' +
            '<div class="rfb-f"><label>Patient name</label><input class="rfb-input" id="rfbSendName" maxlength="200" placeholder="First and last name" value="' + esc(prefill && prefill.patientName || '') + '"></div>' +
            '<div class="rfb-row"><div class="rfb-f"><label>Link works for</label><select class="rfb-select" id="rfbSendDays"><option value="3">3 days</option><option value="7" selected>7 days</option><option value="14">14 days</option><option value="30">30 days</option></select></div><div></div></div>' +
            '<div class="rfb-f"><label>Note for the office (the patient doesn’t see it)</label><input class="rfb-input" id="rfbSendNote" maxlength="500" placeholder="e.g. New patient, visit on Friday"></div>' +
            '<p class="rfb-note">You’ll get a private link and a QR code to text or email to the patient. It works once: after the patient sends the form, the link stops working.</p><div id="rfbSendMsg"></div>';
        var m = modal('Send a form to a patient', body, mbtn('cancel', 'Cancel') + mbtn('create', '<i class="fas fa-link"></i> Create link', 'primary'));
        m.q('[data-m="cancel"]').onclick = m.close;
        setTimeout(function () { m.q('#rfbSendName').focus(); }, 30);
        m.q('[data-m="create"]').onclick = function () {
            var name = m.q('#rfbSendName').value.trim();
            if (!name) { m.q('#rfbSendMsg').innerHTML = '<div class="rfb-err">Enter the patient’s name so you can find their answers later.</div>'; return; }
            var b = this; b.disabled = true;
            var formKey = m.q('#rfbSendForm').value;
            var f = S.forms.filter(function (x) { return x.key === formKey; })[0];
            var go = function () {
                return api('POST', 'patient-form-requests', { formKey: formKey, patientName: name, note: m.q('#rfbSendNote').value.trim(), expiresDays: Number(m.q('#rfbSendDays').value) || 7 });
            };
            // Make sure the latest version of the form is on the server first.
            (f ? saveForm(f) : Promise.resolve()).then(go).then(function (r) {
                m.close();
                showLink(r.token, r.expiresAt, name, f ? f.design.name : '');
                loadRequests();
            }).catch(function (err) {
                b.disabled = false;
                m.q('#rfbSendMsg').innerHTML = '<div class="rfb-err">' + (err.status === 503 ? 'Patient forms aren’t set up on the server yet (run database/patient-forms-migration.sql).' : 'Couldn’t create the link: ' + esc(err.message)) + '</div>';
            });
        };
    }
    function showLink(token, expiresAt, patient, formName) {
        var url = linkFor(token), qr = '';
        try { qr = Q.svg(url, { size: 180 }); } catch (_) { qr = ''; }
        var body = '<div class="rfb-ok"><i class="fas fa-circle-check" style="margin-top:2px"></i><div><b>Link ready for ' + esc(patient) + '</b><br>' + esc(formName || 'Form') + ' · works until ' + esc(fmtDate(expiresAt)) + ', once.</div></div>' +
            '<div class="rfb-f"><label>Private link</label><div class="rfb-link"><input class="rfb-input" id="rfbLink" readonly value="' + esc(url) + '">' + mbtn('copy', '<i class="fas fa-copy"></i> Copy', 'primary') + '</div></div>' +
            (qr ? '<div class="rfb-qr">' + qr + '<div><b>Or let them scan it</b><p class="rfb-note" style="margin:4px 0 8px">At the front desk, the patient can scan this with their phone camera.</p>' + mbtn('print-qr', '<i class="fas fa-print"></i> Print QR code') + '</div></div>' : '') +
            '<p class="rfb-note" style="margin-top:12px">For privacy, this link is shown only now. If it gets lost, use <b>New link</b> under Sent to patients.</p>';
        var m = modal('Send this link to the patient', body, mbtn('open', '<i class="fas fa-arrow-up-right-from-square"></i> Open it') + mbtn('done', 'Done', 'primary'));
        m.q('[data-m="done"]').onclick = m.close;
        m.q('[data-m="open"]').onclick = function () { root.open(url, '_blank', 'noopener'); };
        m.q('[data-m="copy"]').onclick = function () {
            var input = m.q('#rfbLink'), b = this;
            var done = function () { b.innerHTML = '<i class="fas fa-check"></i> Copied'; setTimeout(function () { b.innerHTML = '<i class="fas fa-copy"></i> Copy'; }, 1800); };
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, function () { input.select(); try { document.execCommand('copy'); done(); } catch (_) {} });
            else { input.select(); try { document.execCommand('copy'); done(); } catch (_) {} }
        };
        var pq = m.q('[data-m="print-qr"]');
        if (pq) pq.onclick = function () {
            var w = root.open('', '_blank', 'width=480,height=600');
            if (!w) return;
            w.document.write('<!DOCTYPE html><html><head><title>Form QR code</title></head><body style="font-family:Arial,sans-serif;text-align:center;padding:40px">' +
                '<h2 style="margin:0 0 6px">' + esc(formName || 'Patient form') + '</h2><p style="margin:0 0 20px;color:#555">Scan with your phone camera to fill it in.</p>' + Q.svg(url, { size: 300 }) +
                '<script>setTimeout(function(){print()},300)<\/script></body></html>');
            w.document.close();
        };
    }

    // ---------------- sent forms ----------------
    function statusOf(r) {
        if (r.reviewedAt) return 'reviewed';
        if (r.submittedAt) return 'submitted';
        if (r.status === 'cancelled') return 'cancelled';
        if (r.expiresAt && new Date(r.expiresAt) < new Date()) return 'expired';
        if (r.openedAt) return 'opened';
        return 'waiting';
    }
    var STATUS_LABEL = { waiting: 'Not opened yet', opened: 'Opened', submitted: 'Answers in', reviewed: 'Reviewed', expired: 'Link expired', cancelled: 'Cancelled' };
    function loadRequests(quiet) {
        if (!(S.can.send || S.can.answers)) return Promise.resolve();
        return api('GET', 'patient-form-requests').then(function (rows) {
            S.requests = Array.isArray(rows) ? rows : [];
            updateBadge();
            if (S.tab === 'sent') renderInbox();
        }).catch(function (err) {
            if (!quiet && S.tab === 'sent') $('#rfbInbox').innerHTML = '<div class="rfb-empty"><div class="rfb-err">' + (err.status === 503 ? 'Patient forms aren’t set up on the server yet.' : 'Couldn’t load sent forms: ' + esc(err.message)) + '</div></div>';
        });
    }
    function updateBadge() {
        var n = S.requests.filter(function (r) { return statusOf(r) === 'submitted'; }).length;
        var b = $('#rfbBadge');
        if (b) b.textContent = n ? String(n) : '';
    }
    function renderInbox() {
        var box = $('#rfbInbox');
        if (!box) return;
        var q = S.search.trim().toLowerCase();
        var rows = S.requests.filter(function (r) {
            var st = statusOf(r);
            if (S.filter === 'waiting' && !(st === 'waiting' || st === 'opened')) return false;
            if (S.filter !== 'all' && S.filter !== 'waiting' && st !== S.filter) return false;
            if (q && (String(r.patientName || '') + ' ' + String(r.formName || '')).toLowerCase().indexOf(q) === -1) return false;
            return true;
        });
        var filters = [['all', 'All'], ['waiting', 'Waiting'], ['submitted', 'Answers in'], ['reviewed', 'Reviewed'], ['expired', 'Expired'], ['cancelled', 'Cancelled']];
        var html = '<div class="rfb-inbox-tools"><input class="rfb-input" id="rfbSearch" placeholder="Search patient or form" value="' + esc(S.search) + '">' +
            '<select class="rfb-select" id="rfbFilter">' + filters.map(function (x) { return '<option value="' + x[0] + '"' + (S.filter === x[0] ? ' selected' : '') + '>' + x[1] + '</option>'; }).join('') + '</select>' +
            '<span class="rfb-spacer"></span><button class="rfb-btn" type="button" data-inbox="refresh" data-rd-btn="skip"><i class="fas fa-rotate"></i> Refresh</button>' +
            (S.can.send ? '<button class="rfb-btn primary" type="button" data-act="send" data-rd-btn="skip"><i class="fas fa-paper-plane"></i> Send to patient</button>' : '') + '</div>';
        if (!S.requests.length) html += '<div class="rfb-empty">No forms sent yet. Use <b>Send to patient</b> to make a private link for a patient.</div>';
        else if (!rows.length) html += '<div class="rfb-empty">Nothing matches.</div>';
        else {
            html += '<div class="rfb-table-wrap"><table class="rfb-table"><thead><tr><th>Patient</th><th>Form</th><th>Sent</th><th>Status</th><th></th></tr></thead><tbody>' + rows.map(function (r) {
                var st = statusOf(r), acts = '';
                if ((st === 'submitted' || st === 'reviewed') && S.can.answers) acts += '<button class="rfb-btn primary" type="button" data-inbox="view" data-key="' + esc(r.key) + '" data-rd-btn="skip"><i class="fas fa-eye"></i> View</button> ';
                if (st !== 'submitted' && st !== 'reviewed' && S.can.send) acts += '<button class="rfb-btn" type="button" data-inbox="newlink" data-key="' + esc(r.key) + '" data-rd-btn="skip"><i class="fas fa-link"></i> New link</button> ';
                if ((st === 'waiting' || st === 'opened') && S.can.send) acts += '<button class="rfb-btn" type="button" data-inbox="cancel" data-key="' + esc(r.key) + '" data-rd-btn="skip">Cancel link</button> ';
                if (S.can.del) acts += '<button class="rfb-btn icon danger" type="button" data-inbox="delete" data-key="' + esc(r.key) + '" title="Delete" aria-label="Delete" data-rd-btn="skip"><i class="fas fa-trash"></i></button>';
                var when = st === 'submitted' || st === 'reviewed' ? 'Sent back ' + fmtDate(r.submittedAt) : st === 'opened' ? 'Opened ' + fmtDate(r.openedAt) : st === 'expired' ? 'Expired ' + fmtDate(r.expiresAt) : st === 'waiting' ? 'Link works until ' + fmtDate(r.expiresAt) : '';
                return '<tr><td><b>' + esc(r.patientName) + '</b>' + (r.note ? '<div class="rfb-sub">' + esc(r.note) + '</div>' : '') + '</td><td>' + esc(r.formName) + '</td>' +
                    '<td>' + esc(fmtDate(r.createdDate)) + (r.createdByName ? '<div class="rfb-sub">by ' + esc(r.createdByName) + '</div>' : '') + '</td>' +
                    '<td><span class="rfb-chip ' + st + '">' + STATUS_LABEL[st] + '</span><div class="rfb-sub">' + esc(when) + '</div></td><td class="rfb-acts" data-crud-menu-enhanced="1">' + acts + '</td></tr>';
            }).join('') + '</tbody></table></div>';
        }
        box.innerHTML = html;
        var s = $('#rfbSearch', box);
        s.addEventListener('input', function () { S.search = s.value; var pos = s.selectionStart; renderInbox(); var n = $('#rfbSearch'); n.focus(); try { n.setSelectionRange(pos, pos); } catch (_) {} });
        $('#rfbFilter', box).addEventListener('change', function (e) { S.filter = e.target.value; renderInbox(); });
        box.onclick = function (e) {
            var b = e.target.closest('[data-inbox]');
            if (!b) return;
            var key = b.getAttribute('data-key'), what = b.getAttribute('data-inbox');
            var r = S.requests.filter(function (x) { return x.key === key; })[0];
            if (what === 'refresh') return loadRequests();
            if (!r) return;
            if (what === 'view') return viewAnswers(r);
            if (what === 'newlink') return newLink(r);
            if (what === 'cancel') return confirmDialog('Cancel this link?', 'The patient won’t be able to open the form. You can make a new link later.', 'Cancel link', function () { updateRequest(r, { action: 'cancel' }); });
            if (what === 'delete') return confirmDialog('Delete this for ' + r.patientName + '?', (r.submittedAt ? 'The patient’s answers will be deleted too. ' : '') + 'This can’t be undone.', 'Delete', function () {
                api('DELETE', 'patient-form-requests/' + encodeURIComponent(r.key)).then(function () { S.requests = S.requests.filter(function (x) { return x.key !== r.key; }); updateBadge(); renderInbox(); notify('Deleted.', 'success'); })
                    .catch(function (err) { notify('Couldn’t delete it: ' + err.message, 'error'); });
            });
        };
    }
    function updateRequest(r, body) {
        return api('PUT', 'patient-form-requests/' + encodeURIComponent(r.key), body).then(function (res) {
            loadRequests();
            return res;
        }).catch(function (err) { notify('Couldn’t change it: ' + err.message, 'error'); throw err; });
    }
    function newLink(r) {
        var m = modal('New link for ' + r.patientName, '<p style="margin:0 0 10px">The old link stops working and a new one is made.</p><div class="rfb-row"><div class="rfb-f"><label>New link works for</label><select class="rfb-select" id="rfbNewDays"><option value="3">3 days</option><option value="7" selected>7 days</option><option value="14">14 days</option><option value="30">30 days</option></select></div><div></div></div>',
            mbtn('cancel', 'Cancel') + mbtn('ok', '<i class="fas fa-link"></i> Make new link', 'primary'));
        m.q('[data-m="cancel"]').onclick = m.close;
        m.q('[data-m="ok"]').onclick = function () {
            var days = Number(m.q('#rfbNewDays').value) || 7;
            m.close();
            updateRequest(r, { action: 'newLink', expiresDays: days }).then(function (res) { if (res && res.token) showLink(res.token, res.expiresAt, r.patientName, r.formName); });
        };
    }
    function viewAnswers(r) {
        var m = modal(r.patientName + ' — ' + r.formName, '<div class="rfb-empty">Loading…</div>', '', 'full');
        api('GET', 'patient-form-requests/' + encodeURIComponent(r.key)).then(function (full) {
            var design = F.normalizeDesign(full.design), values = full.answers || {};
            var reviewed = !!full.reviewedAt;
            var rows = F.answerRows(design, values).map(function (a) {
                var v = a.key ? values[a.key] : null;
                var text = v && typeof v === 'object' && v.key
                    ? '<button type="button" class="rdf-file-open" data-open-file="' + esc(a.key) + '">&#128206; ' + esc(a.text) + '</button>'
                    : (a.text ? esc(a.text) : '<span class="rfb-sub">—</span>');
                return '<div><b>' + esc(a.label) + '</b><span>' + text + '</span></div>';
            }).join('');
            m.q('.rfb-modal-body').innerHTML = '<div class="rfb-preview-tools"><span class="rfb-chip ' + statusOf(full) + '">' + STATUS_LABEL[statusOf(full)] + '</span><span class="rfb-note">Sent back ' + esc(fmtDate(full.submittedAt)) +
                (full.reviewedAt ? ' · reviewed ' + esc(fmtDate(full.reviewedAt)) + (full.reviewedByName ? ' by ' + esc(full.reviewedByName) : '') : '') + '</span><span class="rfb-spacer"></span>' +
                mbtn('print', '<i class="fas fa-print"></i> Print') + mbtn('review', reviewed ? 'Mark as not reviewed' : '<i class="fas fa-check"></i> Mark reviewed', reviewed ? '' : 'primary') + '</div>' +
                '<div class="rfb-answers"><div class="rfb-preview" id="rfbAnsPaper"></div><div class="rfb-answer-list">' + rows + '</div></div>';
            var paper = m.q('#rfbAnsPaper');
            F.render(paper, design, { mode: 'view', layout: 'paper', values: values, onOpenFile: function (v) { F.openFile(v); } });
            m.q('.rfb-answer-list').addEventListener('click', function (e) {
                var b = e.target && e.target.closest && e.target.closest('[data-open-file]');
                if (b) F.openFile(values[b.getAttribute('data-open-file')]);
            });
            var fit = function () { var w = paper.clientWidth - 36; var z = Math.min(1, w / F.pageSize(design).w); var pages = paper.querySelector('.rdf-pages'); if (pages) pages.style.zoom = z; };
            fit();
            m.q('[data-m="print"]').onclick = function () { printDesign(design, values, r.patientName + ' — ' + r.formName); };
            m.q('[data-m="review"]').onclick = function () {
                updateRequest(r, { action: reviewed ? 'unreviewed' : 'reviewed' }).then(function () { m.close(); notify(reviewed ? 'Marked as not reviewed.' : 'Marked reviewed.', 'success'); });
            };
        }).catch(function (err) {
            m.q('.rfb-modal-body').innerHTML = '<div class="rfb-err">Couldn’t open the answers: ' + esc(err.message) + '</div>';
        });
    }

    root.RDFormsBuilder = {
        mount: mount,
        refreshPermissions: function (can) { if (S) refreshPermissions({ can: can }); },
        convertLegacy: convertLegacy,
        _state: function () { return S; }
    };
})(typeof window !== 'undefined' ? window : this);
