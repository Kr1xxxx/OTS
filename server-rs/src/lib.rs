//! The local server of the OTS app. PORTING.md lists what has come over from mac-app/*.js so far.
#![deny(clippy::print_stderr, clippy::print_stdout)]

/// A line for the app's log. `eprintln!` ends the thread when nobody reads the other end any more, and that is just how it is when
/// the app was force-quit and the server has to finish and go.
#[macro_export]
macro_rules! log {
    ($($part:tt)*) => {{
        use std::io::Write as _;
        let _ = writeln!(std::io::stderr(), $($part)*);
    }};
}

pub mod ai_chat;
pub mod ai_usage;
pub mod app;
pub mod app_settings;
pub mod attachment_cleanup;
pub mod attachments;
pub mod backup_attachments;
pub mod backup_names;
pub mod backups;
pub mod carriers;
pub mod company_login;
pub mod costs;
pub mod customer_ids;
pub mod daily_brief;
pub mod data;
pub mod db;
pub mod error;
pub mod export;
pub mod feishu_notify;
pub mod feishu_settings;
pub mod file_store;
pub mod guard;
pub mod http;
pub mod js;
pub mod laicai_sync;
pub mod lark_cli;
pub mod lock;
pub mod my_tasks;
pub mod node;
pub mod online;
pub mod outbound;
pub mod rates;
pub mod restore;
pub mod state;
pub mod state_diff;
pub mod storage;
pub mod storage_usage;
pub mod store_fields;
pub mod subscriptions;
pub mod tinify;
pub mod ui_prefs;
pub mod whatsapp;
pub mod whatsapp_host;
