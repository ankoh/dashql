import { describe, expect, it } from 'vitest';

import { insetContentForKeyboard, padToVisualViewport, resizeContentForKeyboard } from './viewport_keyboard.js';

/// A document with the viewport meta of the app
function page(): Document {
    const doc = document.implementation.createHTMLDocument('app');
    const meta = doc.createElement('meta');
    meta.name = 'viewport';
    meta.content = 'width=device-width, initial-scale=1.0';
    doc.head.appendChild(meta);
    return doc;
}
const viewport = (doc: Document) => doc.querySelector<HTMLMetaElement>('meta[name="viewport"]')!.content;

describe('resizeContentForKeyboard', () => {
    it('lets the keyboard resize the content in Chromium and Firefox, once', () => {
        const chromium = page();
        expect(resizeContentForKeyboard(chromium, { userAgentData: {}, userAgent: 'Mozilla/5.0 Chrome/140' } as unknown as Navigator)).toBe(true);
        expect(resizeContentForKeyboard(chromium, { userAgentData: {}, userAgent: 'Mozilla/5.0 Chrome/140' } as unknown as Navigator)).toBe(true);
        expect(viewport(chromium)).toBe('width=device-width, initial-scale=1.0, interactive-widget=resizes-content');
        const firefox = page();
        resizeContentForKeyboard(firefox, { userAgent: 'Mozilla/5.0 Gecko/20100101 Firefox/140.0' } as Navigator);
        expect(viewport(firefox)).toContain('interactive-widget=resizes-content');
    });

    it('leaves the viewport of WebKit alone, it logs an error for the key', () => {
        const webkit = page();
        expect(resizeContentForKeyboard(webkit, { userAgent: 'Mozilla/5.0 AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15' } as Navigator)).toBe(false);
        expect(viewport(webkit)).toBe('width=device-width, initial-scale=1.0');
    });
});

/// A window of iOS: a layout viewport of 800px that the keyboard doesn't shrink, and a visual viewport that it does
function iosWindow() {
    const doc = document.implementation.createHTMLDocument('app');
    Object.defineProperty(doc.documentElement, 'clientHeight', { value: 800 });
    const viewport = Object.assign(new EventTarget(), { offsetTop: 0, height: 800, scale: 1 });
    const win = Object.assign(new EventTarget(), {
        document: doc,
        visualViewport: viewport,
        scrollX: 0,
        scrollY: 0,
        scrollTo(x: number, y: number) {
            win.scrollX = x;
            win.scrollY = y;
        },
    });
    const inset = () => doc.documentElement.style.getPropertyValue('--keyboard_inset');
    return { win, viewport, inset };
}

describe('insetContentForKeyboard', () => {
    it('keeps the page at the top and insets it by the keyboard', () => {
        const { win, viewport, inset } = iosWindow();
        insetContentForKeyboard(win as unknown as Window);
        expect(inset()).toBe('0px');
        // The keyboard opens, iOS scrolls the page up to the focused editor
        viewport.height = 460;
        viewport.dispatchEvent(new Event('resize'));
        win.scrollY = 300;
        win.dispatchEvent(new Event('scroll'));
        expect(win.scrollY).toBe(0);
        expect(inset()).toBe('340px');
        // The keyboard closes
        viewport.height = 800;
        viewport.dispatchEvent(new Event('resize'));
        expect(inset()).toBe('0px');
    });

    it('leaves a zoomed page where it is', () => {
        const { win, viewport, inset } = iosWindow();
        insetContentForKeyboard(win as unknown as Window);
        Object.assign(viewport, { scale: 2, height: 400, offsetTop: 100 });
        win.scrollY = 120;
        viewport.dispatchEvent(new Event('scroll'));
        expect(win.scrollY).toBe(120);
        expect(inset()).toBe('0px');
    });
});

describe('padToVisualViewport', () => {
    it('pads an element that fills the window to the visual viewport and removes the padding', () => {
        const { win, viewport } = iosWindow();
        const element = win.document.createElement('div');
        element.getBoundingClientRect = () => ({ top: 0, bottom: 800 }) as DOMRect;
        const padding = () => [element.style.getPropertyValue('--covered_top'), element.style.getPropertyValue('--covered_bottom')];
        const stop = padToVisualViewport(win as unknown as Window, element);
        expect(padding()).toEqual(['0px', '0px']);
        // The keyboard opens below the status bar of Safari
        Object.assign(viewport, { offsetTop: 20, height: 440 });
        viewport.dispatchEvent(new Event('resize'));
        expect(padding()).toEqual(['20px', '340px']);
        stop();
        expect(padding()).toEqual(['', '']);
    });
});
