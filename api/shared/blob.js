'use strict';

// Azure Blob Storage for Library files, without extra packages.
// The browser uploads and downloads with short-lived signed links (SAS), so big files never pass
// through the API. Settings (Static Web App > Environment variables):
//   LIBRARY_STORAGE_CONNECTION_STRING  the storage account's connection string (Access keys)
//   LIBRARY_STORAGE_CONTAINER          optional, default "library"

const crypto = require('crypto');
const https = require('https');

const SAS_VERSION = '2022-11-02';

function settings() {
    const raw = String(process.env.LIBRARY_STORAGE_CONNECTION_STRING || '').trim();
    if (!raw) return null;
    const parts = {};
    raw.split(';').forEach((kv) => {
        const i = kv.indexOf('=');
        if (i > 0) parts[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
    });
    const account = parts.AccountName;
    const key = parts.AccountKey;
    if (!account || !key) return null;
    const endpoint = (parts.BlobEndpoint || `${parts.DefaultEndpointsProtocol || 'https'}://${account}.blob.${parts.EndpointSuffix || 'core.windows.net'}`).replace(/\/+$/, '');
    return { account, key, endpoint, container: String(process.env.LIBRARY_STORAGE_CONTAINER || 'library').trim() || 'library' };
}
function configured() { return !!settings(); }

function iso(d) { return new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function encodePath(blobName) { return String(blobName).split('/').map(encodeURIComponent).join('/'); }

// A signed link for one blob. permissions: 'r' read, 'cw' create/write, 'd' delete.
function sasUrl(blobName, opts = {}) {
    const s = settings();
    if (!s) throw new Error('Library storage is not set up.');
    const permissions = opts.permissions || 'r';
    const start = opts.start ? iso(opts.start) : iso(Date.now() - 5 * 60 * 1000);
    const expiry = iso(Date.now() + (opts.minutes || 30) * 60 * 1000);
    const resource = `/blob/${s.account}/${s.container}/${blobName}`;
    const rscd = opts.contentDisposition || '';
    const rsct = opts.contentType || '';
    const toSign = [permissions, start, expiry, resource, '', '', 'https', SAS_VERSION, 'b', '', '', '', rscd, '', '', rsct].join('\n');
    const sig = crypto.createHmac('sha256', Buffer.from(s.key, 'base64')).update(toSign, 'utf8').digest('base64');
    const q = new URLSearchParams({ sv: SAS_VERSION, spr: 'https', st: start, se: expiry, sr: 'b', sp: permissions });
    if (rscd) q.set('rscd', rscd);
    if (rsct) q.set('rsct', rsct);
    q.set('sig', sig);
    return `${s.endpoint}/${s.container}/${encodePath(blobName)}?${q.toString()}`;
}

function request(method, url) {
    return new Promise((resolve, reject) => {
        const req = https.request(url, { method, headers: { 'x-ms-version': SAS_VERSION }, timeout: 15000 }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
        });
        req.on('timeout', () => req.destroy(new Error('Storage did not answer in time.')));
        req.on('error', reject);
        req.end();
    });
}

// Is the blob there, and how big is it?
async function head(blobName) {
    const r = await module.exports._request('HEAD', sasUrl(blobName, { permissions: 'r', minutes: 5 }));
    if (r.status === 404) return { exists: false };
    if (r.status >= 300) throw new Error(`Storage answered ${r.status}.`);
    return { exists: true, size: Number(r.headers['content-length'] || 0), contentType: r.headers['content-type'] || '' };
}
async function remove(blobName) {
    const r = await module.exports._request('DELETE', sasUrl(blobName, { permissions: 'd', minutes: 5 }));
    if (r.status >= 300 && r.status !== 404) throw new Error(`Storage answered ${r.status}.`);
    return true;
}

// "inline" for previews, "attachment" for downloads; the name survives non-ASCII characters.
function disposition(fileName, download) {
    const name = String(fileName || 'file');
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

module.exports = { settings, configured, sasUrl, head, remove, disposition, _request: request, SAS_VERSION };
