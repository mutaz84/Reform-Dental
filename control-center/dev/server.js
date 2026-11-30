'use strict';
// Local test server for the Control Center. Not used in Azure.
//   node control-center/dev/server.js            -> http://localhost:4280, signed in as a test admin, in-memory data
//   DEV_ROLES=none node control-center/dev/server.js       -> signed out (shows the sign-in page)
//   DEV_ROLES=authenticated node control-center/dev/server.js -> signed in without access
// Set CONTROL_DB_CONNECTION to a real connection string to use a database instead of memory.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 4280);
if (!process.env.CONTROL_DB_CONNECTION) process.env.CONTROL_DB_CONNECTION = 'memory';
const ROLES = String(process.env.DEV_ROLES || 'controladmin');
const principal = ROLES === 'none' ? null : {
    identityProvider: 'aad', userId: 'dev-user', userDetails: process.env.DEV_USER || 'admin@example.com',
    userRoles: ['anonymous', 'authenticated'].concat(ROLES.split(',').filter((r) => r && r !== 'authenticated'))
};
const isAdmin = !!principal && principal.userRoles.includes('controladmin');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css' };

function sendFile(res, file, status) {
    res.writeHead(status || 200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
}

const routes = fs.readdirSync(path.join(ROOT, 'api')).filter((d) => fs.existsSync(path.join(ROOT, 'api', d, 'function.json')));

http.createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const p = decodeURIComponent(url.pathname);

    if (p === '/.auth/me') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ clientPrincipal: principal })); }
    if (p.startsWith('/.auth/')) { res.writeHead(302, { Location: '/' }); return res.end(); }
    if (p === '/login.html' || p === '/no-access.html') return sendFile(res, path.join(ROOT, p));

    // Same rule as staticwebapp.config.json: everything else needs the controladmin role.
    if (!principal) return sendFile(res, path.join(ROOT, 'login.html'), 401);
    if (!isAdmin) return sendFile(res, path.join(ROOT, 'no-access.html'), 403);

    if (p.startsWith('/api/')) {
        const [, , name, id] = p.split('/');
        if (!routes.includes(name)) { res.writeHead(404); return res.end(); }
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
            let body;
            try { body = raw ? JSON.parse(raw) : undefined; } catch (_) { body = raw; }
            const context = { log: Object.assign((...a) => console.log(...a), { error: (...a) => console.error(...a), warn: (...a) => console.warn(...a) }) };
            const fn = require(path.join(ROOT, 'api', name, 'index.js'));
            await fn(context, {
                method: req.method, body, query: Object.fromEntries(url.searchParams), params: id ? { id } : {},
                headers: { ...req.headers, 'x-ms-client-principal': Buffer.from(JSON.stringify(principal)).toString('base64') }
            });
            const out = context.res || { status: 204 };
            res.writeHead(out.status || 200, out.headers || {});
            res.end(out.body === undefined || out.body === '' ? '' : (typeof out.body === 'string' ? out.body : JSON.stringify(out.body)));
        });
        return;
    }

    const file = path.join(ROOT, p === '/' ? 'index.html' : p);
    if (file.startsWith(ROOT) && fs.existsSync(file) && fs.statSync(file).isFile() && !file.includes(`${path.sep}api${path.sep}`) && !file.includes(`${path.sep}dev${path.sep}`)) return sendFile(res, file);
    return sendFile(res, path.join(ROOT, 'index.html'));
}).listen(PORT, () => console.log(`Control Center test server on http://localhost:${PORT} (${principal ? principal.userDetails + ', roles ' + principal.userRoles.join('/') : 'signed out'})`));
