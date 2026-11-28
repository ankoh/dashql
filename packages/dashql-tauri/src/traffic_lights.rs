//! The traffic lights of the window, where Electron puts them with `trafficLightPosition` (packages/dashql-native/
//! src/main.ts): 12 points from the left, the top of the buttons 10 points below the top of the window.
//!
//! tao places them with `traffic_light_position` and again whenever its view draws, so they stay put while the window
//! resizes, changes focus or leaves full screen. tao makes the title bar container `y` taller than a button and moves
//! only the x of the buttons; AppKit keeps them 9 points above the bottom of the container. A top of 10 is therefore a
//! `y` of 19. `frames` measures where they land, for the command `traffic-lights` of src/test_control.rs.

use objc2::encode::{Encode, Encoding};
use objc2::msg_send;
use objc2::runtime::AnyObject;

/// The position for tao: the top of the buttons at 10 points, like Electron, centered in the dark stripe at the top of
/// the app (.top_bar of navbar.module.css)
pub const POSITION: (f64, f64) = (12.0, 19.0);

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct Point {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct Size {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
struct Rect {
    origin: Point,
    size: Size,
}

// SAFETY: the layouts of CGPoint, CGSize and CGRect on 64-bit Apple platforms
unsafe impl Encode for Point {
    const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl Encode for Size {
    const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl Encode for Rect {
    const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]);
}

/// Where the buttons are, in points from the top left of the window: `[x, top, width, height]` of each, then the height
/// of the title bar container
///
/// # Safety
///
/// `ns_window` is an NSWindow, called on the main thread.
pub unsafe fn frames(ns_window: *mut AnyObject) -> Option<serde_json::Value> {
    if ns_window.is_null() {
        return None;
    }
    let window = &*ns_window;
    let window_frame: Rect = msg_send![window, frame];
    let mut buttons = Vec::new();
    let mut container_height = 0.0;
    for kind in [0usize, 1, 2] {
        let button: *mut AnyObject = msg_send![window, standardWindowButton: kind];
        if button.is_null() {
            return None;
        }
        let button = &*button;
        let nil: *mut AnyObject = std::ptr::null_mut();
        let bounds: Rect = msg_send![button, bounds];
        let in_window: Rect = msg_send![button, convertRect: bounds, toView: nil];
        let top = window_frame.size.height - in_window.origin.y - in_window.size.height;
        buttons.push(serde_json::json!([in_window.origin.x, top, in_window.size.width, in_window.size.height]));
        let parent: *mut AnyObject = msg_send![button, superview];
        if kind == 0 && !parent.is_null() {
            let container: *mut AnyObject = msg_send![&*parent, superview];
            if !container.is_null() {
                let container_frame: Rect = msg_send![&*container, frame];
                container_height = container_frame.size.height;
            }
        }
    }
    Some(serde_json::json!({ "buttons": buttons, "container": container_height }))
}
