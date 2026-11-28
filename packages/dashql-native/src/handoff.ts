import {mkdir, open, rm} from "node:fs/promises";
import path from "node:path";

import {writeFileAtomically} from "./atomic_write.js";

// The handoff of the storage to the Tauri app (docs/wip/tauri_migration.md, phase 3). Before the app installs the Tauri
// app, the page copies the files of its storage root into `<userData>/handoff/`, chunk by chunk, and the marker
// `complete.json` last (packages/dashql/src/platform/storage/storage_handoff.ts). The Tauri app has the same folder as
// its data folder and imports it at its first start. The host only writes below the folder, which files go and the
// marker are the page's, decided by the core.

/// The folder of the handoff in the folder of the user data
export const HANDOFF_FOLDER = "handoff";
/// The marker of a complete handoff, written last
export const HANDOFF_MARKER = "complete.json";

/// Is a path below the folder safe to write: relative, without empty, `.` or `..` names, without a backslash
export function isHandoffPath(file: unknown): file is string {
    return typeof file === "string"
        && file.length > 0
        && !file.includes("\\")
        && !file.includes("\0")
        && file !== HANDOFF_MARKER
        && file.split("/").every((name) => name.length > 0 && name !== "." && name !== "..");
}

/// The handoff folder as the page writes it
export class HandoffFolder {
    /// Did the page complete a handoff since the app started? Only then does the app install the Tauri app.
    private completedHandoff = false;

    constructor(readonly folder: string) {}

    get completed(): boolean {
        return this.completedHandoff;
    }

    /// Empty the folder, a handoff starts over
    async begin(): Promise<void> {
        this.completedHandoff = false;
        await rm(path.join(this.folder, HANDOFF_MARKER), {force: true});
        await rm(this.folder, {recursive: true, force: true});
        await mkdir(this.folder, {recursive: true});
    }

    /// Write the bytes of a file at an offset, offset 0 starts the file. The chunks of a file come in order.
    async writeFile(file: unknown, offset: unknown, data: unknown): Promise<void> {
        if (!isHandoffPath(file)) throw new Error("Rejected a handoff path");
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new Error("Rejected a handoff offset");
        if (!(data instanceof Uint8Array)) throw new Error("Rejected handoff bytes");
        if (this.completedHandoff) throw new Error("The handoff is complete");
        const target = path.join(this.folder, ...file.split("/"));
        await mkdir(path.dirname(target), {recursive: true});
        const handle = await open(target, offset === 0 ? "w" : "r+");
        try {
            if ((await handle.stat()).size !== offset) throw new Error(`The handoff of ${file} is not at ${offset}`);
            await handle.write(data, 0, data.byteLength, offset);
            await handle.sync();
        } finally {
            await handle.close();
        }
    }

    /// Write the marker after every file
    async complete(marker: unknown): Promise<void> {
        if (typeof marker !== "string") throw new Error("Rejected a handoff marker");
        await writeFileAtomically(path.join(this.folder, HANDOFF_MARKER), marker);
        this.completedHandoff = true;
    }
}
