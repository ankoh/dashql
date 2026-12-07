//! Executes the formatted SQL of the formatter snapshots in Hyper.
//!
//! Every formatter case with a `hyper` validation block gets a fresh database: the setup script runs
//! first, then every formatted output of the snapshot, split into statements at top-level semicolons. The formatter
//! snapshot test checks that the formatter writes these outputs.
//!
//! Hyper ships only a C++ SDK, `//tests/hyper:hyper_ffi_rs` reaches it through a C ABI.

use dashql_snapshots::{load_cases, run, Arguments, Failed, Trial, Yaml};
use hyper_ffi::{hyper_process, HyperProcess, TemporaryDatabase};
use std::sync::{Arc, OnceLock};

fn check(process: &OnceLock<HyperProcess>, name: &str, dialect: &Yaml) -> Result<(), String> {
    let database = TemporaryDatabase::new(&name.replace(':', "_"));
    let mut connection = hyper_process(process, "dashql-formatter-validation").connect(&database.path)?;
    let setup = dialect["validation"]["setup"].as_str().unwrap_or("");
    connection.execute_script(setup).map_err(|e| format!("Hyper setup failed: {e}"))?;
    for formatted in dialect["formatted"].as_vec().ok_or("no formatted outputs")? {
        let sql = formatted["expected"].as_str().ok_or("no expected output")?;
        connection.execute_script(sql).map_err(|e| format!("{:?}: Hyper execution failed: {e}", formatted["mode"]))?;
    }
    Ok(())
}

fn main() {
    let args = Arguments::from_args();
    let process = Arc::new(OnceLock::new());
    let mut trials = Vec::new();
    for (name, case) in load_cases("formatter").expect("cannot load formatter snapshots") {
        let dialect = case["dialects"]["hyper"].clone();
        if dialect["validation"].is_badvalue() {
            continue;
        }
        let process = process.clone();
        trials.push(Trial::test(name.clone(), move || check(&process, &name, &dialect).map_err(Failed::from)));
    }
    println!("{} formatter cases with a hyper validation", trials.len());
    let conclusion = run(&args, trials);
    // The trials are dropped, stop Hyper before exiting
    drop(Arc::try_unwrap(process).ok().and_then(OnceLock::into_inner));
    conclusion.exit();
}
