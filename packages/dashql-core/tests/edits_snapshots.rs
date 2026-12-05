//! The edit snapshots (tests/snapshots/edits/*.yaml): a script edited step by step in an editor session, the state
//! after every step, and the session after the last step against a session of the final text.

use dashql_snapshots::encode::edits::compare_case;
use dashql_snapshots::{load_category, run, Arguments, Failed, Trial};

fn main() {
    let args = Arguments::from_args();
    let mut trials = Vec::new();
    for case in load_category("edits").expect("cannot load edit snapshots") {
        trials.push(Trial::test(case.trial_name(), move || compare_case(&case.node).map_err(Failed::from)));
    }
    run(&args, trials).exit();
}
