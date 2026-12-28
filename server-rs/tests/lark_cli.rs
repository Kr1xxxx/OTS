//! Where lark-cli is looked for, when it needs Node (resolveLarkCli in feishu-notify.js), and what runs of it. One test in a program of its
//! own: it sets the home folder and other variables of the whole process.
mod common;
use common::{Folder, picked};
use ots_server::feishu_settings::FeishuSettings;
use ots_server::lark_cli::{find, run};
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::Path;

#[test]
fn lark_cli_is_found_and_run_as_node_does() {
    let folder = Folder::new();
    let install = |name: &str, content: &[u8], mode: u32| {
        let file = folder.path(name);
        fs::create_dir_all(Path::new(&file).parent().unwrap()).unwrap();
        fs::write(&file, content).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(mode)).unwrap();
        file
    };
    // Safe: the only test of this program, and nothing else runs in it.
    let set = |name: &str, value: &str| unsafe { std::env::set_var(name, value) };
    set("HOME", &folder.path("home"));
    set("TRADE_LARK_CLI", "");
    set("NVM_DIR", "");
    let anywhere = FeishuSettings::default();
    let path = |settings: &FeishuSettings| find(settings).map(|cli| cli.path);

    // nvm: the newest version that has it, by number and not by letter.
    let native = b"\x7fELF";
    install("home/.nvm/versions/node/v9.11.2/bin/lark-cli", native, 0o755);
    let older = install("home/.nvm/versions/node/v20.9.0/bin/lark-cli", native, 0o755);
    let newer = install("home/.nvm/versions/node/v20.10.0/bin/lark-cli", native, 0o755);
    install("home/.nvm/versions/node/v22.1.0/bin/lark-cli", native, 0o644);
    fs::create_dir_all(folder.path("home/.nvm/versions/node/v23.0.0/bin/lark-cli")).unwrap();
    assert_eq!(path(&anywhere), Some(newer.clone()), "neither a file that cannot run nor a folder");
    fs::remove_file(&newer).unwrap();
    assert_eq!(path(&anywhere), Some(older));
    let elsewhere = install("nvm/versions/node/v1.0.0/bin/lark-cli", native, 0o755);
    set("NVM_DIR", &format!(" {} ", folder.path("nvm")));
    assert_eq!(path(&anywhere), Some(elsewhere));

    // The usual folders come before nvm, in their order.
    for name in ["bin", ".bun/bin", ".npm-global/bin", ".volta/bin", ".local/bin"] {
        let file = install(&format!("home/{name}/lark-cli"), native, 0o755);
        assert_eq!(path(&anywhere), Some(file));
    }

    // A path in the settings is the only one that counts, and the variable comes before it.
    let chosen = |path: &str| FeishuSettings { cli_path: path.into(), ..Default::default() };
    let own = install("own/lark-cli", native, 0o755);
    assert_eq!(path(&chosen(&own)), Some(own.clone()));
    assert_eq!(path(&chosen(&folder.path("none"))), None);
    set("TRADE_LARK_CLI", &format!(" {own}\n"));
    assert_eq!(path(&chosen(&folder.path("none"))), Some(own));
    set("TRADE_LARK_CLI", &folder.path("none"));
    assert_eq!(path(&anywhere), None);
    set("TRADE_LARK_CLI", "");

    // What npm installs is a link to a script.
    let script = |name: &str, content: &[u8]| find(&chosen(&install(name, content, 0o755))).unwrap().is_script;
    for name in ["a.js", "a.CJS", "a.mjs"] {
        assert!(script(name, b""), "{name}");
    }
    let beyond = [b"#!".as_slice(), &[b' '; 254], b"node\n"].concat();
    let cases: [(&[u8], bool); 9] = [
        (b"#!/usr/bin/env node\n", true),
        (b"#!/opt/node-22/bin/node", true),
        (b"#!/bin/sh\nexec node\n", false),
        (b"#!/usr/bin/env nodejs\n", false),
        (b"#!/usr/bin/env my_node\n", false),
        (b" #!/usr/bin/env node\n", false),
        (b"node", false),
        (b"", false),
        (&beyond, false),
    ];
    for (content, expected) in cases {
        assert_eq!(script("a", content), expected, "{}", String::from_utf8_lossy(content));
    }
    let target = install("lib/run.js", b"", 0o755);
    symlink(&target, folder.path("link")).unwrap();
    let cli = find(&chosen(&folder.path("link"))).unwrap();
    assert_eq!((cli.path, cli.is_script), (folder.path("link"), true));
    assert_eq!(cli.real, fs::canonicalize(&target).unwrap().to_str().unwrap());

    // Installed through npm it is a script that waits for the real program. Its Node is the one next to it. This Node only says
    // how it was called.
    install("npm/bin/node", b"#!/bin/sh\nprintf '{\"ok\":true,\"data\":{\"args\":\"%s\",\"secret\":\"%s\",\"lark\":\"%s\",\"in\":\"%s\"}}' \"$*\" \"$TRADE_API_TOKEN\" \"$LARK_X\" \"$PWD\"", 0o755);
    let script = install("npm/bin/lark-cli", b"#!/usr/bin/env node\n", 0o755);
    let settings = |path: &str| FeishuSettings { cli_path: path.into(), profile: "BOT".into(), configured: true, ..Default::default() };
    set("TRADE_API_TOKEN", "made-up");
    set("LARK_X", "kept");
    set("OTS_LARK_TIMEOUT_MS", "400");
    let here = fs::canonicalize(folder.path("own")).unwrap().to_str().unwrap().to_string();
    let real = fs::canonicalize(&script).unwrap();
    let said = run(&settings(&script), &["im", "a b"], &here).unwrap_or_else(|failure| panic!("{}", failure.kind));
    let expected = format!(r#"["{} --profile BOT im a b --as bot","","kept","{here}"]"#, real.display());
    assert_eq!(picked(&said, "args secret lark in"), expected, "the token of this server is not for it");

    // Too slow: the program it started ends with it, so that the message is not sent after all.
    let late = folder.path("late");
    let slow = install("slow/lark-cli", format!("#!/bin/sh\n(sleep 1; echo sent > '{late}') &\nwait\n").as_bytes(), 0o755);
    assert_eq!(run(&settings(&slow), &[], &here).unwrap_err().kind, "timeout");
    std::thread::sleep(std::time::Duration::from_millis(1300));
    assert!(!Path::new(&late).exists());
    assert_eq!(run(&settings(&folder.path("none")), &[], &here).unwrap_err().kind, "cli-missing");
    assert_eq!(run(&FeishuSettings::default(), &[], &here).unwrap_err().kind, "config");
}
