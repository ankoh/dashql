import type { ImportSource } from '@akohn/dashql/runtime';

/// A workbook folder picked by an input with `webkitdirectory` as the source of an import: its files by their paths,
/// the name of the folder and the path in it. The runtime decides what each file is by its path and reads the files that
/// it imports. Browsers do not include directory entries in a FileList, so an empty scripts folder can't be seen.
export function browserWorkbookFolder(picked: FileList | readonly File[]): ImportSource {
    return { pickedFolder: Array.from(picked, file => ({ path: file.webkitRelativePath, file })) };
}
