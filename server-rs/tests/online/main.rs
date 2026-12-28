//! What goes out to others, with a stand-in for each of them. Nothing here leaves this machine.
#[path = "../common/mod.rs"]
mod common;
mod daily_brief;
mod login;
mod rates;
mod tinify;

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub struct Asked {
    /// `POST /path`
    pub line: String,
    pub head: String,
    pub body: Vec<u8>,
}

impl Asked {
    pub fn header(&self, name: &str) -> &str {
        let line = self.head.lines().find(|line| line.to_ascii_lowercase().starts_with(&format!("{name}:")));
        line.map_or("", |line| line[name.len() + 1..].trim())
    }
}

/// A server on 127.0.0.1 that answers with what `answer` makes of each request: status, more headers, body.
pub struct StandIn {
    pub address: String,
    pub asked: Arc<Mutex<Vec<Asked>>>,
}

pub type Reply = (u16, String, Vec<u8>);

impl StandIn {
    pub fn new(answer: impl Fn(&Asked, usize, &str) -> Reply + Send + 'static) -> StandIn {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let asked: Arc<Mutex<Vec<Asked>>> = Arc::default();
        let (log, own) = (asked.clone(), address.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let request = read(&mut stream);
                let turn = log.lock().unwrap().len();
                let (status, headers, body) = answer(&request, turn, &own);
                let is_head = request.line.starts_with("HEAD");
                log.lock().unwrap().push(request);
                let _ = write!(stream, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n", body.len());
                let _ = stream.write_all(if is_head { &[] } else { &body });
            }
        });
        StandIn { address, asked }
    }

    pub fn count(&self) -> usize {
        self.asked.lock().unwrap().len()
    }

    pub fn last<T>(&self, look: impl Fn(&Asked) -> T) -> T {
        look(self.asked.lock().unwrap().last().expect("nothing was asked"))
    }
}

fn read(stream: &mut impl Read) -> Asked {
    let mut bytes = Vec::new();
    let mut piece = [0; 4096];
    loop {
        if let Some(at) = bytes.windows(4).position(|four| four == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&bytes[..at]).to_string();
            let length = head.lines().find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:")?.trim().parse::<usize>().ok());
            let rest = &bytes[at + 4..];
            let body = if head.contains("chunked") {
                rest.ends_with(b"0\r\n\r\n").then(|| {
                    // The client sends its body in one chunk.
                    let start = rest.windows(2).position(|two| two == b"\r\n").unwrap() + 2;
                    rest[start..rest.len() - 7].to_vec()
                })
            } else {
                (rest.len() >= length.unwrap_or(0)).then(|| rest.to_vec())
            };
            if let Some(body) = body {
                let line = head.lines().next().unwrap_or_default().trim_end_matches(" HTTP/1.1").to_string();
                return Asked { line, head, body };
            }
        }
        let count = stream.read(&mut piece).unwrap();
        assert!(count > 0, "the request ended early");
        bytes.extend_from_slice(&piece[..count]);
    }
}

/// Waits for work that goes on in a thread of its own.
#[track_caller]
pub fn until(what: &str, mut done: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(10);
    while !done() {
        assert!(Instant::now() < end, "{what}: waited in vain");
        std::thread::sleep(Duration::from_millis(5));
    }
}
