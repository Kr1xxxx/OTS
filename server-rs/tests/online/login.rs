//! The company login with a stand-in for 来财 (the module checks of scripts/test-company-login.js).
use crate::common::{Folder, object, picked, refused, value};
use crate::{Asked, StandIn, until};
use ots_server::company_login::{CompanyLogin, Setup};
use ots_server::js::{Obj, Value};
use ots_server::outbound::Options;
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU16, Ordering::SeqCst};

const ADDRESS: &str = "info@example.com";
const CODE: &str = "135790";
const DEVICE: &str = "11111111-2222-3333-4444-555555555555";

fn body(asked: &Asked) -> Obj {
    object(std::str::from_utf8(&asked.body).unwrap())
}

#[test]
fn logging_in_checking_and_out() {
    let token = "T".repeat(43);
    let check = Arc::new(AtomicU16::new(200));
    let (given, checked) = (token.clone(), check.clone());
    let laicai = StandIn::new(move |asked, _, _| {
        let (status, answer) = match asked.line.rsplit('/').next().unwrap() {
            "code" => (200, r#"{"ok":true,"resend_after_s":60}"#.into()),
            "login" if picked(&body(asked), "code") != format!(r#"["{CODE}"]"#) => (400, r#"{"ok":false,"error":"bad_code"}"#.into()),
            "login" => (200, format!(r#"{{"device_id":"{DEVICE}","token":"{given}","user":{{"name":"Kris"}}}}"#)),
            "latest-mac.yml" => (checked.load(SeqCst), String::new()),
            _ => (200, r#"{"ok":true}"#.into()),
        };
        (status, String::new(), answer.into_bytes())
    });
    let folder = Folder::new();
    let file = folder.path("secrets/company-login.json");
    let start = |address: &str, file: &str, required: bool| {
        let setup = Setup { file: file.into(), required, laicai: Some(format!("{address}/api/device")), allowed: Some(vec![ADDRESS.into()]), app_version: "3.0".into() };
        Arc::new(CompanyLogin::new(setup))
    };
    let stored = |field: &str| picked(&object(&std::fs::read_to_string(&file).unwrap()), field);
    let text = |text: &str| Value::from(text);
    let login = start(&laicai.address, &file, true);
    assert!(!login.is_open());
    assert_eq!(login.status(false), object(r#"{"required":true,"loggedIn":false,"email":"","name":""}"#));

    for (email, message) in [("sales@example.com", "这个邮箱不能登录"), ("a@b.com", "这个邮箱不能登录"), ("a@b", "邮箱格式不对"), (" ", "请填写公司邮箱")] {
        refused(login.request_code(Some(&text(email))), 400, message);
    }
    assert_eq!(laicai.count(), 0, "an address off the list never reaches 来财");
    let sent = login.request_code(Some(&text(" Info@Example.com "))).unwrap();
    assert_eq!(sent, object(r#"{"ok":true,"email":"info@example.com","resendAfterS":60}"#));
    assert_eq!(laicai.last(|asked| (asked.line.clone(), body(asked))), ("POST /api/device/code".into(), object(r#"{"v":1,"email":"info@example.com","platform":"ots","device":{"platform":"ots"}}"#)));

    let verify = |login: &CompanyLogin, code: &str| login.verify(Some(&text(ADDRESS)), Some(&text(code)));
    refused(verify(&login, "12345"), 400, "验证码是 6 位数字");
    refused(verify(&login, "000000"), 400, "验证码不对或已过期，请再看一眼邮件，或重发一个");
    assert!(!login.is_open());
    assert_eq!(verify(&login, " 135 790 ").unwrap(), object(r#"{"ok":true,"loggedIn":true,"email":"info@example.com","name":"Kris"}"#));
    assert_eq!(laicai.last(|asked| picked(&body(asked), "platform device_id")), r#"["ots",null]"#);
    assert!(login.is_open());
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(stored("token deviceId"), format!(r#"["{token}","{DEVICE}"]"#));
    verify(&login, CODE).unwrap();
    assert_eq!(laicai.last(|asked| picked(&body(asked), "device_id")), format!(r#"["{DEVICE}"]"#), "the same Mac again");

    // The order sync asks through here. Without a login nothing is sent.
    let post = Options { method: "POST", ..Options::default() };
    login.authorized("ots/orders", &post).unwrap();
    let headers = |asked: &Asked| [&asked.line, asked.header("authorization"), asked.header("x-ots-version")].join(" | ");
    assert_eq!(laicai.last(headers), format!("POST /api/device/ots/orders | Bearer {token} | 3.0"));
    let before = laicai.count();
    let nobody = start(&laicai.address, &folder.path("nobody.json"), true).authorized("ots/orders", &post).unwrap();
    assert_eq!((nobody.status, nobody.data), (401, value(r#"{"error":"login_required"}"#)));
    assert_eq!(laicai.count(), before);

    // Nobody there: the login stays.
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let offline = start(&format!("http://{closed}"), &file, true);
    refused(offline.request_code(Some(&text(ADDRESS))), 502, "连不上来财，请检查网络后再试");
    let broken = StandIn::new(|_, _, _| (503, String::new(), b"<html>".to_vec()));
    refused(start(&broken.address, &file, true).request_code(Some(&text(ADDRESS))), 502, "来财暂时没有回应（503），请稍后再试");
    offline.status(true);
    std::thread::sleep(std::time::Duration::from_millis(200));
    assert!(offline.is_open());
    assert_eq!(stored("token"), format!(r#"["{token}"]"#));

    // Switched off in 来财: forgotten for the next start, while this run stays open so that edits still save.
    check.store(403, SeqCst);
    let revoked = start(&laicai.address, &file, true);
    assert_eq!(revoked.status(true).get("loggedIn"), Some(&Value::Bool(true)));
    until("the token to go", || stored("token") == r#"[""]"#);
    assert_eq!(laicai.last(headers), format!("HEAD /api/device/update/latest-mac.yml | Bearer {token} | "));
    assert!(revoked.is_open());
    assert_eq!(stored("email deviceId"), format!(r#"["{ADDRESS}","{DEVICE}"]"#));
    assert!(!start(&laicai.address, &file, true).is_open());

    verify(&revoked, CODE).unwrap();
    assert_eq!(revoked.log_out().unwrap(), object(r#"{"ok":true,"loggedIn":false}"#));
    assert_eq!(laicai.last(headers), format!("POST /api/device/logout | Bearer {token} | "));
    assert!(!revoked.is_open());
    assert!(start(&laicai.address, &folder.path("none.json"), false).is_open(), "a server that asks for no login");
}
