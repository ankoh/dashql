//! The backend SQL snapshots (tests/snapshots/backend_sql/*.yaml): the SQL text that each statement of a run hands to
//! its connection.

use dashql_snapshots::encode::backend_sql::encode_fixture;
use dashql_snapshots::{compare, load_category, run, Arguments, Failed, Trial};

fn main() {
    let args = Arguments::from_args();
    let mut trials = Vec::new();
    for case in load_category("backend_sql").expect("cannot load backend SQL snapshots") {
        trials.push(Trial::test(case.trial_name(), move || {
            let expected = case.expected().ok_or_else(|| Failed::from("missing expected"))?;
            let actual = encode_fixture(&case.node).map_err(Failed::from)?;
            compare(expected, &actual).map_err(Failed::from)
        }));
    }
    run(&args, trials).exit();
}
