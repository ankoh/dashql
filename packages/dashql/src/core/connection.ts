/// The views of the connections of the runtime, declared by the module (`packages/dashql-core-bindings/src/connection/view.rs`):
/// a connection is a slice `connection` of the `Runtime`, the list of the connections the slice `connectionList`. The
/// actions of a connection are `ConnectionAction` of the runtime, see docs/design/dashql_runtime.md.
export type {
    ConnectionCatalogUpdates,
    ConnectionDetailsView,
    ConnectionError,
    ConnectionLabel,
    ConnectionListEntry,
    ConnectionListView,
    ConnectionSaveView,
    ConnectionSecrets,
    ConnectionTableName,
    ConnectionTokenSummary,
    ConnectionView,
    HyperLinkBindingView,
    HyperLinkView,
    JsonParams,
} from '@akohn/dashql-wasm/dashql_core.js';
/// The views of the saves of connections (`packages/dashql-core-bindings/src/connection_persistence/view.rs`)
export type { ConnectionSaveOutcome, UnwrittenConnectionCopy } from '@akohn/dashql-wasm/dashql_core.js';
/// The connector, the status and the health of a connection, numeric enums of the module
export { ConnectionHealth, ConnectionStatus, ConnectorType } from '@akohn/dashql-wasm/dashql_core.js';
