/* global Image, document */
import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [source, output] = process.argv.slice(2);
const svg = await fs.readFile(source, 'utf8');
const browser = await chromium.launch({
    executablePath: path.resolve(process.env.JS_BINARY__RUNFILES, '_main', process.env.DASHQL_BROWSER_EXECUTABLE),
});
try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1 });
    await page.setContent('<body style="margin:0"><canvas width="1024" height="1024"></canvas></body>');
    await page.evaluate(async (svg) => {
        const image = new Image();
        image.src = `data:image/svg+xml;base64,${btoa(svg)}`;
        await image.decode();
        const canvas = document.querySelector('canvas');
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0, 1024, 1024);
        const pixels = ctx.getImageData(0, 0, 1024, 1024).data;
        for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i + 3] !== 255) throw new Error('iOS icons must be fully opaque');
        }
    }, svg);
    // Opaque screenshots are RGB PNGs, not canvas.toDataURL's RGBA PNGs.
    const png = await page.locator('canvas').screenshot({ type: 'png', omitBackground: false });
    const iconset = path.join(output, 'AppIcon.appiconset');
    await fs.mkdir(iconset, { recursive: true });
    const info = { version: 1, author: 'dashql' };
    await fs.writeFile(path.join(output, 'Contents.json'), JSON.stringify({ info }, null, 2) + '\n');
    await fs.writeFile(path.join(iconset, 'Contents.json'), JSON.stringify({
        images: [{ filename: 'icon-1024.png', idiom: 'universal', platform: 'ios', size: '1024x1024' }], info,
    }, null, 2) + '\n');
    await fs.writeFile(path.join(iconset, 'icon-1024.png'), png);
} finally {
    await browser.close();
}
