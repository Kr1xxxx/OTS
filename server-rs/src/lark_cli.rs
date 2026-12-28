//! Finding lark-cli, the program that talks to Feishu (the first part of feishu-notify.js).
use crate::feishu_settings::FeishuSettings;
use crate::{js, node};
use std::io::Read;

pub struct LarkCli {
    /// Where it was found; may be a link.
    pub path: String,
    /// The file itself.
    pub real: String,
    /// Installed through npm: a script that needs Node to run.
    pub is_script: bool,
}

fn env(name: &str) -> String {
    let value = std::env::var_os(name).map(|value| value.to_string_lossy().into_owned()).unwrap_or_default();
    js::js_trim(&value).into()
}

fn candidates(settings: &FeishuSettings) -> Vec<String> {
    let from_env = env("TRADE_LARK_CLI");
    if !from_env.is_empty() {
        return vec![from_env];
    }
    // A path in the settings is the only one that counts: not there means not found, never another lark-cli from elsewhere.
    if !settings.cli_path.is_empty() {
        return vec![settings.cli_path.clone()];
    }
    let home = node::home_dir();
    let places = [".local/bin", "/opt/homebrew/bin", "/usr/local/bin", ".volta/bin", ".npm-global/bin", ".bun/bin", "bin"];
    let mut found: Vec<String> = places.map(|dir| if dir.starts_with('/') { node::join(dir, "lark-cli") } else { node::join(&home, &format!("{dir}/lark-cli")) }).into();
    // nvm: every Node version has a bin folder of its own; the newest first.
    let nvm = env("NVM_DIR");
    let nvm = node::join(if nvm.is_empty() { &home } else { &nvm }, if nvm.is_empty() { ".nvm/versions/node" } else { "versions/node" });
    let mut versions = node::read_dir(&nvm).unwrap_or_default();
    versions.sort_by_cached_key(|name| {
        let part = |text: Option<&str>| text.map(js::number::string_to_number).filter(|number| !number.is_nan()).unwrap_or(0.0);
        let mut parts = name.strip_prefix('v').unwrap_or(name).split('.');
        std::cmp::Reverse([0; 3].map(|_| (part(parts.next()) * 1000.0) as i64))
    });
    found.extend(versions.iter().map(|version| node::join(&nvm, &format!("{version}/bin/lark-cli"))));
    found
}

/// Installed through npm, lark-cli is a script with `node` in its first line.
fn is_node_script(file: &str) -> bool {
    let name = file.to_ascii_lowercase();
    if [".js", ".cjs", ".mjs"].iter().any(|end| name.ends_with(end)) {
        return true;
    }
    let mut head = Vec::new();
    let read = std::fs::File::open(file).and_then(|file| file.take(256).read_to_end(&mut head));
    let first_line = head.split(|b| *b == b'\n').next().unwrap_or_default();
    let is_word = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_';
    read.is_ok() && first_line.starts_with(b"#!") && first_line.split(|b| !is_word(b)).any(|word| word == b"node")
}

pub fn find(settings: &FeishuSettings) -> Option<LarkCli> {
    let path = candidates(settings).into_iter().find(|path| node::is_file(path) && node::is_executable(path))?;
    let real = std::fs::canonicalize(&path).map_or_else(|_| path.clone(), |real| real.to_string_lossy().into_owned());
    Some(LarkCli { is_script: is_node_script(&real), path, real })
}
