//! Catalog object ids.

/// The id of a catalog entry (a script or a descriptor pool)
pub type CatalogEntryId = u32;
/// A database id
pub type CatalogDatabaseId = u32;
/// The catalog version, bumped by every modification
pub type CatalogVersion = u32;
/// The layer of a catalog entry: names resolve against the connection, then the session, and within
/// a layer against older entries first
pub use dashql_buffers::catalog::CatalogLayer;
/// The lowest layer in range queries of the catalog indexes
pub const MIN_LAYER: CatalogLayer = CatalogLayer(u8::MIN);
/// The highest layer in range queries of the catalog indexes
pub const MAX_LAYER: CatalogLayer = CatalogLayer(u8::MAX);

/// The null value of u32 fields in FlatBuffers
pub const PROTO_NULL_U32: u32 = u32::MAX;
/// The first database id
pub const INITIAL_DATABASE_ID: CatalogDatabaseId = 1 << 8;
/// The number of the first schema
pub const INITIAL_SCHEMA_ID: u32 = 1 << 16;
/// The first entry id
pub const INITIAL_ENTRY_ID: CatalogEntryId = 1;

/// The id of a schema: its database and its number among the schemas of the catalog
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CatalogSchemaId {
    /// The database
    pub database: CatalogDatabaseId,
    /// The number of the schema, unique across the databases
    pub schema: u32,
}

/// The id of a table: the entry that declares it and its number among the tables of the entry
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CatalogTableId {
    /// The catalog entry
    pub origin: CatalogEntryId,
    /// The number of the table within the entry
    pub object: u32,
}

impl CatalogTableId {
    pub const fn new(origin: CatalogEntryId, object: u32) -> Self {
        Self { origin, object }
    }

    /// The id as one number, as the buffers hold it
    pub fn pack(&self) -> u64 {
        ((self.origin as u64) << 32) | self.object as u64
    }

    pub fn unpack(packed: u64) -> Self {
        Self { origin: (packed >> 32) as u32, object: packed as u32 }
    }
}

/// The id of a function: the entry that declares it and its number among the functions of the entry
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CatalogFunctionId {
    /// The catalog entry
    pub origin: CatalogEntryId,
    /// The number of the function within the entry
    pub object: u32,
}

/// The id of a catalog object
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CatalogObjectId {
    Database(CatalogDatabaseId),
    Schema(CatalogSchemaId),
    Table(CatalogTableId),
    /// A column by its table and its id in the table
    Column(CatalogTableId, u32),
    Function(CatalogFunctionId),
}
