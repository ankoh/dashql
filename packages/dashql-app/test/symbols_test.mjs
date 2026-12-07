// Every symbol that the app and @akohn/dashql-react name is in the SVG symbol atlas, see docs/design/ui_icons.md. A
// reference to a missing symbol draws nothing and fails nowhere else.
// Reads the names in the fragments of the atlas URL (`${icons}#table_24`), the arguments of SymbolIcon, and every string
// that ends like the name of an icon, e.g. the icons of createIcon and of the flavors. Doesn't see names that are
// assembled or that are plain words outside of those two places.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = join(APP, '..');
const REFERENCE = /(?:\}#|\bSymbolIcon\(['"])([a-z]\w*)|['"]([a-z]\w*_(?:12|16|24))['"]/g;

const atlas = readFileSync(join(APP, 'dependencies/svg-symbols/symbols.generated.svg'), 'utf8');
const symbols = new Set(Array.from(atlas.matchAll(/<symbol\b[^>]*\bid="([^"]+)"/g), match => match[1]));

let references = 0;
const failures = [];
for (const src of [join(APP, 'src'), join(PACKAGES, 'dashql-react/src')]) {
    for (const file of readdirSync(src, { recursive: true }).filter(name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))) {
        const path = join(src, file);
        for (const match of readFileSync(path, 'utf8').matchAll(REFERENCE)) {
            const symbol = match[1] ?? match[2];
            references += 1;
            if (!symbols.has(symbol)) failures.push(`${relative(PACKAGES, path)}: the atlas has no symbol ${symbol}`);
        }
    }
}
if (references === 0) failures.push('found no reference to a symbol');
if (failures.length > 0) {
    console.error(failures.join('\n'));
    process.exit(1);
}
console.log(`the atlas has the symbols of ${references} references`);
