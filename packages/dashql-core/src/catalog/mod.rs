//! The catalog publishes catalog entries (the declarations of analyzed scripts and descriptor pools)
//! atomically and resolves table names across them. Entries are immutable once published and shared
//! through [`CatalogEntryRef`]. A script entry holds only declarations and names, never the analysis,
//! so publishing does not keep ASTs or earlier analyses alive (see `docs/design/core_analysis_catalog.md`).

pub mod descriptor;
pub mod entry;
pub mod ids;
pub mod names;

pub use descriptor::DescriptorEntry;
pub use entry::*;
pub use ids::*;
pub use names::{IndexedName, NameSearchIndex};

use crate::capabilities::Capabilities;
use crate::error::{Error, Result};
use crate::hash::HashMap;
use dashql_buffers::analyzer::TableT;
use dashql_buffers::catalog::{CatalogDescriptorT, FlatCatalogEntryT, FlatCatalogT};
use dashql_buffers::status::StatusCode;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

/// A published script: its declarations and the names that completion searches.
///
/// The catalog keeps only this part of an analysis. Neither field refers to other entries, so
/// published scripts never keep earlier versions of each other alive.
#[derive(Clone, Debug)]
pub struct PublishedScript {
    /// The id of the catalog the script was analyzed against (`Catalog::id`)
    pub catalog_id: u64,
    /// The declarations
    pub entry: Arc<CatalogEntryData>,
    /// The names of the script
    pub names: Arc<NameSearchIndex>,
}

/// A published catalog entry
#[derive(Clone, Debug)]
pub enum CatalogEntryRef {
    Script(PublishedScript),
    Descriptor(Arc<DescriptorEntry>),
}

impl CatalogEntryRef {
    pub fn data(&self) -> &CatalogEntryData {
        self.shared_data()
    }

    /// The declarations of the entry, shared with the analyzed scripts that depend on it
    pub fn shared_data(&self) -> &Arc<CatalogEntryData> {
        match self {
            CatalogEntryRef::Script(s) => &s.entry,
            CatalogEntryRef::Descriptor(d) => &d.entry,
        }
    }

    /// The name search index of the entry, built on first use
    pub fn name_search_index(&self) -> &NameSearchIndex {
        match self {
            CatalogEntryRef::Script(s) => &s.names,
            CatalogEntryRef::Descriptor(d) => d.name_search_index(),
        }
    }
}

/// Canonical ids, reserved during analysis and never reused
#[derive(Debug)]
struct IdReservations {
    /// The reserved database ids by database name
    database_ids_by_name: HashMap<String, CatalogDatabaseId>,
    /// The reserved schema ids by (database, schema)
    schema_ids_by_name: HashMap<(String, String), CatalogSchemaId>,
    /// The next database id to reserve
    next_database_id: CatalogDatabaseId,
    /// The number of the next schema to reserve
    next_schema_id: u32,
    /// The reserved table and function ids of the entries, by (entry, kind, qualified name, occurrence)
    object_ids: HashMap<(CatalogEntryId, ObjectKind, QualifiedKey, u32), u32>,
    /// The next table and function id to reserve in an entry
    next_object_ids: HashMap<(CatalogEntryId, ObjectKind), u32>,
    /// The reserved column ids of the tables, by (table, column name, occurrence)
    column_ids: HashMap<(CatalogTableId, Arc<str>, u32), u32>,
    /// The next column id to reserve in a table
    next_column_ids: HashMap<CatalogTableId, u32>,
}

/// The kind of an object that an entry declares
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ObjectKind {
    Table,
    Function,
}

impl IdReservations {
    /// Reserve the id of an object of an entry
    fn object_id(&mut self, entry: CatalogEntryId, kind: ObjectKind, name: &QualifiedKey, occurrence: u32) -> u32 {
        let key = (entry, kind, name.clone(), occurrence);
        if let Some(&id) = self.object_ids.get(&key) {
            return id;
        }
        let next = self.next_object_ids.entry((entry, kind)).or_insert(0);
        let id = *next;
        *next += 1;
        self.object_ids.insert(key, id);
        id
    }

    /// Release the object and column ids of an entry
    fn release_entry(&mut self, entry: CatalogEntryId) {
        self.object_ids.retain(|(e, ..), _| *e != entry);
        self.next_object_ids.retain(|(e, _), _| *e != entry);
        self.column_ids.retain(|(table, ..), _| table.origin != entry);
        self.next_column_ids.retain(|table, _| table.origin != entry);
    }
}

/// The source of catalog entry ids.
///
/// Catalogs that share a source never hand out the same entry id, so entry ids identify scripts and
/// descriptor pools across all of these catalogs. A catalog created with [`Catalog::new`] has a
/// source of its own.
#[derive(Clone, Debug)]
pub struct EntryIdSource {
    /// The next entry id to allocate
    next: Arc<AtomicU32>,
}

impl Default for EntryIdSource {
    fn default() -> Self {
        Self::new()
    }
}

impl EntryIdSource {
    /// A source that starts at the initial entry id
    pub fn new() -> Self {
        Self { next: Arc::new(AtomicU32::new(INITIAL_ENTRY_ID)) }
    }

    /// Allocate an entry id
    pub fn allocate(&self) -> CatalogEntryId {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        assert!(id != PROTO_NULL_U32, "catalog entry ID namespace exhausted");
        id
    }

    /// Was the entry id allocated by this source?
    pub fn allocated(&self, id: CatalogEntryId) -> bool {
        id >= INITIAL_ENTRY_ID && id < self.next.load(Ordering::Relaxed)
    }
}

/// Fail for a value that is not a layer, the FlatBuffers enum admits every byte
fn check_layer(layer: CatalogLayer) -> Result<()> {
    match layer.variant_name() {
        Some(_) => Ok(()),
        None => Err(Error::invalid_argument("invalid catalog layer")),
    }
}

/// The source of unique catalog ids
static NEXT_CATALOG_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The key of an entry by its qualified schema: (database, schema, layer, id)
pub type QualifiedSchemaEntryKey = (Arc<str>, Arc<str>, CatalogLayer, CatalogEntryId);

/// The published state of a catalog at one point in time.
///
/// Immutable once published: analyses keep the snapshot they resolved against, so their catalog
/// locations stay valid however the catalog changes later. A snapshot holds declarations and names,
/// never analyses, so keeping one alive keeps no earlier analysis alive.
#[derive(Clone, Debug)]
pub struct CatalogSnapshot {
    /// The process-unique id of the catalog
    id: u64,
    /// The version, bumped by every modification
    version: CatalogVersion,
    /// The published entries, scripts and descriptor pools, with their layers
    entries: HashMap<CatalogEntryId, (CatalogEntryRef, CatalogLayer)>,
    /// The entries ordered by (layer, id)
    entries_ranked: BTreeSet<(CatalogLayer, CatalogEntryId)>,
    /// The entries by (database, schema, layer, id)
    entries_by_qualified_schema: BTreeSet<QualifiedSchemaEntryKey>,
    /// The entries by (schema, layer, id)
    entries_by_schema: BTreeSet<(Arc<str>, CatalogLayer, CatalogEntryId)>,
    /// The databases referenced by entries, by name
    databases: BTreeMap<Arc<str>, CatalogDatabaseId>,
    /// The schemas referenced by entries, by (database, schema)
    schemas: BTreeMap<(Arc<str>, Arc<str>), CatalogSchemaId>,
    /// The relations that the connection reported as gone, their declarations in scripts are hidden until the
    /// connection has them again. An empty part of a name matches any database or schema.
    absent_relations: Vec<QualifiedKey>,
    /// The extensions of SQL that the scripts of the catalog may use, see `capabilities`
    capabilities: Capabilities,
}

/// The catalog: the current snapshot and the ids that outlive snapshots.
///
/// Reads go to the current snapshot (`Deref`). A modification copies the snapshot if an analysis
/// still holds it (`DerefMut` is `Arc::make_mut`), so published snapshots never change.
#[derive(Debug)]
pub struct Catalog {
    /// The current snapshot
    current: Arc<CatalogSnapshot>,
    /// The canonical ids, reserved during analysis and never reused
    ids: RefCell<IdReservations>,
    /// The source of the entry ids
    entry_ids: EntryIdSource,
}

impl std::ops::Deref for Catalog {
    type Target = CatalogSnapshot;

    fn deref(&self) -> &CatalogSnapshot {
        &self.current
    }
}

impl std::ops::DerefMut for Catalog {
    fn deref_mut(&mut self) -> &mut CatalogSnapshot {
        Arc::make_mut(&mut self.current)
    }
}

impl Default for Catalog {
    fn default() -> Self {
        Self::new()
    }
}

impl Catalog {
    pub fn new() -> Self {
        Self::with_entry_ids(EntryIdSource::new())
    }

    /// A catalog that allocates its entry ids from a shared source
    pub fn with_entry_ids(entry_ids: EntryIdSource) -> Self {
        Self {
            current: Arc::new(CatalogSnapshot {
                id: NEXT_CATALOG_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
                version: 1,
                entries: HashMap::default(),
                entries_ranked: BTreeSet::new(),
                entries_by_qualified_schema: BTreeSet::new(),
                entries_by_schema: BTreeSet::new(),
                databases: BTreeMap::new(),
                schemas: BTreeMap::new(),
                absent_relations: Vec::new(),
                capabilities: Capabilities::ALL,
            }),
            ids: RefCell::new(IdReservations {
                database_ids_by_name: HashMap::default(),
                schema_ids_by_name: HashMap::default(),
                next_database_id: INITIAL_DATABASE_ID,
                next_schema_id: INITIAL_SCHEMA_ID,
                object_ids: HashMap::default(),
                next_object_ids: HashMap::default(),
                column_ids: HashMap::default(),
                next_column_ids: HashMap::default(),
            }),
            entry_ids,
        }
    }

    /// Choose the extensions of SQL that the scripts of the catalog may use. An analysis keeps the snapshot with the
    /// capabilities it was made with, a change bumps the version so that earlier analyses are no longer current.
    pub fn set_capabilities(&mut self, capabilities: Capabilities) {
        if self.current.capabilities != capabilities {
            let snapshot = Arc::make_mut(&mut self.current);
            snapshot.capabilities = capabilities;
            snapshot.version += 1;
        }
    }

    /// The current snapshot
    pub fn snapshot(&self) -> &Arc<CatalogSnapshot> {
        &self.current
    }

    /// Is a snapshot of this catalog current? A snapshot stays current while the version stays,
    /// i.e. while the declarations that analyses resolve against stay the same.
    pub fn is_current(&self, snapshot: &CatalogSnapshot) -> bool {
        snapshot.id == self.current.id && snapshot.version == self.current.version
    }
}

impl CatalogSnapshot {
    /// The process-unique id of the catalog
    pub fn id(&self) -> u64 {
        self.id
    }

    /// The extensions of SQL that the scripts of the catalog may use, all of them by default
    pub fn capabilities(&self) -> Capabilities {
        self.capabilities
    }

    pub fn version(&self) -> CatalogVersion {
        self.version
    }

    pub fn contains(&self, id: CatalogEntryId) -> bool {
        self.entries.contains_key(&id)
    }

    pub fn entry(&self, id: CatalogEntryId) -> Option<&CatalogEntryRef> {
        self.entries.get(&id).map(|(entry, _)| entry)
    }

    /// The layer of an entry
    pub fn layer(&self, id: CatalogEntryId) -> Option<CatalogLayer> {
        self.entries.get(&id).map(|(_, layer)| *layer)
    }

    /// A published script
    fn script(&self, id: CatalogEntryId) -> Option<(&PublishedScript, CatalogLayer)> {
        match self.entries.get(&id)? {
            (CatalogEntryRef::Script(script), layer) => Some((script, *layer)),
            _ => None,
        }
    }

    /// A published descriptor pool
    fn descriptor_entry(&self, id: CatalogEntryId) -> Option<(&Arc<DescriptorEntry>, CatalogLayer)> {
        match self.entries.get(&id)? {
            (CatalogEntryRef::Descriptor(descriptor), layer) => Some((descriptor, *layer)),
            _ => None,
        }
    }

    /// The entries in resolution order: by layer, then by entry id
    pub fn entries_ranked(&self) -> impl Iterator<Item = (CatalogLayer, &CatalogEntryRef)> {
        // Every ranked entry is an entry
        self.entries_ranked.iter().filter_map(|(layer, id)| Some((*layer, self.entry(*id)?)))
    }

    /// The databases by name
    pub fn databases(&self) -> &BTreeMap<Arc<str>, CatalogDatabaseId> {
        &self.databases
    }

    /// The schemas by (database, schema)
    pub fn schemas(&self) -> &BTreeMap<(Arc<str>, Arc<str>), CatalogSchemaId> {
        &self.schemas
    }

    /// The entries by (database, schema, layer, id)
    pub fn entries_by_qualified_schema(&self) -> &BTreeSet<QualifiedSchemaEntryKey> {
        &self.entries_by_qualified_schema
    }

    /// The entries by (schema, layer, id)
    pub fn entries_by_schema(&self) -> &BTreeSet<(Arc<str>, CatalogLayer, CatalogEntryId)> {
        &self.entries_by_schema
    }
}

impl Catalog {
    /// Allocate an entry id
    pub fn allocate_entry_id(&self) -> CatalogEntryId {
        self.entry_ids.allocate()
    }

    /// Was the entry id allocated by the id source of the catalog?
    pub fn entry_id_allocated(&self, id: CatalogEntryId) -> bool {
        self.entry_ids.allocated(id)
    }

    /// Reserve the canonical id of a database
    pub fn reserve_database_id(&self, database: &str) -> CatalogDatabaseId {
        let mut ids = self.ids.borrow_mut();
        if let Some(&id) = ids.database_ids_by_name.get(database) {
            return id;
        }
        let id = ids.next_database_id;
        ids.next_database_id += 1;
        ids.database_ids_by_name.insert(database.to_string(), id);
        id
    }

    /// Reserve the id of a table of an entry.
    ///
    /// The id is keyed by the qualified name and the occurrence of that name among the tables of the
    /// entry, so a table keeps its id across versions of the entry however its declarations move. A
    /// fresh entry gets the ids in declaration order. Dropping the entry releases its ids.
    pub fn reserve_table_id(&self, entry: CatalogEntryId, name: &QualifiedKey, occurrence: u32) -> CatalogTableId {
        CatalogTableId::new(entry, self.ids.borrow_mut().object_id(entry, ObjectKind::Table, name, occurrence))
    }

    /// Reserve the id of a function of an entry, like [`Catalog::reserve_table_id`]
    pub fn reserve_function_id(
        &self,
        entry: CatalogEntryId,
        name: &QualifiedKey,
        occurrence: u32,
    ) -> CatalogFunctionId {
        CatalogFunctionId {
            origin: entry,
            object: self.ids.borrow_mut().object_id(entry, ObjectKind::Function, name, occurrence),
        }
    }

    /// Reserve the id of a column of a table, keyed by the column name and its occurrence among the
    /// columns of the table
    pub fn reserve_column_id(&self, table: CatalogTableId, name: &Arc<str>, occurrence: u32) -> u32 {
        let mut ids = self.ids.borrow_mut();
        let key = (table, name.clone(), occurrence);
        if let Some(&id) = ids.column_ids.get(&key) {
            return id;
        }
        let next = ids.next_column_ids.entry(table).or_insert(0);
        let id = *next;
        *next += 1;
        ids.column_ids.insert(key, id);
        id
    }

    /// Reserve the canonical id of a schema
    pub fn reserve_schema_id(&self, database: &str, schema: &str, database_id: CatalogDatabaseId) -> CatalogSchemaId {
        let mut ids = self.ids.borrow_mut();
        let key = (database.to_string(), schema.to_string());
        if let Some(&id) = ids.schema_ids_by_name.get(&key) {
            return id;
        }
        let id = CatalogSchemaId { database: database_id, schema: ids.next_schema_id };
        ids.next_schema_id += 1;
        ids.schema_ids_by_name.insert(key, id);
        id
    }

    fn check_canonical_ids(&self, entry: &CatalogEntryData) -> Result<()> {
        let ids = self.ids.borrow();
        let out_of_sync = || Error::status(StatusCode::CATALOG_ID_OUT_OF_SYNC);
        for (name, &i) in &entry.databases_by_name {
            let database = entry.database_references.get(i).ok_or_else(out_of_sync)?;
            if ids.database_ids_by_name.get(&**name) != Some(&database.database_id) {
                return Err(out_of_sync());
            }
        }
        for ((db, schema), &i) in &entry.schemas_by_qualified_name {
            let reference = entry.schema_references.get(i).ok_or_else(out_of_sync)?;
            if ids.schema_ids_by_name.get(&(db.to_string(), schema.to_string())) != Some(&reference.schema_id) {
                return Err(out_of_sync());
            }
        }
        Ok(())
    }

    /// Load an analyzed script
    pub fn load_script(&mut self, script: impl Into<PublishedScript>, layer: CatalogLayer) -> Result<()> {
        self.load_scripts(&[(script.into(), layer)])
    }

    /// Atomically add or replace scripts
    pub fn load_scripts<S: Clone + Into<PublishedScript>>(&mut self, scripts: &[(S, CatalogLayer)]) -> Result<()> {
        if scripts.is_empty() {
            return Ok(());
        }
        let scripts: Vec<(PublishedScript, CatalogLayer)> =
            scripts.iter().map(|(script, layer)| (script.clone().into(), *layer)).collect();
        let mut batch_ids = BTreeSet::new();
        for (_, layer) in &scripts {
            check_layer(*layer)?;
        }
        for (script, _) in &scripts {
            if script.catalog_id != self.id {
                return Err(Error::status(StatusCode::CATALOG_MISMATCH));
            }
            let id = script.entry.catalog_entry_id;
            if !batch_ids.insert(id) {
                return Err(Error::status(StatusCode::EXTERNAL_ID_COLLISION));
            }
            if self.descriptor_entry(id).is_some() {
                return Err(Error::status(StatusCode::EXTERNAL_ID_COLLISION));
            }
            self.check_canonical_ids(&script.entry)?;
        }
        // Scripts that declare what their published versions declare replace them in place: the
        // indexes stay valid and the catalog version stays, so the analyses of other scripts remain
        // current
        let unchanged = scripts.iter().all(|(script, layer)| {
            self.script(script.entry.catalog_entry_id).is_some_and(|(published, published_layer)| {
                published_layer == *layer && published.entry.same_declarations(&script.entry)
            })
        });
        if unchanged {
            for (script, layer) in scripts {
                self.entries.insert(script.entry.catalog_entry_id, (CatalogEntryRef::Script(script), layer));
            }
            return Ok(());
        }
        let mut staged = self.entries.clone();
        for (script, layer) in scripts {
            staged.insert(script.entry.catalog_entry_id, (CatalogEntryRef::Script(script), layer));
        }
        self.publish_entries(staged)
    }

    /// Build all indexes before committing
    fn publish_entries(&mut self, entries: HashMap<CatalogEntryId, (CatalogEntryRef, CatalogLayer)>) -> Result<()> {
        let mut entries_ranked = BTreeSet::new();
        let mut entries_by_qualified_schema = BTreeSet::new();
        let mut entries_by_schema = BTreeSet::new();
        let mut databases: BTreeMap<Arc<str>, CatalogDatabaseId> = BTreeMap::new();
        let mut schemas: BTreeMap<(Arc<str>, Arc<str>), CatalogSchemaId> = BTreeMap::new();

        for (entry, layer) in entries.values() {
            let layer = *layer;
            let data = entry.data();
            let entry_id = data.catalog_entry_id;
            entries_ranked.insert((layer, entry_id));
            let out_of_sync = || Error::status(StatusCode::CATALOG_ID_OUT_OF_SYNC);
            for (name, &i) in &data.databases_by_name {
                let id = data.database_references.get(i).ok_or_else(out_of_sync)?.database_id;
                if *databases.entry(name.clone()).or_insert(id) != id {
                    return Err(out_of_sync());
                }
            }
            for ((db_name, schema_name), &i) in &data.schemas_by_qualified_name {
                let id = data.schema_references.get(i).ok_or_else(out_of_sync)?.schema_id;
                let known = *schemas.entry((db_name.clone(), schema_name.clone())).or_insert(id);
                if known != id || !databases.contains_key(db_name) {
                    return Err(out_of_sync());
                }
                entries_by_qualified_schema.insert((db_name.clone(), schema_name.clone(), layer, entry_id));
                entries_by_schema.insert((schema_name.clone(), layer, entry_id));
            }
        }
        self.entries = entries;
        self.entries_ranked = entries_ranked;
        self.entries_by_qualified_schema = entries_by_qualified_schema;
        self.entries_by_schema = entries_by_schema;
        self.databases = databases;
        self.schemas = schemas;
        self.version += 1;
        Ok(())
    }

    /// Replace a descriptor pool atomically
    pub fn replace_descriptor(
        &mut self,
        id: CatalogEntryId,
        layer: CatalogLayer,
        descriptor: CatalogDescriptorT,
    ) -> Result<()> {
        if !self.entry_id_allocated(id) || self.script(id).is_some() {
            return Err(Error::invalid_argument("invalid or colliding receiver catalog entry ID"));
        }
        check_layer(layer)?;
        // Equal descriptors declare the same, the catalog version stays and the analyses stay current
        if self
            .descriptor_entry(id)
            .is_some_and(|(e, published_layer)| published_layer == layer && e.descriptor == descriptor)
        {
            return Ok(());
        }
        let entry = DescriptorEntry::new(self, id, descriptor)?;
        let reported: Vec<QualifiedKey> = entry.entry.table_declarations.iter().map(|t| t.table_name.key()).collect();
        let mut staged = self.entries.clone();
        staged.insert(id, (CatalogEntryRef::Descriptor(Arc::new(entry)), layer));
        self.publish_entries(staged)?;
        // The connection has these relations again
        self.absent_relations.retain(|absent| !reported.iter().any(|table| same_relation(absent, table)));
        Ok(())
    }

    /// Update the tables of a descriptor pool, an unknown pool is created in the layer. The tables describe the
    /// databases in full and the relations: a relation that has no table anymore is gone, scripts that declare it no
    /// longer provide it. Tables that the update leaves as they are keep their position, an update that changes nothing
    /// keeps the catalog version.
    pub fn replace_tables(
        &mut self,
        id: CatalogEntryId,
        layer: CatalogLayer,
        databases: &[String],
        relations: &[QualifiedKey],
        new_tables: Vec<TableT>,
    ) -> Result<()> {
        let known = self.descriptor_entry(id).map(|(entry, layer)| (entry.clone(), layer));
        let mut descriptor = CatalogDescriptorT::default();
        let mut before: &[TableT] = &[];
        if let Some((entry, _)) = &known {
            before = entry.descriptor.tables.as_deref().unwrap_or_default();
            descriptor.function_declarations = entry.descriptor.function_declarations.clone();
            descriptor.functions_complete = entry.descriptor.functions_complete;
        }
        let key_of = |table: &TableT| -> QualifiedKey {
            let name = table.table_name.as_deref();
            let part = |part: Option<&String>| Arc::from(part.map_or("", String::as_str));
            (
                part(name.and_then(|name| name.database_name.as_ref())),
                part(name.and_then(|name| name.schema_name.as_ref())),
                part(name.and_then(|name| name.table_name.as_ref())),
            )
        };
        let new_keys: Vec<QualifiedKey> = new_tables.iter().map(key_of).collect();
        let before_keys: Vec<QualifiedKey> = before.iter().map(key_of).collect();
        let mut tables: Vec<TableT> = Vec::with_capacity(before.len() + new_tables.len());
        for (table, key) in before.iter().zip(&before_keys) {
            if let Some((next, _)) = new_tables.iter().zip(&new_keys).find(|(_, k)| *k == key) {
                tables.push(next.clone());
            } else if !relations.iter().any(|r| same_relation(r, key))
                && !databases.iter().any(|d| d.as_str() == &*key.0)
            {
                tables.push(table.clone());
            }
        }
        for (table, key) in new_tables.into_iter().zip(&new_keys) {
            if !before_keys.contains(key) {
                tables.push(table);
            }
        }
        // The relations that the connection has no table of are gone, the others are not
        let mut absent = self.absent_relations.clone();
        absent.retain(|a| !new_keys.iter().any(|k| same_relation(a, k)));
        for relation in relations {
            if !new_keys.iter().any(|k| same_relation(relation, k)) && !absent.contains(relation) {
                absent.push(relation.clone());
            }
        }
        let absent_changed = absent != self.absent_relations;
        if tables == before && known.is_some() {
            if absent_changed {
                self.absent_relations = absent;
                self.version += 1;
            }
            return Ok(());
        }
        descriptor.tables = Some(tables);
        self.replace_descriptor(id, known.as_ref().map_or(layer, |(_, layer)| *layer), descriptor)?;
        self.absent_relations = absent;
        Ok(())
    }

    /// The relations that the connection reported as gone
    pub fn absent_relations(&self) -> &[QualifiedKey] {
        &self.absent_relations
    }

    /// The descriptor of a descriptor pool
    pub fn descriptor(&self, id: CatalogEntryId) -> Option<&CatalogDescriptorT> {
        self.descriptor_entry(id).map(|(entry, _)| &entry.descriptor)
    }

    /// Drop a descriptor pool
    pub fn drop_descriptor(&mut self, id: CatalogEntryId) -> Result<()> {
        if self.descriptor_entry(id).is_none() {
            return Ok(());
        }
        self.ids.borrow_mut().release_entry(id);
        let mut staged = self.entries.clone();
        staged.remove(&id);
        self.publish_entries(staged)
    }

    /// Drop a script
    pub fn drop_script(&mut self, id: CatalogEntryId) {
        // Also for scripts that were analyzed but never published. A descriptor pool published under the id of the
        // script owns the ids, they stay until the pool is dropped.
        if self.descriptor_entry(id).is_none() {
            self.ids.borrow_mut().release_entry(id);
        }
        if self.script(id).is_none() {
            return;
        }
        let mut staged = self.entries.clone();
        staged.remove(&id);
        // The other entries were published together, without one of them they don't conflict either
        let _ = self.publish_entries(staged);
    }

    /// Clear the catalog
    pub fn clear(&mut self) {
        self.entries_by_qualified_schema.clear();
        self.entries_by_schema.clear();
        self.entries_ranked.clear();
        self.entries.clear();
        self.schemas.clear();
        self.databases.clear();
        self.absent_relations.clear();
        self.version += 1;
    }
}

/// Keep the tables of a flattened catalog whose qualified name contains a text in lower case, and what holds them
fn retain_flat_tables(flat: &mut FlatCatalogT, needle: &str) {
    let names = flat.name_dictionary.as_deref().unwrap_or_default();
    let name = |entry: &FlatCatalogEntryT| names.get(entry.name_id as usize).map_or("", String::as_str);
    let children = |entries: &[FlatCatalogEntryT], parent: &FlatCatalogEntryT| {
        let begin = parent.child_begin as usize;
        entries.get(begin..begin + parent.child_count as usize).unwrap_or_default().to_vec()
    };
    let (all_schemas, all_tables, all_columns) = (
        flat.schemas.take().unwrap_or_default(),
        flat.tables.take().unwrap_or_default(),
        flat.columns.take().unwrap_or_default(),
    );
    let (mut databases, mut schemas, mut tables, mut columns) = (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    /// Add an entry with its children below the parent
    fn push(
        entries: &mut Vec<FlatCatalogEntryT>,
        mut entry: FlatCatalogEntryT,
        parent: usize,
        child_begin: usize,
        child_count: usize,
    ) {
        entry.flat_entry_idx = entries.len() as u32;
        entry.flat_parent_idx = parent as u32;
        entry.child_begin = child_begin as u32;
        entry.child_count = child_count as u32;
        entries.push(entry);
    }
    for database in flat.databases.take().unwrap_or_default() {
        let schemas_begin = schemas.len();
        for schema in children(&all_schemas, &database) {
            let tables_begin = tables.len();
            for table in children(&all_tables, &schema) {
                // A script can declare a table without a database or a schema, their names are empty
                let parts = [name(&database), name(&schema), name(&table)];
                let qualified: Vec<&str> = parts.into_iter().filter(|part| !part.is_empty()).collect();
                if !qualified.join(".").to_lowercase().contains(needle) {
                    continue;
                }
                let columns_begin = columns.len();
                for column in children(&all_columns, &table) {
                    push(&mut columns, column, tables.len(), 0, 0);
                }
                let column_count = columns.len() - columns_begin;
                push(&mut tables, table, schemas.len(), columns_begin, column_count);
            }
            if tables.len() > tables_begin {
                let table_count = tables.len() - tables_begin;
                push(&mut schemas, schema, databases.len(), tables_begin, table_count);
            }
        }
        if schemas.len() > schemas_begin {
            let schema_count = schemas.len() - schemas_begin;
            push(&mut databases, database, 0, schemas_begin, schema_count);
        }
    }
    flat.databases = Some(databases);
    flat.schemas = Some(schemas);
    flat.tables = Some(tables);
    flat.columns = Some(columns);
}

impl CatalogSnapshot {
    /// Flatten the catalog.
    ///
    /// Databases, schemas and tables are merged across entries and ordered by name. A table name that
    /// occurs in several entries is taken from the first entry in resolution order. Names go through a
    /// dictionary, built in resolution order, so that JS only decodes the names it renders.
    pub fn flatten(&self) -> FlatCatalogT {
        /// A table of the flattened catalog
        struct TableNode {
            /// The table id
            table_id: CatalogTableId,
            /// The index of the table name in the name dictionary
            name_id: usize,
            /// The index of the first column in the column nodes
            columns_begin: usize,
            /// The number of columns
            column_count: usize,
        }
        /// A schema of the flattened catalog
        struct SchemaNode {
            /// The number of the schema
            schema_id: u32,
            /// The index of the schema name in the name dictionary
            name_id: usize,
            /// The table node indexes by table name
            children: BTreeMap<Arc<str>, usize>,
        }
        /// A database of the flattened catalog
        struct DatabaseNode {
            /// The database id
            database_id: CatalogDatabaseId,
            /// The index of the database name in the name dictionary
            name_id: usize,
            /// The schema node indexes by schema name
            children: BTreeMap<Arc<str>, usize>,
        }

        let mut name_dictionary: Vec<String> = Vec::new();
        let mut name_dictionary_index: HashMap<Arc<str>, usize> = HashMap::default();
        let mut add_name = |name: &Arc<str>| -> usize {
            *name_dictionary_index.entry(name.clone()).or_insert_with(|| {
                name_dictionary.push(name.to_string());
                name_dictionary.len() - 1
            })
        };

        let mut database_nodes: Vec<DatabaseNode> = Vec::new();
        let mut schema_nodes: Vec<SchemaNode> = Vec::new();
        let mut table_nodes: Vec<TableNode> = Vec::new();
        // (column id, name id)
        let mut column_nodes: Vec<(u32, usize)> = Vec::new();
        let mut root: BTreeMap<Arc<str>, usize> = BTreeMap::new();
        let mut database_node_map: HashMap<CatalogDatabaseId, usize> = HashMap::default();
        let mut schema_node_map: HashMap<CatalogSchemaId, usize> = HashMap::default();

        // Visit entries in resolution order, the name dictionary must not depend on the hash implementation
        for (_, entry) in self.entries_ranked() {
            let data = entry.data();
            for db_ref in &data.database_references {
                if database_node_map.contains_key(&db_ref.database_id) {
                    continue;
                }
                let name_id = add_name(&db_ref.database_name);
                database_nodes.push(DatabaseNode {
                    database_id: db_ref.database_id,
                    name_id,
                    children: BTreeMap::new(),
                });
                database_node_map.insert(db_ref.database_id, database_nodes.len() - 1);
                root.entry(db_ref.database_name.clone()).or_insert(database_nodes.len() - 1);
            }
            for schema_ref in data.schemas_by_qualified_name.values().filter_map(|&i| data.schema_references.get(i)) {
                if schema_node_map.contains_key(&schema_ref.schema_id) {
                    continue;
                }
                let name_id = add_name(&schema_ref.schema_name);
                schema_nodes.push(SchemaNode {
                    schema_id: schema_ref.schema_id.schema,
                    name_id,
                    children: BTreeMap::new(),
                });
                let schema_node = schema_nodes.len() - 1;
                schema_node_map.insert(schema_ref.schema_id, schema_node);
                // The databases of the entry are added before its schemas
                let db_node = database_node_map.get(&schema_ref.schema_id.database);
                if let Some(db) = db_node.and_then(|&n| database_nodes.get_mut(n)) {
                    db.children.entry(schema_ref.schema_name.clone()).or_insert(schema_node);
                }
            }
        }

        // Tables are not deduplicated among entries, the first entry in resolution order wins
        for (_, entry) in self.entries_ranked() {
            for (index, table) in entry.data().table_declarations.iter().enumerate() {
                if self.is_absent(entry.data().catalog_entry_id, table)
                    || entry.data().tables_by_qualified_name.get(&table.table_name.key()) != Some(&index)
                {
                    continue;
                }
                // A table outside of the schemas of the catalog is left out
                let Some(&schema_node) = schema_node_map.get(&table.catalog_schema_id) else { continue };
                let table_name = &table.table_name.table_name.text;
                if schema_nodes.get(schema_node).is_none_or(|s| s.children.contains_key(table_name)) {
                    continue;
                }
                let columns_begin = column_nodes.len();
                for column in &table.table_columns {
                    let name_id = add_name(&column.column_name.text);
                    column_nodes.push((column.column_id, name_id));
                }
                let name_id = add_name(table_name);
                table_nodes.push(TableNode {
                    table_id: table.table_id,
                    name_id,
                    columns_begin,
                    column_count: table.table_columns.len(),
                });
                if let Some(schema) = schema_nodes.get_mut(schema_node) {
                    schema.children.insert(table_name.clone(), table_nodes.len() - 1);
                }
            }
        }

        // (entry index, parent index, object id, name id, child begin, child count)
        let entry =
            |idx: usize, parent: usize, object_id: u64, name_id: usize, begin: usize, count: usize| FlatCatalogEntryT {
                flat_entry_idx: idx as u32,
                flat_parent_idx: parent as u32,
                catalog_object_id: object_id,
                name_id: name_id as u32,
                child_begin: begin as u32,
                child_count: count as u32,
            };
        let mut databases = Vec::new();
        let mut schemas = Vec::new();
        let mut tables = Vec::new();
        let mut columns = Vec::new();
        for db in root.values().filter_map(|&n| database_nodes.get(n)) {
            let db_idx = databases.len();
            databases.push(entry(db_idx, 0, db.database_id as u64, db.name_id, schemas.len(), db.children.len()));
            for schema in db.children.values().filter_map(|&n| schema_nodes.get(n)) {
                let schema_idx = schemas.len();
                let schema_id = schema.schema_id as u64;
                schemas.push(entry(schema_idx, db_idx, schema_id, schema.name_id, tables.len(), schema.children.len()));
                for table in schema.children.values().filter_map(|&n| table_nodes.get(n)) {
                    let table_idx = tables.len();
                    let table_id = table.table_id.pack();
                    let column_count = table.column_count;
                    tables.push(entry(table_idx, schema_idx, table_id, table.name_id, columns.len(), column_count));
                    let table_columns = table.columns_begin..table.columns_begin + table.column_count;
                    for &(column_id, name_id) in column_nodes.get(table_columns).unwrap_or_default() {
                        columns.push(entry(columns.len(), table_idx, column_id as u64, name_id, 0, 0));
                    }
                }
            }
        }

        let mut out = FlatCatalogT::default();
        out.catalog_version = self.version as u64;
        out.name_dictionary = Some(name_dictionary);
        out.databases = Some(databases);
        out.schemas = Some(schemas);
        out.tables = Some(tables);
        out.columns = Some(columns);
        out
    }

    /// Flatten the relations whose qualified name contains a text, whatever its case, with their columns. Databases and
    /// schemas without such a relation are left out, an empty text leaves out nothing.
    pub fn flatten_matching(&self, text: &str) -> FlatCatalogT {
        let mut flat = self.flatten();
        let needle = text.trim().to_lowercase();
        if !needle.is_empty() {
            retain_flat_tables(&mut flat, &needle);
        }
        flat
    }

    /// The table that the flattened catalog shows under a qualified name: the one of the first entry in resolution order
    pub fn table_by_name(&self, name: &QualifiedKey) -> Option<&TableDeclaration> {
        self.entries_ranked().find_map(|(_, entry)| {
            let data = entry.data();
            let table = data.table_declarations.get(*data.tables_by_qualified_name.get(name)?)?;
            (!self.is_absent(data.catalog_entry_id, table)).then_some(table)
        })
    }

    /// A table by id
    pub fn table_by_id(&self, table_id: CatalogTableId) -> Option<&TableDeclaration> {
        self.entry(table_id.origin)?.data().table_by_id(table_id)
    }

    /// A table by location
    pub fn table(&self, loc: TableLoc) -> Option<&TableDeclaration> {
        self.entry(loc.entry)?.data().table_declarations.get(loc.index as usize)
    }

    /// Did the connection report a relation that this script declaration names as gone?
    fn is_absent(&self, entry: CatalogEntryId, table: &TableDeclaration) -> bool {
        !self.absent_relations.is_empty()
            && self.script(entry).is_some()
            && self.absent_relations.iter().any(|absent| same_relation(absent, &table.table_name.key()))
    }

    /// Is a table the declaration of a relation that is gone?
    pub fn is_absent_table(&self, loc: TableLoc) -> bool {
        !self.absent_relations.is_empty() && self.table(loc).is_some_and(|table| self.is_absent(loc.entry, table))
    }

    /// Is an object of a name index part of a relation that is gone?
    pub fn is_absent_object(&self, object: CatalogObjectRef) -> bool {
        object.table().is_some_and(|table| self.is_absent_table(table))
    }

    /// Resolve a table across all entries except `ignore_entry`. The matches of the first layer that has one are
    /// the candidates: what the connection reports doesn't compete with what a script declares, and a script doesn't
    /// provide a relation that the connection reported as gone.
    pub fn resolve_table(
        &self,
        name: &QualifiedTableName,
        ignore_entry: CatalogEntryId,
        out: &mut Vec<TableLoc>,
        limit: usize,
    ) {
        self.collect_table_matches(name, ignore_entry, out, limit);
        out.retain(|loc| !self.is_absent_table(*loc));
        if let Some(first) = out.first().and_then(|loc| self.layer(loc.entry)) {
            out.retain(|loc| self.layer(loc.entry) == Some(first));
        }
    }

    /// Does the connection report all functions of its engine? Then a function that no entry declares doesn't exist.
    pub fn functions_complete(&self) -> bool {
        self.entries.values().any(|(entry, layer)| match entry {
            CatalogEntryRef::Descriptor(d) => *layer == CatalogLayer::CONNECTION && d.entry.functions_complete,
            CatalogEntryRef::Script(_) => false,
        })
    }

    /// A function by location
    pub fn function(&self, loc: FunctionLoc) -> Option<&FunctionDeclaration> {
        self.entry(loc.entry)?.data().function_declarations.get(loc.index as usize)
    }

    /// Resolve a function across all entries except `ignore_entry`, in resolution order, like `resolve_table`: the
    /// matches of the first layer that has one. A name without a database matches the function in every database, one
    /// without a schema in every schema.
    pub fn resolve_function(
        &self,
        name: &QualifiedFunctionName,
        ignore_entry: CatalogEntryId,
        out: &mut Vec<FunctionLoc>,
    ) {
        for (_, entry_id) in &self.entries_ranked {
            if *entry_id == ignore_entry {
                continue;
            }
            let Some(entry) = self.entry(*entry_id) else { continue };
            entry.data().resolve_function(name, out);
        }
        if let Some(first) = out.first().and_then(|loc| self.layer(loc.entry)) {
            out.retain(|loc| self.layer(loc.entry) == Some(first));
        }
    }

    /// Collect the matches of a table in resolution order
    fn collect_table_matches(
        &self,
        name: &QualifiedTableName,
        ignore_entry: CatalogEntryId,
        out: &mut Vec<TableLoc>,
        limit: usize,
    ) {
        let db = name.database_name.text.clone();
        let schema = name.schema_name.text.clone();
        // Direct lookups of the qualified name
        let lower = (db.clone(), schema.clone(), MIN_LAYER, 0);
        let upper = (db.clone(), schema.clone(), MAX_LAYER, CatalogEntryId::MAX);
        let key = name.key();
        // A name with a database is exact. Any other name reads the same in every layer: `t` of a script
        // has no qualification and would hit itself directly, ahead of the `db.schema.t` of the connection.
        if !name.database_name.text.is_empty() {
            for (_, _, _, candidate) in self.entries_by_qualified_schema.range(lower..=upper) {
                if *candidate == ignore_entry {
                    continue;
                }
                // The schema index and the ranking hold the ids of the entries
                let Some(entry) = self.entry(*candidate) else { continue };
                let entry = entry.data();
                if let Some(&i) = entry.tables_by_qualified_name.get(&key) {
                    out.push(entry.table_loc(i));
                    if out.len() >= limit {
                        break;
                    }
                }
            }
            return;
        }
        if !name.schema_name.text.is_empty() {
            // Table and schema name: search the entries that populate the schema in any database
            let lower = (schema.clone(), MIN_LAYER, 0);
            let upper = (schema.clone(), MAX_LAYER, CatalogEntryId::MAX);
            for (schema_name, _, candidate) in self.entries_by_schema.range(lower..=upper) {
                if *candidate == ignore_entry {
                    continue;
                }
                let Some(entry) = self.entry(*candidate) else { continue };
                entry.data().resolve_table_in_schema(schema_name, &name.table_name.text, out, limit);
                if out.len() >= limit {
                    break;
                }
            }
        } else {
            // Only the table name: search all entries in resolution order
            for (_, entry_id) in &self.entries_ranked {
                if *entry_id == ignore_entry {
                    continue;
                }
                let Some(entry) = self.entry(*entry_id) else { continue };
                entry.data().resolve_table_everywhere(&name.table_name.text, out, limit);
                if out.len() >= limit {
                    break;
                }
            }
        }
    }
}

/// Do two relation names name the same relation? An empty database or schema matches any. An empty table names a whole
/// schema, which only a relation with that schema is in.
fn same_relation(a: &QualifiedKey, b: &QualifiedKey) -> bool {
    let part = |x: &Arc<str>, y: &Arc<str>| x.is_empty() || y.is_empty() || x == y;
    if a.2.is_empty() || b.2.is_empty() {
        return a.1 == b.1 && part(&a.0, &b.0);
    }
    a.2 == b.2 && part(&a.0, &b.0) && part(&a.1, &b.1)
}
