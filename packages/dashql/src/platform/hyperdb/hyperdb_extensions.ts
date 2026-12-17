import type { ManifestFunction, ManifestType } from 'hyperdb-wasm';

import { quoteIdentifier } from '../utils/sql_quote.js';

/// The SQL type of a type of the manifest of an extension, as hyperdb-wasm declares the parameters of its functions,
/// see the types of the manifest in docs/design/packaging.md of the SDK (dbdc-extension-sdk)
function sqlType(type: ManifestType): string {
    switch (type.name) {
        case 'bool':
            return 'boolean';
        case 'smallint':
        case 'integer':
        case 'bigint':
        case 'oid':
        case 'json':
        case 'bytea':
        case 'geography':
        case 'date':
        case 'time':
        case 'timestamp':
        case 'timestamptz':
        case 'interval':
            return type.name;
        case 'float':
            return 'real';
        case 'double':
            return 'double precision';
        case 'varchar':
            return type.length == null ? 'varchar' : `varchar(${type.length})`;
        case 'char':
            return `char(${type.length})`;
        case 'char1':
            return 'char(1)';
        case 'numeric':
        case 'bignumeric':
            return `numeric(${type.precision},${type.scale})`;
        case 'array':
            if (type.element == null) throw new Error('An array type of an extension has no element type');
            return `${sqlType(type.element)}[]`;
        default:
            throw new Error(`Unsupported type of an extension: ${type.name}`);
    }
}

/// The signature of a function of an extension as DROP FUNCTION names it: its name and its parameters with their names
/// and types, without the defaults of the optional ones
export function extensionFunctionSignature(fn: ManifestFunction): string {
    const parameters = (fn.parameters ?? []).map(parameter => {
        const name = quoteIdentifier(parameter.name);
        switch (parameter.kind) {
            case 'scalar':
                if (parameter.type == null) throw new Error(`The parameter ${parameter.name} of ${fn.name} has no type`);
                return `${name} ${sqlType(parameter.type)}`;
            case 'table_input':
                return `${name} TABLE`;
            case 'table_reference':
                return `CONSTREF ${name} TABLE`;
            case 'external_source':
                return `${name} LOCATION`;
            case 'schema':
                throw new Error(`Hyper declares no schema parameters, the parameter ${parameter.name} of ${fn.name} is one`);
        }
    });
    return `${quoteIdentifier(fn.name)}(${parameters.join(', ')})`;
}
