import {mkdtemp, readdir, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";

import {HANDOFF_MARKER, HandoffFolder, isHandoffPath} from "./handoff.js";

describe("handoff folder", () => {
    let userData: string;
    let handoff: HandoffFolder;
    beforeEach(async () => {
        userData = await mkdtemp(path.join(tmpdir(), "dashql-handoff-"));
        handoff = new HandoffFolder(path.join(userData, "handoff"));
    });
    afterEach(async () => {
        await rm(userData, {recursive: true, force: true});
    });

    it("writes the files in chunks and the marker last", async () => {
        await handoff.begin();
        await handoff.writeFile("workbooks/a/q.sql", 0, new TextEncoder().encode("sel"));
        await handoff.writeFile("workbooks/a/q.sql", 3, new TextEncoder().encode("ect 1"));
        await handoff.writeFile("empty", 0, new Uint8Array());
        expect(handoff.completed).toBe(false);
        await handoff.complete("{\"format\": 1}");
        expect(handoff.completed).toBe(true);
        expect(await readFile(path.join(handoff.folder, "workbooks/a/q.sql"), "utf8")).toBe("select 1");
        expect(await readFile(path.join(handoff.folder, HANDOFF_MARKER), "utf8")).toBe("{\"format\": 1}");
        expect((await readdir(handoff.folder)).sort()).toEqual(["complete.json", "empty", "workbooks"]);
        await expect(handoff.writeFile("late", 0, new Uint8Array())).rejects.toThrow("complete");
    });

    it("starts over without the files of an earlier handoff", async () => {
        await handoff.begin();
        await handoff.writeFile("old", 0, new Uint8Array([1]));
        await handoff.complete("{}");
        await handoff.begin();
        expect(handoff.completed).toBe(false);
        expect(await readdir(handoff.folder)).toEqual([]);
    });

    it("refuses chunks out of order and paths outside of the folder", async () => {
        await handoff.begin();
        await handoff.writeFile("a", 0, new Uint8Array([1, 2]));
        await expect(handoff.writeFile("a", 5, new Uint8Array([3]))).rejects.toThrow("not at 5");
        await expect(handoff.writeFile("a", -1, new Uint8Array([3]))).rejects.toThrow("offset");
        await expect(handoff.writeFile("a", 2, "text")).rejects.toThrow("bytes");
        await writeFile(path.join(userData, "outside"), "x");
        for (const file of ["../outside", "/etc/passwd", "a//b", "./a", "a\\b", "", HANDOFF_MARKER, 1]) {
            expect(isHandoffPath(file)).toBe(false);
            await expect(handoff.writeFile(file, 0, new Uint8Array())).rejects.toThrow("path");
        }
        expect(await readFile(path.join(userData, "outside"), "utf8")).toBe("x");
        expect(isHandoffPath("workbooks/a/scripts/q.sql")).toBe(true);
    });
});
