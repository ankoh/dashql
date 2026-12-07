//! The shared YAML snapshot tests (`//tests/snapshots/<category>/*.yaml`) for the Rust core.
//!
//! A [`Category`] completes the cases of its templates (`<name>.tpl.yaml`) with what the code produces. The snapshotter
//! writes the completed cases into the snapshot files (`<name>.yaml`), the tests compare them with those files.

pub mod encode;
pub mod executor;
pub mod ryml;

use encode::{
    analyzer, compiler, completion, dataflow, diff, edits, formatter, migration, parser, planner, query_profile,
    visualize,
};
use ryml::Node;
use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

pub use libtest_mimic::{run, Arguments, Failed, Trial};
pub use yaml_rust2::Yaml;

/// The directory of the snapshot categories in the runfiles of a test and in the repository
pub const SNAPSHOT_ROOT: &str = "tests/snapshots";

/// A snapshot category
pub struct Category {
    /// The name, the cases of a file are the list `<name>-snapshots`
    pub name: &'static str,
    /// The directory below `tests/snapshots`
    pub dir: &'static str,
    /// Completes a case of a template with what the code produces, an error if that breaks a rule of the category
    pub complete: fn(&mut Node) -> Result<(), String>,
}

/// The snapshot categories
pub const CATEGORIES: &[Category] = &[
    Category { name: "parser", dir: "parser", complete: parser::complete },
    Category { name: "analyzer", dir: "analyzer", complete: analyzer::complete },
    Category { name: "planner", dir: "planner", complete: planner::complete },
    Category { name: "dataflow", dir: "dataflow", complete: dataflow::complete },
    Category { name: "completion", dir: "completion", complete: completion::complete },
    Category { name: "formatter", dir: "formatter", complete: formatter::complete },
    Category { name: "profile", dir: "profiles/hyper/tests", complete: query_profile::complete_hyper },
    Category { name: "progress", dir: "profiles/progress", complete: query_profile::complete_progress },
    Category { name: "trino-profile", dir: "profiles/trino/plans", complete: query_profile::complete_trino },
    Category {
        name: "trino-progress",
        dir: "profiles/trino/progress",
        complete: query_profile::complete_trino_progress,
    },
    Category { name: "visualize", dir: "visualize", complete: visualize::complete },
    Category { name: "diff", dir: "diff", complete: diff::complete },
    Category { name: "edits", dir: "edits", complete: edits::complete },
    Category { name: "migration", dir: "migration", complete: migration::complete },
    Category { name: "compiler", dir: "compiler", complete: compiler::complete },
];

/// The categories in a directory below `tests/snapshots`, e.g. `parser` or `profiles/trino`, all for an empty one
pub fn categories_in(dir: &str) -> impl Iterator<Item = &'static Category> + '_ {
    CATEGORIES.iter().filter(move |category| Path::new(category.dir).starts_with(dir))
}

impl Category {
    /// The path of a file
    pub fn path(&self, file: &str) -> PathBuf {
        Path::new(SNAPSHOT_ROOT).join(self.dir).join(file)
    }

    /// The stems of the templates and snapshot files
    pub fn stems(&self) -> Result<BTreeSet<String>, String> {
        let dir = self.path("");
        let files = fs::read_dir(&dir).map_err(|e| format!("cannot list {}: {e}", dir.display()))?;
        Ok(files
            .filter_map(|file| {
                let name = file.ok()?.file_name().into_string().ok()?;
                let stem = name.strip_suffix(".yaml")?;
                Some(stem.strip_suffix(".tpl").unwrap_or(stem).to_string())
            })
            .collect())
    }

    /// Read the cases of a file, none if there is no such file
    pub fn read(&self, file: &str) -> Result<Vec<Node>, String> {
        let path = self.path(file);
        if !path.exists() {
            return Ok(Vec::new());
        }
        let text = fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        self.parse(&text).map_err(|e| format!("{}: {e}", path.display()))
    }

    /// The cases in the text of a file
    fn parse(&self, text: &str) -> Result<Vec<Node>, String> {
        let key = format!("{}-snapshots", self.name);
        match ryml::parse(text)?.as_mut().and_then(|root| root.get_mut(&key)) {
            Some(Node::Seq(cases, _)) => Ok(std::mem::take(cases)),
            _ => Err(format!("no list {key}")),
        }
    }

    /// The text of a snapshot file
    pub fn emit(&self, cases: Vec<Node>) -> String {
        let mut root = Node::map();
        root.set(&format!("{}-snapshots", self.name), Node::seq(cases));
        let mut text = ryml::emit_root(&root);
        ryml::inject_blank_lines(&mut text);
        text
    }

    /// Is the completed case of a template the case at the same position of the snapshot file?
    fn check(&self, template: Option<Node>, snapshot: Option<Node>) -> Result<(), String> {
        let lacks = |file| format!("the {file} lacks the case, run `bazel run //tests/snapshots/{}:update`", self.dir);
        let mut case = template.ok_or_else(|| lacks("template"))?;
        let snapshot = snapshot.ok_or_else(|| lacks("snapshot file"))?;
        (self.complete)(&mut case)?;
        // As the snapshotter writes it, without trailing spaces
        let written = self.parse(&self.emit(vec![case]))?;
        compare(&snapshot.to_yaml(), &written[0].to_yaml())
    }
}

/// The main function of a snapshot test, a trial per case of the categories in a directory
pub fn test(dir: &str) {
    let mut trials = Vec::new();
    for category in categories_in(dir) {
        for stem in category.stems().unwrap() {
            let mut templates = category.read(&format!("{stem}.tpl.yaml")).unwrap().into_iter();
            let mut snapshots = category.read(&format!("{stem}.yaml")).unwrap().into_iter();
            loop {
                let (template, snapshot) = (templates.next(), snapshots.next());
                let Some(case) = template.as_ref().or(snapshot.as_ref()) else { break };
                trials.push(Trial::test(format!("{}::{stem}::{}", category.name, case.text("name")), move || {
                    category.check(template, snapshot).map_err(Failed::from)
                }));
            }
        }
    }
    assert!(!trials.is_empty(), "no snapshots in {dir}");
    run(&Arguments::from_args(), trials).exit();
}

/// The cases of the snapshot files of a category with their names `<category>::<file>::<case>`
pub fn load_cases(name: &str) -> Result<Vec<(String, Yaml)>, String> {
    let category = CATEGORIES.iter().find(|c| c.name == name).ok_or_else(|| format!("no category {name}"))?;
    let mut cases = Vec::new();
    for stem in category.stems()? {
        for case in category.read(&format!("{stem}.yaml"))? {
            cases.push((format!("{name}::{stem}::{}", case.text("name")), case.to_yaml()));
        }
    }
    Ok(cases)
}

/// Trim an input: leading spaces and newlines, trailing newlines and carriage returns.
pub fn trim_input(input: &str) -> String {
    input.trim_start_matches([' ', '\n']).trim_end_matches(['\n', '\r']).to_string()
}

/// Compare two YAML trees and describe the first difference.
///
/// Mappings must have the same keys in the same order: the snapshot files are emitted in encoder order.
pub fn compare(expected: &Yaml, actual: &Yaml) -> Result<(), String> {
    let mut path = String::new();
    compare_at(&mut path, expected, actual)
}

fn compare_at(path: &mut String, expected: &Yaml, actual: &Yaml) -> Result<(), String> {
    match (expected, actual) {
        (Yaml::Hash(e), Yaml::Hash(a)) => {
            let e_keys: Vec<&Yaml> = e.keys().collect();
            let a_keys: Vec<&Yaml> = a.keys().collect();
            if e_keys != a_keys {
                return Err(format!(
                    "{}: keys differ\n  expected: {}\n  actual:   {}",
                    location(path),
                    describe_keys(&e_keys),
                    describe_keys(&a_keys)
                ));
            }
            for (key, e_value) in e {
                let len = path.len();
                let _ = write!(path, ".{}", describe_key(key));
                compare_at(path, e_value, &a[key])?;
                path.truncate(len);
            }
            Ok(())
        }
        (Yaml::Array(e), Yaml::Array(a)) => {
            for (i, (e_value, a_value)) in e.iter().zip(a).enumerate() {
                let len = path.len();
                let _ = write!(path, "[{i}]");
                compare_at(path, e_value, a_value)?;
                path.truncate(len);
            }
            if e.len() != a.len() {
                return Err(format!("{}: expected {} entries, got {}", location(path), e.len(), a.len()));
            }
            Ok(())
        }
        (e, a) if e == a => Ok(()),
        (e, a) => Err(format!("{}: expected {}, got {}", location(path), describe(e), describe(a))),
    }
}

fn location(path: &str) -> &str {
    if path.is_empty() {
        "<root>"
    } else {
        path
    }
}

fn describe_key(key: &Yaml) -> String {
    match key {
        Yaml::String(s) => s.clone(),
        other => describe(other),
    }
}

fn describe_keys(keys: &[&Yaml]) -> String {
    keys.iter().map(|k| describe_key(k)).collect::<Vec<_>>().join(", ")
}

fn describe(value: &Yaml) -> String {
    match value {
        Yaml::String(s) => format!("{s:?}"),
        Yaml::Integer(i) => i.to_string(),
        Yaml::Real(r) => r.clone(),
        Yaml::Boolean(b) => b.to_string(),
        Yaml::Null => "null".to_string(),
        Yaml::Array(a) => format!("<list of {}>", a.len()),
        Yaml::Hash(h) => format!("<map of {}>", h.len()),
        Yaml::Alias(a) => format!("<alias {a}>"),
        Yaml::BadValue => "<missing>".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn yaml(text: &str) -> Yaml {
        ryml::parse(text).unwrap().unwrap().to_yaml()
    }

    #[test]
    fn trims_inputs() {
        assert_eq!(trim_input("\n  select 1\n\r\n"), "select 1");
        assert_eq!(trim_input("select 1  "), "select 1  ");
        assert_eq!(trim_input("\tselect 1"), "\tselect 1");
    }

    #[test]
    fn compares_structurally() {
        assert!(compare(&yaml("a: 1\nb: [x, y]"), &yaml("a: 1\nb: [x, y]")).is_ok());
        assert_eq!(compare(&yaml("a: 1"), &yaml("a: 2")), Err(".a: expected 1, got 2".to_string()));
        assert_eq!(
            compare(&yaml("a: {b: [1, 2]}"), &yaml("a: {b: [1, 3]}")),
            Err(".a.b[1]: expected 2, got 3".to_string())
        );
        assert_eq!(compare(&yaml("a: [1, 2]"), &yaml("a: [1]")), Err(".a: expected 2 entries, got 1".to_string()));
        assert!(compare(&yaml("a: 1\nb: 2"), &yaml("b: 2\na: 1")).unwrap_err().contains("keys differ"));
        assert!(compare(&yaml("a: 1"), &yaml("a: '1'")).is_err());
    }

    #[test]
    fn checks_the_template_against_the_snapshot() {
        let category = Category {
            name: "test",
            dir: "test",
            complete: |case| {
                let length = case.text("input").len() as i64;
                case.set("expected", Node::int(length));
                Ok(())
            },
        };
        let case = |text: &str| Some(category.parse(&format!("test-snapshots:\n  - {text}")).unwrap().remove(0));
        let snapshot = || case("{name: a, input: abc, expected: 3}");
        assert_eq!(category.check(case("{name: a, input: abc}"), snapshot()), Ok(()));
        let error = |template, snapshot| category.check(template, snapshot).unwrap_err();
        assert!(error(case("{name: a, input: xyz}"), snapshot()).starts_with(".input: expected"));
        assert!(error(case("{name: a, input: abc, new: 1}"), snapshot()).contains("keys differ"));
        assert!(error(None, snapshot()).starts_with("the template lacks the case"));
        assert!(error(case("{name: a}"), None).starts_with("the snapshot file lacks the case"));
    }
}
