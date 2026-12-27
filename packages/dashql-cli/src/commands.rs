//! The commands of `dashql`, one table that makes the usage and that the parser of the arguments follows

/// How the command line takes a parameter
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// The next positional argument
    Required,
    /// The next positional argument, if there is one
    Optional,
    /// All positional arguments that are left
    Rest,
    /// `--name <text>`
    Text,
    /// `--name <n>`
    Number,
    /// `--name`
    Flag,
}

/// A parameter of a command
pub struct Param {
    pub name: &'static str,
    pub kind: Kind,
    /// The values that it takes, empty for any
    pub values: &'static [&'static str],
    /// What it is, for the schema that a model reads
    pub does: &'static str,
}

const fn param(name: &'static str, kind: Kind, does: &'static str) -> Param {
    Param { name, kind, values: &[], does }
}

/// A command of `dashql`, a tool of the agent
pub struct Command {
    /// The name on the command line, two words for a command of a group, e.g. `script edit`
    pub name: &'static str,
    /// The arguments, as the usage shows them
    pub args: &'static str,
    /// What it does, one line
    pub does: &'static str,
    pub params: &'static [Param],
    /// The text that the command takes from `--file` or stdin: what it is
    pub input: Option<&'static str>,
}

const SCRIPT: Param = param("script", Kind::Required, "The name of the script, like orders");
const REFRESH: Param = param("refresh", Kind::Flag, "Run the scripts again instead of reading their stored results");

/// The commands, in the order of the usage
pub const COMMANDS: [Command; 13] = [
    Command {
        name: "guide",
        args: "",
        does: "How to work on DashQL with these commands, read it first",
        params: &[],
        input: None,
    },
    Command {
        name: "catalog",
        args: "[<connection>]",
        does: "The tables that you can query, as CREATE TABLE statements",
        params: &[param(
            "connection",
            Kind::Optional,
            "The id or the name of a connection, every connection that you may use without it",
        )],
        input: None,
    },
    Command {
        name: "scripts",
        args: "",
        does: "The scripts in the order of the feed, the connections and the attachments",
        params: &[],
        input: None,
    },
    Command { name: "script read", args: "<script>", does: "The text of a script", params: &[SCRIPT], input: None },
    Command {
        name: "script edit",
        args: "<script> [--file <file>] [--connection <id>]",
        does: "Replace or create a script with the text of the file or of stdin",
        params: &[
            SCRIPT,
            param(
                "connection",
                Kind::Text,
                "The id of the connection to run on. Without it a new script runs on the connection of the script before it.",
            ),
        ],
        input: Some("The whole text of the script, SQL with its comments"),
    },
    Command {
        name: "script move",
        args: "<script> (--before <script> | --after <script> | --first | --last)",
        does: "Move a script in the feed",
        params: &[
            SCRIPT,
            param("before", Kind::Text, "Move it before this script. Name one place: before, after, first or last."),
            param("after", Kind::Text, "Move it after this script"),
            param("first", Kind::Flag, "Move it to the start of the feed"),
            param("last", Kind::Flag, "Move it to the end of the feed"),
        ],
        input: None,
    },
    Command {
        name: "script lint",
        args: "<script>",
        does: "Check a script without running it",
        params: &[SCRIPT],
        input: None,
    },
    Command {
        name: "script format",
        args: "<script>",
        does: "Pretty print a script in place",
        params: &[SCRIPT],
        input: None,
    },
    Command {
        name: "vis read",
        args: "<script>",
        does: "The @vis tag of a script: its type, then its content",
        params: &[SCRIPT],
        input: None,
    },
    Command {
        name: "vis edit",
        args: "<script> (vegalite | kpi | markdown | table) [--file <file>]",
        does: "Show the last query of a script as a chart, a KPI card, Markdown or a table, with the content of the file or of stdin",
        params: &[
            SCRIPT,
            Param {
                name: "type",
                kind: Kind::Required,
                values: &["vegalite", "kpi", "markdown", "table"],
                does: "The type of the visualization",
            },
        ],
        input: Some(
            "The content: a Vega-Lite spec as JSON object, the options of a KPI card, a Markdown template, nothing for a table",
        ),
    },
    Command {
        name: "vis render",
        args: "<script> [--width <n>] [--height <n>] [--refresh]",
        does: "Check the visualization of a script against its result, render a chart as PNG",
        params: &[
            SCRIPT,
            param("width", Kind::Number, "The width of the PNG in pixels"),
            param("height", Kind::Number, "The height of the PNG in pixels"),
            REFRESH,
        ],
        input: None,
    },
    Command {
        name: "run",
        args: "[<script>...] [--refresh] [--rows <n>]",
        does: "Run scripts in DashQL, print their first rows and the files of their results",
        params: &[
            param("scripts", Kind::Rest, "The names of the scripts, every script of the workbook when empty"),
            REFRESH,
            param("rows", Kind::Number, "The rows to print of every result, 10 by default and up to 10000"),
        ],
        input: None,
    },
    Command { name: "help", args: "", does: "This usage", params: &[], input: None },
];

/// The width of the first column of the usage
const COLUMN: usize = 36;

/// The usage of `dashql`
pub fn usage() -> String {
    let mut out = String::from(
        "Usage: dashql --session <file> <command> [args]\n\
         \n\
         The commands of an agent that DashQL runs for a question. They read and change the workbook that DashQL shows\n\
         and run its scripts there. DashQL passes --session to the dashql of the agent, guide and help need none.\n\
         \n\
         Commands:\n",
    );
    for command in &COMMANDS {
        let call = if command.args.is_empty() {
            command.name.to_string()
        } else {
            format!("{} {}", command.name, command.args)
        };
        if call.len() + 2 < COLUMN {
            out.push_str(&format!("  {call:<width$}{}\n", command.does, width = COLUMN - 2));
        } else {
            out.push_str(&format!("  {call}\n{:COLUMN$}{}\n", "", command.does));
        }
    }
    out.push_str(
        "\nA script is named like orders or orders.sql. Exits with 0 when the command succeeded, 1 when it failed and 2 on\n\
         usage errors or when DashQL runs no question on the workbook.\n",
    );
    out
}

/// The command that a command line starts with, and the arguments after it
pub fn find(line: &[String]) -> Result<(&'static Command, &[String]), String> {
    let Some((first, args)) = line.split_first() else {
        return Err("missing the command".into());
    };
    if let Some(command) = COMMANDS.iter().find(|command| command.name == first) {
        return Ok((command, args));
    }
    // The commands of a group, the second word picks one
    let group: Vec<(&str, &'static Command)> = COMMANDS
        .iter()
        .filter_map(|command| Some((command.name.strip_prefix(first.as_str())?.strip_prefix(' ')?, command)))
        .collect();
    if group.is_empty() {
        return Err(format!("unknown command {first}"));
    }
    let picked = args.split_first().and_then(|(second, args)| {
        let (_, command) = group.iter().find(|(name, _)| name == second)?;
        Some((*command, args))
    });
    picked.ok_or_else(|| {
        let names: Vec<&str> = group.iter().map(|(_, command)| command.name).collect();
        format!("{first} is a group of commands: {}", names.join(", "))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_every_command_in_the_usage() {
        let usage = usage();
        for command in &COMMANDS {
            assert!(usage.contains(&format!("\n  {}", command.name)), "{}", command.name);
            assert!(usage.contains(command.does), "{}", command.name);
        }
        assert!(usage.contains("\n  script read <script>              The text of a script\n"), "{usage}");
        assert!(usage.contains(
            "\n  script edit <script> [--file <file>] [--connection <id>]\n                                    Replace"
        ));
    }

    #[test]
    fn finds_commands_by_name() {
        let find = |line: &str| {
            let line: Vec<String> = line.split_whitespace().map(str::to_string).collect();
            super::find(&line).map(|(command, args)| (command.name, args.join(" ")))
        };
        assert_eq!(find("run a b"), Ok(("run", "a b".into())));
        assert_eq!(find("vis edit a --file x"), Ok(("vis edit", "a --file x".into())));
        assert_eq!(find("result"), Err("unknown command result".into()));
        assert_eq!(find("vi edit"), Err("unknown command vi".into()));
        let group = "vis is a group of commands: vis read, vis edit, vis render";
        assert_eq!(find("vis"), Err(group.into()));
        assert_eq!(find("vis orders"), Err(group.into()));
    }

    #[test]
    fn shows_every_parameter_in_the_usage() {
        for command in &COMMANDS {
            for param in command.params {
                let shown = match param.kind {
                    Kind::Text | Kind::Number => format!("--{} <", param.name),
                    Kind::Flag => format!("--{}", param.name),
                    Kind::Rest => "...]".to_string(),
                    _ if !param.values.is_empty() => format!("({})", param.values.join(" | ")),
                    _ => format!("<{}>", param.name),
                };
                assert!(command.args.contains(&shown), "{} {shown}", command.name);
            }
            assert_eq!(command.args.contains("--file"), command.input.is_some(), "{}", command.name);
        }
    }
}
