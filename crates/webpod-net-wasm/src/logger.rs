//! `log` records of webpod-net (TLS failures, refused routes, relay errors, ...) go to a JS
//! callback: the Worker forwards them to the page as `{ type: "log" }` messages, since Worker
//! consoles are not visible to the page in every browser.

use std::cell::RefCell;

use js_sys::Function;
use log::{Level, LevelFilter, Log, Metadata, Record};
use wasm_bindgen::prelude::*;

thread_local! {
    static SINK: RefCell<Option<Function>> = const { RefCell::new(None) };
}

struct JsLogger;

impl Log for JsLogger {
    fn enabled(&self, m: &Metadata) -> bool {
        m.level() <= log::max_level()
    }

    fn log(&self, r: &Record) {
        if !self.enabled(r.metadata()) {
            return;
        }
        let level = match r.level() {
            Level::Error => "error",
            Level::Warn => "warn",
            Level::Info => "info",
            Level::Debug | Level::Trace => "debug",
        };
        let text = format!("{}: {}", r.target(), r.args());
        SINK.with(|s| {
            if let Some(f) = &*s.borrow() {
                let _ = f.call2(&JsValue::NULL, &level.into(), &text.into());
            }
        });
    }

    fn flush(&self) {}
}

static LOGGER: JsLogger = JsLogger;

/// Sends log records at `level` (`"error"`, `"warn"`, `"info"`, `"debug"`; default warn) and
/// above to `f(level, text)`.
#[wasm_bindgen]
pub fn set_logger(f: Function, level: Option<String>) {
    SINK.with(|s| *s.borrow_mut() = Some(f));
    let _ = log::set_logger(&LOGGER);
    log::set_max_level(match level.as_deref() {
        Some("error") => LevelFilter::Error,
        Some("info") => LevelFilter::Info,
        Some("debug") => LevelFilter::Debug,
        Some("trace") => LevelFilter::Trace,
        _ => LevelFilter::Warn,
    });
}
