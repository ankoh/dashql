//! Prints the commands of `dashql` as JSON for the page of the agent in the app

#[allow(dead_code)]
#[path = "../src/commands.rs"]
mod commands;

fn main() {
    let commands: Vec<_> = commands::COMMANDS
        .iter()
        .map(|command| serde_json::json!({ "name": command.name, "args": command.args, "does": command.does }))
        .collect();
    println!("{}", serde_json::Value::from(commands));
}
