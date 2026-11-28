//! What the host asks of the system: opening a URL in the browser of the user, the version of the bundle.

/// Open an https URL in the default browser. The caller checked the scheme; on iOS it calls on the main thread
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
    #[cfg(target_os = "ios")]
    {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        let text = std::ffi::CString::new(url).map_err(|_| "the URL has a NUL")?;
        objc2::rc::autoreleasepool(|_| {
            // SAFETY: NSString, NSURL and UIApplication are used as documented on the main thread (the caller's), the
            // objects live in the pool; a nil completion handler is allowed. The system answers later
            unsafe {
                let string: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()];
                if string.is_null() {
                    return Err("the URL is no UTF-8".to_string());
                }
                let ns_url: *mut AnyObject = msg_send![class!(NSURL), URLWithString: string];
                if ns_url.is_null() {
                    return Err(format!("the system doesn't take {url}"));
                }
                let application: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
                let options: *mut AnyObject = msg_send![class!(NSDictionary), dictionary];
                let () = msg_send![
                    application,
                    openURL: ns_url,
                    options: options,
                    completionHandler: std::ptr::null_mut::<AnyObject>()
                ];
                Ok(())
            }
        })
    }
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    {
        Err(format!("this host can't open {url} yet"))
    }
}

/// Ask iOS for time in the background while `work` runs, e.g. the flush when the app leaves the foreground: iOS
/// suspends an app soon after, unless it holds a background task. Other systems just run it
pub fn with_background_time<T>(name: &str, work: impl FnOnce() -> T) -> T {
    #[cfg(target_os = "ios")]
    {
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        /// UIBackgroundTaskInvalid
        const INVALID: usize = 0;
        let name = std::ffi::CString::new(name).unwrap_or_default();
        // SAFETY: UIApplication's background tasks may begin and end on any thread; a nil expiration handler is
        // allowed, iOS then ends the task itself when the time is up
        let task: usize = objc2::rc::autoreleasepool(|_| unsafe {
            let application: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
            let name: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: name.as_ptr()];
            msg_send![application, beginBackgroundTaskWithName: name, expirationHandler: std::ptr::null_mut::<AnyObject>()]
        });
        let result = work();
        if task != INVALID {
            // SAFETY: as above, the task of this call
            unsafe {
                let application: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
                let () = msg_send![application, endBackgroundTask: task];
            }
        }
        result
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = name;
        work()
    }
}

/// Let the page fill the screen of a phone. The scroll view of a WKWebView insets its content by the safe area, the
/// bands of the status bar and of the home indicator stay empty and the page scrolls by their height. Without the insets
/// the page draws under them and keeps its content in the safe area itself (`viewport-fit=cover`, env(safe-area-inset-*)
/// of the app). Does nothing on macOS
///
/// # Safety
/// `webview` is a WKWebView, and this runs on the main thread
pub unsafe fn fill_screen(webview: *mut std::ffi::c_void) {
    #[cfg(target_os = "ios")]
    {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        /// UIScrollViewContentInsetAdjustmentNever
        const NEVER: isize = 2;
        let webview = webview.cast::<AnyObject>();
        if webview.is_null() {
            return;
        }
        // SAFETY: the caller's; scrollView of a WKWebView is a UIScrollView
        unsafe {
            let scroll: *mut AnyObject = msg_send![webview, scrollView];
            if !scroll.is_null() {
                let () = msg_send![scroll, setContentInsetAdjustmentBehavior: NEVER];
            }
        }
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = webview;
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
