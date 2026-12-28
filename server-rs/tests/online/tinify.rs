//! Compressing pictures with a stand-in for TinyPNG: what goes there, and that a picture is kept whenever anything is odd.
use crate::StandIn;
use crate::common::Folder;
use ots_server::tinify::{Image, Outcome, Tinify};

#[test]
fn a_picture_is_compressed_or_kept() {
    let folder = Folder::new();
    let key = folder.path("tinypng-api-key");
    std::fs::write(&key, " made-up-key\n").unwrap();
    let image = Image { mime: "image/png".into(), bytes: vec![7; 300] };
    let small = || Outcome::Compressed { mime: "image/webp".into(), bytes: b"small".to_vec(), count: 7.0 };
    let place = |path: &'static str| move |own: &str| (201, format!("Location: {own}{path}\r\nCompression-Count: 7\r\n"), String::new());
    type First = Box<dyn Fn(&str) -> (u16, String, String) + Send>;
    let cases: Vec<(&str, First, Outcome)> = vec![
        ("compressed", Box::new(place("/small")), small()),
        ("the address in the body", Box::new(|own| (201, "Compression-Count: 7\r\n".into(), format!(r#"{{"output":{{"url":"{own}/small"}}}}"#))), small()),
        ("an address elsewhere", Box::new(|_| (201, "Location: https://example.com/x\r\n".into(), String::new())), Outcome::Kept),
        ("no address", Box::new(|_| (201, String::new(), "{}".into())), Outcome::Kept),
        ("not a picture", Box::new(place("/page")), Outcome::Kept),
        ("an empty picture", Box::new(place("/empty")), Outcome::Kept),
        ("a picture that is gone", Box::new(place("/gone")), Outcome::Kept),
        ("the key refused", Box::new(|_| (401, String::new(), r#"{"error":"Unauthorized"}"#.into())), Outcome::Kept),
    ];
    for (name, first, expected) in cases {
        let service = StandIn::new(move |asked, _, own| match asked.line.as_str() {
            "POST /shrink" => {
                let (status, headers, body) = first(own);
                (status, headers, body.into_bytes())
            }
            "GET /small" => (200, "Content-Type: Image/WebP; charset=x\r\n".into(), b"small".to_vec()),
            "GET /page" => (200, "Content-Type: text/html\r\n".into(), b"small".to_vec()),
            "GET /empty" => (200, "Content-Type: image/webp\r\n".into(), Vec::new()),
            _ => (404, "Content-Type: image/webp\r\n".into(), b"small".to_vec()),
        });
        let outcome = Tinify::new(key.clone(), format!("{}/shrink", service.address)).optimize(&image);
        assert!(outcome == expected, "{name}");
        let asked = service.asked.lock().unwrap();
        assert_eq!((asked[0].header("authorization"), asked[0].header("content-type"), &asked[0].body), ("Basic YXBpOm1hZGUtdXAta2V5", "image/png", &image.bytes), "{name}");
        assert!(asked[1..].iter().all(|asked| asked.header("authorization").is_empty()), "the key goes to the first address only");
    }
    let service = StandIn::new(|_, _, _| (500, String::new(), Vec::new()));
    assert!(Tinify::new(folder.path("none"), format!("{}/shrink", service.address)).optimize(&image) == Outcome::Kept);
    assert_eq!(service.count(), 0, "without a key nothing is sent");
    let elsewhere = format!("{}/shrink", service.address.replace("127.0.0.1", "localhost"));
    assert!(Tinify::new(key, elsewhere).optimize(&image) == Outcome::Kept);
    assert_eq!(service.count(), 0, "without encryption the key goes to this Mac only");
}
