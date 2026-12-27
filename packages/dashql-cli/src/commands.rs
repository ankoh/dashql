//! The commands of `dashql`, one table that makes the usage and that the parser of the arguments follows

/// A command of `dashql`
pub struct Command {
    /// The name on the command line, two words for a command of a group, e.g. `script edit`
    pub name: &'static str,
    /// The arguments, as the usage shows them
    pub args: &'static str,
    /// What it does, one line
    pub does: &'static str,
}

/// The commands, in the order of the usage
pub const COMMANDS: [Command; 13] = [
    Command { name: "guide", args: "", does: "How to work on DashQL with these commands, read it first" },
    Command {
        name: "catalog",
        args: "[<connection>]",
        does: "The tables that you can query, as CREATE TABLE statements",
    },
    Command {
        name: "scripts",
        args: "",
        does: "The scripts in the order of the feed, the connections and the attachments",
    },
    Command { name: "script read", args: "<script>", does: "The text of a script" },
    Command {
        name: "script edit",
        args: "<script> [--file <file>] [--connection <id>]",
        does: "Replace or create a script with the text of the file or of stdin",
    },
    Command {
        name: "script move",
        args: "<script> (--before <script> | --after <script> | --first | --last)",
        does: "Move a script in the feed",
    },
    Command { name: "script lint", args: "<script>", does: "Check a script without running it" },
    Command { name: "script format", args: "<script>", does: "Pretty print a script in place" },
    Command { name: "vis read", args: "<script>", does: "The @vis tag of a script: its type, then its content" },
    Command {
        name: "vis edit",
        args: "<script> (vegalite | kpi | markdown | table) [--file <file>]",
        does: "Show the last query of a script as a chart, a KPI card, Markdown or a table, with the content of the file or of stdin",
    },
    Command {
        name: "vis render",
        args: "<script> [--width <n>] [--height <n>] [--refresh]",
        does: "Check the visualization of a script against its result, render a chart as PNG",
    },
    Command {
        name: "run",
        args: "[<script>...] [--refresh] [--rows <n>]",
        does: "Run scripts in DashQL, print their first rows and the files of their results",
    },
    Command { name: "help", args: "", does: "This usage" },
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
}
