//! The results of the scripts of a workbook: Parquet files of `workbooks/<id>/results/`, one per script, named
//! `<script>.<key>.<gen>.parquet`, the script by its name without `.sql` (docs/design/workbook_results.md), an imported
//! result `<script>.<key>.<gen>.imported.parquet`. The platform lists, writes, moves and removes the files, this module
//! names them and decides which file is the result of a script and which files are garbage.

use std::cmp::Ordering;
use std::collections::BTreeMap;

use crate::workbook_format::files::{file_name_key, is_safe_file_name};

/// The folder of the results in a workbook folder
pub const RESULTS_FOLDER: &str = "results";
/// The compute database mounts the results of a workbook at `<root>/<workbook-id>`, the platform mounts them there
pub const RESULTS_MOUNT_ROOT: &str = "/mnt/external/results";
/// The suffix of a transient file: a materialized result that is no result of a script, or a file being written
pub const TRANSIENT_SUFFIX: &str = ".transient.parquet";
/// The extension of a result
const PARQUET: &str = ".parquet";
/// The suffix of an imported result, one that someone else computed: it shows and stands in for its script, a run
/// never reuses it in place of a query
pub const IMPORTED_SUFFIX: &str = ".imported.parquet";
/// The extension of a script, which the name of a result leaves out
const SCRIPT_EXTENSION: &str = ".sql";
/// The hex digits of a key
const KEY_LENGTH: usize = 64;
/// The hex digits of a generation: the time it was named at in milliseconds since the epoch, 12 digits, and a sequence,
/// 8 digits. The files of a script sort by their generations, the newest is the largest.
const GENERATION_LENGTH: usize = 20;
/// The hex digits of the time of a generation
const GENERATION_TIME_LENGTH: usize = 12;
/// The sequence of the first generation of a millisecond is random below this bound, the generations that follow
/// within the millisecond count up from it. Two processes that name a file in the same millisecond pick different
/// sequences.
const SEQUENCE_START_BOUND: u32 = 1 << 28;
/// The age after which a transient or empty file that nobody pins is garbage. Writing a file changes its time; the
/// pins of a process of Node are not seen by another one on the same root, so a younger file may be written right now.
pub const GARBAGE_AFTER_MS: f64 = 60.0 * 60.0 * 1000.0;

/// Is a text a number of lowercase hex digits?
fn is_hex(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Is a text a result key, 64 lowercase hex digits?
pub fn is_result_key(key: &str) -> bool {
    is_hex(key, KEY_LENGTH)
}

/// Is a text the generation of a file of a result?
fn is_generation(text: &str) -> bool {
    is_hex(text, GENERATION_LENGTH)
}

/// The time a generation was named at in milliseconds since the epoch
fn generation_time(generation: &str) -> f64 {
    let time = generation.get(..GENERATION_TIME_LENGTH).and_then(|time| u64::from_str_radix(time, 16).ok());
    time.unwrap_or_default() as f64
}

/// Names the generations of the new files of a process in the order they are named: the time and a sequence that
/// counts up within a millisecond. A clock that goes back keeps the last time, so a newer name never sorts lower.
#[derive(Debug, Default)]
pub struct Generations {
    time: u64,
    sequence: u32,
}

impl Generations {
    /// The generation of a new file, `random` picks the sequence of a new millisecond
    pub fn next(&mut self, now_ms: f64, random: u32) -> String {
        let now = now_ms.max(0.0) as u64;
        if now > self.time {
            self.time = now;
            self.sequence = random % SEQUENCE_START_BOUND;
        } else if let Some(sequence) = self.sequence.checked_add(1) {
            self.sequence = sequence;
        } else {
            self.time += 1;
            self.sequence = 0;
        }
        format!("{:012x}{:08x}", self.time & 0xffff_ffff_ffff, self.sequence)
    }
}

/// The name of a script without `.sql` (in any case), as the names of its results hold it. None for a name without
/// it or without anything before it.
pub fn script_stem(script: &str) -> Option<&str> {
    let split = script.len().checked_sub(SCRIPT_EXTENSION.len())?;
    let (stem, extension) = (script.get(..split)?, script.get(split..)?);
    (!stem.is_empty() && extension.eq_ignore_ascii_case(SCRIPT_EXTENSION)).then_some(stem)
}

/// The key of a script under which it matches the stem in the name of a file of a result, None for a name without
/// `.sql`
fn script_key(script: &str) -> Option<String> {
    script_stem(script).map(file_name_key)
}

/// The mount path of the results of a workbook in the compute database
pub fn results_mount_path(workbook_id: &str) -> String {
    format!("{RESULTS_MOUNT_ROOT}/{workbook_id}")
}

/// The name of a file of the result of a script, None if the script name is no plain file name of a script, the key is
/// no key or the name gets too long for a file system
pub fn result_file_name(script: &str, key: &str, generation: &str) -> Option<String> {
    named(script, key, generation, PARQUET)
}

/// The name of a file of an imported result of a script, like `result_file_name`
pub fn imported_result_file_name(script: &str, key: &str, generation: &str) -> Option<String> {
    named(script, key, generation, IMPORTED_SUFFIX)
}

fn named(script: &str, key: &str, generation: &str, suffix: &str) -> Option<String> {
    if !is_result_key(key) || !is_generation(generation) || !is_safe_file_name(script) {
        return None;
    }
    let name = format!("{}.{key}.{generation}{suffix}", script_stem(script)?);
    is_safe_file_name(&name).then_some(name)
}

/// The generation that an imported result keeps in the name of its file: its generation in the archive if it is one
/// and lies before now, so the files that runs name later sort after it. None for a fresh one, e.g. for an archive of
/// an earlier version or one whose clock was ahead.
pub fn imported_generation(generation: Option<&str>, now: f64) -> Option<&str> {
    generation.filter(|generation| is_generation(generation) && generation_time(generation) < now.floor())
}

/// The name of a transient file from a random UUID
pub fn transient_result_file_name(uuid: &str) -> String {
    format!("{uuid}{TRANSIENT_SUFFIX}")
}

/// Is a file transient, i.e. garbage once nobody pins it?
pub fn is_transient_result_file(name: &str) -> bool {
    name.ends_with(TRANSIENT_SUFFIX)
}

/// The parts of the name of a file of a result
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResultFileName<'a> {
    /// The name of the script without `.sql`, e.g. `revenue` of `revenue.sql`
    pub stem: &'a str,
    /// The result key of the script when the result was written
    pub key: &'a str,
    /// The generation of the file
    pub generation: &'a str,
    /// Is the result imported?
    pub imported: bool,
}

impl ResultFileName<'_> {
    /// The name of the file where an imported result was computed, none for any other result. The keys of the scripts
    /// downstream cover it in place of the name: they fit across an export and an import, which keeps the key and the
    /// generation.
    pub fn origin(&self) -> Option<String> {
        self.imported.then(|| format!("{}.{}.{}{PARQUET}", self.stem, self.key, self.generation))
    }
}

/// The parts of the name of a file of a result, None for any other file. The name splits at its last three dots, the
/// name of a script may hold dots itself.
pub fn parse_result_file_name(name: &str) -> Option<ResultFileName<'_>> {
    if is_transient_result_file(name) {
        return None;
    }
    let (rest, imported) = match name.strip_suffix(IMPORTED_SUFFIX) {
        Some(rest) => (rest, true),
        None => (name.strip_suffix(PARQUET)?, false),
    };
    let (rest, generation) = rest.rsplit_once('.')?;
    let (stem, key) = rest.rsplit_once('.')?;
    (!stem.is_empty() && is_result_key(key) && is_generation(generation)).then_some(ResultFileName {
        stem,
        key,
        generation,
        imported,
    })
}

/// A file of the results folder as the platform lists it
#[derive(Debug, Clone, PartialEq)]
pub struct ResultFileStat {
    /// The file name
    pub name: String,
    /// The size in bytes
    pub size: u64,
    /// The time of the write in milliseconds since the epoch
    pub mtime_ms: f64,
}

/// The stored result of a script
#[derive(Debug, Clone, PartialEq)]
pub struct StoredResult {
    /// The file name
    pub name: String,
    /// The key in the name of the file
    pub key: String,
    /// The generation in the name of the file
    pub generation: String,
    /// When the file was written, in milliseconds since the epoch: the time of its generation
    pub written_at: f64,
    /// The size in bytes
    pub size: u64,
    /// The name of the file where an imported result was computed, none for any other result
    /// (`ResultFileName::origin`)
    pub origin: Option<String>,
}

/// A listing of the results folder of a workbook
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ResultListing {
    /// The result of each script, by the key of its name without `.sql` (`file_name_key`)
    pub results: BTreeMap<String, StoredResult>,
    /// The files to remove once nobody reads them
    pub garbage: Vec<String>,
}

impl ResultListing {
    /// The result of a script, by its file name
    pub fn result(&self, script: &str) -> Option<&StoredResult> {
        self.results.get(&script_key(script)?)
    }
}

/// The order of the files of the results, the newest first: by the generations in their names, then by name
fn newest_first(a: &ResultFileStat, b: &ResultFileStat) -> Ordering {
    fn generation(file: &ResultFileStat) -> Option<&str> {
        parse_result_file_name(&file.name).map(|parsed| parsed.generation)
    }
    generation(b).cmp(&generation(a)).then_with(|| b.name.cmp(&a.name))
}

/// Sort the files of the results folder of a workbook: the newest file of every script of the workbook is its result.
/// Garbage are the older files of a script, the files of scripts that the workbook doesn't have (`scripts` None keeps
/// them, e.g. while the scripts are unknown), names that don't parse, and transient or empty files that are older than
/// `GARBAGE_AFTER_MS`. A younger empty file of a script is no result, it is being written: a browser that can't move a
/// file copies the written file to its name.
pub fn sort_result_files(files: &[ResultFileStat], scripts: Option<&[&str]>, now: f64) -> ResultListing {
    let known: Option<Vec<String>> = scripts.map(|scripts| scripts.iter().copied().filter_map(script_key).collect());
    let old = |file: &ResultFileStat| file.mtime_ms < now - GARBAGE_AFTER_MS;
    let mut listing = ResultListing::default();
    // The newest file first, then by name
    let mut ordered: Vec<&ResultFileStat> = files.iter().collect();
    ordered.sort_by(|a, b| newest_first(a, b));
    for file in ordered {
        if is_transient_result_file(&file.name) {
            if old(file) {
                listing.garbage.push(file.name.clone());
            }
            continue;
        }
        let Some(parsed) = parse_result_file_name(&file.name) else {
            listing.garbage.push(file.name.clone());
            continue;
        };
        if file.size == 0 {
            if old(file) {
                listing.garbage.push(file.name.clone());
            }
            continue;
        }
        let script = file_name_key(parsed.stem);
        if known.as_ref().is_some_and(|known| !known.contains(&script)) || listing.results.contains_key(&script) {
            listing.garbage.push(file.name.clone());
            continue;
        }
        listing.results.insert(
            script,
            StoredResult {
                name: file.name.clone(),
                key: parsed.key.to_string(),
                generation: parsed.generation.to_string(),
                written_at: generation_time(parsed.generation),
                size: file.size,
                origin: parsed.origin(),
            },
        );
    }
    listing.garbage.sort();
    listing
}

/// The files of a script, e.g. of one that ran to its end without a result. Files of other scripts stay.
pub fn files_of_script<'a>(files: &'a [ResultFileStat], script: &str) -> Vec<&'a str> {
    let Some(script) = script_key(script) else { return Vec::new() };
    files
        .iter()
        .filter(|file| parse_result_file_name(&file.name).is_some_and(|parsed| file_name_key(parsed.stem) == script))
        .map(|file| file.name.as_str())
        .collect()
}

/// The outcome of an import of the results that an exported workbook carries into its results folder
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ResultsImport {
    /// The results of the workbook
    pub total: u64,
    /// The results that became the files of their scripts
    pub added: u64,
    /// The results that name no script of the workbook, e.g. a result of an archive of an earlier version whose key
    /// is the key of no script
    pub unmatched: u64,
    /// The results that couldn't be added
    pub failed: u64,
    /// The bytes of the results that were added
    pub bytes: u64,
    /// Why the first result that failed couldn't be added, or why none was
    pub error: Option<String>,
}

impl ResultsImport {
    /// The outcome of an import whose results all failed at once, e.g. without a results folder
    pub fn failed_all(total: u64, error: impl Into<String>) -> Self {
        Self { total, failed: total, error: Some(error.into()), ..Self::default() }
    }

    /// A result became the file of its script
    pub fn added(&mut self, size: u64) {
        self.added += 1;
        self.bytes += size;
    }

    /// A result names no script of the workbook
    pub fn unmatched(&mut self) {
        self.unmatched += 1;
    }

    /// A result couldn't be added
    pub fn failed(&mut self, error: impl Into<String>) {
        self.failed += 1;
        if self.error.is_none() {
            self.error = Some(error.into());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_the_outcome_of_an_import() {
        let mut outcome = ResultsImport { total: 4, ..Default::default() };
        outcome.failed("NotReadableError");
        outcome.added(3);
        outcome.unmatched();
        outcome.failed("other");
        assert_eq!(
            outcome,
            ResultsImport {
                total: 4,
                added: 1,
                unmatched: 1,
                failed: 2,
                bytes: 3,
                error: Some("NotReadableError".into()),
            }
        );
    }

    fn key(c: char) -> String {
        c.to_string().repeat(KEY_LENGTH)
    }

    /// A generation of a time in milliseconds and a sequence
    fn generation(time: u64, sequence: u32) -> String {
        format!("{time:012x}{sequence:08x}")
    }

    fn stat(name: &str, size: u64, mtime_ms: f64) -> ResultFileStat {
        ResultFileStat { name: name.into(), size, mtime_ms }
    }

    #[test]
    fn names_files_after_script_key_and_generation() {
        let g = generation(255, 1);
        let name = result_file_name("revenue.by.region.sql", &key('a'), &g).unwrap();
        assert_eq!(name, format!("revenue.by.region.{}.{g}.parquet", key('a')));
        let parsed = parse_result_file_name(&name).unwrap();
        assert_eq!(parsed.stem, "revenue.by.region");
        assert_eq!(parsed.key, key('a'));
        assert_eq!(parsed.generation, g);
        assert_eq!(generation_time(&g), 255.0);
        assert_eq!(result_file_name("a/b.sql", &key('a'), &g), None);
        assert_eq!(result_file_name("a.sql", "ABC", &g), None);
        // The name of a script ends in .sql, in any case, and has a name before it
        assert_eq!(result_file_name("A.SQL", &key('a'), &g), Some(format!("A.{}.{g}.parquet", key('a'))));
        assert_eq!(result_file_name("a", &key('a'), &g), None);
        assert_eq!(result_file_name(".sql", &key('a'), &g), None);
        assert_eq!(result_file_name(&format!("{}.sql", "x".repeat(200)), &key('a'), &g), None);
        assert_eq!(parse_result_file_name(&format!("{}.{g}.parquet", key('a'))), None);
        assert_eq!(parse_result_file_name(&format!("a.{}.{g}.parquet", key('A'))), None);
        assert_eq!(parse_result_file_name("1b4e28ba-2fa1-11d2-883f-0016d3cca427.transient.parquet"), None);
        // A generation has a time and a sequence, 20 digits
        assert_eq!(result_file_name("a.sql", &key('a'), "0123abcd"), None);
        assert_eq!(parse_result_file_name(&format!("a.{}.0123abcd.parquet", key('a'))), None);
    }

    #[test]
    fn names_imported_files_after_their_origin() {
        let g = generation(255, 1);
        let name = imported_result_file_name("revenue.by.region.sql", &key('a'), &g).unwrap();
        assert_eq!(name, format!("revenue.by.region.{}.{g}.imported.parquet", key('a')));
        let parsed = parse_result_file_name(&name).unwrap();
        assert_eq!(
            (parsed.stem, parsed.key, parsed.generation, parsed.imported),
            ("revenue.by.region", key('a').as_str(), g.as_str(), true)
        );
        // The keys downstream cover the name of the file where the result was computed
        assert_eq!(parsed.origin(), result_file_name("revenue.by.region.sql", &key('a'), &g));
        assert_eq!(parse_result_file_name(&result_file_name("a.sql", &key('a'), &g).unwrap()).unwrap().origin(), None);
        // A script whose name ends in .imported is no imported result
        let plain = result_file_name("x.imported.sql", &key('a'), &g).unwrap();
        assert_eq!(
            parse_result_file_name(&plain).map(|parsed| (parsed.stem, parsed.imported)),
            Some(("x.imported", false))
        );
        assert_eq!(parse_result_file_name(&format!("a.{}.imported.parquet", key('a'))), None);
    }

    #[test]
    fn imports_keep_generations_of_the_past() {
        let g = generation(1000, 1);
        assert_eq!(imported_generation(Some(&g), 1001.0), Some(g.as_str()));
        // A generation of now or of the future would sort after the files that runs name soon
        assert_eq!(imported_generation(Some(&g), 1000.5), None);
        assert_eq!(imported_generation(Some(&g), 999.0), None);
        assert_eq!(imported_generation(Some("0123abcd"), 1001.0), None);
        assert_eq!(imported_generation(None, 1001.0), None);
    }

    #[test]
    fn sorts_the_newest_file_of_each_script_and_the_garbage() {
        let now = 10.0 * GARBAGE_AFTER_MS;
        let a_old = format!("a.{}.{}.imported.parquet", key('a'), generation(1, 0));
        let a_new = format!("A.{}.{}.parquet", key('b'), generation(2, 0));
        let gone = format!("gone.{}.{}.parquet", key('c'), generation(3, 0));
        let writing = format!("b.{}.{}.parquet", key('d'), generation(4, 0));
        let crashed = format!("c.{}.{}.parquet", key('d'), generation(5, 0));
        // A random generation of 8 digits doesn't parse
        let random = format!("c.{}.00000006.parquet", key('d'));
        // The modification times don't count, they may be swapped
        let files = [
            stat(&a_old, 10, now - 10.0),
            stat(&a_new, 10, now - 20.0),
            stat(&gone, 10, now),
            stat(&writing, 0, now),
            stat(&crashed, 0, 0.0),
            stat(&random, 10, now),
            stat("x.transient.parquet", 10, now),
            stat("y.transient.parquet", 10, 0.0),
            stat("notes.txt", 1, now),
        ];
        let listing = sort_result_files(&files, Some(&["a.sql", "b.sql", "c.sql"]), now);
        let result = listing.result("a.SQL").unwrap();
        assert_eq!(
            (result.name.as_str(), result.key.as_str(), result.written_at, result.origin.as_deref()),
            (a_new.as_str(), key('b').as_str(), 2.0, None)
        );
        // An imported result names where it was computed
        let imported = format!("d.{}.{}.imported.parquet", key('e'), generation(7, 0));
        let imports = sort_result_files(&[stat(&imported, 10, now)], Some(&["d.sql"]), now);
        let origin = format!("d.{}.{}.parquet", key('e'), generation(7, 0));
        assert_eq!(imports.result("d.sql").and_then(|result| result.origin.as_deref()), Some(origin.as_str()));
        assert_eq!(listing.result("b.sql"), None);
        assert_eq!(listing.result("c.sql"), None);
        let mut garbage =
            vec![a_old, gone, crashed, random, "notes.txt".to_string(), "y.transient.parquet".to_string()];
        garbage.sort();
        assert_eq!(listing.garbage, garbage);
        // Without the scripts, the files of every script stay
        let listing = sort_result_files(&files, None, now);
        assert!(listing.result("gone.sql").is_some());
    }

    #[test]
    fn names_generations_in_the_order_they_are_named() {
        let mut generations = Generations::default();
        let first = generations.next(1000.0, 7);
        assert_eq!(first, "0000000003e800000007");
        // Within a millisecond and when the clock goes back the sequence counts up
        let second = generations.next(1000.0, 99);
        let third = generations.next(900.0, 99);
        assert_eq!((second.as_str(), third.as_str()), ("0000000003e800000008", "0000000003e800000009"));
        // A new millisecond starts a random sequence below the bound
        let fourth = generations.next(1001.0, u32::MAX);
        assert_eq!(fourth, format!("0000000003e9{:08x}", u32::MAX % SEQUENCE_START_BOUND));
        assert!(first < second && second < third && third < fourth);
        assert_eq!(generation_time(&fourth), 1001.0);
    }

    #[test]
    fn lists_the_files_of_a_script() {
        let a1 = format!("a.{}.{}.parquet", key('a'), generation(1, 0));
        let a2 = format!("a.{}.{}.imported.parquet", key('b'), generation(2, 0));
        let ab = format!("a.b.{}.{}.parquet", key('b'), generation(3, 0));
        let files = [stat(&a1, 1, 0.0), stat(&a2, 1, 0.0), stat(&ab, 1, 0.0), stat("t.transient.parquet", 1, 0.0)];
        assert_eq!(files_of_script(&files, "A.sql"), vec![a1.as_str(), a2.as_str()]);
    }
}
