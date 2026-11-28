import { describe, expect, it, vi } from 'vitest';

import { reloadPage } from './reload_page.js';

function scope(host?: Partial<DashQLHostBridge>) {
    const reload = vi.fn();
    return { reload, scope: { dashqlHost: host, location: { reload } } as unknown as typeof globalThis };
}

describe('reloadPage', () => {
    it('reloads the tab without a host that loads the page itself', () => {
        const page = scope();
        reloadPage(page.scope);
        expect(page.reload).toHaveBeenCalledOnce();
    });

    it('asks a host that loads the page in a new web view', () => {
        const host = vi.fn(async () => {});
        const page = scope({ reload: host });
        reloadPage(page.scope);
        expect(host).toHaveBeenCalledOnce();
        expect(page.reload).not.toHaveBeenCalled();
    });

    it('reloads the tab when the host fails', async () => {
        const page = scope({ reload: async () => { throw new Error('no window'); } });
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        reloadPage(page.scope);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(page.reload).toHaveBeenCalledOnce();
        error.mockRestore();
    });
});
