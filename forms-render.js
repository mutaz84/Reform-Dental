/*
 * ReformDental patient forms: shared form model and renderer.
 * Used by the forms builder in the app (design, preview, print, view answers) and by the
 * patient page (form.html) where patients fill the form in from a link.
 *
 * A form design:
 *   { v: 2, name, intro, thankYou,
 *     page: { size: 'letter'|'a4', margin, background, fontFamily, fontSize, color, accent },
 *     pages: [ { id, elements: [ element, ... ] } ] }
 * An element: { id, type, x, y, w, h, repeat?, locked?, text?, label?, placeholder?, help?,
 *               required?, options?, columns?, src?, fit?, style: { ... } }
 */
(function (root) {
    'use strict';

    var PAGE_SIZES = {
        letter: { w: 816, h: 1056, label: 'Letter (8.5 × 11 in)', css: 'letter' },
        a4: { w: 794, h: 1123, label: 'A4 (210 × 297 mm)', css: 'A4' }
    };

    // name -> [css stack, google family spec or '']
    var FONTS = {
        'Inter': ["'Inter', Arial, sans-serif", 'Inter:ital,wght@0,400;0,600;0,700;1,400'],
        'Arial': ['Arial, Helvetica, sans-serif', ''],
        'Helvetica': ['Helvetica, Arial, sans-serif', ''],
        'Verdana': ['Verdana, Geneva, sans-serif', ''],
        'Tahoma': ['Tahoma, Verdana, sans-serif', ''],
        'Trebuchet MS': ["'Trebuchet MS', Arial, sans-serif", ''],
        'Roboto': ["'Roboto', Arial, sans-serif", 'Roboto:ital,wght@0,400;0,500;0,700;1,400'],
        'Open Sans': ["'Open Sans', Arial, sans-serif", 'Open+Sans:ital,wght@0,400;0,600;0,700;1,400'],
        'Lato': ["'Lato', Arial, sans-serif", 'Lato:ital,wght@0,400;0,700;1,400'],
        'Montserrat': ["'Montserrat', Arial, sans-serif", 'Montserrat:ital,wght@0,400;0,600;0,700;1,400'],
        'Poppins': ["'Poppins', Arial, sans-serif", 'Poppins:ital,wght@0,400;0,600;0,700;1,400'],
        'Nunito': ["'Nunito', Arial, sans-serif", 'Nunito:ital,wght@0,400;0,700;1,400'],
        'Georgia': ['Georgia, "Times New Roman", serif', ''],
        'Times New Roman': ['"Times New Roman", Times, serif', ''],
        'Merriweather': ["'Merriweather', Georgia, serif", 'Merriweather:ital,wght@0,400;0,700;1,400'],
        'Playfair Display': ["'Playfair Display', Georgia, serif", 'Playfair+Display:ital,wght@0,400;0,700;1,400'],
        'Libre Baskerville': ["'Libre Baskerville', Georgia, serif", 'Libre+Baskerville:ital,wght@0,400;0,700;1,400'],
        'EB Garamond': ["'EB Garamond', Georgia, serif", 'EB+Garamond:ital,wght@0,400;0,700;1,400'],
        'Courier New': ['"Courier New", Courier, monospace', ''],
        'Dancing Script': ["'Dancing Script', cursive", 'Dancing+Script:wght@400;700'],
        'Great Vibes': ["'Great Vibes', cursive", 'Great+Vibes']
    };

    var FIELD_TYPES = ['shortText', 'longText', 'date', 'number', 'phone', 'email', 'checkbox', 'checkboxes', 'radio', 'dropdown', 'yesno', 'signature', 'initials', 'file'];
    var STATIC_TYPES = ['heading', 'text', 'line', 'box', 'image'];
    var TYPE_LABELS = {
        heading: 'Heading', text: 'Text', line: 'Line', box: 'Box', image: 'Image / logo',
        shortText: 'Short answer', longText: 'Long answer', date: 'Date', number: 'Number', phone: 'Phone', email: 'Email',
        checkbox: 'Checkbox', checkboxes: 'Multiple choice', radio: 'Single choice', dropdown: 'Dropdown', yesno: 'Yes / No',
        signature: 'Signature', initials: 'Initials', file: 'File upload'
    };
    var MAX_TEXT = 5000;

    function isField(type) { return FIELD_TYPES.indexOf(type) !== -1; }

    // Onboarding: answers to these fields can fill the new hire's profile once someone approves them.
    var PROFILE_FIELDS = [
        ['firstName', 'First name'], ['middleName', 'Middle name'], ['lastName', 'Last name'],
        ['dateOfBirth', 'Date of birth'], ['gender', 'Gender'], ['ssn', 'SSN (last 4 digits)'],
        ['cellPhone', 'Cell phone'], ['homePhone', 'Home phone'], ['personalEmail', 'Personal email'],
        ['address', 'Street address'], ['city', 'City'], ['state', 'State'], ['zipCode', 'ZIP code'],
        ['emergencyContactName', 'Emergency contact name'], ['emergencyContactRelationship', 'Emergency contact relationship'],
        ['emergencyContactPhone', 'Emergency contact phone'], ['emergencyContactEmail', 'Emergency contact email']
    ];
    var PROFILE_KEYS = {};
    PROFILE_FIELDS.forEach(function (f) { PROFILE_KEYS[f[0]] = f[1]; });
    var MAPPABLE_TYPES = ['shortText', 'date', 'phone', 'email', 'dropdown', 'radio', 'number'];
    function canFillProfile(type) { return MAPPABLE_TYPES.indexOf(type) !== -1; }
    var MAX_FILE_BYTES = 5 * 1024 * 1024;
    function fileSizeText(n) {
        n = Number(n) || 0;
        return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
    }
    function uid(prefix) { return (prefix || 'el') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
    function clamp(n, lo, hi) { n = Number(n); if (!isFinite(n)) n = lo; return Math.max(lo, Math.min(hi, n)); }
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function safeColor(c, fallback) {
        c = String(c || '').trim();
        return /^#[0-9a-f]{3,8}$/i.test(c) || /^rgba?\([\d\s.,%]+\)$/i.test(c) || c === 'transparent' ? c : (fallback || '');
    }
    function fontStack(name) { return (FONTS[name] || FONTS.Inter)[0]; }
    function keyOf(el) { return String(el.key || el.id); }

    function defaultsFor(type) {
        var d = { type: type, x: 48, y: 48, w: 320, h: 56, style: {} };
        switch (type) {
            case 'heading': d.w = 520; d.h = 40; d.text = 'Heading'; d.style = { fontSize: 22, bold: true }; break;
            case 'text': d.w = 520; d.h = 60; d.text = 'Type your text here.'; break;
            case 'line': d.w = 720; d.h = 12; d.style = { borderColor: '#9ca3af', borderWidth: 1, borderStyle: 'solid' }; break;
            case 'box': d.w = 300; d.h = 140; d.style = { background: '#f3f4f6', borderColor: '#d1d5db', borderWidth: 1, radius: 8 }; break;
            case 'image': d.w = 160; d.h = 80; d.src = ''; d.fit = 'contain'; break;
            case 'longText': d.w = 520; d.h = 110; d.label = 'Long answer'; break;
            case 'checkbox': d.w = 520; d.h = 28; d.text = 'I agree'; break;
            case 'checkboxes': d.w = 520; d.h = 96; d.label = 'Choose all that apply'; d.options = ['Option 1', 'Option 2', 'Option 3']; d.columns = 1; break;
            case 'radio': d.w = 520; d.h = 96; d.label = 'Choose one'; d.options = ['Option 1', 'Option 2', 'Option 3']; d.columns = 1; break;
            case 'dropdown': d.w = 320; d.h = 56; d.label = 'Choose one'; d.options = ['Option 1', 'Option 2', 'Option 3']; break;
            case 'yesno': d.w = 520; d.h = 28; d.label = 'Question?'; break;
            case 'signature': d.w = 320; d.h = 84; d.label = 'Signature'; break;
            case 'initials': d.w = 140; d.h = 64; d.label = 'Initials'; break;
            case 'date': d.w = 200; d.label = 'Date'; break;
            case 'number': d.w = 200; d.label = 'Number'; break;
            case 'phone': d.w = 240; d.label = 'Phone'; break;
            case 'email': d.w = 320; d.label = 'Email'; break;
            case 'file': d.w = 360; d.h = 64; d.label = 'Upload a file'; break;
            default: d.label = 'Short answer';
        }
        return d;
    }

    function normalizeElement(raw) {
        var el = raw && typeof raw === 'object' ? raw : {};
        var type = (FIELD_TYPES.indexOf(el.type) !== -1 || STATIC_TYPES.indexOf(el.type) !== -1) ? el.type : 'text';
        var base = defaultsFor(type);
        var out = {
            id: String(el.id || uid('el')).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60),
            type: type,
            x: clamp(el.x != null ? el.x : base.x, -2000, 4000),
            y: clamp(el.y != null ? el.y : base.y, -2000, 6000),
            w: clamp(el.w != null ? el.w : base.w, 4, 4000),
            h: clamp(el.h != null ? el.h : base.h, 4, 6000),
            style: Object.assign({}, base.style, el.style && typeof el.style === 'object' ? el.style : {})
        };
        if (el.repeat) out.repeat = true;
        if (el.locked) out.locked = true;
        if (el.key) out.key = String(el.key).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60);
        ['text', 'label', 'placeholder', 'help'].forEach(function (k) {
            var v = el[k] != null ? el[k] : base[k];
            if (v != null) out[k] = String(v).slice(0, 20000);
        });
        if (isField(type)) out.required = !!el.required;
        if (canFillProfile(type) && el.profileField && PROFILE_KEYS[el.profileField]) out.profileField = el.profileField;
        if (type === 'checkboxes' || type === 'radio' || type === 'dropdown') {
            var opts = Array.isArray(el.options) ? el.options : base.options;
            out.options = opts.map(function (o) { return String(o == null ? '' : o).slice(0, 300); }).filter(function (o) { return o.trim(); }).slice(0, 60);
            if (!out.options.length) out.options = ['Option 1'];
            out.columns = clamp(el.columns || base.columns || 1, 1, 6);
        }
        if (type === 'image') {
            out.src = /^data:image\/(png|jpe?g|gif|webp|svg\+xml);base64,/i.test(String(el.src || '')) ? String(el.src) : '';
            out.fit = el.fit === 'cover' ? 'cover' : 'contain';
        }
        return out;
    }

    function blankDesign(size) {
        return {
            v: 2, name: 'Untitled form', intro: '', thankYou: 'Thank you! Your form has been sent to our office.',
            page: { size: size === 'a4' ? 'a4' : 'letter', margin: 48, background: '#ffffff', fontFamily: 'Inter', fontSize: 13, color: '#1f2937', accent: '#0F5E75' },
            pages: [{ id: uid('pg'), elements: [] }]
        };
    }

    function normalizeDesign(raw) {
        var d = raw && typeof raw === 'object' ? raw : {};
        var out = blankDesign();
        out.name = String(d.name || out.name).slice(0, 200);
        out.intro = String(d.intro || '').slice(0, 4000);
        out.thankYou = String(d.thankYou || out.thankYou).slice(0, 1000);
        out.audience = d.audience === 'employee' ? 'employee' : 'patient';
        var p = d.page && typeof d.page === 'object' ? d.page : {};
        out.page = {
            size: PAGE_SIZES[p.size] ? p.size : 'letter',
            margin: clamp(p.margin != null ? p.margin : 48, 0, 160),
            background: safeColor(p.background, '#ffffff'),
            fontFamily: FONTS[p.fontFamily] ? p.fontFamily : 'Inter',
            fontSize: clamp(p.fontSize || 13, 8, 40),
            color: safeColor(p.color, '#1f2937'),
            accent: safeColor(p.accent, '#0F5E75')
        };
        var pages = Array.isArray(d.pages) && d.pages.length ? d.pages : [{ elements: [] }];
        out.pages = pages.slice(0, 30).map(function (pg) {
            return { id: String((pg && pg.id) || uid('pg')), elements: ((pg && pg.elements) || []).slice(0, 400).map(normalizeElement) };
        });
        return out;
    }

    function allElements(design) {
        var list = [];
        design.pages.forEach(function (pg, i) { pg.elements.forEach(function (el) { list.push({ el: el, page: i }); }); });
        return list;
    }
    function fields(design) {
        return allElements(design).filter(function (x) { return isField(x.el.type); }).map(function (x) { return x.el; });
    }

    // Google Fonts link for the fonts a design uses (empty string when none are needed).
    function fontsHref(design) {
        var used = {};
        used[design.page.fontFamily] = 1;
        allElements(design).forEach(function (x) { if (x.el.style && x.el.style.fontFamily) used[x.el.style.fontFamily] = 1; });
        var specs = Object.keys(used).map(function (n) { return FONTS[n] && FONTS[n][1]; }).filter(Boolean);
        return specs.length ? 'https://fonts.googleapis.com/css2?' + specs.map(function (s) { return 'family=' + s; }).join('&') + '&display=swap' : '';
    }
    function ensureFonts(design, doc) {
        doc = doc || document;
        var href = fontsHref(design);
        if (!href) return;
        var id = 'rdf-fonts-' + href.length + '-' + href.slice(-24).replace(/[^a-z0-9]/gi, '');
        if (doc.getElementById(id)) return;
        var link = doc.createElement('link');
        link.id = id; link.rel = 'stylesheet'; link.href = href;
        (doc.head || doc.documentElement).appendChild(link);
    }

    // ---------- styles ----------
    function textStyle(st, design) {
        var css = [];
        css.push('font-family:' + fontStack(st.fontFamily || design.page.fontFamily));
        css.push('font-size:' + clamp(st.fontSize || design.page.fontSize, 6, 120) + 'px');
        css.push('color:' + safeColor(st.color, design.page.color));
        css.push('font-weight:' + (st.bold ? 700 : 400));
        if (st.italic) css.push('font-style:italic');
        if (st.underline) css.push('text-decoration:underline');
        if (st.uppercase) css.push('text-transform:uppercase');
        css.push('text-align:' + (['left', 'center', 'right', 'justify'].indexOf(st.align) !== -1 ? st.align : 'left'));
        css.push('line-height:' + clamp(st.lineHeight || 1.35, 0.8, 3));
        if (st.letterSpacing) css.push('letter-spacing:' + clamp(st.letterSpacing, -3, 20) + 'px');
        return css.join(';');
    }
    function boxStyle(st) {
        var css = [];
        var bg = safeColor(st.background, '');
        if (bg) css.push('background:' + bg);
        var bw = clamp(st.borderWidth || 0, 0, 20);
        if (bw > 0) css.push('border:' + bw + 'px ' + (['solid', 'dashed', 'dotted', 'double'].indexOf(st.borderStyle) !== -1 ? st.borderStyle : 'solid') + ' ' + safeColor(st.borderColor, '#9ca3af'));
        if (st.radius) css.push('border-radius:' + clamp(st.radius, 0, 400) + 'px');
        if (st.padding) css.push('padding:' + clamp(st.padding, 0, 80) + 'px');
        if (st.opacity != null && st.opacity !== '' && Number(st.opacity) < 1) css.push('opacity:' + clamp(st.opacity, 0.05, 1));
        return css.join(';');
    }

    // ---------- one element ----------
    // mode: design | blank (printable empty) | fill | view
    function inputLineColor(el, design) { return safeColor(el.style.inputColor, '#6b7280'); }
    function labelHtml(el, design, mode) {
        if (!el.label) return '';
        var req = el.required && mode !== 'view' && mode !== 'blank' ? '<span class="rdf-req" aria-hidden="true">*</span>' : '';
        return '<span class="rdf-label">' + esc(el.label) + req + '</span>';
    }
    function helpHtml(el) { return el.help ? '<span class="rdf-help">' + esc(el.help) + '</span>' : ''; }

    function choiceList(el, mode, value, name, design) {
        var multi = el.type === 'checkboxes';
        var selected = multi ? (Array.isArray(value) ? value : []) : (value == null ? '' : String(value));
        var cols = el.columns === 0 ? 0 : (el.columns || 1);
        var html = cols ? '<span class="rdf-choices" style="grid-template-columns:repeat(' + cols + ',minmax(0,1fr))">' : '<span class="rdf-choices inline">';
        el.options.forEach(function (opt, i) {
            var on = multi ? selected.indexOf(opt) !== -1 : selected === opt;
            if (mode === 'fill') {
                html += '<label class="rdf-choice"><input type="' + (multi ? 'checkbox' : 'radio') + '" name="' + esc(name) + '" value="' + esc(opt) + '"' + (on ? ' checked' : '') + ' data-rdf-key="' + esc(name) + '" data-rdf-kind="' + (multi ? 'multi' : 'single') + '"><span>' + esc(opt) + '</span></label>';
            } else {
                html += '<span class="rdf-choice"><span class="rdf-mark ' + (multi ? 'sq' : 'rd') + (on && mode === 'view' ? ' on' : '') + '"></span><span>' + esc(opt) + '</span></span>';
            }
        });
        return html + '</span>';
    }

    function fieldInner(el, design, mode, value) {
        var key = keyOf(el);
        var line = inputLineColor(el, design);
        var boxed = el.style.fieldStyle === 'box';
        var ph = esc(el.placeholder || '');
        var v = value == null ? '' : value;
        var lab = labelHtml(el, design, mode);
        var aria = ' aria-label="' + esc(el.label || el.placeholder || TYPE_LABELS[el.type]) + '"' + (el.required ? ' aria-required="true"' : '');
        var inputCss = boxed ? 'border:1px solid ' + line + ';border-radius:6px;' : 'border:0;border-bottom:1px solid ' + line + ';';
        switch (el.type) {
            case 'checkbox':
                if (mode === 'fill') return '<label class="rdf-check"><input type="checkbox" data-rdf-key="' + esc(key) + '" data-rdf-kind="bool"' + (v === true ? ' checked' : '') + '><span>' + esc(el.text || el.label || '') + (el.required ? '<span class="rdf-req">*</span>' : '') + '</span></label>' + helpHtml(el);
                return '<span class="rdf-check"><span class="rdf-mark sq' + (v === true && mode === 'view' ? ' on' : '') + '"></span><span>' + esc(el.text || el.label || '') + (el.required && mode === 'design' ? '<span class="rdf-req">*</span>' : '') + '</span></span>';
            case 'yesno':
                var opts = ['Yes', 'No'];
                var inner = '<span class="rdf-yesno-q">' + esc(el.label || '') + (el.required && mode !== 'view' && mode !== 'blank' ? '<span class="rdf-req">*</span>' : '') + '</span><span class="rdf-yesno-a">';
                opts.forEach(function (o) {
                    if (mode === 'fill') inner += '<label class="rdf-choice"><input type="radio" name="' + esc(key) + '" value="' + o + '" data-rdf-key="' + esc(key) + '" data-rdf-kind="single"' + (v === o ? ' checked' : '') + '><span>' + o + '</span></label>';
                    else inner += '<span class="rdf-choice"><span class="rdf-mark sq' + (v === o && mode === 'view' ? ' on' : '') + '"></span><span>' + o + '</span></span>';
                });
                return '<span class="rdf-yesno">' + inner + '</span></span>' + (mode === 'fill' ? helpHtml(el) : '');
            case 'checkboxes':
            case 'radio':
                return lab + choiceList(el, mode, v, key, design) + (mode === 'fill' ? helpHtml(el) : '');
            case 'dropdown':
                if (mode === 'fill') {
                    var o = '<option value="">' + (ph || 'Choose…') + '</option>' + el.options.map(function (x) { return '<option' + (v === x ? ' selected' : '') + '>' + esc(x) + '</option>'; }).join('');
                    return lab + '<select class="rdf-input"' + aria + ' data-rdf-key="' + esc(key) + '" data-rdf-kind="text" style="' + inputCss + '">' + o + '</select>' + helpHtml(el);
                }
                if (mode === 'blank') return lab + choiceList(Object.assign({}, el, { type: 'radio', columns: 0 }), 'blank', '', key, design);
                return lab + '<span class="rdf-value" style="' + inputCss + '">' + (mode === 'view' ? esc(v) : '<span class="rdf-ph">' + (ph || el.options.join(' / ')) + '</span>') + '</span>';
            case 'signature':
            case 'initials':
                if (mode === 'fill') return lab + '<span class="rdf-sign" data-rdf-sign="' + esc(key) + '" style="border-bottom:1px solid ' + line + '"><canvas role="img"' + aria + '></canvas><button type="button" class="rdf-sign-clear">Clear</button><span class="rdf-sign-hint">' + (el.type === 'initials' ? 'Write your initials' : 'Sign here') + ' with your finger or mouse</span></span>' + helpHtml(el);
                var img = mode === 'view' && /^data:image\/png;base64,/.test(String(v)) ? '<img alt="" src="' + esc(v) + '">' : '';
                return lab + '<span class="rdf-sign is-static" style="border-bottom:1px solid ' + line + '">' + img + '</span>';
            case 'file':
                var fname = v && typeof v === 'object' && v.name ? String(v.name) : '';
                if (mode === 'fill') {
                    return lab + '<span class="rdf-file" data-rdf-file="' + esc(key) + '">' +
                        '<input type="file" accept="image/*,application/pdf" tabindex="-1" aria-hidden="true">' +
                        '<button type="button" class="rdf-file-pick"' + aria + '>' + (fname ? 'Change file' : 'Choose a file or take a photo') + '</button>' +
                        '<span class="rdf-file-status" aria-live="polite">' + (fname ? '&#10003; ' + esc(fname) : 'Photo or PDF, up to 5 MB') + '</span>' +
                        '<button type="button" class="rdf-file-remove"' + (fname ? '' : ' hidden') + '>Remove</button></span>' + helpHtml(el);
                }
                if (mode === 'view') {
                    return lab + '<span class="rdf-value" style="' + inputCss + '">' + (fname
                        ? '<button type="button" class="rdf-file-open" data-rdf-open="' + esc(key) + '">&#128206; ' + esc(fname) + (v.size ? ' (' + fileSizeText(v.size) + ')' : '') + '</button>'
                        : '') + '</span>';
                }
                if (mode === 'blank') return lab + '<span class="rdf-value rdf-ph" style="' + inputCss + '">Please attach a copy</span>';
                return lab + '<span class="rdf-value" style="' + inputCss + '"><span class="rdf-ph">&#128206; File upload (photo or PDF)</span></span>';
            case 'longText':
                if (mode === 'fill') return lab + '<textarea class="rdf-input"' + aria + ' data-rdf-key="' + esc(key) + '" data-rdf-kind="text" maxlength="' + MAX_TEXT + '" placeholder="' + ph + '" style="' + inputCss + '">' + esc(v) + '</textarea>' + helpHtml(el);
                if (mode === 'view') return lab + '<span class="rdf-value multi" style="' + inputCss + '">' + esc(v) + '</span>';
                return lab + '<span class="rdf-value multi lined" style="' + (boxed ? inputCss : 'background-image:repeating-linear-gradient(transparent 0 23px,' + line + ' 23px 24px)') + '">' + (mode === 'design' && ph ? '<span class="rdf-ph">' + ph + '</span>' : '') + '</span>';
            default:
                var t = { date: 'date', number: 'number', phone: 'tel', email: 'email' }[el.type] || 'text';
                if (mode === 'fill') {
                    var extra = t === 'tel' ? ' inputmode="tel" autocomplete="tel"' : t === 'email' ? ' autocomplete="email"' : '';
                    return lab + '<input class="rdf-input"' + aria + ' type="' + t + '"' + extra + ' data-rdf-key="' + esc(key) + '" data-rdf-kind="text" maxlength="500" placeholder="' + ph + '" value="' + esc(v) + '" style="' + inputCss + '">' + helpHtml(el);
                }
                var shown = mode === 'view' ? esc(t === 'date' ? formatDate(v) : v) : (mode === 'design' && ph ? '<span class="rdf-ph">' + ph + '</span>' : '');
                return lab + '<span class="rdf-value" style="' + inputCss + '">' + shown + '</span>';
        }
    }
    function formatDate(v) {
        var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
        return m ? m[2] + '/' + m[3] + '/' + m[1] : String(v || '');
    }

    function elementInner(el, design, mode, value) {
        var st = el.style || {};
        switch (el.type) {
            case 'heading':
            case 'text':
                return '<div class="rdf-text">' + esc(el.text || '') + '</div>';
            case 'line':
                var bw = clamp(st.borderWidth || 1, 1, 20);
                return '<div class="rdf-line" style="border-top:' + bw + 'px ' + (st.borderStyle || 'solid') + ' ' + safeColor(st.borderColor, '#9ca3af') + '"></div>';
            case 'box':
                return '';
            case 'image':
                return el.src ? '<img class="rdf-img" alt="" src="' + esc(el.src) + '" style="object-fit:' + (el.fit === 'cover' ? 'cover' : 'contain') + '">'
                    : (mode === 'design' ? '<div class="rdf-img-empty">Image</div>' : '');
            default:
                return '<div class="rdf-field rdf-t-' + el.type + '">' + fieldInner(el, design, mode, value) + '</div>';
        }
    }

    function elementBoxCss(el, design) {
        var st = el.style || {};
        var css = textStyle(st, design);
        if (el.type !== 'line') css += ';' + boxStyle(st);
        if (el.type === 'line') { var bg = safeColor(st.background, ''); if (bg) css += ';background:' + bg; }
        return css;
    }

    // ---------- paper layout ----------
    function pageSize(design) { return PAGE_SIZES[design.page.size] || PAGE_SIZES.letter; }

    function renderPaperPage(design, pageIndex, mode, values, opts) {
        var size = pageSize(design);
        var page = design.pages[pageIndex];
        var list = page.elements.slice();
        if (pageIndex > 0) {
            design.pages[0].elements.forEach(function (el) { if (el.repeat) list.unshift(Object.assign({}, el, { __repeated: true })); });
        }
        var html = '<div class="rdf-page" data-rdf-page="' + pageIndex + '" style="width:' + size.w + 'px;height:' + size.h + 'px;background:' + design.page.background + ';' +
            'font-family:' + fontStack(design.page.fontFamily) + ';font-size:' + design.page.fontSize + 'px;color:' + design.page.color + ';--rdf-accent:' + design.page.accent + '">';
        if (mode === 'design' && opts && opts.showMargins && design.page.margin > 0) {
            var m = design.page.margin;
            html += '<div class="rdf-margins" style="left:' + m + 'px;top:' + m + 'px;right:' + m + 'px;bottom:' + m + 'px"></div>';
        }
        list.forEach(function (el) {
            var v = values ? values[keyOf(el)] : undefined;
            var cls = 'rdf-el rdf-k-' + el.type + (el.__repeated ? ' rdf-repeated' : '') + (el.type === 'heading' || el.type === 'text' ? ' rdf-va-' + (el.style.valign || 'top') : '');
            html += '<div class="' + cls + '" data-rdf-id="' + esc(el.id) + '" style="left:' + el.x + 'px;top:' + el.y + 'px;width:' + el.w + 'px;height:' + el.h + 'px;' + elementBoxCss(el, design) + '">' +
                elementInner(el, design, mode, v) + '</div>';
        });
        return html + '</div>';
    }

    // ---------- flow layout (phones) ----------
    function flowItems(design) {
        var items = [];
        design.pages.forEach(function (pg, i) {
            pg.elements.slice().sort(function (a, b) { return (a.y - b.y) || (a.x - b.x); }).forEach(function (el) {
                if (el.type === 'box') return;
                if (el.repeat && i > 0) return;
                items.push(el);
            });
        });
        // Fields next to each other on the page (same row) stay side by side where there's room.
        var rows = [];
        items.forEach(function (el) {
            var last = rows[rows.length - 1];
            var mid = el.y + el.h / 2;
            if (last && isField(el.type) && last.fields && Math.abs(last.mid - mid) < 14 && el.type !== 'longText' && el.type !== 'checkboxes' && el.type !== 'radio') {
                last.items.push(el);
            } else {
                rows.push({ items: [el], mid: mid, fields: isField(el.type) && ['longText', 'checkboxes', 'radio', 'yesno', 'checkbox'].indexOf(el.type) === -1 });
            }
        });
        return rows;
    }

    function renderFlow(design, mode, values) {
        var html = '<div class="rdf-flow" style="font-family:' + fontStack(design.page.fontFamily) + ';color:' + design.page.color + ';--rdf-accent:' + design.page.accent + '">';
        flowItems(design).forEach(function (row) {
            html += '<div class="rdf-flow-row' + (row.items.length > 1 ? ' multi' : '') + '">';
            row.items.forEach(function (el) {
                var v = values ? values[keyOf(el)] : undefined;
                var st = el.style || {};
                var css = textStyle(Object.assign({}, st, { fontSize: el.type === 'heading' || el.type === 'text' ? Math.max(14, Math.min(28, st.fontSize || design.page.fontSize)) : Math.max(15, st.fontSize || 15) }), design);
                if (el.type === 'image') css += ';text-align:' + (st.align || 'center');
                if ((el.type === 'heading' || el.type === 'text') && safeColor(st.background, '')) css += ';background:' + st.background + ';padding:10px 12px;border-radius:' + clamp(st.radius || 6, 0, 30) + 'px';
                html += '<div class="rdf-flow-el rdf-k-' + el.type + '" data-rdf-id="' + esc(el.id) + '" style="' + css + '">' + elementInner(el, design, mode, v) + '</div>';
            });
            html += '</div>';
        });
        return html + '</div>';
    }

    // ---------- public render ----------
    // opts: { mode, layout: 'paper'|'flow', values, pages: [indexes], showMargins }
    function render(container, design, opts) {
        opts = opts || {};
        var mode = opts.mode || 'view';
        var layout = opts.layout || 'paper';
        var values = opts.values || {};
        ensureFonts(design, container.ownerDocument);
        var html = '';
        if (layout === 'flow') html = renderFlow(design, mode, values);
        else {
            var idx = opts.pages || design.pages.map(function (_, i) { return i; });
            html = '<div class="rdf-pages">' + idx.map(function (i) { return renderPaperPage(design, i, mode, values, opts); }).join('') + '</div>';
        }
        container.innerHTML = html;
        if (mode === 'fill') wireFill(container, values, opts.onChange, opts.onUpload);
        if (mode === 'view' && typeof opts.onOpenFile === 'function') {
            container.addEventListener('click', function (e) {
                var b = e.target && e.target.closest && e.target.closest('[data-rdf-open]');
                if (b) opts.onOpenFile(values[b.getAttribute('data-rdf-open')], b.getAttribute('data-rdf-open'));
            });
        }
        return container;
    }

    // ---------- filling ----------
    function wireFill(container, values, onChange, onUpload) {
        function changed(key) { if (typeof onChange === 'function') onChange(key, values[key]); }
        Array.prototype.forEach.call(container.querySelectorAll('[data-rdf-file]'), function (box) {
            wireFile(box, box.getAttribute('data-rdf-file'), values, changed, onUpload);
        });
        container.addEventListener('input', function (e) {
            var t = e.target, key = t && t.getAttribute('data-rdf-key');
            if (!key) return;
            var kind = t.getAttribute('data-rdf-kind');
            if (kind === 'text') { values[key] = t.value; changed(key); }
        });
        container.addEventListener('change', function (e) {
            var t = e.target, key = t && t.getAttribute('data-rdf-key');
            if (!key) return;
            var kind = t.getAttribute('data-rdf-kind');
            if (kind === 'bool') values[key] = !!t.checked;
            else if (kind === 'single') values[key] = t.value;
            else if (kind === 'multi') {
                var picked = [];
                Array.prototype.forEach.call(container.querySelectorAll('input[data-rdf-key="' + cssEscape(key) + '"]'), function (x) { if (x.checked) picked.push(x.value); });
                values[key] = picked;
            } else values[key] = t.value;
            changed(key);
        });
        Array.prototype.forEach.call(container.querySelectorAll('[data-rdf-sign]'), function (box) {
            var key = box.getAttribute('data-rdf-sign');
            signaturePad(box, values[key], function (dataUrl) { values[key] = dataUrl; changed(key); });
        });
    }
    function cssEscape(s) { return String(s).replace(/["\\]/g, '\\$&'); }

    // A file field: pick or photograph a file; it's sent right away (onUpload) and the answer
    // keeps only its name, size and the server's key for it.
    function wireFile(box, key, values, changed, onUpload) {
        var input = box.querySelector('input[type=file]');
        var pick = box.querySelector('.rdf-file-pick');
        var status = box.querySelector('.rdf-file-status');
        var remove = box.querySelector('.rdf-file-remove');
        function show(text, isError) { status.textContent = text; status.classList.toggle('is-error', !!isError); }
        pick.addEventListener('click', function () { input.click(); });
        remove.addEventListener('click', function () {
            delete values[key];
            remove.hidden = true;
            pick.textContent = 'Choose a file or take a photo';
            show('Photo or PDF, up to 5 MB');
            changed(key);
        });
        input.addEventListener('change', function () {
            var file = input.files && input.files[0];
            input.value = '';
            if (!file) return;
            if (!/^image\//.test(file.type) && file.type !== 'application/pdf' && !/\.(pdf|jpe?g|png|heic|heif|webp)$/i.test(file.name)) { show('Please choose a photo or a PDF.', true); return; }
            if (file.size > MAX_FILE_BYTES) { show('That file is ' + fileSizeText(file.size) + '. The limit is 5 MB.', true); return; }
            if (typeof onUpload !== 'function') {
                values[key] = { name: file.name, size: file.size, type: file.type, preview: true };
                remove.hidden = false; pick.textContent = 'Change file';
                show('\u2713 ' + file.name + ' (not sent in preview)');
                changed(key);
                return;
            }
            pick.disabled = true;
            show('Sending ' + file.name + '\u2026');
            Promise.resolve(onUpload(file, key)).then(function (saved) {
                pick.disabled = false;
                if (!saved || !saved.key) throw new Error('The file wasn\u2019t saved. Please try again.');
                values[key] = { key: saved.key, name: saved.name || file.name, size: saved.size || file.size, type: saved.type || file.type };
                remove.hidden = false; pick.textContent = 'Change file';
                show('\u2713 ' + values[key].name);
                changed(key);
            }).catch(function (err) {
                pick.disabled = false;
                show((err && err.message) || 'The file wasn\u2019t sent. Please try again.', true);
            });
        });
    }

    function signaturePad(box, initial, onChange) {
        var canvas = box.querySelector('canvas');
        var clear = box.querySelector('.rdf-sign-clear');
        var ctx = canvas.getContext('2d');
        var drawing = false, last = null, hasInk = false;
        function size() {
            var r = box.getBoundingClientRect();
            var ratio = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
            var w = Math.max(60, Math.round(r.width)), h = Math.max(40, Math.round(r.height));
            var snapshot = hasInk ? canvas.toDataURL('image/png') : null;
            canvas.width = w * ratio; canvas.height = h * ratio;
            canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
            ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
            ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = 2.2; ctx.strokeStyle = '#111827';
            if (snapshot) drawImage(snapshot, w, h);
        }
        function drawImage(src, w, h) {
            var img = new Image();
            img.onload = function () { ctx.drawImage(img, 0, 0, w, h); };
            img.src = src;
        }
        function point(e) { var r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
        canvas.addEventListener('pointerdown', function (e) {
            drawing = true; last = point(e);
            try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
            ctx.beginPath(); ctx.arc(last.x, last.y, 1.1, 0, Math.PI * 2); ctx.fillStyle = '#111827'; ctx.fill();
            hasInk = true; box.classList.add('has-ink');
            e.preventDefault();
        });
        canvas.addEventListener('pointermove', function (e) {
            if (!drawing) return;
            var p = point(e);
            ctx.beginPath(); ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke();
            last = p;
            e.preventDefault();
        });
        function end() {
            if (!drawing) return;
            drawing = false;
            onChange(hasInk ? canvas.toDataURL('image/png') : '');
        }
        canvas.addEventListener('pointerup', end);
        canvas.addEventListener('pointercancel', end);
        canvas.addEventListener('pointerleave', end);
        clear.addEventListener('click', function () {
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            hasInk = false; box.classList.remove('has-ink');
            onChange('');
        });
        size();
        if (/^data:image\/png;base64,/.test(String(initial || ''))) {
            hasInk = true; box.classList.add('has-ink');
            var r = box.getBoundingClientRect();
            drawImage(initial, Math.max(60, Math.round(r.width)), Math.max(40, Math.round(r.height)));
        }
        var resizeTimer = null;
        window.addEventListener('resize', function () { clearTimeout(resizeTimer); resizeTimer = setTimeout(size, 150); });
    }

    // ---------- checking answers ----------
    function isEmpty(el, v) {
        if (el.type === 'checkbox') return v !== true;
        if (el.type === 'checkboxes') return !Array.isArray(v) || !v.length;
        if (el.type === 'file') return !(v && typeof v === 'object' && (v.key || v.preview));
        return v == null || String(v).trim() === '';
    }
    // Returns [{ key, id, message }] for problems; empty when everything is fine.
    function validate(design, values) {
        var problems = [];
        fields(design).forEach(function (el) {
            var key = keyOf(el), v = values[key];
            var name = el.label || el.text || TYPE_LABELS[el.type];
            if (el.required && isEmpty(el, v)) {
                problems.push({ key: key, id: el.id, message: el.type === 'signature' ? 'Please sign: ' + name : el.type === 'checkbox' ? 'Please check: ' + name : el.type === 'file' ? 'Please add a file: ' + name : 'Please answer: ' + name });
                return;
            }
            if (isEmpty(el, v)) return;
            if (el.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(v).trim())) problems.push({ key: key, id: el.id, message: 'Check the email address: ' + name });
            if (el.type === 'phone' && String(v).replace(/\D/g, '').length < 7) problems.push({ key: key, id: el.id, message: 'Check the phone number: ' + name });
            if (el.type === 'number' && !isFinite(Number(v))) problems.push({ key: key, id: el.id, message: 'Enter a number: ' + name });
            if (el.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) problems.push({ key: key, id: el.id, message: 'Enter a date: ' + name });
        });
        return problems;
    }

    // Only the answers to this form's fields, in the right shape.
    function cleanAnswers(design, values) {
        var out = {};
        fields(design).forEach(function (el) {
            var key = keyOf(el), v = values[key];
            if (v == null) return;
            if (el.type === 'checkbox') out[key] = v === true;
            else if (el.type === 'checkboxes') out[key] = (Array.isArray(v) ? v : []).filter(function (x) { return el.options.indexOf(x) !== -1; });
            else if (el.type === 'radio' || el.type === 'dropdown') { if (el.options.indexOf(v) !== -1) out[key] = v; }
            else if (el.type === 'yesno') { if (v === 'Yes' || v === 'No') out[key] = v; }
            else if (el.type === 'signature' || el.type === 'initials') { if (/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(v))) out[key] = v; }
            else if (el.type === 'file') { if (v && typeof v === 'object' && v.key) out[key] = { key: String(v.key), name: String(v.name || '').slice(0, 200), size: Number(v.size) || 0, type: String(v.type || '').slice(0, 100) }; }
            else out[key] = String(v).slice(0, MAX_TEXT);
        });
        return out;
    }

    // A plain-text summary of the answers (label: value), for lists and search.
    function answerRows(design, values) {
        return fields(design).map(function (el) {
            var v = values ? values[keyOf(el)] : undefined, text;
            if (el.type === 'checkbox') text = v === true ? 'Yes' : 'No';
            else if (el.type === 'checkboxes') text = Array.isArray(v) ? v.join(', ') : '';
            else if (el.type === 'signature' || el.type === 'initials') text = v ? '(signed)' : '';
            else if (el.type === 'file') text = v && v.name ? v.name + (v.size ? ' (' + fileSizeText(v.size) + ')' : '') : '';
            else if (el.type === 'date') text = formatDate(v);
            else text = v == null ? '' : String(v);
            return { id: el.id, key: keyOf(el), label: el.label || el.text || TYPE_LABELS[el.type], type: el.type, text: text, value: v };
        });
    }

    // ---------- styles shared by every place forms are shown ----------
    var CSS = [
        '.rdf-pages{display:flex;flex-direction:column;align-items:center;gap:24px}',
        '.rdf-page{position:relative;box-sizing:border-box;overflow:hidden;box-shadow:0 1px 3px rgba(15,23,42,.12),0 8px 24px rgba(15,23,42,.06);flex:0 0 auto}',
        '.rdf-margins{position:absolute;border:1px dashed rgba(15,94,117,.25);pointer-events:none}',
        '.rdf-el{position:absolute;box-sizing:border-box;overflow:hidden}',
        '.rdf-el.rdf-repeated{opacity:.55}',
        '.rdf-text{white-space:pre-wrap;word-wrap:break-word;width:100%}',
        '.rdf-k-heading,.rdf-k-text{display:flex;flex-direction:column}',
        '.rdf-va-middle{justify-content:center}.rdf-va-bottom{justify-content:flex-end}',
        '.rdf-line{position:absolute;left:0;right:0;top:50%;transform:translateY(-50%)}',
        '.rdf-img{width:100%;height:100%;display:block}',
        '.rdf-img-empty{width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:repeating-linear-gradient(45deg,#f3f4f6 0 10px,#e5e7eb 10px 20px);color:#6b7280;font:600 12px Inter,Arial,sans-serif}',
        '.rdf-field{display:flex;flex-direction:column;gap:4px;height:100%;box-sizing:border-box}',
        '.rdf-label{font-weight:600;font-size:.92em;display:block}',
        '.rdf-req{color:#b42318;margin-left:3px}',
        '.rdf-help{font-size:.82em;opacity:.75}',
        '.rdf-ph{opacity:.45}',
        '.rdf-value{display:block;min-height:1.6em;padding:2px 4px;flex:1 1 auto;box-sizing:border-box;white-space:pre-wrap;word-wrap:break-word}',
        '.rdf-value.multi{overflow:hidden}',
        '.rdf-value.lined{border:0;line-height:24px}',
        '.rdf-input{font:inherit;color:inherit;background:transparent;width:100%;box-sizing:border-box;padding:6px 6px;outline:none;min-height:34px;border-radius:0}',
        'textarea.rdf-input{flex:1 1 auto;resize:vertical;min-height:70px}',
        '.rdf-input:focus{border-color:var(--rdf-accent,#0F5E75)!important;box-shadow:0 2px 0 0 var(--rdf-accent,#0F5E75)}',
        '.rdf-choices{display:grid;gap:4px 14px}',
        '.rdf-choices.inline{display:flex;flex-wrap:wrap;gap:2px 10px;font-size:.9em}',
        '.rdf-choice,.rdf-check{display:inline-flex;align-items:flex-start;gap:8px;cursor:default;line-height:1.35}',
        '.rdf-choice input,.rdf-check input{width:18px;height:18px;margin:1px 0 0;accent-color:var(--rdf-accent,#0F5E75);flex:0 0 auto}',
        '.rdf-mark{width:13px;height:13px;border:1.5px solid currentColor;flex:0 0 auto;margin-top:2px;position:relative;opacity:.8}',
        '.rdf-mark.rd{border-radius:50%}.rdf-mark.sq{border-radius:2px}',
        '.rdf-mark.on::after{content:"";position:absolute;inset:2px;background:currentColor;border-radius:inherit}',
        '.rdf-yesno{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;width:100%}',
        '.rdf-yesno-a{display:inline-flex;gap:16px;flex:0 0 auto}',
        '.rdf-sign{position:relative;display:block;flex:1 1 auto;min-height:20px;touch-action:none}',
        '.rdf-file{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:4px 0}',
        '.rdf-file input[type=file]{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}',
        '.rdf-file-pick,.rdf-file-remove,.rdf-file-open{font:inherit;font-size:.9em;border:1px solid #cbd5e1;background:#fff;color:#0f172a;border-radius:8px;padding:6px 12px;cursor:pointer}',
        '.rdf-file-pick{border-color:#0F5E75;color:#0F5E75;font-weight:600}',
        '.rdf-file-pick:disabled{opacity:.6;cursor:wait}',
        '.rdf-file-status{font-size:.85em;color:#475569}.rdf-file-status.is-error{color:#b91c1c}',
        '.rdf-file-open{border:0;padding:0;background:none;color:#0F5E75;text-decoration:underline}',
        '.rdf-viewer{position:fixed;inset:0;z-index:100060;background:rgba(15,23,42,.72);display:flex;flex-direction:column;padding:16px;gap:10px;font-family:Inter,Arial,sans-serif}',
        '.rdf-viewer-bar{display:flex;align-items:center;gap:8px;color:#fff}',
        '.rdf-viewer-name{flex:1;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.rdf-viewer-btn{font:600 13px Inter,Arial,sans-serif;border:1px solid rgba(255,255,255,.5);background:rgba(255,255,255,.12);color:#fff;border-radius:8px;padding:7px 14px;cursor:pointer;text-decoration:none}',
        '.rdf-viewer-btn[hidden]{display:none}',
        '.rdf-viewer-body{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#fff;border-radius:10px;overflow:auto}',
        '.rdf-viewer-body img{max-width:100%;max-height:100%;object-fit:contain}',
        '.rdf-viewer-body iframe{width:100%;height:100%;border:0}',
        '.rdf-viewer-msg{color:#475569;padding:24px;text-align:center}',
        '.rdf-sign canvas{position:absolute;inset:0;cursor:crosshair}',
        '.rdf-sign img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;object-position:left bottom}',
        '.rdf-sign-clear{position:absolute;right:2px;top:2px;font:600 12px Inter,Arial,sans-serif;border:1px solid #d1d5db;background:#fff;border-radius:6px;padding:3px 8px;cursor:pointer;display:none}',
        '.rdf-sign.has-ink .rdf-sign-clear{display:block}',
        '.rdf-sign-hint{position:absolute;left:4px;bottom:4px;font:12px Inter,Arial,sans-serif;color:#9ca3af;pointer-events:none}',
        '.rdf-sign.has-ink .rdf-sign-hint{display:none}',
        // flow
        '.rdf-flow{display:flex;flex-direction:column;gap:18px;max-width:680px;margin:0 auto}',
        '.rdf-flow-row{display:flex;flex-direction:column;gap:18px}',
        '@media(min-width:560px){.rdf-flow-row.multi{flex-direction:row}.rdf-flow-row.multi>.rdf-flow-el{flex:1 1 0;min-width:0}}',
        '.rdf-flow-el.rdf-k-line .rdf-line{position:static;transform:none}',
        '.rdf-flow-el.rdf-k-image .rdf-img{max-width:100%;max-height:120px;width:auto;height:auto;display:inline-block}',
        '.rdf-flow .rdf-input{border-radius:8px!important;border:1px solid #cbd5e1!important;padding:10px 12px;font-size:16px;background:#fff}',
        '.rdf-flow .rdf-input:focus{box-shadow:0 0 0 3px rgba(15,94,117,.15);border-color:var(--rdf-accent,#0F5E75)!important}',
        '.rdf-flow .rdf-sign{min-height:140px;border:1px solid #cbd5e1!important;border-radius:10px;background:#fff}',
        '.rdf-flow .rdf-t-initials .rdf-sign{min-height:100px;max-width:240px}',
        '.rdf-flow .rdf-choices{grid-template-columns:1fr!important;gap:10px}',
        '@media(min-width:560px){.rdf-flow .rdf-choices{grid-template-columns:repeat(2,minmax(0,1fr))!important}}',
        '.rdf-flow .rdf-choice,.rdf-flow .rdf-check{cursor:pointer;font-size:16px}',
        '.rdf-flow .rdf-yesno{flex-wrap:wrap}',
        '.rdf-flow .rdf-field{height:auto}',
        '.rdf-flow-el.rdf-invalid .rdf-input,.rdf-flow-el.rdf-invalid .rdf-sign{border-color:#d92d20!important}',
        '.rdf-flow-el.rdf-invalid{border-left:3px solid #d92d20;padding-left:10px}',
        '.rdf-el.rdf-invalid{outline:2px solid #d92d20;outline-offset:2px}',
        '@media print{.rdf-pages{gap:0;display:block}.rdf-page{box-shadow:none;break-after:page;page-break-after:always;margin:0}.rdf-page:last-child{break-after:auto;page-break-after:auto}.rdf-sign-clear,.rdf-sign-hint{display:none!important}}'
    ].join('\n');
    // Shows a file someone sent (photo or PDF) over the page. It is fetched from the office's
    // API with the signed-in user's headers, so it opens from a private blob address.
    function openFile(value) {
        if (!value || !value.key || typeof document === 'undefined') return Promise.resolve(false);
        ensureStyles();
        var box = document.createElement('div');
        box.className = 'rdf-viewer';
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-label', value.name || 'File');
        box.innerHTML = '<div class="rdf-viewer-bar"><span class="rdf-viewer-name">' + esc(value.name || 'File') + (value.size ? ' (' + fileSizeText(value.size) + ')' : '') + '</span>' +
            '<a class="rdf-viewer-btn" data-download hidden>Download</a><button type="button" class="rdf-viewer-btn" data-close>Close</button></div>' +
            '<div class="rdf-viewer-body"><div class="rdf-viewer-msg">Opening…</div></div>';
        document.body.appendChild(box);
        var url = '';
        var body = box.querySelector('.rdf-viewer-body');
        function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }
        function close() {
            document.removeEventListener('keydown', onKey, true);
            if (box.parentNode) box.parentNode.removeChild(box);
            if (url) setTimeout(function () { try { URL.revokeObjectURL(url); } catch (_) {} }, 1000);
        }
        document.addEventListener('keydown', onKey, true);
        box.querySelector('[data-close]').onclick = close;
        box.addEventListener('click', function (e) { if (e.target === box) close(); });
        box.querySelector('[data-close]').focus();
        return fetch('/api/form-files/' + encodeURIComponent(value.key), { cache: 'no-store' }).then(function (res) {
            if (!res.ok) {
                return res.json().catch(function () { return null; }).then(function (d) {
                    throw new Error((d && d.error) || (res.status === 404 ? 'That file isn’t there anymore.' : 'The server answered ' + res.status + '.'));
                });
            }
            return res.blob();
        }).then(function (blob) {
            if (!box.parentNode) return false;
            url = URL.createObjectURL(blob);
            var a = box.querySelector('[data-download]');
            a.href = url;
            a.download = value.name || 'file';
            a.hidden = false;
            var type = String(blob.type || value.type || '');
            if (/^image\/(jpeg|png|webp)$/.test(type)) {
                body.innerHTML = '<img alt="">';
                body.querySelector('img').src = url;
            } else if (type === 'application/pdf') {
                body.innerHTML = '<iframe></iframe>';
                var fr = body.querySelector('iframe');
                fr.title = value.name || 'PDF';
                fr.src = url;
            } else {
                body.innerHTML = '<div class="rdf-viewer-msg">This file can’t be shown here. Use <b>Download</b> to open it.</div>';
            }
            return true;
        }).catch(function (err) {
            body.innerHTML = '<div class="rdf-viewer-msg">Couldn’t open the file: ' + esc(err.message) + '</div>';
            return false;
        });
    }

    function ensureStyles(doc) {
        doc = doc || document;
        if (doc.getElementById('rdf-styles')) return;
        var st = doc.createElement('style');
        st.id = 'rdf-styles';
        st.textContent = CSS;
        (doc.head || doc.documentElement).appendChild(st);
    }

    // A full HTML document of the form for printing (blank or filled).
    function printDocument(design, opts) {
        opts = opts || {};
        var size = pageSize(design);
        var tmp = document.createElement('div');
        tmp.innerHTML = '<div class="rdf-pages">' + design.pages.map(function (_, i) { return renderPaperPage(design, i, opts.values ? 'view' : 'blank', opts.values || {}, {}); }).join('') + '</div>';
        var fonts = fontsHref(design);
        return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + esc(opts.title || design.name) + '</title>' +
            (fonts ? '<link rel="stylesheet" href="' + fonts + '">' : '') +
            '<style>' + CSS + '\n@page{size:' + size.css + ';margin:0}html,body{margin:0;padding:0;background:#fff}' +
            '*{-webkit-print-color-adjust:exact;print-color-adjust:exact}</style></head><body>' + tmp.innerHTML + '</body></html>';
    }

    root.RDForms = {
        PAGE_SIZES: PAGE_SIZES, FONTS: FONTS, FIELD_TYPES: FIELD_TYPES, STATIC_TYPES: STATIC_TYPES, TYPE_LABELS: TYPE_LABELS,
        PROFILE_FIELDS: PROFILE_FIELDS, canFillProfile: canFillProfile, fileSizeText: fileSizeText, MAX_FILE_BYTES: MAX_FILE_BYTES, openFile: openFile,
        isField: isField, uid: uid, esc: esc, clamp: clamp, safeColor: safeColor, fontStack: fontStack, keyOf: keyOf,
        defaultsFor: defaultsFor, normalizeElement: normalizeElement, normalizeDesign: normalizeDesign, blankDesign: blankDesign,
        allElements: allElements, fields: fields, fontsHref: fontsHref, ensureFonts: ensureFonts, ensureStyles: ensureStyles,
        render: render, renderPaperPage: renderPaperPage, pageSize: pageSize, validate: validate, cleanAnswers: cleanAnswers,
        answerRows: answerRows, formatDate: formatDate, printDocument: printDocument, CSS: CSS
    };
})(typeof window !== 'undefined' ? window : this);
