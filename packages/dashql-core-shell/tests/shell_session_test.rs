//! Tests of the shell session: what a prompt is, the history, dot commands, and the queries and commands of submitted
//! prompts.

use dashql_core::catalog::Catalog;
use dashql_core_shell::{CommandCompletion, PromptInfo, ShellSession, SubmittedPrompt};

fn new_shell() -> ShellSession {
    ShellSession::new(&Catalog::new(), 80)
}

fn query(text: &str) -> Result<SubmittedPrompt, String> {
    Ok(SubmittedPrompt::Query(text.to_string()))
}

fn command(text: &str) -> Result<SubmittedPrompt, String> {
    Ok(SubmittedPrompt::Command(text.to_string()))
}

fn history(entries: &[&str]) -> Vec<u8> {
    let mut out = Vec::new();
    for entry in entries {
        out.extend_from_slice(&(entry.len() as u32).to_le_bytes());
        out.extend_from_slice(entry.as_bytes());
    }
    out
}

fn info(is_command: bool, is_complete: bool) -> PromptInfo {
    PromptInfo { is_command, is_complete }
}

#[test]
fn columns_are_at_least_one() {
    let mut shell = new_shell();
    assert_eq!(shell.columns(), 80);
    shell.resize(0);
    assert_eq!(shell.columns(), 1);
    assert_eq!(ShellSession::new(&Catalog::new(), 0).columns(), 1);
}

#[test]
fn commands_are_validated() {
    let mut shell = new_shell();
    assert!(shell.set_commands(""));
    assert!(shell.set_commands("help\nclear-screen\nout_2"));
    assert_eq!(shell.commands(), ["help", "clear-screen", "out_2"]);
    assert!(shell.set_commands("help\n"));
    assert!(!shell.set_commands("help\n\nclear"));
    assert!(!shell.set_commands(".help"));
    assert!(!shell.set_commands("Help"));
    assert!(!shell.set_commands("he lp"));
    // A rejected list keeps the commands
    assert_eq!(shell.commands(), ["help"]);
}

#[test]
fn only_single_statements_with_a_semicolon_are_complete() {
    let mut shell = new_shell();
    assert_eq!(shell.prompt_info(""), info(false, false));
    assert_eq!(shell.prompt_info(" \n "), info(false, false));
    // Without a semicolon Enter adds a line
    assert_eq!(shell.prompt_info("select 1"), info(false, false));
    assert_eq!(shell.prompt_info("select 1;"), info(false, true));
    assert_eq!(shell.prompt_info("select 1;\n  "), info(false, true));
    // Several statements are not complete
    assert_eq!(shell.prompt_info("select 1; select 2;"), info(false, false));
    // A semicolon in a string or a comment ends no statement
    assert_eq!(shell.prompt_info("select ';"), info(false, false));
    assert_eq!(shell.prompt_info("select 1 -- ;"), info(false, false));
    // Syntax that the local parser rejects is complete, the remote grammar may accept it
    assert_eq!(shell.prompt_info("frobnicate the tables;"), info(false, true));
}

#[test]
fn dot_commands_are_complete_on_one_line() {
    let mut shell = new_shell();
    assert_eq!(shell.prompt_info(".help"), info(true, true));
    assert_eq!(shell.prompt_info("  .output table "), info(true, true));
    assert_eq!(shell.prompt_info(".help\nmore"), info(true, false));
    assert_eq!(shell.prompt_info("\n.help"), info(true, true));
    // A backslash starts a command like a dot
    assert_eq!(shell.prompt_info("\\help"), info(true, true));
    assert_eq!(shell.prompt_info("  \\output table "), info(true, true));
    assert_eq!(shell.prompt_info("\\help\nmore"), info(true, false));
}

#[test]
fn command_names_complete() {
    let mut shell = new_shell();
    assert!(shell.set_commands("help\nhistory\noutput\nopen"));
    let completion = |shell: &ShellSession, text: &str| shell.complete_command(text);
    let unchanged = |text: &str| CommandCompletion { text: text.to_string(), candidates: Vec::new() };

    // A single match is completed with a space after it
    assert_eq!(completion(&shell, ".he"), unchanged(".help "));
    assert_eq!(completion(&shell, "  .ou"), unchanged("  .output "));
    // Several matches are completed to their common prefix and listed
    assert_eq!(
        completion(&shell, ".h"),
        CommandCompletion { text: ".h".to_string(), candidates: vec![".help".to_string(), ".history".to_string()] }
    );
    assert_eq!(
        completion(&shell, "."),
        CommandCompletion {
            text: ".".to_string(),
            candidates: vec![".help".into(), ".history".into(), ".output".into(), ".open".into()],
        }
    );
    assert_eq!(completion(&shell, ".o").candidates, [".output", ".open"]);
    // Nothing to complete
    assert_eq!(completion(&shell, ".x"), unchanged(".x"));
    assert_eq!(completion(&shell, ".help "), unchanged(".help "));
    assert_eq!(completion(&shell, ".output ta"), unchanged(".output ta"));
    // A backslash completes with a backslash
    assert_eq!(completion(&shell, "\\he"), unchanged("\\help "));
    assert_eq!(completion(&shell, "\\o").candidates, ["\\output", "\\open"]);
    assert_eq!(completion(&shell, "select"), unchanged("select"));
    assert_eq!(completion(&shell, ""), unchanged(""));
}

#[test]
fn history_round_trips() {
    let mut shell = new_shell();
    assert!(shell.export_history().is_empty());
    assert!(shell.import_history(&history(&["select 1", "select 2"])));
    assert_eq!(shell.export_history(), history(&["select 1", "select 2"]));
    // Importing nothing clears the history
    assert!(shell.import_history(b""));
    assert!(shell.export_history().is_empty());
}

#[test]
fn history_steps_back_and_returns_to_the_draft() {
    let mut shell = new_shell();
    shell.import_history(&history(&["select 1", "select 2"]));
    assert_eq!(shell.history_next("draft"), None);
    assert_eq!(shell.history_previous("draft").as_deref(), Some("select 2"));
    assert_eq!(shell.history_previous("select 2").as_deref(), Some("select 1"));
    // The oldest entry stays
    assert_eq!(shell.history_previous("select 1"), None);
    assert_eq!(shell.history_next("select 1").as_deref(), Some("select 2"));
    assert_eq!(shell.history_next("select 2").as_deref(), Some("draft"));
    assert_eq!(shell.history_next("draft"), None);
    // An empty history has nothing
    let mut shell = new_shell();
    assert_eq!(shell.history_previous(""), None);
    assert_eq!(shell.history_next(""), None);
}

#[test]
fn an_edited_entry_starts_browsing_again() {
    let mut shell = new_shell();
    shell.import_history(&history(&["select 1", "select 2", "select 3"]));
    assert_eq!(shell.history_previous("").as_deref(), Some("select 3"));
    assert_eq!(shell.history_previous("select 3").as_deref(), Some("select 2"));
    // The user edited the entry: it is the draft now, browsing starts from the newest entry
    assert_eq!(shell.history_previous("select 2 + 1").as_deref(), Some("select 3"));
    assert_eq!(shell.history_next("select 3").as_deref(), Some("select 2 + 1"));
    // Edited after stepping back, the next step forward has nothing
    assert_eq!(shell.history_previous("select 2 + 1").as_deref(), Some("select 3"));
    assert_eq!(shell.history_next("select 3 + 1"), None);
}

#[test]
fn submitting_ends_browsing() {
    let mut shell = new_shell();
    shell.import_history(&history(&["select 1", "select 2"]));
    assert_eq!(shell.history_previous("").as_deref(), Some("select 2"));
    assert_eq!(shell.history_previous("select 2").as_deref(), Some("select 1"));
    assert_eq!(shell.submit("select 1"), query("select 1"));
    assert_eq!(shell.history_previous("").as_deref(), Some("select 1"));
    assert_eq!(shell.history_previous("select 1").as_deref(), Some("select 2"));
}

#[test]
fn invalid_history_is_rejected_and_keeps_the_old_one() {
    let mut shell = new_shell();
    shell.import_history(&history(&["keep"]));
    // A truncated length header
    assert!(!shell.import_history(&[1, 0]));
    // An entry longer than the data
    let mut too_long = 100u32.to_le_bytes().to_vec();
    too_long.extend_from_slice(b"abc");
    assert!(!shell.import_history(&too_long));
    // Invalid UTF-8
    let mut invalid = 2u32.to_le_bytes().to_vec();
    invalid.extend_from_slice(&[0xff, 0xfe]);
    assert!(!shell.import_history(&invalid));
    assert_eq!(shell.export_history(), history(&["keep"]));
}

#[test]
fn history_keeps_the_latest_thousand_entries() {
    let mut shell = new_shell();
    let entries: Vec<String> = (0..1005).map(|i| format!("select {i}")).collect();
    let refs: Vec<&str> = entries.iter().map(String::as_str).collect();
    assert!(shell.import_history(&history(&refs)));
    assert_eq!(shell.export_history(), history(&refs[5..]));

    // Submitting trims the oldest entry
    assert_eq!(shell.submit("select new"), query("select new"));
    assert_eq!(shell.export_history(), history(&[&refs[6..], &["select new"]].concat()));
}

#[test]
fn submitting_remembers_distinct_prompts_once() {
    let mut shell = new_shell();
    assert_eq!(shell.submit("select 1"), query("select 1"));
    assert_eq!(shell.submit("select 1"), query("select 1"));
    assert_eq!(shell.export_history(), history(&["select 1"]));
}

#[test]
fn empty_prompts_cannot_be_submitted() {
    let mut shell = new_shell();
    assert_eq!(shell.submit(""), Err("prompt must not be empty".to_string()));
    assert_eq!(shell.submit(" \n"), Err("prompt must not be empty".to_string()));
    // Nothing was remembered
    assert!(shell.export_history().is_empty());
    // A semicolon alone is a prompt without a query
    assert_eq!(shell.submit(";"), Err("query must not be empty".to_string()));
    assert_eq!(shell.export_history(), history(&[";"]));
}

#[test]
fn queries_lose_their_semicolon() {
    let mut shell = new_shell();
    assert_eq!(shell.submit("select 1;\n"), query("select 1"));
    assert_eq!(shell.submit("select 2"), query("select 2"));
}

#[test]
fn dot_commands_start_with_a_dot() {
    let mut shell = new_shell();
    assert_eq!(shell.submit("  .tables now \n"), command(".tables now"));
    // A backslash command reaches the host with a dot, the history keeps the prompt as typed
    assert_eq!(shell.submit(" \\tables now "), command(".tables now"));
    assert_eq!(shell.history_previous(""), Some(" \\tables now ".to_string()));
}
