//! `alert`, `confirm` and `prompt` of the page reach the host (src/js_dialogs.rs): wry's UI delegate has none of
//! them, and without them `confirm()` answers false at once, the page could never confirm a deletion. The test answers
//! the dialogs itself (`dialogs accept|dismiss` of src/test_control.rs), the app prints each dialog it was asked.

use std::time::Duration;

use serde_json::{json, Value};

#[path = "support/app.rs"]
mod app;
use app::{App, STARTUP};

#[test]
fn the_dialogs_of_the_page_ask_the_host() {
    let mut app = App::start(&[]);
    let added = app.wait_for("__DASHQL_DIALOGS__", STARTUP, |_| true);
    assert_eq!(added, json!(["alert", "confirm", "prompt"]), "the UI delegate of wry has dialogs of its own");
    let startup = app.wait_for("__DASHQL_STARTUP__", STARTUP, |v| v.get("passed").is_some());
    assert_eq!(startup["passed"], Value::Bool(true), "the page didn't start: {startup}");

    let ask = "eval const confirmed = confirm('Delete \"a\"?'); alert('Deleted'); \
        return { confirmed, name: prompt('Name?', 'n1') };";
    app.send("dialogs accept");
    app.send(ask);
    let dialog = app.wait_for("__DASHQL_DIALOG__", Duration::from_secs(10), |_| true);
    assert_eq!(dialog, json!({ "kind": "confirm", "message": "Delete \"a\"?", "accepted": true }));
    assert_eq!(
        app.wait_for("__DASHQL_EVAL__", Duration::from_secs(10), |_| true),
        json!({ "confirmed": true, "name": "n1" })
    );

    app.send("dialogs dismiss");
    app.send(ask);
    assert_eq!(
        app.wait_for("__DASHQL_EVAL__", Duration::from_secs(10), |_| true),
        json!({ "confirmed": false, "name": null })
    );
    app.quit();
}
