/*
 * ReformDental: small QR code maker for patient form links (byte mode, versions 1-10).
 * Made in the page, so the private link is never sent to an outside QR service.
 * Usage: RDQr.svg(text, { size: 220 }) -> '<svg ...>' ; RDQr.matrix(text) -> boolean[][]
 */
(function (root) {
    'use strict';

    // [ecc codewords per block, number of blocks] for versions 1..10
    var ECC = {
        M: [[10, 1], [16, 1], [26, 1], [18, 2], [24, 2], [16, 4], [18, 4], [22, 4], [22, 5], [26, 5]],
        L: [[7, 1], [10, 1], [15, 1], [20, 1], [26, 1], [18, 2], [20, 2], [24, 2], [30, 2], [18, 4]]
    };
    var TOTAL = [26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
    var ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
    var FORMAT_BITS = { L: 1, M: 0 };

    function utf8(text) {
        var out = [], s = unescape(encodeURIComponent(String(text)));
        for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i) & 0xff);
        return out;
    }
    function gfMul(x, y) {
        var z = 0;
        for (var i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
        return z & 0xff;
    }
    function rsDivisor(degree) {
        var result = [];
        for (var i = 0; i < degree - 1; i++) result.push(0);
        result.push(1);
        var r = 1;
        for (i = 0; i < degree; i++) {
            for (var j = 0; j < result.length; j++) {
                result[j] = gfMul(result[j], r);
                if (j + 1 < result.length) result[j] ^= result[j + 1];
            }
            r = gfMul(r, 0x02);
        }
        return result;
    }
    function rsRemainder(data, divisor) {
        var result = divisor.map(function () { return 0; });
        data.forEach(function (b) {
            var factor = b ^ result.shift();
            result.push(0);
            divisor.forEach(function (coef, i) { result[i] ^= gfMul(coef, factor); });
        });
        return result;
    }

    function encode(bytes, level) {
        for (var v = 1; v <= 10; v++) {
            var spec = ECC[level][v - 1], dataCap = TOTAL[v - 1] - spec[0] * spec[1];
            var countBits = v < 10 ? 8 : 16;
            if (4 + countBits + bytes.length * 8 <= dataCap * 8) return { version: v, level: level, bits: build(bytes, countBits, dataCap), spec: spec };
        }
        return null;
    }
    function build(bytes, countBits, dataCap) {
        var bits = [];
        function put(val, len) { for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); }
        put(4, 4);
        put(bytes.length, countBits);
        bytes.forEach(function (b) { put(b, 8); });
        var cap = dataCap * 8;
        put(0, Math.min(4, cap - bits.length));
        while (bits.length % 8) bits.push(0);
        for (var pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
        var out = [];
        for (var i = 0; i < bits.length; i += 8) {
            var byte = 0;
            for (var j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
            out.push(byte);
        }
        return out;
    }
    function interleave(data, version, spec) {
        var eccLen = spec[0], numBlocks = spec[1], raw = TOTAL[version - 1];
        var numShort = numBlocks - raw % numBlocks, shortLen = Math.floor(raw / numBlocks);
        var divisor = rsDivisor(eccLen), blocks = [], k = 0;
        for (var i = 0; i < numBlocks; i++) {
            var len = shortLen - eccLen + (i < numShort ? 0 : 1);
            var dat = data.slice(k, k + len);
            k += len;
            var ecc = rsRemainder(dat, divisor);
            if (i < numShort) dat.push(0);
            blocks.push(dat.concat(ecc));
        }
        var result = [];
        for (i = 0; i < blocks[0].length; i++) {
            for (var j = 0; j < blocks.length; j++) {
                if (i !== shortLen - eccLen || j >= numShort) result.push(blocks[j][i]);
            }
        }
        return result;
    }

    function makeMatrix(enc) {
        var v = enc.version, size = v * 4 + 17;
        var mod = [], fn = [];
        for (var y = 0; y < size; y++) { mod.push(new Array(size).fill(false)); fn.push(new Array(size).fill(false)); }
        function setFn(x, y, dark) { mod[y][x] = dark; fn[y][x] = true; }
        for (var i = 0; i < size; i++) { setFn(6, i, i % 2 === 0); setFn(i, 6, i % 2 === 0); }
        function finder(cx, cy) {
            for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
                var d = Math.max(Math.abs(dx), Math.abs(dy)), xx = cx + dx, yy = cy + dy;
                if (xx >= 0 && xx < size && yy >= 0 && yy < size) setFn(xx, yy, d !== 2 && d !== 4);
            }
        }
        finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
        var pos = ALIGN[v - 1], n = pos.length;
        for (i = 0; i < n; i++) for (var j = 0; j < n; j++) {
            if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
            for (var dy2 = -2; dy2 <= 2; dy2++) for (var dx2 = -2; dx2 <= 2; dx2++) setFn(pos[i] + dx2, pos[j] + dy2, Math.max(Math.abs(dx2), Math.abs(dy2)) !== 1);
        }
        function formatBits(mask) {
            var data = (FORMAT_BITS[enc.level] << 3) | mask, rem = data;
            for (var k = 0; k < 10; k++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
            var bits = ((data << 10) | rem) ^ 0x5412;
            function bit(b) { return ((bits >>> b) & 1) !== 0; }
            for (k = 0; k <= 5; k++) setFn(8, k, bit(k));
            setFn(8, 7, bit(6)); setFn(8, 8, bit(7)); setFn(7, 8, bit(8));
            for (k = 9; k < 15; k++) setFn(14 - k, 8, bit(k));
            for (k = 0; k < 8; k++) setFn(size - 1 - k, 8, bit(k));
            for (k = 8; k < 15; k++) setFn(8, size - 15 + k, bit(k));
            setFn(8, size - 8, true);
        }
        formatBits(0);
        if (v >= 7) {
            var rem = v;
            for (i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
            var vbits = (v << 12) | rem;
            for (i = 0; i < 18; i++) {
                var dark = ((vbits >>> i) & 1) !== 0, a = size - 11 + i % 3, b = Math.floor(i / 3);
                setFn(a, b, dark); setFn(b, a, dark);
            }
        }
        // data
        var data = interleave(enc.bits, v, enc.spec), bi = 0, total = data.length * 8;
        for (var right = size - 1; right >= 1; right -= 2) {
            if (right === 6) right = 5;
            for (var vert = 0; vert < size; vert++) {
                for (var jj = 0; jj < 2; jj++) {
                    var x = right - jj, upward = ((right + 1) & 2) === 0, yy2 = upward ? size - 1 - vert : vert;
                    if (!fn[yy2][x] && bi < total) { mod[yy2][x] = ((data[bi >>> 3] >>> (7 - (bi & 7))) & 1) !== 0; bi++; }
                }
            }
        }
        // choose the mask with the lowest penalty
        function masked(m) {
            var out = mod.map(function (r) { return r.slice(); });
            for (var yy = 0; yy < size; yy++) for (var xx = 0; xx < size; xx++) {
                if (fn[yy][xx]) continue;
                var inv;
                switch (m) {
                    case 0: inv = (xx + yy) % 2 === 0; break;
                    case 1: inv = yy % 2 === 0; break;
                    case 2: inv = xx % 3 === 0; break;
                    case 3: inv = (xx + yy) % 3 === 0; break;
                    case 4: inv = (Math.floor(xx / 3) + Math.floor(yy / 2)) % 2 === 0; break;
                    case 5: inv = (xx * yy) % 2 + (xx * yy) % 3 === 0; break;
                    case 6: inv = ((xx * yy) % 2 + (xx * yy) % 3) % 2 === 0; break;
                    default: inv = ((xx + yy) % 2 + (xx * yy) % 3) % 2 === 0;
                }
                if (inv) out[yy][xx] = !out[yy][xx];
            }
            return out;
        }
        function penalty(m2) {
            var p = 0, dark = 0;
            for (var r = 0; r < size; r++) {
                for (var dir = 0; dir < 2; dir++) {
                    var run = 1;
                    for (var c = 1; c < size; c++) {
                        var cur = dir ? m2[c][r] : m2[r][c], prev = dir ? m2[c - 1][r] : m2[r][c - 1];
                        if (cur === prev) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else run = 1;
                    }
                }
                for (var c2 = 0; c2 < size; c2++) {
                    if (m2[r][c2]) dark++;
                    if (r + 1 < size && c2 + 1 < size && m2[r][c2] === m2[r][c2 + 1] && m2[r][c2] === m2[r + 1][c2] && m2[r][c2] === m2[r + 1][c2 + 1]) p += 3;
                }
            }
            var pct = dark * 100 / (size * size);
            p += Math.floor(Math.abs(pct - 50) / 5) * 10;
            return p;
        }
        var best = null, bestScore = Infinity, bestMask = 0;
        for (var m = 0; m < 8; m++) {
            formatBits(m);
            var cand = masked(m), score = penalty(cand);
            if (score < bestScore) { bestScore = score; best = cand; bestMask = m; }
        }
        formatBits(bestMask);
        // copy the format bits (drawn into mod) onto the chosen masked matrix
        for (y = 0; y < size; y++) for (x = 0; x < size; x++) if (fn[y][x]) best[y][x] = mod[y][x];
        return best;
    }

    function matrix(text) {
        var bytes = utf8(text);
        var enc = encode(bytes, 'M') || encode(bytes, 'L');
        if (!enc) throw new Error('That link is too long for a QR code.');
        return makeMatrix(enc);
    }

    function svg(text, opts) {
        opts = opts || {};
        var m = matrix(text), n = m.length, quiet = 4, total = n + quiet * 2;
        var size = opts.size || 220, path = '';
        for (var y = 0; y < n; y++) for (var x = 0; x < n; x++) if (m[y][x]) path += 'M' + (x + quiet) + ' ' + (y + quiet) + 'h1v1h-1z';
        return '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '" viewBox="0 0 ' + total + ' ' + total + '" shape-rendering="crispEdges" role="img" aria-label="QR code">' +
            '<rect width="100%" height="100%" fill="#fff"/><path d="' + path + '" fill="' + (opts.color || '#111827') + '"/></svg>';
    }

    root.RDQr = { matrix: matrix, svg: svg };
})(typeof window !== 'undefined' ? window : this);
