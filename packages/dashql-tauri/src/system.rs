//! What the host asks of the system: opening a URL in the browser of the user.

/// Open an https URL in the default browser. The caller checked the scheme
pub fn open_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        let text = std::ffi::CString::new(url).map_err(|_| "the URL has a NUL")?;
        objc2::rc::autoreleasepool(|_| {
            // SAFETY: NSString, NSURL and NSWorkspace are used as documented, the objects live in the pool
            unsafe {
                let string: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()];
                if string.is_null() {
                    return Err("the URL is no UTF-8".to_string());
                }
                let ns_url: *mut AnyObject = msg_send![class!(NSURL), URLWithString: string];
                if ns_url.is_null() {
                    return Err(format!("the system doesn't take {url}"));
                }
                let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
                let opened: bool = msg_send![workspace, openURL: ns_url];
                if opened {
                    Ok(())
                } else {
                    Err(format!("the system didn't open {url}"))
                }
            }
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(format!("this host can't open {url} yet"))
    }
}
