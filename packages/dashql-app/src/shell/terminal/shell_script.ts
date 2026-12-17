import type * as dashql from '@akohn/dashql';

function terminateStatement(text: string): string {
    return text.endsWith(';') ? text : `${text};`;
}

/// Split SQL into its statements, keeping SQL that does not parse as a single statement
function splitSql(core: dashql.DashQL, catalog: dashql.DashQLCatalog, sql: string, out: string[]) {
    const trimmed = sql.trim();
    if (trimmed.length === 0) return;

    const bytes = new TextEncoder().encode(sql);
    const decoder = new TextDecoder();
    const script = core.createScript(catalog);
    try {
        script.replaceText(sql);
        script.parse();
        const parsed = script.getParsed();
        const reader = parsed.read();
        if (reader.scannerErrorsLength() > 0 || reader.parserErrorsLength() > 0 || reader.statementsLength() === 0) {
            out.push(terminateStatement(trimmed));
            return;
        }
        for (let i = 0; i < reader.statementsLength(); ++i) {
            const span = reader.statements(i)!.statementSpan();
            if (!span) continue;
            const text = decoder.decode(bytes.subarray(span.offset(), span.offset() + span.length())).trim();
            if (text.length > 0) out.push(terminateStatement(text));
        }
    } finally {
        script.destroy();
    }
}

/// Split a script into the prompts the shell offers one after another, e.g. a shared script or a snippet.
/// Lines starting with a dot or a backslash are shell commands, everything between them is SQL.
export function splitShellScript(core: dashql.DashQL, catalog: dashql.DashQLCatalog, script: string): string[] {
    const out: string[] = [];
    let sql: string[] = [];
    for (const line of script.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('.') || trimmed.startsWith('\\')) {
            splitSql(core, catalog, sql.join('\n'), out);
            sql = [];
            out.push(trimmed);
        } else {
            sql.push(line);
        }
    }
    splitSql(core, catalog, sql.join('\n'), out);
    return out;
}
