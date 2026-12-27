//! Prints the commands of `dashql` as JSON for the app: the tools of an agent with the JSON schemas of their parameters,
//! and the guide of an agent that calls them as tools

#[allow(dead_code)]
#[path = "../src/commands.rs"]
mod commands;
#[allow(dead_code)]
#[path = "../src/guide.rs"]
mod guide;

use commands::{Command, Kind, COMMANDS};
use serde_json::{json, Map, Value};

/// The JSON schema of the arguments of a command, the text that it takes is the property `input`
fn parameters(command: &Command) -> Value {
    let mut properties = Map::new();
    let mut required = Vec::new();
    for param in command.params {
        let mut property = Map::new();
        let kind = match param.kind {
            Kind::Required | Kind::Optional | Kind::Text => "string",
            Kind::Number => "integer",
            Kind::Flag => "boolean",
            Kind::Rest => "array",
        };
        property.insert("type".into(), kind.into());
        property.insert("description".into(), param.does.into());
        if param.kind == Kind::Rest {
            property.insert("items".into(), json!({ "type": "string" }));
        }
        if !param.values.is_empty() {
            property.insert("enum".into(), param.values.into());
        }
        if param.kind == Kind::Required {
            required.push(param.name);
        }
        properties.insert(param.name.into(), property.into());
    }
    if let Some(input) = command.input {
        properties.insert("input".into(), json!({ "type": "string", "description": input }));
    }
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

fn main() {
    let commands: Vec<_> = COMMANDS
        .iter()
        .filter(|command| command.name != "help")
        .map(|command| {
            json!({
                "name": command.name,
                "args": command.args,
                "does": command.does,
                "parameters": parameters(command),
            })
        })
        .collect();
    println!("{}", json!({ "commands": commands, "guide": guide::tool_guide() }));
}
