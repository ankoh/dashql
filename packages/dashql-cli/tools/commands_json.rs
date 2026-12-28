//! Prints the commands of `dashql` as JSON for the page of the agent in the app: their names, arguments and texts

#[allow(dead_code)]
#[path = "../src/commands.rs"]
mod commands;

use commands::COMMANDS;
use serde_json::{json, Value};

fn main() {
    let commands: Vec<Value> = COMMANDS
        .iter()
        .filter(|command| command.name != "help")
        .map(|command| json!({ "name": command.name, "args": command.args, "does": command.does }))
        .collect();
    println!("{}", Value::Array(commands));
}
