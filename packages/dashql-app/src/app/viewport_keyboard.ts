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

/// Do in WebKit what `interactive-widget=resizes-content` does in the other engines. The keyboard of iOS covers the
/// window instead of shrinking it, and iOS scrolls the whole page up to the focused editor. The page stays at the top
/// instead, and the part of the window that the keyboard covers is `--keyboard_inset` of the root element: the body
/// and the overlays over the page end above it. iOS scrolls to the focused editor after the last resize of the
/// keyboard, and that scroll fires no event of the visual viewport, only one of the window, so every resize and
/// scroll measures again. A zoomed page keeps its scroll and no inset.
export function insetContentForKeyboard(win: Window): void {
    const viewport = win.visualViewport;
    if (viewport == null) return;
    const root = win.document.documentElement;
    const fit = () => {
        const zoomed = viewport.scale > 1.01;
        if (!zoomed && (win.scrollX !== 0 || win.scrollY !== 0)) win.scrollTo(0, 0);
        // The layout viewport doesn't shrink for the keyboard, the visual viewport ends above it
        const covered = zoomed ? 0 : Math.max(0, Math.round(root.clientHeight - viewport.offsetTop - viewport.height));
        const inset = `${covered}px`;
        if (root.style.getPropertyValue('--keyboard_inset') !== inset) root.style.setProperty('--keyboard_inset', inset);
    };
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    win.addEventListener('scroll', fit, { passive: true });
}
