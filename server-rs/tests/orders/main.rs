//! Orders and customers, their pictures and backups, without a server: the cases of the JavaScript tests named in each file.
//! Saves, backups and restores as a whole are what scripts/server-diff.js compares, and the server tests in scripts/ run
//! against this program too.
#[path = "../common/mod.rs"]
mod common;

mod customer_ids;
mod pictures;
mod rotation;
mod usage;
