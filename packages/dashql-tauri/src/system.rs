//! What the host asks of the system: opening a URL in the browser of the user, the version of the bundle.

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

/// The key of the Info.plist of the bundle with the version of DashQL, the full semver (scripts/package_macos.sh).
/// `CFBundleShortVersionString` would do on macOS, but the App Store wants three numbers there
pub const VERSION_KEY: &str = "DashQLVersion";

/// The version that the bundle of the app was packaged with, None outside of a bundle (Bazel runs the bare binary)
pub fn bundle_version() -> Option<String> {
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        let key = std::ffi::CString::new(VERSION_KEY).ok()?;
        objc2::rc::autoreleasepool(|_| {
            // SAFETY: NSBundle and NSString are used as documented, the objects live in the pool, and the bytes of
            // UTF8String are copied before the pool drains
            unsafe {
                let bundle: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
                if bundle.is_null() {
                    return None;
                }
                let key: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: key.as_ptr()];
                let value: *mut AnyObject = msg_send![bundle, objectForInfoDictionaryKey: key];
                if value.is_null() {
                    return None;
                }
                let is_string: bool = msg_send![value, isKindOfClass: class!(NSString)];
                if !is_string {
                    return None;
                }
                let text: *const std::ffi::c_char = msg_send![value, UTF8String];
                if text.is_null() {
                    return None;
                }
                Some(std::ffi::CStr::from_ptr(text).to_string_lossy().into_owned())
            }
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        None
    }
}
