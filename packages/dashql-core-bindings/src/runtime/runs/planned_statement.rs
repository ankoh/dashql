//! A statement that is no script of a workbook but reads its scripts and attachments, e.g. of the shell of the workbook
//! (docs/design/script_references.md, The Shell). It runs no script: the query of a script of its connection becomes
//! part of the statement, the scripts of other connections are read from their stored results.

use std::rc::Rc;

use dashql_core_runtime::host::HostError;
use dashql_core_storage::workbook_format::results::results_mount_path;
use wasm_bindgen::JsValue;

use super::Runs;
use crate::runtime::persistence::attachments_value;
use crate::runtime::results;

/// A statement that is ready to run
#[derive(Default)]
pub(crate) struct ShellStatement {
    /// The text to run, none for a statement that reads nothing of the workbook and runs as written
    pub(crate) text: Option<String>,
    /// The pins of the stored results that the text scans, released once it ran
    pub(crate) pins: Vec<u64>,
}

impl Runs {
    /// Plan a statement on a connection and mount the files it reads. The caller releases the pins, a failure releases
    /// them here.
    pub(crate) async fn plan_statement(
        self: Rc<Self>,
        workbook_id: String,
        connection_id: String,
        text: String,
    ) -> Result<ShellStatement, HostError> {
        let mut planned = ShellStatement::default();
        match self.plan_statement_files(&workbook_id, &connection_id, &text, &mut planned.pins).await {
            Ok(text) => {
                planned.text = text;
                Ok(planned)
            }
            Err(error) => {
                for pin in planned.pins {
                    self.platform.results_release(pin).await;
                }
                Err(error)
            }
        }
    }

    async fn plan_statement_files(
        &self,
        workbook_id: &str,
        connection_id: &str,
        text: &str,
        pins: &mut Vec<u64>,
    ) -> Result<Option<String>, HostError> {
        let busy = |_| HostError::new("The workbook is busy");
        let connection =
            self.workbooks.script_connection(connection_id).map_err(|error| HostError::new(error.message))?;
        let Some(workbook) = self.workbooks.get(workbook_id) else { return Ok(None) };
        // The scripts may have changed since their last analysis
        let analyzed = workbook.try_borrow_mut().map_err(|_| busy(()))?.analyze_outdated_scripts();
        if analyzed {
            self.workbooks.publish_run_changes(workbook_id, Vec::new(), true);
        }
        let prefix = results_mount_path(workbook_id);
        let plan = |files: &[(u32, String)]| {
            let workbook = workbook.try_borrow().map_err(|_| busy(()))?;
            workbook.plan_statement(&connection, text, &prefix, files).map_err(HostError::new)
        };
        let Some(mut planned) = plan(&[])? else { return Ok(None) };
        if !planned.scans.is_empty() {
            // The first plan names the scripts that the statement scans, the second one reads their files
            let scripts: Vec<(u32, String)> = {
                let workbook = workbook.try_borrow().map_err(|_| busy(()))?;
                let file = |index: &u32| workbook.scripts().get(*index as usize).map(|s| s.file_name().to_string());
                planned.scans.iter().filter_map(|index| Some((*index, file(index)?))).collect()
            };
            let mut files = Vec::with_capacity(scripts.len());
            for (index, script) in scripts {
                let stored = match self.platform.has_results() {
                    true => results::pin_result(&self.platform, workbook_id, &script).await?,
                    false => None,
                };
                let Some((pin, result)) = stored else {
                    return Err(HostError::new(format!(
                        "{script} runs on another connection and has no stored result yet, run it first"
                    )));
                };
                pins.push(pin);
                files.push((index, result.file.name));
            }
            self.platform.results_mount(workbook_id).await?;
            let Some(replanned) = plan(&files)? else { return Ok(None) };
            // A script that changed meanwhile may scan other results, which nobody pinned
            if replanned.scans.iter().any(|scan| files.iter().all(|(index, _)| index != scan)) {
                return Err(HostError::new("The workbook changed, run the statement again"));
            }
            planned = replanned;
        }
        if planned.reads_attachments {
            if !self.platform.has_mounts() {
                return Err(HostError::new("Statements that read attachments need the compute database"));
            }
            let files = attachments_value(self.workbooks.persistence.attachments(workbook_id));
            self.platform.mounts_call("attachments", &[JsValue::from_str(workbook_id), files]).await?;
        }
        Ok(Some(planned.text))
    }
}
