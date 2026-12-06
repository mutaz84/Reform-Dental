/* office-plan.js - office plan can be an image or a PDF.
   - rdOfficePlanMediaHtml(url, maxHeight): HTML that shows the saved plan (image or PDF)
   - Clinic Setup: live preview under "Upload Image or PDF", like the clinic logo */
(function () {
    'use strict';

    var blobCache = {};

    function isPdfUrl(url) {
        var u = String(url || '');
        return /^data:application\/pdf/i.test(u) || /\.pdf(\?|#|$)/i.test(u);
    }

    // Chrome won't show data: PDFs in a frame, so turn them into blob: URLs once.
    function pdfViewUrl(url) {
        var u = String(url || '');
        if (!/^data:application\/pdf/i.test(u)) return u;
        if (blobCache[u]) return blobCache[u];
        try {
            var b64 = u.split(',')[1] || '';
            var bin = atob(b64);
            var bytes = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            var blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
            blobCache[u] = blobUrl;
            return blobUrl;
        } catch (_) {
            return u;
        }
    }

    function esc(v) {
        return String(v || '').replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function mediaHtml(url, maxHeight) {
        var u = String(url || '');
        var h = maxHeight || '46vh';
        if (!u) return '';
        if (/^data:application\/pdf/i.test(u) || /\.pdf(\?|#|$)/i.test(u)) {
            var view = pdfViewUrl(u);
            return '<div class="rd-plan-pdf">' +
                '<iframe src="' + esc(view) + '#view=FitH" title="Office plan (PDF)" style="width:100%;height:' + h + ';border:0;border-radius:8px;background:#fff;"></iframe>' +
                '<div style="margin-top:6px;text-align:right;font-size:12px;"><a href="' + esc(view) + '" target="_blank" rel="noopener" style="color:#0f5e75;font-weight:700;text-decoration:none;">' +
                '<i class="fas fa-external-link-alt" style="margin-right:4px;"></i>Open PDF</a></div></div>';
        }
        return '<img src="' + esc(u) + '" alt="Office Plan" style="max-width:100%;max-height:' + h + ';object-fit:contain;border-radius:8px;cursor:pointer;" onclick="viewFullScreenImage(this)">';
    }

    function showPreview(url, note) {
        var box = document.getElementById('clinicEditPlanPreview');
        if (!box) return;
        if (!url) { box.style.display = 'none'; box.innerHTML = ''; return; }
        box.innerHTML =
            '<div style="font-size:12px;font-weight:700;color:var(--text-secondary,#64748b);margin-bottom:6px;">' + esc(note || 'Current evacuation plan') + '</div>' +
            '<div style="background:var(--bg-secondary,#f8fafc);border:1px solid var(--border-color,#e2e8f0);border-radius:8px;padding:8px;text-align:center;">' +
            mediaHtml(url, '34vh') + '</div>';
        box.style.display = '';
    }

    function wireUpload() {
        var input = document.getElementById('clinicEditPlanUpload');
        if (!input || input.dataset.rdPlanPreview === '1') return;
        input.dataset.rdPlanPreview = '1';
        input.addEventListener('change', function () {
            var file = input.files && input.files[0];
            if (!file) return;
            var isPdf = String(file.type || '').toLowerCase() === 'application/pdf' || /\.pdf$/i.test(file.name || '');
            var isImg = String(file.type || '').indexOf('image/') === 0;
            if (!isPdf && !isImg) {
                showPreview('', '');
                if (typeof window.showNotification === 'function') window.showNotification('Please choose an image or a PDF for the office plan.', 'error');
                return;
            }
            if (isPdf) {
                var url = URL.createObjectURL(file);
                var box = document.getElementById('clinicEditPlanPreview');
                if (box) {
                    box.innerHTML =
                        '<div style="font-size:12px;font-weight:700;color:var(--text-secondary,#64748b);margin-bottom:6px;">Preview (not saved yet): ' + esc(file.name) + '</div>' +
                        '<div style="background:var(--bg-secondary,#f8fafc);border:1px solid var(--border-color,#e2e8f0);border-radius:8px;padding:8px;">' +
                        '<iframe src="' + url + '#view=FitH" title="Office plan preview" style="width:100%;height:34vh;border:0;border-radius:8px;background:#fff;"></iframe></div>';
                    box.style.display = '';
                }
                return;
            }
            var reader = new FileReader();
            reader.onload = function () { showPreview(String(reader.result || ''), 'Preview (not saved yet): ' + file.name); };
            reader.readAsDataURL(file);
        });
    }

    // ---------- Print the Emergency Evacuation Plan ----------
    function currentPlanUrl() {
        var input = document.getElementById('clinicEditPlanUpload');
        var file = input && input.files && input.files[0];
        if (file) return { url: URL.createObjectURL(file), pdf: /pdf/i.test(file.type) || /\.pdf$/i.test(file.name || ''), unsaved: true };
        var plan = window.currentOfficeInfo || (typeof currentOfficeInfo !== 'undefined' ? currentOfficeInfo : null) || {};
        var u = String(plan.imageUrl || '');
        if (!u) return null;
        return { url: /^data:application\/pdf/i.test(u) ? pdfViewUrl(u) : u, pdf: isPdfUrl(u), unsaved: false };
    }

    function printEvacuationPlan() {
        var p = currentPlanUrl();
        if (!p) {
            if (typeof window.showNotification === 'function') window.showNotification('Upload the evacuation plan first, then print it.', 'warning');
            return;
        }
        if (p.pdf) {
            // Let the browser's PDF viewer print it.
            var w = window.open(p.url, '_blank');
            if (!w && typeof window.showNotification === 'function') window.showNotification('Allow pop-ups to print the plan.', 'warning');
            return;
        }
        var clinic = '';
        try { clinic = (document.getElementById('newOfficeName') || {}).value || ''; } catch (_) {}
        var notes = (document.getElementById('clinicEditPlanDescription') || {}).value || '';
        var win = window.open('', '_blank');
        if (!win) { if (typeof window.showNotification === 'function') window.showNotification('Allow pop-ups to print the plan.', 'warning'); return; }
        win.document.write('<!doctype html><html><head><title>Emergency Evacuation Plan</title>' +
            '<style>@page{margin:12mm}body{font-family:Arial,sans-serif;margin:0;color:#111}h1{font-size:22px;margin:0 0 4px}' +
            '.sub{color:#555;font-size:13px;margin-bottom:10px}img{max-width:100%;max-height:85vh;display:block;margin:0 auto}' +
            '.notes{margin-top:10px;font-size:12px;white-space:pre-wrap}</style></head><body>' +
            '<h1>EMERGENCY EVACUATION PLAN</h1><div class="sub">' + esc(clinic) + '</div>' +
            '<img src="' + esc(p.url) + '" onload="setTimeout(function(){window.print()},200)">' +
            (notes ? '<div class="notes">' + esc(notes) + '</div>' : '') + '</body></html>');
        win.document.close();
    }

    // ---------- Office Files (plumbing, electrical, HVAC, architectural, fire system...) ----------
    var API = (window.API_BASE_URL || '/api') + '/office-files';
    var filesCache = [];

    function notify(msg, type) { if (typeof window.showNotification === 'function') window.showNotification(msg, type || 'info'); }

    function fmtSize(n) {
        n = Number(n || 0);
        if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
        if (n >= 1024) return Math.round(n / 1024) + ' KB';
        return n ? n + ' B' : '';
    }

    function renderFiles() {
        var box = document.getElementById('officeFilesList');
        if (!box) return;
        if (!filesCache.length) {
            box.innerHTML = '<div style="padding:0.9rem;border:1px dashed var(--border-color,#e2e8f0);border-radius:8px;color:var(--text-tertiary,#94a3b8);font-size:0.85rem;text-align:center;">No office files yet. Add one below.</div>';
            return;
        }
        box.innerHTML = filesCache.map(function (f) {
            var pdf = /pdf/i.test(f.MimeType || '') || /\.pdf$/i.test(f.FileName || '');
            var date = f.UploadedAt ? new Date(f.UploadedAt).toLocaleDateString() : '';
            return '<div style="display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid var(--border-color,#e2e8f0);border-radius:8px;margin-bottom:6px;background:var(--bg-primary,#fff);">' +
                '<i class="fas ' + (pdf ? 'fa-file-pdf' : 'fa-file-image') + '" style="color:' + (pdf ? '#dc2626' : '#0f5e75') + ';font-size:1.1rem;width:18px;text-align:center;"></i>' +
                '<div style="flex:1;min-width:0;"><div style="font-weight:700;font-size:0.88rem;color:var(--text-primary,#0f172a);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + esc(f.Name) + '</div>' +
                '<div style="font-size:0.75rem;color:var(--text-tertiary,#94a3b8);">' + esc([f.FileName, fmtSize(f.SizeBytes), date].filter(Boolean).join(' · ')) + '</div></div>' +
                '<button type="button" data-of-act="view" data-of-id="' + esc(f.FileId) + '" style="padding:5px 10px;border:1px solid var(--border-color,#e2e8f0);border-radius:7px;background:var(--bg-secondary,#f8fafc);cursor:pointer;font-weight:600;font-size:12px;"><i class="fas fa-eye" style="margin-right:4px;"></i>View / Print</button>' +
                '<button type="button" data-of-act="delete" data-of-id="' + esc(f.FileId) + '" title="Delete" style="padding:5px 9px;border:1px solid #fecaca;border-radius:7px;background:#fff5f5;color:#b91c1c;cursor:pointer;font-size:12px;"><i class="fas fa-trash"></i></button>' +
                '</div>';
        }).join('');
    }

    function loadFiles() {
        var box = document.getElementById('officeFilesList');
        if (!box) return Promise.resolve();
        box.innerHTML = '<div style="color:var(--text-tertiary,#94a3b8);font-size:0.85rem;padding:0.5rem;"><i class="fas fa-spinner fa-spin"></i> Loading office files...</div>';
        return fetch(API, { cache: 'no-store', credentials: 'same-origin' })
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function (list) { filesCache = Array.isArray(list) ? list : []; renderFiles(); })
            .catch(function (e) {
                box.innerHTML = '<div style="color:#b91c1c;font-size:0.85rem;padding:0.5rem;">Could not load office files (' + esc(e.message) + ').</div>';
            });
    }

    function readAsDataUrl(file) {
        return new Promise(function (resolve, reject) {
            var r = new FileReader();
            r.onload = function () { resolve(String(r.result || '')); };
            r.onerror = function () { reject(new Error('Could not read the file.')); };
            r.readAsDataURL(file);
        });
    }

    function addFile() {
        var nameEl = document.getElementById('officeFileName');
        var fileEl = document.getElementById('officeFileUpload');
        var btn = document.getElementById('officeFileAddBtn');
        var name = String(nameEl && nameEl.value || '').trim();
        var file = fileEl && fileEl.files && fileEl.files[0];
        if (!name) { notify('Please give the file a name (for example "Electrical Plan").', 'warning'); if (nameEl) nameEl.focus(); return; }
        if (!file) { notify('Please choose a PDF or image to upload.', 'warning'); return; }
        var isPdf = /pdf/i.test(file.type) || /\.pdf$/i.test(file.name || '');
        if (!isPdf && String(file.type || '').indexOf('image/') !== 0) { notify('Please choose a PDF or an image.', 'error'); return; }
        if (file.size > 2 * 1024 * 1024) { notify('That file is too large. Please keep it under 2 MB.', 'error'); return; }
        if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin" style="margin-right:0.45rem;"></i>Uploading...'; }
        readAsDataUrl(file).then(function (data) {
            if (isPdf) data = data.replace(/^data:[^;,]*/i, 'data:application/pdf');
            return fetch(API, {
                method: 'POST', credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: name, fileName: file.name, data: data })
            });
        }).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; });
        }).then(function () {
            notify('"' + name + '" added to office files.', 'success');
            if (nameEl) nameEl.value = '';
            if (fileEl) fileEl.value = '';
            return loadFiles();
        }).catch(function (e) {
            notify('Could not add the file: ' + e.message, 'error');
        }).then(function () {
            if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-plus" style="margin-right:0.45rem;"></i>Add New File'; }
        });
    }

    function viewFile(id) {
        var w = window.open('', '_blank');
        if (w) w.document.write('<p style="font-family:Arial;padding:20px;color:#555">Opening file...</p>');
        fetch(API + '/' + encodeURIComponent(id), { cache: 'no-store', credentials: 'same-origin' })
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function (f) {
                var data = String(f.Data || '');
                var url = /^data:application\/pdf/i.test(data) ? pdfViewUrl(data) : data;
                if (!w) { window.open(url, '_blank'); return; }
                if (/^data:image\//i.test(data)) {
                    w.document.open();
                    w.document.write('<!doctype html><html><head><title>' + esc(f.Name) + '</title><style>body{margin:0;font-family:Arial}h1{font-size:18px;margin:10px}img{max-width:100%;display:block;margin:0 auto}</style></head><body><h1>' + esc(f.Name) + '</h1><img src="' + url + '"></body></html>');
                    w.document.close();
                } else {
                    w.location.href = url;
                }
            })
            .catch(function (e) { if (w) w.close(); notify('Could not open the file: ' + e.message, 'error'); });
    }

    function deleteFile(id) {
        var f = filesCache.find(function (x) { return x.FileId === id; });
        var label = f ? f.Name : 'this file';
        if (!window.confirm('Delete "' + label + '" from office files? This cannot be undone.')) return;
        fetch(API + '/' + encodeURIComponent(id), { method: 'DELETE', credentials: 'same-origin' })
            .then(function (r) { if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || ('HTTP ' + r.status)); }); })
            .then(function () { notify('"' + label + '" deleted.', 'success'); return loadFiles(); })
            .catch(function (e) { notify('Could not delete the file: ' + e.message, 'error'); });
    }

    document.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('[data-of-act]') : null;
        if (!b) return;
        e.preventDefault();
        var id = b.getAttribute('data-of-id');
        if (b.getAttribute('data-of-act') === 'view') viewFile(id);
        else if (b.getAttribute('data-of-act') === 'delete') deleteFile(id);
    });

    window.rdPrintEvacuationPlan = printEvacuationPlan;
    window.rdLoadOfficeFiles = loadFiles;
    window.rdAddOfficeFile = addFile;

    // ---------- Evacuation plan: view mode (Edit Plan / Print / Delete) vs edit mode (Save) ----------
    function savedPlanUrl() {
        var plan = (typeof currentOfficeInfo !== 'undefined' && currentOfficeInfo) || window.currentOfficeInfo || {};
        return String(plan.imageUrl || '');
    }

    function show(id, on) { var e = document.getElementById(id); if (e) e.style.display = on ? '' : 'none'; }

    function setMode(mode) {
        var hasPlan = !!savedPlanUrl();
        if (mode === 'view' && !hasPlan) mode = 'edit';
        var view = mode === 'view';
        show('evacUploadGroup', !view);
        show('evacSaveBtn', !view);
        show('evacCancelBtn', !view && hasPlan);
        show('evacEditBtn', view);
        show('evacDeleteBtn', hasPlan);
        show('evacPrintBtn', true);
        var notes = document.getElementById('clinicEditPlanDescription');
        if (notes) {
            notes.readOnly = view;
            notes.style.background = view ? 'var(--bg-secondary, #f8fafc)' : '';
        }
        var input = document.getElementById('clinicEditPlanUpload');
        if (view) {
            if (input) input.value = '';
            showPreview(savedPlanUrl(), 'Current evacuation plan');
        }
        var status = document.getElementById('clinicEditPlanUploadStatus');
        if (status && view) status.innerHTML = '';
    }

    function wrapPlanFunctions() {
        if (window.__rdEvacWrapped) return true;
        if (typeof window.saveClinicEditPlanInfo !== 'function' || typeof window.populateClinicEditPlanInfo !== 'function') return false;
        var origSave = window.saveClinicEditPlanInfo;
        window.saveClinicEditPlanInfo = async function () {
            var before = savedPlanUrl();
            var result = await origSave.apply(this, arguments);
            var after = savedPlanUrl();
            // Saved when a plan is now stored (and something was chosen or it already existed).
            if (after && (after !== before || !(document.getElementById('clinicEditPlanUpload') || {}).files?.length)) setMode('view');
            return result;
        };
        var origPopulate = window.populateClinicEditPlanInfo;
        window.populateClinicEditPlanInfo = function () {
            var r = origPopulate.apply(this, arguments);
            setMode(savedPlanUrl() ? 'view' : 'edit');
            return r;
        };
        window.__rdEvacWrapped = true;
        return true;
    }

    function deletePlan() {
        if (!savedPlanUrl()) { setMode('edit'); return; }
        if (!window.confirm('Delete the Emergency Evacuation Plan? It is required, so upload a new one afterwards.')) return;
        Promise.resolve(typeof window.clearClinicEditPlanInfo === 'function' ? window.clearClinicEditPlanInfo() : null)
            .then(function () { showPreview('', ''); setMode('edit'); });
    }

    window.rdSetEvacuationPlanMode = setMode;
    window.rdDeleteEvacuationPlan = deletePlan;

    window.rdOfficePlanMediaHtml = mediaHtml;
    window.rdShowClinicPlanPreview = function (url) { showPreview(url, 'Current evacuation plan'); };
    window.rdIsOfficePlanPdf = isPdfUrl;

    function init() {
        wireUpload();
        wrapPlanFunctions();
        var tries = 0;
        var t = setInterval(function () { wireUpload(); wrapPlanFunctions(); if (++tries > 20) clearInterval(t); }, 500);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
