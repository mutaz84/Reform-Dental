'use strict';
// DentaBrain proxy: questions and voice typing are forwarded to the AI server with the shared secret.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');

// Stand-in sign-in check: every request is signed in as the user named in the "uid" header.
const authPath = path.join(__dirname, '..', 'shared', 'auth.js');
require.cache[require.resolve(authPath)] = {
    id: authPath, filename: authPath, loaded: true,
    exports: {
        CORS_HEADERS: { 'Access-Control-Allow-Origin': '*' },
        withAuth: (handler) => async (context, req) => { req.authUser = { id: (req.headers && req.headers.uid) || 7 }; return handler(context, req); }
    }
};

test('forwards voice typing and questions, each with its own allowance', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            seen.push({ url: req.url, key: req.headers['x-dentabrain-key'] });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(req.url.endsWith('transcribe') ? { text: 'hello there' } : { reply: 'hi' }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    process.env.DENTABRAIN_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.DENTABRAIN_SHARED_SECRET = 'qa-test-secret';
    const handler = require('../ai-proxy/index.js');
    const call = async (action, body, uid) => {
        const context = { bindingData: { action }, log: Object.assign(() => {}, { warn() {}, error() {} }) };
        await handler(context, { method: 'POST', headers: { uid }, rawBody: JSON.stringify(body) });
        return context.res;
    };
    try {
        let r = await call('transcribe', { audio: 'AAAA', mimeType: 'audio/webm' }, 1);
        assert.equal(r.status, 200);
        assert.equal(JSON.parse(r.body).text, 'hello there');
        assert.deepEqual(seen[0], { url: '/api/ai/transcribe', key: 'qa-test-secret' });
        r = await call('chat', { message: 'x' }, 1);
        assert.equal(r.status, 200);
        assert.equal(seen[1].url, '/api/ai/chat');
        r = await call('other', {}, 1);
        assert.equal(r.status, 404);
        for (let i = 0; i < 40; i++) assert.equal((await call('transcribe', { audio: 'AAAA' }, 2)).status, 200);
        r = await call('transcribe', { audio: 'AAAA' }, 2);
        assert.equal(r.status, 429);
        assert.match(r.body.detail, /voice typing/);
        assert.equal((await call('chat', { message: 'x' }, 2)).status, 200);
    } finally {
        server.close();
    }
});
