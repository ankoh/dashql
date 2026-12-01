//! The bundled function catalog of Hyper: the functions of the embedded Hyper and of Salesforce Data Cloud. A Hyper
//! server and Database.com read theirs from `pg_proc`.

use super::sql::{function_script_header, BUNDLED_HYPER_FUNCTIONS_SOURCE};
use crate::connections::Timestamp;

/// The bundled function catalog of Hyper as SQL, qualified with the database `hyper`
pub const PREFETCHED_HYPER_FUNCTIONS_SQL: &str = include_str!("prefetched_hyper_functions.sql");

/// The bundled functions with the header of a function script
pub fn bundled_hyper_functions(updated_at: Timestamp) -> String {
    format!("{}{PREFETCHED_HYPER_FUNCTIONS_SQL}", function_script_header(BUNDLED_HYPER_FUNCTIONS_SOURCE, updated_at))
}
