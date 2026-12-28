//! The stores with tables or files of their own: the cases of the JavaScript tests named in each file, with the same
//! input and the same expected values. What goes through the routes is compared by scripts/server-diff.js.
#[path = "../common/mod.rs"]
mod common;

mod ai_usage;
mod costs;
mod fields;
mod settings;
mod subscriptions;
mod whatsapp;
