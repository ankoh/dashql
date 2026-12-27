import { GOOGLE_DRIVE_CHANNEL, type GoogleDriveAppMessage, type GoogleDrivePageMessage } from './google_drive_messages.js';

// The entry of gdrive.html: the login of Google redirects here with the access token in the fragment of the URL,
// and the picker of Google shows here. The page is not isolated (_headers), the picker is an iframe of Google that an
// isolated page can't load. It loads nothing else of DashQL.

/// The parts of the Google Picker that the page uses
interface PickerBuilder {
    addView(view: DocsView): PickerBuilder;
    setOAuthToken(token: string): PickerBuilder;
    setAppId(id: string): PickerBuilder;
    setDeveloperKey(key: string): PickerBuilder;
    setCallback(callback: (result: { action: string; docs?: { id: string }[] }) => void): PickerBuilder;
    build(): { setVisible(visible: boolean): void };
}
interface DocsView {
    setFileIds(ids: string): DocsView;
    setIncludeFolders(include: boolean): DocsView;
}
interface PickerApi {
    PickerBuilder: new () => PickerBuilder;
    DocsView: new () => DocsView;
}
interface GoogleGlobals {
    gapi?: { load(name: string, options: { callback(): void; onerror(): void }): void };
    google?: { picker: PickerApi };
}

function loadPicker(): Promise<PickerApi> {
    return new Promise((resolve, reject) => {
        const failed = () => reject(new Error('The Google Picker did not load'));
        const script = document.createElement('script');
        script.src = 'https://apis.google.com/js/api.js';
        script.onerror = failed;
        script.onload = () => {
            const globals = globalThis as GoogleGlobals;
            globals.gapi?.load('picker', { callback: () => resolve(globals.google!.picker), onerror: failed });
        };
        document.head.append(script);
    });
}

const fragment = new URLSearchParams(window.location.hash.slice(1));
const flow = fragment.get('state') ?? '';
// The token leaves the address and the history of the browser
window.history.replaceState(null, '', window.location.pathname);

const channel = new BroadcastChannel(GOOGLE_DRIVE_CHANNEL);
const send = (message: GoogleDrivePageMessage) => channel.postMessage(message);
const status = document.getElementById('status')!;
let picking = false;

function finishPicking(fileId: string | null, error: string | null) {
    if (!picking) return;
    picking = false;
    send({ kind: 'picked', flow, fileId, error });
    window.close();
}

channel.onmessage = async ({ data }: MessageEvent<GoogleDriveAppMessage>) => {
    if (data.flow !== flow || picking) return;
    if (data.kind === 'close') {
        window.close();
    } else if (data.kind === 'pick') {
        picking = true;
        status.textContent = 'Loading Google Drive…';
        try {
            const picker = await loadPicker();
            const view = new picker.DocsView().setIncludeFolders(true);
            if (data.fileId != null) view.setFileIds(data.fileId);
            const builder = new picker.PickerBuilder()
                .addView(view)
                .setOAuthToken(data.accessToken)
                // The picker gives the project of this number access to the picked file
                .setAppId(data.appId)
                .setCallback(result => {
                    if (result.action === 'picked') finishPicking(result.docs?.[0]?.id ?? null, null);
                    else if (result.action === 'cancel') finishPicking(null, null);
                });
            if (data.apiKey != null) builder.setDeveloperKey(data.apiKey);
            builder.build().setVisible(true);
            status.textContent = '';
        } catch (error) {
            finishPicking(null, error instanceof Error ? error.message : String(error));
        }
    }
};
// A window that the user closes picks nothing
window.addEventListener('pagehide', () => finishPicking(null, null));

send({
    kind: 'opened',
    flow,
    accessToken: fragment.get('access_token'),
    expiresInSeconds: Number(fragment.get('expires_in') ?? 0),
    error: fragment.get('error'),
});
