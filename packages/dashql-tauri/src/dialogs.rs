//! The dialogs of the host, `openDirectory` and `confirm` (the dialogs of packages/dashql-native/src/main.ts). macOS
//! has them through `rfd`; iOS has no folder picker of this kind, its page takes the paths of the web app (phase 5).

use std::path::PathBuf;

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
