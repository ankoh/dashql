/// Let the keyboard of a touch screen resize the content of the page, so the keys of SQL sit right above it
/// (docs/design/narrow_layouts.md). `interactive-widget` of the viewport meta is known to Chromium and Firefox; WebKit
/// logs an error for a key that it doesn't know, the app adds it in the other engines only. Returns whether the
/// engine resizes the content itself.
export function resizeContentForKeyboard(doc: Document, nav: Navigator): boolean {
    // `userAgentData` is an API of Chromium only
    const chromium = 'userAgentData' in nav;
    const firefox = nav.userAgent.includes('Firefox/');
    if (!chromium && !firefox) return false;
    const meta = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (meta != null && !meta.content.includes('interactive-widget')) {
        meta.content = `${meta.content}, interactive-widget=resizes-content`;
    }
    return true;
}

/// Measure the visual viewport whenever it changes and keep the page at the top. The keyboard of iOS covers the window
/// instead of shrinking it, and iOS scrolls the whole page up to the focused editor. It does so after the last resize
/// of the keyboard, and that scroll fires no event of the visual viewport, only one of the window, so every resize and
/// scroll measures again. A zoomed page keeps its scroll and is measured without a viewport. Returns the removal of the
/// listeners.
function followVisualViewport(win: Window, measure: (viewport: VisualViewport | null) => void): () => void {
    const viewport = win.visualViewport;
    if (viewport == null) return () => { };
    const fit = () => {
        const zoomed = viewport.scale > 1.01;
        if (!zoomed && (win.scrollX !== 0 || win.scrollY !== 0)) win.scrollTo(0, 0);
        measure(zoomed ? null : viewport);
    };
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    win.addEventListener('scroll', fit, { passive: true });
    return () => {
        viewport.removeEventListener('resize', fit);
        viewport.removeEventListener('scroll', fit);
        win.removeEventListener('scroll', fit);
    };
}

/// Set a length in pixels, at least 0, as a property of an element, if it changed
function setPixels(element: HTMLElement, name: string, pixels: number): void {
    const value = `${Math.max(0, Math.round(pixels))}px`;
    if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value);
}

/// Do in WebKit what `interactive-widget=resizes-content` does in the other engines: the page stays at the top, and the
/// part of the window that the keyboard covers is `--keyboard_inset` of the root element. The body and the overlays
/// over the page end above it. A zoomed page has no inset.
export function insetContentForKeyboard(win: Window): void {
    const root = win.document.documentElement;
    // The layout viewport doesn't shrink for the keyboard, the visual viewport ends above it
    followVisualViewport(win, viewport => setPixels(root, '--keyboard_inset',
        viewport == null ? 0 : root.clientHeight - viewport.offsetTop - viewport.height));
}

/// Pad an element that fills the window to the part of it that nothing covers: `--covered_top` and `--covered_bottom` of
/// the element. Safari of iOS draws its status bar, its address bar and, with the keyboard open, the arrows above the
/// keys over the page, the visual viewport ends above all of them. A zoomed page keeps no padding. Returns the removal.
export function padToVisualViewport(win: Window, element: HTMLElement): () => void {
    const stop = followVisualViewport(win, viewport => {
        const box = element.getBoundingClientRect();
        setPixels(element, '--covered_top', viewport == null ? 0 : viewport.offsetTop - box.top);
        setPixels(element, '--covered_bottom', viewport == null ? 0 : box.bottom - viewport.offsetTop - viewport.height);
    });
    return () => {
        stop();
        element.style.removeProperty('--covered_top');
        element.style.removeProperty('--covered_bottom');
    };
}
