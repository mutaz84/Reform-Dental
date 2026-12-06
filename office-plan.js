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
            '<div style="font-size:12px;font-weight:700;color:var(--text-secondary,#64748b);margin-bottom:6px;">' + esc(note || 'Current plan') + '</div>' +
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

    window.rdOfficePlanMediaHtml = mediaHtml;
    window.rdShowClinicPlanPreview = function (url) { showPreview(url, 'Current plan'); };
    window.rdIsOfficePlanPdf = isPdfUrl;

    function init() {
        wireUpload();
        var tries = 0;
        var t = setInterval(function () { wireUpload(); if (++tries > 20) clearInterval(t); }, 500);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
