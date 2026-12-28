//! scripts/test-feishu-settings.js, test-pi-settings.js, and what test-server-security*.js ask of the AI and carrier settings.
use crate::common::*;
use ots_server::app_settings::{AI_LIMITS, AppSettings, PI_LIMITS, TRACKING_LIMITS, check_fields, check_run_times};
use ots_server::feishu_settings::{self, FeishuSettings};
use ots_server::js::{Value, json};
use ots_server::storage::Paths;
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};

const FEISHU: &str = r#"{"profile":"OTS_TEST_BOT","chatName":"Synthetic order notifications","chatId":"oc_synthetic123"}"#;

fn mode(file: &str) -> u32 {
    fs::metadata(file).unwrap().permissions().mode() & 0o777
}

/// A file as an object.
fn stored(file: &str) -> ots_server::js::Obj {
    object(&fs::read_to_string(file).unwrap())
}

#[test]
fn feishu_settings_are_read_or_say_why_not() {
    let folder = Folder::new();
    let file = folder.path("feishu-settings.json");
    let read = || feishu_settings::read(&file);
    assert_eq!((read().configured, read().state), (false, "missing"), "a missing file is not an invalid one");
    fs::write(&file, FEISHU).unwrap();
    let FeishuSettings { profile, chat_name, chat_id, cli_path, configured, state, reason } = read();
    assert_eq!((profile.as_str(), chat_name.to_string().as_str(), chat_id.as_str(), cli_path.to_string().as_str()), ("OTS_TEST_BOT", "Synthetic order notifications", "oc_synthetic123", ""));
    assert_eq!((configured, state, reason.as_str()), (true, "configured", ""));
    assert_eq!(fs::read_to_string(&file).unwrap(), FEISHU, "reading does not write");

    let refused = |why: &str| {
        let result = read();
        assert_eq!((result.configured, result.state, result.profile.as_str(), result.chat_id.as_str()), (false, "invalid", "", ""), "{why}");
        assert!(!result.reason.is_empty(), "{why}");
        result.reason
    };
    let valid = object(FEISHU);
    let mut bad: Vec<String> = ["null", "[]", "{}"].map(String::from).into();
    for change in [
        r#"{"profile":"OTS_BOT_CONFIGURE"}"#,
        r#"{"profile":"--as user"}"#,
        r#"{"profile":"bot\nuser"}"#,
        r#"{"profile":42}"#,
        r#"{"chatId":"oc_CONFIGURE_TARGET_CHAT_ID"}"#,
        r#"{"chatId":"wrong"}"#,
        r#"{"chatId":"oc_bad\nvalue"}"#,
        r#"{"chatName":"bad\u0000name"}"#,
    ] {
        bad.push(json::stringify_obj(&with(&valid, change)));
    }
    for text in &bad {
        fs::write(&file, text).unwrap();
        refused(text);
    }
    fs::write(&file, "{not-json").unwrap();
    assert!(refused("broken").contains("不是有效的 JSON"));
    fs::write(&file, FEISHU.replace('"', "\u{201c}")).unwrap();
    assert!(refused("curly quotes from TextEdit").contains("弯引号"));
    fs::write(&file, " ".repeat(16385)).unwrap();
    refused("too large");
    fs::write(&file, format!("\u{feff}{FEISHU}")).unwrap();
    assert!(read().configured, "a byte order mark from a text editor is fine");

    let target = folder.path("separate.json");
    fs::rename(&file, &target).unwrap();
    symlink(&target, &file).unwrap();
    refused("a symbolic link is not followed");
    fs::remove_file(&file).unwrap();
    fs::create_dir(&file).unwrap();
    refused("a folder");
    fs::remove_dir(&file).unwrap();
    assert!(std::process::Command::new("/usr/bin/mkfifo").arg(&file).status().unwrap().success());
    // It would hang here.
    refused("a pipe");
}

#[test]
fn feishu_settings_are_saved() {
    let folder = Folder::new();
    let file = folder.path("feishu-settings.json");
    let valid = object(FEISHU);
    assert!(feishu_settings::write(&file, &with(&valid, r#"{"chatId":"oc_bad-id"}"#)).unwrap_err().message.to_string().contains("oc_"));
    assert!(folder.names().is_empty(), "an invalid form writes nothing");
    feishu_settings::write(&file, &valid).unwrap();
    assert_eq!((feishu_settings::read(&file).configured, mode(&file)), (true, 0o600));
    feishu_settings::write(&file, &object(r#"{"profile":"","chatId":"","chatName":"新群名"}"#)).unwrap();
    assert_eq!(stored(&file), with(&valid, r#"{"chatName":"新群名"}"#), "blank profile and chat id keep the saved values");

    fs::remove_file(&file).unwrap();
    let target = folder.path("link-target.json");
    fs::write(&target, "{}").unwrap();
    symlink(&target, &file).unwrap();
    let refused = feishu_settings::write(&file, &object(r#"{"profile":"","chatId":"","chatName":"x"}"#)).unwrap_err();
    assert!(refused.message.to_string().contains("profile"), "a symbolic link is not read as the saved settings");
    feishu_settings::write(&file, &valid).unwrap();
    assert!(!fs::symlink_metadata(&file).unwrap().is_symlink(), "saving replaces the link");
    assert_eq!(fs::read_to_string(&target).unwrap(), "{}", "and does not write through it");
}

fn paths(folder: &Folder) -> Paths {
    fs::create_dir(folder.path("secrets")).unwrap();
    Paths::new(folder.path("").trim_end_matches('/'), "/nowhere")
}

#[test]
fn the_header_of_the_proforma_invoice() {
    let folder = Folder::new();
    let paths = paths(&folder);
    let settings = AppSettings::new(&paths);
    let empty = object(r#"{"companyName":"","address":"","phone":"","email":"","validDays":"15","paymentInfo":"","terms":"","logo":""}"#);
    assert_eq!(settings.pi().unwrap(), empty);
    let header = r#"{"companyName":"Example Co.","address":"Line 1\nLine 2","logo":"data:image/png;base64,iVBORw0KGgo="}"#;
    let saved = settings.write_pi(&with(&object(header), r#"{"companyName":" Example Co. ","unknown":"x"}"#)).unwrap();
    assert_eq!(saved, with(&empty, header));
    let saved = settings.write_pi(&object(r#"{"validDays":"","paymentInfo":"Bank"}"#)).unwrap();
    assert_eq!(saved, with(&with(&empty, header), r#"{"validDays":"","paymentInfo":"Bank"}"#), "other fields stay");
    assert_eq!(string(&settings.write_pi(&object(r#"{"logo":""}"#)).unwrap(), "logo"), "");
    let file = folder.path("pi-settings.json");
    assert_eq!(mode(&file), 0o600, "the payment details are readable by the user only");

    for logo in ["https://example.com/a.png", "data:image/svg+xml;base64,PHN2Zz4=", r#"data:image/png;base64,AA\" onerror=\"x"#] {
        let refused = settings.write_pi(&object(&format!(r#"{{"logo":"{logo}"}}"#))).unwrap_err();
        assert_eq!(refused.status, Some(400), "{logo}");
    }
    let long = format!(r#"{{"companyName":"{}"}}"#, "x".repeat(201));
    for bad in [r#"{"companyName":{}}"#, &long] {
        assert_eq!(check_fields(&object(bad), PI_LIMITS).unwrap_err().status, Some(400));
    }
    fs::write(&file, "{ broken").unwrap();
    assert!(settings.pi().is_err());
    assert!(settings.write_pi(&object(r#"{"companyName":"New"}"#)).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "{ broken", "an unreadable file is not overwritten");
}

#[test]
fn fields_from_the_page_have_a_type_and_a_length() {
    let long = format!(r#"{{"model":"{}"}}"#, "m".repeat(800_000));
    let times = format!(r#"{{"autoRunTimes":"{}"}}"#, "x".repeat(900_000));
    for (body, limits, part) in [
        (long.as_str(), AI_LIMITS, "model 太长"),
        (r#"{"lastTestStatus":{"a":1}}"#, AI_LIMITS, "lastTestStatus 必须是文字"),
        (times.as_str(), TRACKING_LIMITS, "autoRunTimes 太长"),
        (r#"{"lastStatus":{"a":1}}"#, TRACKING_LIMITS, "lastStatus 必须是文字"),
    ] {
        let error = check_fields(&object(body), limits).unwrap_err();
        assert_eq!(error.status, Some(400));
        assert!(error.message.to_string().contains(part), "{}", error.message);
    }
    let error = check_run_times(Some(&"9点".into())).unwrap_err();
    assert!(error.message.to_string().contains("09:00,18:00"));
    check_run_times(Some(&"08:30,17:45".into())).unwrap();
}

#[test]
fn keys_move_out_of_the_settings_and_are_never_shown() {
    let folder = Folder::new();
    let paths = paths(&folder);
    let settings = AppSettings::new(&paths);
    let (ai_file, key_file) = (folder.path("ai-settings.json"), folder.path("secrets/ai-api-key"));
    fs::write(&ai_file, r#"{"enabled":"是","provider":"custom","baseUrl":"https://ai.example.com/v1","model":"m","apiKey":"MADE_UP_AI_KEY_0001"}"#).unwrap();
    settings.move_old_ai_key().unwrap();
    assert!(!stored(&ai_file).has("apiKey"));
    assert_eq!((fs::read_to_string(&key_file).unwrap().as_str(), mode(&key_file)), ("MADE_UP_AI_KEY_0001\n", 0o600));
    let public = settings.public_ai(&settings.ai());
    assert_eq!(public.get("apiKeySaved"), Some(&Value::Bool(true)));
    assert!(!json::stringify_obj(&public).contains("MADE_UP_AI_KEY_0001"));
    // Another address does not get the key of the one before.
    let moved = settings.write_ai(&object(r#"{"baseUrl":"https://other.example.com/v1"}"#)).unwrap();
    assert_eq!((moved.get("apiKeySaved"), fs::exists(&key_file).unwrap()), (Some(&Value::Bool(false)), false));
    let replaced = settings.write_ai(&object(r#"{"baseUrl":"https://third.example.com/v1","apiKey":"MADE_UP_AI_KEY_0002"}"#)).unwrap();
    assert_eq!((replaced.get("apiKeySaved"), settings.ai_key()), (Some(&Value::Bool(true)), "MADE_UP_AI_KEY_0002".into()));
    assert!(settings.write_ai(&object(r#"{"baseUrl":"http://third.example.com/v1"}"#)).is_err(), "only https");
    assert_eq!(settings.ai_key(), *"MADE_UP_AI_KEY_0002");

    let (tracking_file, secrets_file) = (folder.path("tracking-settings.json"), folder.path("secrets/tracking-credentials.json"));
    fs::write(&tracking_file, r#"{"dhlApiEnabled":"是","dhlApiKey":"MADE_UP_DHL","fedexApiKey":"MADE_UP_FEDEX","fedexApiSecret":"MADE_UP_SECRET"}"#).unwrap();
    settings.move_old_tracking_secrets().unwrap();
    assert!(!fs::read_to_string(&tracking_file).unwrap().contains("MADE_UP"));
    assert_eq!((picked(&stored(&secrets_file), "dhlApiKey fedexApiKey fedexApiSecret").as_str(), mode(&secrets_file)), (r#"["MADE_UP_DHL","MADE_UP_FEDEX","MADE_UP_SECRET"]"#, 0o600));
    let public = AppSettings::public_tracking(&settings.tracking());
    assert_eq!(picked(&public, "dhlApiEnabled dhlApiKey dhlApiKeySaved fedexApiSecretSaved"), r#"["是","",true,true]"#);
    assert!(!json::stringify_obj(&public).contains("MADE_UP_"));
    // Left empty by the page: the saved one stays.
    settings.write_tracking_from_page(&object(r#"{"fedexApiKey":"MADE_UP_NEW","dhlApiKey":""}"#)).unwrap();
    assert_eq!(picked(&settings.tracking(), "dhlApiKey fedexApiKey fedexApiSecret"), r#"["MADE_UP_DHL","MADE_UP_NEW","MADE_UP_SECRET"]"#);
}
