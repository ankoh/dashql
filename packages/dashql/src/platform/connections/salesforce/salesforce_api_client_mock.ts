import * as auth from '@akohn/dashql-jsonschema/auth.js';
import * as connection from '@akohn/dashql-jsonschema/connection.js';

import * as arrow from 'apache-arrow';

import type { HttpClient, HttpFetchResult } from '../../http_client.js';
import type { OAuthFlow } from '../../oauth_flow.js';
import type { OAuthRedirectData } from '../../oauth_types.js';
import { BASE64URL_CODEC } from '../../utils/base64.js';

// The mock of Salesforce that the config of the app chooses: the setup of the runtime runs as it does against an org,
// the requests of the setup, of the catalog loader and of the queries on the Hyper of Data Cloud are answered from
// the config and the redirect page of the OAuth flow answers at once.

export interface SalesforceConnectorMockConfig {
    enabled: boolean;
    pkceChallenge?: auth.OAuthPKCEChallenge;
    coreAccess: connection.SalesforceCoreAccessToken;
    coreUserInfo: connection.SalesforceCoreUserInfo;
    dataCloudAccess: connection.SalesforceDataCloudAccessToken;
    dataCloudMetadata: connection.SalesforceDataCloudMetadata;
}

/// The code of the authorization that the mock hands out
export const SALESFORCE_MOCK_AUTH_CODE = 'core-access-auth-code';

function json(body: unknown, status = 200): HttpFetchResult {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function encodePart(value: unknown): string {
    return BASE64URL_CODEC.encode(new TextEncoder().encode(JSON.stringify(value)).buffer);
}

/// The fields of an object in snake case, as the REST APIs of Salesforce name them
function snakeCase(value: object): Record<string, unknown> {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`), v]));
}

/// The JWT of the Data Cloud token of the mock, its payload expires when the token of the config does
function dataCloudJwt(access: connection.SalesforceDataCloudAccessToken): string {
    const expiresAt = Date.parse(access.expiresAt ?? '');
    const exp = Number.isFinite(expiresAt) ? Math.floor(expiresAt / 1000) : Math.floor(Date.now() / 1000) + 3600;
    const payload = { ...(access.jwt?.payload ?? {}), exp: access.jwt?.payload?.exp ?? exp };
    return `${encodePart(access.jwt?.header ?? { alg: 'none' })}.${encodePart(payload)}.mock`;
}

/// The SQL of a query of the Hyper of Data Cloud, the field `sql` of its JSON body, null without one
function querySql(init?: RequestInit): string | null {
    if (typeof init?.body !== 'string') return null;
    try {
        const sql = (JSON.parse(init.body) as { sql?: unknown }).sql;
        return typeof sql === 'string' ? sql : null;
    } catch {
        return null;
    }
}

/// A column of strings. Not inferred by `tableFromArrays`: the builders of apache-arrow evaluate generated code, which
/// the Content-Security-Policy of the app forbids.
function utf8Column(values: string[]): arrow.Vector<arrow.Utf8> {
    const encoder = new TextEncoder();
    const encoded = values.map(value => encoder.encode(value));
    const valueOffsets = new Int32Array(values.length + 1);
    encoded.forEach((bytes, index) => { valueOffsets[index + 1] = valueOffsets[index] + bytes.length; });
    const data = new Uint8Array(valueOffsets[values.length]);
    encoded.forEach((bytes, index) => data.set(bytes, valueOffsets[index]));
    return arrow.makeVector(arrow.makeData({ type: new arrow.Utf8(), length: values.length, nullCount: 0, valueOffsets, data }));
}

/// The result of a query of the Hyper of Data Cloud. The catalog of a Database.com connection reads the relations of
/// its Hyper Cloud database from `_hyper_catalog`: the entities of the metadata of the config, as tables of the schema
/// `public`. Its functions from `pg_proc`: none. Every other query returns one row.
function queryAnswer(mock: SalesforceConnectorMockConfig, sql: string | null): arrow.Table {
    if (sql?.includes('_hyper_catalog')) {
        const columns = mock.dataCloudMetadata.metadata.flatMap(entity => (entity.fields ?? []).map((field, index) => ({
            table: entity.name,
            column: field.name,
            position: index + 1,
            type: field.type,
        })));
        return new arrow.Table({
            schema_name: utf8Column(columns.map(() => 'public')),
            table_name: utf8Column(columns.map(column => column.table)),
            column_name: utf8Column(columns.map(column => column.column)),
            ordinal_position: arrow.makeVector(Int32Array.from(columns.map(column => column.position))),
            data_type: utf8Column(columns.map(column => column.type)),
        });
    }
    if (sql?.includes('pg_proc')) {
        return new arrow.Table({ function_schema: utf8Column([]), function_name: utf8Column([]) });
    }
    return arrow.tableFromArrays({ healthy: Int32Array.from([1]) });
}

/// A result of the Hyper of Data Cloud, its status says that the result is complete
function arrowAnswer(table: arrow.Table): HttpFetchResult {
    const status = { queryId: 'mock', completionStatus: 'FINISHED', chunkCount: 1, rowCount: table.numRows };
    return new Response(arrow.tableToIPC(table, 'stream') as Uint8Array<ArrayBuffer>, {
        status: 200,
        headers: { 'content-type': 'application/vnd.apache.arrow.stream', 'x-hyperdb-status': JSON.stringify(status) },
    });
}

/// Answer a request of the setup or of the catalog loader from the mock, null for a request that isn't one of them
export function answerSalesforceMock(mock: SalesforceConnectorMockConfig, input: URL | Request | string, init?: RequestInit): HttpFetchResult | null {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === '/services/oauth2/token') {
        return json({ ...snakeCase(mock.coreAccess), instance_url: mock.coreAccess.instanceUrl ?? url.origin });
    }
    if (url.pathname === '/services/oauth2/userinfo') {
        return json(snakeCase(mock.coreUserInfo));
    }
    if (url.pathname === '/services/a360/token') {
        const access = mock.dataCloudAccess;
        return json({
            access_token: dataCloudJwt(access),
            instance_url: access.instanceUrl,
            token_type: access.tokenType ?? 'Bearer',
            issued_token_type: access.issuedTokenType,
        });
    }
    if (url.pathname === '/api/v3/query') {
        return arrowAnswer(queryAnswer(mock, querySql(init)));
    }
    if (url.pathname.endsWith('/ssot/metadata')) {
        // The entities of every type come with the first one
        const first = url.searchParams.get('entityType') === 'DataModelObject';
        return json({ metadata: first ? mock.dataCloudMetadata.metadata : [] });
    }
    return null;
}

/// The HTTP client of the platform with the requests of Salesforce answered by the mock while the config chooses it
export function mockSalesforceHttp(mock: () => SalesforceConnectorMockConfig | null, http: HttpClient): HttpClient {
    return {
        fetch: async (input, init) => {
            const config = mock();
            const answer = config == null ? null : answerSalesforceMock(config, input, init);
            return answer ?? await http.fetch(input, init);
        },
    };
}

/// The OAuth flow of the platform whose redirect page answers at once with a code while the config chooses the mock
export function mockSalesforceOAuthFlow(mock: () => SalesforceConnectorMockConfig | null, flow: OAuthFlow): OAuthFlow {
    return {
        get redirectVariant() { return flow.redirectVariant; },
        get redirectCallbackUrl() { return flow.redirectCallbackUrl; },
        get debugMode() { return flow.debugMode; },
        get flavor() { return flow.flavor; },
        authorizeWithRedirectPage: async (authorizationUrl, accepts, signal, onEvent) => {
            if (mock() == null) return await flow.authorizeWithRedirectPage(authorizationUrl, accepts, signal, onEvent);
            signal.throwIfAborted();
            const encoded = authorizationUrl.searchParams.get('state') ?? '';
            const state = JSON.parse(new TextDecoder().decode(BASE64URL_CODEC.decode(encoded)));
            const callback: OAuthRedirectData = { state, code: SALESFORCE_MOCK_AUTH_CODE };
            if (!accepts(callback)) throw new Error('The mock of Salesforce got a callback of another flow');
            return callback;
        },
        authorizeWithLoopback: (authorizationUrl, callbackUrl, signal, onEvent) => flow.authorizeWithLoopback(authorizationUrl, callbackUrl, signal, onEvent),
    };
}
