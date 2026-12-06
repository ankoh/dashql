//! The migration snapshots (tests/snapshots/migration/*.yaml).

use dashql_core_storage::workbook_format::data::STORAGE_VERSION;
use dashql_core_storage::workbook_format::storage_migration::run_storage_migration_step;
use dashql_snapshots::encode::migration::{encode_case, is_folder_case, root_of_case};
use dashql_snapshots::executor::block_on_alone;
use dashql_snapshots::{compare, load_category, run, Arguments, Failed, Trial, Yaml};

/// The steps that ran, run again on the migrated storage, change nothing: steps are idempotent, an interrupted
/// migration repeats its step
fn check_steps_are_idempotent(case: &Yaml) -> Result<(), String> {
    let root = root_of_case(case)?;
    let Ok(summary) = root.migrate() else { return Ok(()) };
    let migrated = root.tree();
    for version in (STORAGE_VERSION - i64::from(summary.steps) + 1)..=STORAGE_VERSION {
        block_on_alone(run_storage_migration_step(&root, version))
            .map_err(|error| format!("step {version} fails again: {}", error.message()))?;
        if root.tree() != migrated {
            return Err(format!("step {version} changes the migrated storage again"));
        }
    }
    root.migrate().map_err(|error| format!("the second start fails: {}", error.message()))?;
    if root.tree() != migrated {
        return Err("the second start changes the migrated storage".to_string());
    }
    Ok(())
}

fn main() {
    let args = Arguments::from_args();
    let mut trials = Vec::new();
    for case in load_category("migration").expect("cannot load migration snapshots") {
        trials.push(Trial::test(case.trial_name(), move || {
            let expected = case.expected().ok_or_else(|| Failed::from("missing expected"))?;
            let actual = encode_case(&case.node).map_err(Failed::from)?;
            compare(expected, &actual).map_err(Failed::from)?;
            if is_folder_case(&case.node) {
                return Ok(());
            }
            check_steps_are_idempotent(&case.node).map_err(Failed::from)
        }));
    }
    run(&args, trials).exit();
}
