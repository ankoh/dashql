//! The tables that the computations hold: tables of the host by handle and data frames in its compute database by id.
//!
//! A computation, a task that runs and a result on its way each hold a clone of what they read. The last holder that
//! goes queues the table for its release, once. The drop calls nothing and borrows no state, it can happen anywhere,
//! e.g. in a change of a computation or in the future of a cancelled task. The service takes the queue after every
//! change, after every task and after every analysis (`service::tell_host`).

use std::cell::Cell;
use std::fmt;
use std::rc::Rc;

use arrow_schema::SchemaRef;

use super::tasks::data_frame_table_name;
use super::types::{ArrowTable, DataFrameId};
use crate::handles::Handle;

/// The tables that lost their last holder and that the host still has to release. Clones share the queue.
#[derive(Clone, Default)]
pub struct ReleaseQueue {
    queued: Rc<Queued>,
}

#[derive(Default)]
struct Queued {
    tables: Cell<Vec<Handle>>,
    data_frames: Cell<Vec<DataFrameId>>,
}

/// Add an id to a queue
fn push<T>(queue: &Cell<Vec<T>>, id: T) {
    let mut ids = queue.take();
    ids.push(id);
    queue.set(ids);
}

impl ReleaseQueue {
    /// Hold a table of the host that nothing else releases
    pub fn hold_table(&self, handle: Handle, rows: u64, schema: SchemaRef) -> ArrowTable {
        ArrowTable {
            handle: TableHandle(Rc::new(HeldTable { handle, queue: self.clone() })),
            rows,
            schema,
            stats: None,
        }
    }

    /// Hold a data frame that nothing else drops, its table may still have to be created
    pub fn hold_data_frame(&self, id: DataFrameId) -> DataFrame {
        DataFrame(Rc::new(HeldDataFrame { id, queue: self.clone() }))
    }

    /// Take the tables of the host to release
    pub fn take_tables(&self) -> Vec<Handle> {
        self.queued.tables.take()
    }

    /// Take the data frames to drop
    pub fn take_data_frames(&self) -> Vec<DataFrameId> {
        self.queued.data_frames.take()
    }
}

struct HeldTable {
    handle: Handle,
    queue: ReleaseQueue,
}

impl Drop for HeldTable {
    fn drop(&mut self) {
        push(&self.queue.queued.tables, self.handle);
    }
}

struct HeldDataFrame {
    id: DataFrameId,
    queue: ReleaseQueue,
}

impl Drop for HeldDataFrame {
    fn drop(&mut self) {
        push(&self.queue.queued.data_frames, self.id);
    }
}

/// A hold on a table of the host. Two holds are equal if they hold the same table.
#[derive(Clone)]
pub struct TableHandle(Rc<HeldTable>);

impl TableHandle {
    /// The handle of the table at the host
    pub fn id(&self) -> Handle {
        self.0.handle
    }
}

impl PartialEq for TableHandle {
    fn eq(&self, other: &Self) -> bool {
        self.id() == other.id()
    }
}

impl Eq for TableHandle {}

/// A hold on a data frame, a table in the compute database of the host. Two holds are equal if they hold the same one.
#[derive(Clone)]
pub struct DataFrame(Rc<HeldDataFrame>);

impl DataFrame {
    pub fn id(&self) -> DataFrameId {
        self.0.id
    }

    /// The name of its table in the compute database
    pub fn table_name(&self) -> String {
        data_frame_table_name(self.id())
    }
}

impl PartialEq for DataFrame {
    fn eq(&self, other: &Self) -> bool {
        self.id() == other.id()
    }
}

impl Eq for DataFrame {}

impl fmt::Debug for DataFrame {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "DataFrame({})", self.id())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use arrow_schema::Schema;
    use std::sync::Arc;

    #[test]
    fn the_last_holder_queues_a_table_once() {
        let releases = ReleaseQueue::default();
        let table = releases.hold_table(7, 2, Arc::new(Schema::empty()));
        let data_frame = releases.hold_data_frame(8);
        let (other_table, other_data_frame) = (table.clone(), data_frame.clone());
        drop((table, data_frame));
        assert_eq!((releases.take_tables(), releases.take_data_frames()), (vec![], vec![]));
        drop((other_table, other_data_frame));
        assert_eq!((releases.take_tables(), releases.take_data_frames()), (vec![7], vec![8]));
        assert_eq!((releases.take_tables(), releases.take_data_frames()), (vec![], vec![]));
    }
}
