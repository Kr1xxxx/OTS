//! What JavaScript does without being told: its strings, numbers, dates, JSON and conversions between them. The data on
//! disk was written by JavaScript and the page is JavaScript, so the server follows it to the letter. Every function here is
//! compared with Node by scripts/rust-modules-diff.js.
pub mod date;
pub mod json;
pub mod number;
pub mod regex;
mod string;
pub mod uri;
mod value;

pub use string::{JsStr, Part, is_js_space, js_trim};
pub use value::{Maybe, Obj, Value};
