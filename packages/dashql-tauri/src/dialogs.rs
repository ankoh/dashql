//! The dialogs of the host, `openDirectory`, `confirm` (the dialogs of packages/dashql-native/src/main.ts) and the save
//! panel of downloads. macOS has them through `rfd`; iOS has no folder picker of this kind, its page takes the paths of
//! the web app (phase 5).

use std::path::{Path, PathBuf};

/// Ask for a folder, None if the user cancels
pub async fn pick_folder(title: &str) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        rfd::AsyncFileDialog::new()
            .set_title(title)
            .set_can_create_directories(true)
            .pick_folder()
            .await
            .map(|folder| folder.path().to_path_buf())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = title;
        None
    }
}

/// Ask where to save a download of the page (a `<a download>` link of `downloadFile`), starting at `suggested`, the
/// file name of the page in the Downloads folder. None if the user cancels. A download handler of WebKit runs on the
/// main thread and needs the answer before it returns, so the panel is modal; Electron asked the same way.
pub fn pick_download_destination(suggested: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let mut dialog = rfd::FileDialog::new().set_can_create_directories(true);
        if let Some(folder) = suggested.parent() {
            dialog = dialog.set_directory(folder);
        }
        if let Some(name) = suggested.file_name() {
            dialog = dialog.set_file_name(name.to_string_lossy());
        }
        dialog.save_file()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = suggested;
        None
    }
}

/// Ask whether to reload with a change from outside or keep the current state, true for reload
pub async fn confirm_reload(title: &str, message: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        use rfd::{MessageButtons, MessageDialogResult, MessageLevel};
        const RELOAD: &str = "Reload";
        let result = rfd::AsyncMessageDialog::new()
            .set_level(MessageLevel::Warning)
            .set_title(title)
            .set_description(message)
            .set_buttons(MessageButtons::OkCancelCustom(RELOAD.into(), "Keep current".into()))
            .show()
            .await;
        matches!(result, MessageDialogResult::Ok)
            || matches!(result, MessageDialogResult::Custom(label) if label == RELOAD)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, message);
        false
    }
}
