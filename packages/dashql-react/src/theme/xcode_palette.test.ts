import { describe, expect, it } from 'vitest';
import { xcodeDarkPalette, xcodeLightPalette } from './xcode_palette.js';
import TOKENS_CSS from '../../styles/tokens.css?raw';

// The light and the dark value of a token of the theme
function tokenValues(name: string): [string, string] {
    const match = new RegExp(String.raw`--${name}:\s*light-dark\(([^,]+),\s*([^)]+)\);`).exec(TOKENS_CSS);
    if (match == null) throw new Error(`missing token --${name}`);
    return [match[1].trim(), match[2].trim()];
}

describe('xcode palettes', () => {
    it('takes the colors of code from the Xcode palettes', () => {
        const expected: [string, string | undefined, string | undefined][] = [
            ['code_fg', xcodeLightPalette.foreground, xcodeDarkPalette.foreground],
            ['code_caret', xcodeLightPalette.caret ?? xcodeLightPalette.foreground, xcodeDarkPalette.caret],
            ['code_selection', xcodeLightPalette.selection, xcodeDarkPalette.selection],
            ['code_selection_match', xcodeLightPalette.selectionMatch, xcodeDarkPalette.selectionMatch],
            ['code_gutter_fg', xcodeLightPalette.gutterForeground, xcodeDarkPalette.gutterForeground ?? xcodeDarkPalette.comment],
            ['code_line_highlight', xcodeLightPalette.lineHighlight, xcodeDarkPalette.lineHighlight],
            ['code_comment', xcodeLightPalette.comment, xcodeDarkPalette.comment],
            ['code_keyword', xcodeLightPalette.keyword, xcodeDarkPalette.keyword],
            ['code_type_operator', xcodeLightPalette.typeOperator, xcodeDarkPalette.typeOperator ?? xcodeDarkPalette.foreground],
            ['code_type_name', xcodeLightPalette.typeName, xcodeDarkPalette.typeName],
            ['code_property_name', xcodeLightPalette.propertyName, xcodeDarkPalette.propertyName],
            ['code_string', xcodeLightPalette.string, xcodeDarkPalette.string],
            ['code_name', xcodeLightPalette.name, xcodeDarkPalette.name],
            ['code_variable_name', xcodeLightPalette.variableName, xcodeDarkPalette.variableName],
            ['code_variable_definition', xcodeLightPalette.variableDefinition, xcodeDarkPalette.variableDefinition],
            ['code_link', xcodeLightPalette.link, xcodeDarkPalette.link],
        ];
        for (const [name, light, dark] of expected) {
            const [tokenLight, tokenDark] = tokenValues(name);
            expect([name, tokenLight.toLowerCase(), tokenDark.toLowerCase()]).toEqual([name, light?.toLowerCase(), dark?.toLowerCase()]);
        }
    });
});
