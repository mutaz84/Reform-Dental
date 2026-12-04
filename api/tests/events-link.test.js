'use strict';
// Online meeting links on calendar events: only plain web addresses are kept.
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../shared/database');
db.getPool = async () => { throw new Error('no database in this test'); };
const events = require('../events/index.js');
const clean = events._normalizeMeetingLink;

test('meeting links: web addresses are kept, anything else is dropped', () => {
    assert.equal(clean('https://zoom.us/j/123?pwd=abc'), 'https://zoom.us/j/123?pwd=abc');
    assert.equal(clean('  https://teams.microsoft.com/l/meetup-join/19%3ameeting  '), 'https://teams.microsoft.com/l/meetup-join/19%3ameeting');
    assert.equal(clean('http://meet.google.com/abc-defg-hij'), 'http://meet.google.com/abc-defg-hij');
    for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<b>x</b>', 'https://x.com/"><script>', 'ftp://files.example.com', 'zoom.us/j/1', 'https://', '', '   ', null, undefined, 'https://' + 'a'.repeat(600)]) {
        assert.equal(clean(bad), null, String(bad).slice(0, 30));
    }
});
