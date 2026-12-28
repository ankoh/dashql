//! Regenerates the snapshot files `tests/snapshots/**/<name>.yaml` from their templates `<name>.tpl.yaml`.
//!
//! `snapshotter --source_dir=<repository> [--filter=<directory below tests/snapshots>]`, e.g. `--filter=parser` or
//! `--filter=profiles/trino`. An empty filter updates all categories.
//!
//! A snapshot file holds the cases of its template, completed by its category (`dashql_snapshots::CATEGORIES`), in the
//! the one format of `yaml.rs`: comments of the templates are dropped, a blank line separates the cases. A file with a case that fails stays as it is, a snapshot file without a template is deleted.

use dashql_snapshots::yaml::YamlExt;
use dashql_snapshots::{categories_in, Category};
use std::process::ExitCode;

/// Regenerate a snapshot file, returns the number of cases that failed
fn update(category: &Category, stem: &str) -> Result<usize, String> {
    let template = format!("{stem}.tpl.yaml");
    let out = category.path(&format!("{stem}.yaml"));
    println!("FILE {}", out.display());
    let failed = |e: std::io::Error| format!("{}: {e}", out.display());
    if !category.path(&template).exists() {
        return std::fs::remove_file(&out).map(|()| 0).map_err(failed);
    }
    let mut cases = category.read(&template)?;
    let mut errors = 0;
    for case in &mut cases {
        println!("  TEST {}", case.text("name"));
        if let Err(e) = (category.complete)(case) {
            println!("  ERROR {e}");
            errors += 1;
        }
    }
    if errors == 0 {
        std::fs::write(&out, category.emit(&cases)).map_err(failed)?;
    }
    Ok(errors)
}

/// Regenerate the snapshot files of the categories in a directory
fn run(source_dir: &str, filter: &str) -> Result<(), String> {
    std::env::set_current_dir(source_dir).map_err(|e| format!("invalid source directory {source_dir}: {e}"))?;
    if categories_in(filter).next().is_none() {
        return Err(format!("no snapshot category in {filter}"));
    }
    let mut errors = 0;
    for category in categories_in(filter) {
        for stem in category.stems()? {
            errors += update(category, &stem)?;
        }
    }
    match errors {
        0 => Ok(()),
        n => Err(format!("{n} cases failed")),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let flag = |name: &str| args.iter().find_map(|arg| arg.strip_prefix(name)).unwrap_or_default();
    match run(flag("--source_dir="), flag("--filter=")) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            println!("ERROR {e}");
            ExitCode::FAILURE
        }
    }
}
