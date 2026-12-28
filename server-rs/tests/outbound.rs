//! What a request to the outside sends, and what it says when the far side misbehaves. The expected texts are what
//! mac-app/outbound-http.js gave for the same answers under Node 22.23 (2026-12-28).
use ots_server::js::json;
use ots_server::outbound::{Failure, Options, request_json, request_text};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::time::{Duration, Instant};

/// Answers one request with these bytes and hangs up. Gives the address, and what was asked.
fn stand_in(answer: Vec<u8>) -> (String, std::thread::JoinHandle<String>) {
    serve(move |mut stream| {
        let asked = read_request(&mut stream);
        let _ = stream.write_all(&answer);
        let _ = stream.shutdown(Shutdown::Write);
        // Wait for the other side to have read it: closing with something unread would take the answer back.
        let _ = stream.read(&mut [0; 16]);
        asked
    })
}

fn serve<T: Send + 'static>(work: impl FnOnce(TcpStream) -> T + Send + 'static) -> (String, std::thread::JoinHandle<T>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    (address, std::thread::spawn(move || work(listener.accept().unwrap().0)))
}

fn read_request(stream: &mut TcpStream) -> String {
    let mut asked = Vec::new();
    let mut piece = [0; 4096];
    loop {
        let whole = String::from_utf8_lossy(&asked).into_owned();
        let head = whole.find("\r\n\r\n");
        if head.is_some_and(|at| !whole.contains("chunked") || (whole[at..].ends_with("0\r\n\r\n"))) {
            return whole;
        }
        let count = stream.read(&mut piece).unwrap();
        assert!(count > 0, "the request ended early: {whole}");
        asked.extend_from_slice(&piece[..count]);
    }
}

fn says(answer: &[u8]) -> Result<(u16, String), String> {
    let (address, _) = stand_in(answer.to_vec());
    let options = Options { method: "POST", body: Some(b"x"), ..Options::default() };
    request_json(&address, &options).map(|answer| (answer.status, json::stringify(&answer.data))).map_err(|why| why.message.to_string())
}

#[test]
fn it_sends_what_node_sends() {
    let (address, asked) = stand_in(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}".to_vec());
    let headers = vec![("Accept", "x".to_string()), ("X-Key", "é".to_string())];
    request_json(&format!("{address}/a b?q=é"), &Options { method: "POST", headers, body: Some("é".as_bytes()), ..Options::default() }).unwrap();
    let host = &address["http://".len()..];
    let expected = format!("POST /a%20b?q=%C3%A9 HTTP/1.1\r\nAccept-Encoding: identity\r\nAccept: x\r\nX-Key: \u{fffd}\r\nHost: {host}\r\nConnection: keep-alive\r\nTransfer-Encoding: chunked\r\n\r\n2\r\né\r\n0\r\n\r\n");
    assert_eq!(asked.join().unwrap(), expected, "the key goes out as Latin-1");

    let (address, asked) = stand_in(b"HTTP/1.1 200 OK\r\n\r\nok".to_vec());
    assert_eq!(request_text(&address, &Options::default()).unwrap(), b"ok");
    assert_eq!(asked.join().unwrap(), format!("GET / HTTP/1.1\r\nAccept-Encoding: identity\r\nHost: {}\r\nConnection: keep-alive\r\n\r\n", &address["http://".len()..]));

    let (address, asked) = stand_in(b"HTTP/1.1 401 No\r\nContent-Length: 50\r\n\r\n".to_vec());
    let answer = request_json(&address, &Options { method: "HEAD", ..Options::default() }).unwrap();
    assert_eq!((answer.status, json::stringify(&answer.data)), (401, "{}".into()), "an answer to HEAD has no body");
    assert!(asked.join().unwrap().starts_with("HEAD / HTTP/1.1\r\n"));
}

#[test]
fn answers_are_read_as_node_reads_them() {
    let raw = |text: &str| format!("{{\"raw\":\"{text}\"}}");
    let good: [(&[u8], u16, String); 16] = [
        (b"HTTP/1.0 200 OK\r\n\r\nbody", 200, raw("body")),
        (b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", 200, raw("ok")),
        (b"HTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", 200, raw("ok")),
        (b"HTTP/1.1 200\r\nContent-Length: 2\r\n\r\nok", 200, raw("ok")),
        (b"\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", 200, raw("ok")),
        (b"HTTP/1.1 204 No\r\nContent-Length: 2\r\n\r\n", 204, "{}".into()),
        (b"HTTP/1.1 304 No\r\n\r\n", 304, "{}".into()),
        (b"HTTP/1.1 429 T\r\nRetry-After: 60\r\nContent-Length: 0\r\n\r\n", 429, "{}".into()),
        (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n", 200, raw("ok")),
        (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\nok", 200, raw("ok")),
        (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2;a=b\r\nok\r\n0\r\nX: y\r\n\r\n", 200, raw("ok")),
        (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"b\"\r\nA\r\n:1,\"1\":2 }\r\n0\r\n\r\n", 200, "{\"1\":2,\"b\":1}".into()),
        (b"HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 2\r\n\r\nok", 200, raw("ok")),
        (b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", 200, "{}".into()),
        (b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nnull", 200, "null".into()),
        (b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\n\r\n", 302, "{}".into()),
    ];
    for (answer, status, data) in good {
        assert_eq!(says(answer), Ok((status, data)), "{}", String::from_utf8_lossy(answer));
    }
    let long = [b"HTTP/1.1 200 OK\r\nA: ".as_slice(), &[b'x'; 20000], b"\r\n\r\n"].concat();
    let bad: [(&[u8], &str); 17] = [
        (b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc", "aborted"),
        (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nab", "aborted"),
        (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n", "aborted"),
        (b"", "socket hang up"),
        (b"HTTP/1.1 200 OK\r\nA: b\r\n", "socket hang up"),
        (b"hello\r\n\r\n", "Parse Error: Expected HTTP/, RTSP/ or ICE/"),
        (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n", "Parse Error: Invalid character in chunk size"),
        (b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n", "Parse Error: Transfer-Encoding can't be present with Content-Length"),
        (b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\nok", "Parse Error: Duplicate Content-Length"),
        (b"HTTP/1.1 200 OK\r\nContent-Length: x\r\n\r\nok", "Parse Error: Invalid character in Content-Length"),
        (b"HTTP/1.1 200 OK\r\nContent-Length: +2\r\n\r\nok", "Parse Error: Invalid character in Content-Length"),
        (b"HTTP/1.1 200 OK\nContent-Length: 2\n\nok", "Parse Error: Missing expected CR"),
        (b"HTTP/1.1 200 OK\r\nA b: c\r\nContent-Length: 2\r\n\r\nok", "Parse Error: Invalid header token"),
        (b"HTTP/1.1 200 OK\r\nA: b\x01c\r\nContent-Length: 2\r\n\r\nok", "Parse Error: Invalid header value char"),
        (b"HTTP/1.1 99 OK\r\nContent-Length: 2\r\n\r\nok", "Parse Error: Invalid status code"),
        (b"HTTP/1.1 1000 OK\r\nContent-Length: 2\r\n\r\nok", "Parse Error: Invalid status code"),
        (&long, "Parse Error: Header overflow"),
    ];
    for (answer, why) in bad {
        assert_eq!(says(answer), Err(why.into()), "{}", String::from_utf8_lossy(&answer[..answer.len().min(200)]));
    }
}

#[test]
fn a_status_that_is_not_good_is_a_failure_with_what_was_said() {
    let failure = |answer: String| request_text(&stand_in(answer.into_bytes()).0, &Options::default()).unwrap_err();
    let long = "é".repeat(400);
    let why = failure(format!("HTTP/1.1 503 Busy\r\nRetry-After: 90\r\n\r\n{long}"));
    assert_eq!(why, Failure { status: Some(503), retry_after: Some(90.0), ..Failure::new(format!("HTTP 503: {}", "é".repeat(300))) });
    for value in ["0", "-5", "Wed, 21 Oct 2026 07:28:00 GMT"] {
        assert_eq!(failure(format!("HTTP/1.1 429 No\r\nRetry-After: {value}\r\n\r\n")).retry_after, None, "{value}");
    }
}

#[test]
fn addresses_and_keys_that_cannot_be_sent() {
    let refused = |target: &str, headers: Vec<(&str, String)>| request_text(target, &Options { headers, ..Options::default() }).unwrap_err().message.to_string();
    assert_eq!(refused("http://127.0.0.1:1/", vec![]), "connect ECONNREFUSED 127.0.0.1:1");
    assert_eq!(refused("https://127.0.0.1:1/", vec![]), "connect ECONNREFUSED 127.0.0.1:1");
    assert_eq!(refused("http://example.com/", vec![]), "Protocol \"http:\" not supported. Expected \"https:\"");
    assert_eq!(refused("ftp://a/", vec![]), "Protocol \"ftp:\" not supported. Expected \"https:\"");
    assert_eq!(refused("nonsense", vec![]), "Invalid URL");
    for key in ["a\nb", "a\rb", "键", "\u{0}"] {
        assert_eq!(refused("https://127.0.0.1:1/", vec![("X-Key", key.into())]), "Invalid character in header content [\"X-Key\"]");
    }
}

#[test]
fn waiting_ends() {
    let quick = |target: &str, timeout: u64, deadline: u64| {
        let started = Instant::now();
        let options = Options { timeout: Duration::from_millis(timeout), deadline: Duration::from_millis(deadline), ..Options::default() };
        let why = request_json(target, &options).unwrap_err();
        assert!(why.timeout && why.message == *"request timeout", "{why:?}");
        started.elapsed()
    };
    let silent = || serve(|mut stream| { let _ = stream.read_to_end(&mut Vec::new()); }).0;
    assert!(quick(&silent(), 150, 5000) < Duration::from_secs(2), "nothing comes");
    assert!(quick(&silent(), 5000, 150) < Duration::from_secs(2), "the whole takes too long");
    // A far side that keeps on dripping is not idle, but the time for the whole runs out.
    let (address, _) = serve(|mut stream| {
        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n");
        while stream.write_all(b"x").is_ok() {
            std::thread::sleep(Duration::from_millis(20));
        }
    });
    let took = quick(&address, 200, 600);
    assert!(took >= Duration::from_millis(500) && took < Duration::from_secs(3), "{took:?}");
    assert!(quick(&silent().replace("http:", "https:"), 150, 5000) < Duration::from_secs(2), "nor does the handshake go on for ever");
    // One byte after the other of a single TLS record: no step is ever done, though something keeps coming.
    let dripping = || {
        let (address, _) = serve(|mut stream| {
            let _ = stream.write_all(b"\x16\x03\x03\x03\xe8\x02\x00\x03\xe4\x03\x03");
            while stream.write_all(b"x").is_ok() {
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        address.replace("http:", "https:")
    };
    assert!(quick(&dripping(), 200, 5000) < Duration::from_secs(1), "a handshake in drops");
    assert!(quick(&dripping(), 5000, 200) < Duration::from_secs(1), "the whole takes too long in drops");
}

#[test]
fn an_answer_may_come_in_pieces() {
    let (address, _) = serve(|mut stream| {
        read_request(&mut stream);
        for piece in ["HTTP/1.1 200 O", "K\r\nContent-Le", "ngth: 8\r\n", "\r\n{\"a\"", ":1}\n"] {
            let _ = stream.write_all(piece.as_bytes());
            std::thread::sleep(Duration::from_millis(30));
        }
    });
    let answer = request_json(&address, &Options::default()).unwrap();
    assert_eq!((answer.status, json::stringify(&answer.data).as_str()), (200, r#"{"a":1}"#));
}

#[test]
fn an_answer_before_the_whole_body_was_read_counts() {
    let (address, _) = serve(|mut stream| {
        let _ = stream.read(&mut [0; 100]);
        let _ = stream.write_all(b"HTTP/1.1 413 Large\r\nContent-Length: 2\r\n\r\nno");
        let _ = stream.shutdown(Shutdown::Write);
        std::thread::sleep(Duration::from_millis(300));
    });
    let body = vec![b'x'; 20 * 1024 * 1024];
    let answer = request_json(&address, &Options { method: "POST", body: Some(&body), timeout: Duration::from_secs(5), ..Options::default() });
    assert_eq!(answer.unwrap().status, 413);
}

#[test]
fn too_large_an_answer_is_none() {
    let options = |max_bytes| Options { max_bytes, ..Options::default() };
    let answer = || stand_in(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n123456".to_vec()).0;
    assert_eq!(request_text(&answer(), &options(6)).unwrap(), b"123456");
    assert_eq!(request_text(&answer(), &options(5)).unwrap_err().message, *"response too large");
}

#[test]
fn packed_answers_are_unpacked() {
    // node -e "console.log([...zlib.gzipSync('hello')])" and so on
    let gzip: &[u8] = &[31, 139, 8, 0, 0, 0, 0, 0, 0, 3, 203, 72, 205, 201, 201, 7, 0, 134, 166, 16, 54, 5, 0, 0, 0];
    let deflate: &[u8] = &[120, 156, 203, 72, 205, 201, 201, 7, 0, 6, 44, 2, 21];
    let brotli: &[u8] = &[11, 2, 128, 104, 101, 108, 108, 111, 3];
    let twice = [gzip, gzip].concat();
    let with_rest = [gzip, b"rest"].concat();
    let cases: [(&str, &[u8], &[u8]); 10] = [
        ("gzip", gzip, b"hello"),
        ("x-gzip", gzip, b"hello"),
        ("deflate", deflate, b"hello"),
        ("br", brotli, b"hello"),
        ("gzip", &twice, b"hellohello"),
        ("gzip", &with_rest, b"hello"),
        ("gzip", &gzip[..18], &gzip[..18]),
        ("GZIP", gzip, gzip),
        ("br", b"plain", b"plain"),
        ("identity", gzip, gzip),
    ];
    for (encoding, sent, expected) in cases {
        let head = format!("HTTP/1.1 200 OK\r\nContent-Encoding: {encoding}\r\nContent-Length: {}\r\n\r\n", sent.len());
        let (address, _) = stand_in([head.as_bytes(), sent].concat());
        assert_eq!(request_text(&address, &Options::default()).unwrap(), expected, "{encoding}");
    }
}
