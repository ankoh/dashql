/* global Image, document, DOMParser, DOMPoint */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [regular, dev, selected, macSource, macDevSource, iosSource, iosDevSource, mainPng, devPng, channel] = process.argv.slice(2);
assert.equal(selected, channel === 'dev' ? dev : regular);

const browser = await chromium.launch({ executablePath: path.resolve(process.env.DASHQL_BROWSER_EXECUTABLE) });
try {
    const page = await browser.newPage();
    for (const [catalog, mac, ios, devicePng, isDev] of [
        [regular, macSource, iosSource, mainPng, false],
        [dev, macDevSource, iosDevSource, devPng, true],
    ]) {
        const source = await fs.readFile(ios, 'utf8');
        const original = await fs.readFile(mac, 'utf8');
        const glyphs = [...source.matchAll(/<path[^>]* d="([^"]+)"/g)].slice(0, 2).map(m => m[1]);
        for (const glyph of glyphs) assert.ok(original.includes(`d="${glyph}"`), 'keep the supplied glyph geometry');
        assert.equal(glyphs.length, 2);
        if (isDev) {
            const regularSource = await fs.readFile(iosSource, 'utf8');
            assert.equal(source.match(/<g transform="([^"]+)" fill="#fff">/)[1],
                regularSource.match(/<g transform="([^"]+)" fill="#fff">/)[1],
                'DEV must keep the same centered glyph position and scale as the regular icon');
            const badge = source.match(/<path[^>]* d="([^"]+)"[^>]* fill="#9e00ff"/)[1];
            const placements = await page.evaluate(({ source, original, glyph, badge }) => {
                return [source, original].map(markup => {
                    const svg = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement;
                    document.body.append(svg);
                    const paths = Array.from(svg.querySelectorAll('path'));
                    const glyphPath = paths.find(p => p.getAttribute('d') === glyph);
                    const badgePath = paths.find(p => p.getAttribute('d') === badge);
                    const matrix = glyphPath.getCTM().inverse().multiply(badgePath.getCTM());
                    const box = badgePath.getBBox();
                    const start = new DOMPoint(box.x, box.y).matrixTransform(matrix);
                    const end = new DOMPoint(box.x + box.width, box.y + box.height).matrixTransform(matrix);
                    svg.remove();
                    return [start.x, start.y, end.x, end.y];
                });
            }, { source, original, glyph: glyphs[0], badge });
            for (let i = 0; i < 4; i++) {
                const shift = i % 2 === 0 ? -46 : 0;
                assert.ok(Math.abs(placements[0][i] - placements[1][i] - shift) < 0.001,
                    'preserve the original badge size and vertical alignment, shifted left over the q');
            }
        }
        assert.doesNotMatch(source, /<(?:image|use|text|filter)\b|font-family/);
        const contents = JSON.parse(await fs.readFile(path.join(catalog, 'AppIcon.appiconset/Contents.json'), 'utf8'));
        assert.deepEqual(contents.images, [{ filename: 'icon-1024.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }]);
        const png = await fs.readFile(path.join(catalog, 'AppIcon.appiconset/icon-1024.png'));
        assert.ok(png.equals(await fs.readFile(devicePng)), 'TestFlight and simulator use identical icon PNGs');
        assert.equal(png.readUInt32BE(16), 1024);
        assert.equal(png.readUInt32BE(20), 1024);
        assert.equal(png[25], 2, 'RGB PNG without an alpha channel');
        const result = await page.evaluate(async (png) => {
            const image = new Image();
            image.src = `data:image/png;base64,${png}`;
            await image.decode();
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1024;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0);
            const at = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
            return {
                corners: [at(0, 0), at(1023, 0), at(0, 1023), at(1023, 1023)],
                glyph: at(550, 330), badge: at(600, 700), letter: at(560, 765),
                overlap: at(500, 720), outerBadge: at(930, 720),
            };
        }, png.toString('base64'));
        for (const corner of result.corners) assert.deepEqual(corner, [36, 41, 46, 255], 'background is full bleed');
        assert.deepEqual(result.glyph, [255, 255, 255, 255]);
        assert.deepEqual(result.badge, isDev ? [158, 0, 255, 255] : [36, 41, 46, 255]);
        assert.deepEqual(result.letter, [36, 41, 46, 255]);
        assert.deepEqual(result.overlap, isDev ? [158, 0, 255, 255] : [255, 255, 255, 255],
            'DEV badge overlaps the q without moving the glyph');
        assert.deepEqual(result.outerBadge, [36, 41, 46, 255], 'badge stays inside the mask safe area');
    }
} finally {
    await browser.close();
}
