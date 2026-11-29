import palettes from './xcode_palettes.json' with { type: 'json' };

/// The colors of the Xcode editor themes of the editor of the app (CodeMirror). The names follow its highlight tags.
/// They are plain JSON (xcode_palettes.json) because the code blocks of the website (Shiki) take them too: Node reads
/// the file by its path when it evaluates the config of the website.

export interface XcodePalette {
    background: string;
    foreground: string;
    caret?: string;
    selection: string;
    selectionMatch: string;
    gutterBackground?: string;
    gutterForeground?: string;
    lineHighlight: string;
    comment: string;
    keyword: string;
    /// Type operators, and type names of the light theme where no typeName color is set
    typeOperator?: string;
    typeName: string;
    propertyName: string;
    string: string;
    name: string;
    variableName: string;
    variableDefinition: string;
    link: string;
}

export const xcodeLightPalette: XcodePalette = palettes.light;

export const xcodeDarkPalette: XcodePalette = palettes.dark;
