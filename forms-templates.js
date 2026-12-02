/*
 * ReformDental patient forms: starter templates for dental offices.
 * The wording is a starting point; each office should review consent and privacy wording
 * with its own advisor before using it with patients.
 */
(function (root) {
    'use strict';
    var F = root.RDForms;
    var L = 48, R = 768, W = R - L;   // Letter page, 48px margins

    function el(type, x, y, w, h, props) {
        var d = F.defaultsFor(type);
        var out = Object.assign(d, { id: F.uid('el'), x: x, y: y, w: w, h: h }, props || {});
        out.style = Object.assign({}, d.style, (props && props.style) || {});
        return out;
    }
    // A row of fields that share the content width: specs = [[type, label, share, props], ...]
    function row(y, h, specs) {
        var gap = 16, total = specs.reduce(function (s, x) { return s + (x[2] || 1); }, 0);
        var free = W - gap * (specs.length - 1), x = L;
        return specs.map(function (s) {
            var w = Math.round(free * (s[2] || 1) / total);
            var e = el(s[0], x, y, w, h, Object.assign({ label: s[1] }, s[3] || {}));
            x += w + gap;
            return e;
        });
    }
    function header(office, title, subtitle) {
        var list = [
            el('heading', L, 40, W, 30, { text: office.name || 'Your Dental Office', style: { fontSize: 20, bold: true, align: 'center', color: '#0F5E75' } }),
            el('text', L, 70, W, 20, { text: office.line || 'Street address · City, State ZIP · Phone · Email', style: { fontSize: 11, align: 'center', color: '#4b5563' } }),
            el('line', L, 96, W, 10, { style: { borderColor: '#0F5E75', borderWidth: 2 } }),
            el('heading', L, 112, W, 32, { text: title, style: { fontSize: 18, bold: true, align: 'center' } })
        ];
        if (subtitle) list.push(el('text', L, 144, W, 36, { text: subtitle, style: { fontSize: 11, align: 'center', color: '#4b5563' } }));
        return list;
    }
    function section(y, text) {
        return el('heading', L, y, W, 26, { text: text, style: { fontSize: 13, bold: true, color: '#ffffff', background: '#0F5E75', padding: 4, radius: 4, uppercase: true, letterSpacing: 0.5, valign: 'middle' } });
    }
    function signBlock(y) {
        return [
            el('signature', L, y, 360, 70, { label: 'Patient (or parent/guardian) signature', required: true }),
            el('date', L + 380, y, 160, 70, { label: 'Date', required: true }),
            el('shortText', L + 560, y, W - 560, 70, { label: 'Relationship (if not patient)' })
        ];
    }
    function design(name, elements, extra) {
        var d = F.blankDesign('letter');
        d.name = name;
        d.pages = [{ id: F.uid('pg'), elements: elements }];
        return Object.assign(d, extra || {});
    }
    function multiPage(name, pages, extra) {
        var d = design(name, [], extra);
        d.pages = pages.map(function (els) { return { id: F.uid('pg'), elements: els }; });
        return d;
    }

    var TEMPLATES = [
        {
            id: 'registration', name: 'New Patient Registration', icon: 'fa-id-card',
            description: 'Contact details, emergency contact, insurance and signature.',
            build: function (office) {
                var y = 164, e = header(office, 'New Patient Registration', 'Please complete every section. Your information is kept private.').concat([section(y, 'Patient information')]);
                y += 38; e = e.concat(row(y, 50, [['shortText', 'First name', 1, { required: true }], ['shortText', 'Last name', 1, { required: true }], ['shortText', 'Preferred name', 0.8]]));
                y += 62; e = e.concat(row(y, 58, [['date', 'Date of birth', 1, { required: true }], ['dropdown', 'Sex', 0.8, { options: ['Female', 'Male', 'Prefer not to say'] }], ['phone', 'Mobile phone', 1, { required: true }]]));
                y += 70; e = e.concat(row(y, 50, [['email', 'Email', 1.5, { required: true }], ['radio', 'Preferred contact', 1, { options: ['Text', 'Call', 'Email'], columns: 3 }]]));
                y += 62; e = e.concat(row(y, 50, [['shortText', 'Street address', 2, { required: true }], ['shortText', 'Apt / Unit', 0.6]]));
                y += 62; e = e.concat(row(y, 50, [['shortText', 'City', 1.2, { required: true }], ['shortText', 'State', 0.6, { required: true }], ['shortText', 'ZIP', 0.7, { required: true }]]));
                y += 70; e.push(section(y, 'Emergency contact'));
                y += 38; e = e.concat(row(y, 50, [['shortText', 'Name', 1.4], ['shortText', 'Relationship', 1], ['phone', 'Phone', 1]]));
                y += 70; e.push(section(y, 'Dental insurance'));
                y += 38; e = e.concat(row(y, 50, [['shortText', 'Insurance company', 1.4], ['shortText', 'Member ID', 1], ['shortText', 'Group number', 1]]));
                y += 62; e = e.concat(row(y, 58, [['shortText', 'Policy holder name', 1.4], ['date', 'Policy holder date of birth', 1], ['dropdown', 'Relationship to patient', 1, { options: ['Self', 'Spouse', 'Child', 'Other'] }]]));
                y += 70; e = e.concat(row(y, 50, [['radio', 'How did you hear about us?', 1, { options: ['Friend or family', 'Online search', 'Insurance', 'Social media', 'Other'], columns: 5 }]]));
                y += 70; e.push(el('checkbox', L, y, W, 26, { text: 'I confirm the information above is correct to the best of my knowledge.', required: true }));
                y += 40; e = e.concat(signBlock(y));
                return design('New Patient Registration', e);
            }
        },
        {
            id: 'medical-history', name: 'Medical History', icon: 'fa-notes-medical',
            description: 'Health conditions, medications, allergies and signature.',
            build: function (office) {
                var y = 164, e = header(office, 'Medical History', 'Your answers help us treat you safely. Please tell us about any changes at each visit.').concat([section(y, 'Patient')]);
                y += 38; e = e.concat(row(y, 50, [['shortText', 'Patient name', 2, { required: true }], ['date', 'Date of birth', 1, { required: true }]]));
                y += 62; e = e.concat(row(y, 50, [['shortText', 'Physician name', 1.4], ['phone', 'Physician phone', 1], ['date', 'Last physical exam', 1]]));
                y += 70; e.push(section(y, 'Have you ever had or do you have…'));
                y += 34;
                var conditions = ['Heart disease or heart attack', 'High or low blood pressure', 'Heart valve or joint replacement', 'Diabetes', 'Asthma or lung disease',
                    'Bleeding problems or anemia', 'Hepatitis, HIV or other infection', 'Kidney or liver disease', 'Stroke or seizures', 'Cancer, chemotherapy or radiation',
                    'Osteoporosis or bone medicines', 'Thyroid problems'];
                conditions.forEach(function (c, i) {
                    var col = i % 2, x = col ? L + W / 2 + 12 : L, yy = y + Math.floor(i / 2) * 36;
                    e.push(el('yesno', x, yy, W / 2 - 12, 34, { label: c, required: true, style: { fontSize: 12.5 } }));
                });
                y += Math.ceil(conditions.length / 2) * 36 + 6;
                e = e.concat(row(y, 50, [['longText', 'Other conditions or surgeries (please list)', 1, { style: {} }]]));
                e[e.length - 1].h = 56;
                y += 70; e.push(section(y, 'Medications and allergies'));
                y += 38; e.push(el('longText', L, y, W, 56, { label: 'Medications you take (including vitamins and supplements)' }));
                y += 68; e.push(el('checkboxes', L, y, W, 66, { label: 'Allergies', options: ['Penicillin / antibiotics', 'Latex', 'Local anesthetic', 'Aspirin / ibuprofen', 'Codeine / opioids', 'Metals', 'None'], columns: 4 }));
                y += 72; e = e.concat(row(y, 50, [['shortText', 'Other allergies', 2], ['yesno', 'Are you pregnant or nursing?', 1.4]]));
                y += 60; e = e.concat(row(y, 30, [['yesno', 'Do you use tobacco or vape?', 1], ['yesno', 'Are you taking blood thinners?', 1]]));
                y += 40; e = e.concat(signBlock(y));
                return design('Medical History', e);
            }
        },
        {
            id: 'hipaa', name: 'Privacy Notice Acknowledgment', icon: 'fa-user-shield',
            description: 'Patient confirms they received the Notice of Privacy Practices.',
            build: function (office) {
                var y = 164, e = header(office, 'Acknowledgment of Receipt of Notice of Privacy Practices');
                e.push(el('text', L, y, W, 150, { text: 'Our Notice of Privacy Practices describes how we may use and share your health information and how you can get access to it. You can ask for a copy at any time.\n\nBy signing below, I confirm that I was offered a copy of ' + (office.name || 'this office') + '’s Notice of Privacy Practices.', style: { fontSize: 13, lineHeight: 1.5 } }));
                y += 166; e = e.concat(row(y, 50, [['shortText', 'Patient name', 2, { required: true }], ['date', 'Date of birth', 1, { required: true }]]));
                y += 66; e.push(section(y, 'Who may we talk to about your care? (optional)'));
                y += 38; e = e.concat(row(y, 50, [['shortText', 'Name', 1.4], ['shortText', 'Relationship', 1], ['phone', 'Phone', 1]]));
                y += 62; e.push(el('checkboxes', L, y, W, 56, { label: 'You may leave appointment reminders by', options: ['Text message', 'Voicemail', 'Email'], columns: 3 }));
                y += 74; e = e.concat(signBlock(y));
                y += 96; e.push(el('box', L, y, W, 96, { style: { background: '#f9fafb', borderColor: '#d1d5db', borderWidth: 1, radius: 6 } }));
                e.push(el('text', L + 12, y + 8, W - 24, 20, { text: 'For office use: if the patient could not or would not sign, note why and what was done.', style: { fontSize: 11, italic: true, color: '#4b5563' } }));
                e.push(el('longText', L + 12, y + 30, W - 24, 58, { label: '' }));
                return design('Privacy Notice Acknowledgment', e);
            }
        },
        {
            id: 'consent', name: 'Consent for Dental Treatment', icon: 'fa-file-signature',
            description: 'General consent with initials for each point and signature.',
            build: function (office) {
                var y = 164, e = header(office, 'Consent for Dental Treatment');
                e = e.concat(row(y, 50, [['shortText', 'Patient name', 2, { required: true }], ['date', 'Date of birth', 1, { required: true }]]));
                y += 70;
                var points = [
                    'I give my permission for the dentist and staff to examine me, take X-rays and photos, and give the treatment we agree on.',
                    'The dentist has explained the treatment, other options (including no treatment), and the usual risks, such as soreness, swelling, sensitivity, infection, and numbness that may last longer than expected.',
                    'I understand that results can’t be guaranteed and that treatment plans may change once work has started. I will be told about any change before it is made when possible.',
                    'I have told the office about my health, medicines and allergies, and I will tell them about any changes.',
                    'I have had the chance to ask questions, and my questions were answered.'
                ];
                points.forEach(function (p) {
                    e.push(el('initials', L, y, 90, 56, { label: 'Initials', required: true }));
                    e.push(el('text', L + 106, y + 4, W - 106, 56, { text: p, style: { fontSize: 12.5, lineHeight: 1.45 } }));
                    y += 70;
                });
                e.push(el('longText', L, y, W, 76, { label: 'Planned treatment (filled in with your dentist)' }));
                y += 92; e = e.concat(signBlock(y));
                y += 92; e = e.concat(row(y, 56, [['signature', 'Dentist signature', 1.4], ['date', 'Date', 0.6]]));
                return design('Consent for Dental Treatment', e);
            }
        },
        {
            id: 'financial', name: 'Financial Policy', icon: 'fa-file-invoice-dollar',
            description: 'Payment, insurance and cancellation policy agreement.',
            build: function (office) {
                var y = 164, e = header(office, 'Financial Policy');
                var text = 'Thank you for choosing our office. Please read our financial policy and let us know if you have any questions.\n\n' +
                    '• Payment is due when services are provided unless other arrangements are made in advance.\n' +
                    '• As a courtesy, we will file claims with your dental insurance. You are responsible for any amount your insurance does not pay.\n' +
                    '• We accept cash, checks and major credit cards. Payment plans may be available; please ask.\n' +
                    '• Please give us at least 24 hours’ notice if you need to cancel or change an appointment. Missed appointments may be charged a fee.\n' +
                    '• Balances unpaid after 90 days may be sent to collections.';
                e.push(el('text', L, y, W, 230, { text: text, style: { fontSize: 12.5, lineHeight: 1.55 } }));
                y += 244; e.push(el('checkbox', L, y, W, 26, { text: 'I have read and agree to the financial policy.', required: true }));
                y += 36; e.push(el('checkbox', L, y, W, 26, { text: 'I authorize my insurance to pay benefits directly to the office.' }));
                y += 44; e = e.concat(row(y, 50, [['shortText', 'Patient name', 2, { required: true }], ['date', 'Date of birth', 1]]));
                y += 66; e = e.concat(signBlock(y));
                return design('Financial Policy', e);
            }
        },
        {
            id: 'new-hire', name: 'New Hire Information', icon: 'fa-user-plus', audience: 'employee',
            description: 'For onboarding: personal details, emergency contact, ID and license uploads, handbook signature. Answers can fill the new hire\'s profile.',
            build: function (office) {
                var pf = function (field, more) { return Object.assign({ profileField: field }, more || {}); };
                var y = 196, p1 = header(office, 'New Hire Information', 'Welcome to the team! Please fill this in before your first day. Your information is kept private.').concat([section(y, 'About you')]);
                y += 38; p1 = p1.concat(row(y, 50, [['shortText', 'First name', 1, pf('firstName', { required: true })], ['shortText', 'Middle name', 0.8, pf('middleName')], ['shortText', 'Last name', 1, pf('lastName', { required: true })]]));
                y += 62; p1 = p1.concat(row(y, 58, [['date', 'Date of birth', 1, pf('dateOfBirth', { required: true })], ['dropdown', 'Gender', 0.8, pf('gender', { options: ['Female', 'Male', 'Prefer not to say'] })], ['shortText', 'SSN (last 4 digits)', 0.8, pf('ssn', { placeholder: '1234', help: 'Only the last 4 digits. The full number goes on your tax forms.' })]]));
                y += 70; p1.push(section(y, 'How to reach you'));
                y += 38; p1 = p1.concat(row(y, 50, [['phone', 'Cell phone', 1, pf('cellPhone', { required: true })], ['phone', 'Home phone', 1, pf('homePhone')], ['email', 'Personal email', 1.4, pf('personalEmail')]]));
                y += 62; p1 = p1.concat(row(y, 50, [['shortText', 'Street address', 1, pf('address', { required: true })]]));
                y += 62; p1 = p1.concat(row(y, 50, [['shortText', 'City', 1.2, pf('city', { required: true })], ['shortText', 'State', 0.6, pf('state', { required: true })], ['shortText', 'ZIP code', 0.7, pf('zipCode', { required: true })]]));
                y += 70; p1.push(section(y, 'Emergency contact'));
                y += 38; p1 = p1.concat(row(y, 50, [['shortText', 'Name', 1.4, pf('emergencyContactName', { required: true })], ['shortText', 'Relationship', 1, pf('emergencyContactRelationship')]]));
                y += 62; p1 = p1.concat(row(y, 50, [['phone', 'Phone', 1, pf('emergencyContactPhone', { required: true })], ['email', 'Email', 1.4, pf('emergencyContactEmail')]]));

                y = 196;
                var p2 = header(office, 'Documents and Acknowledgments').concat([section(y, 'Documents')]);
                y += 38; p2 = p2.concat(row(y, 64, [['file', 'Photo ID (driver\'s license or passport)', 1, { required: true }], ['file', 'Professional license (if you have one)', 1]]));
                y += 78; p2 = p2.concat(row(y, 64, [['file', 'CPR / BLS card (if you have one)', 1], ['file', 'Signed W-4', 1]]));
                y += 78; p2 = p2.concat(row(y, 64, [['file', 'Signed I-9 (Section 1)', 1], ['file', 'Anything else (optional)', 1]]));
                y += 80; p2.push(el('text', L, y, W, 40, { text: 'Need the tax forms? W-4: irs.gov/w4  ·  I-9: uscis.gov/i-9. Please bring the identity documents for your I-9 on your first day.', style: { fontSize: 11.5, color: '#4b5563' } }));
                y += 56; p2.push(section(y, 'Acknowledgments'));
                y += 38; p2.push(el('checkbox', L, y, W, 26, { text: 'I have received the employee handbook and will read it.', required: true }));
                y += 34; p2.push(el('checkbox', L, y, W, 26, { text: 'I understand patient information is private and I will follow the office\'s HIPAA privacy rules.', required: true }));
                y += 44; p2.push(el('signature', L, y, 360, 70, { label: 'Your signature', required: true }));
                p2.push(el('date', L + 380, y, 160, 70, { label: 'Date', required: true }));
                return multiPage('New Hire Information', [p1, p2], {
                    audience: 'employee',
                    thankYou: 'Thank you! Your new-hire information has been sent to the office. We look forward to working with you.'
                });
            }
        },
        {
            id: 'blank', name: 'Blank form', icon: 'fa-file', description: 'Start from an empty Letter page.',
            build: function (office) {
                return design('Untitled form', header(office, 'Form title'));
            }
        }
    ];

    root.RDFormTemplates = {
        list: TEMPLATES.map(function (t) { return { id: t.id, name: t.name, icon: t.icon, description: t.description, audience: t.audience || 'patient' }; }),
        build: function (id, office) {
            var t = TEMPLATES.filter(function (x) { return x.id === id; })[0] || TEMPLATES[TEMPLATES.length - 1];
            return F.normalizeDesign(t.build(office || {}));
        },
        multiPage: multiPage
    };
})(typeof window !== 'undefined' ? window : this);
