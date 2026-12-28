//! HTTP/1.1 on loopback, written by hand: one thread per connection, answers exactly as Node's server gave them to the page,
//! the Mac app and the tests. What a request has to look like, the limits and the time limits are Node's (llhttp 9.5).
use crate::error::{Error, http_error};
use crate::js::date;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const METHODS: &str = " ACL BIND CHECKOUT CONNECT COPY DELETE GET HEAD LINK LOCK M-SEARCH MERGE MKACTIVITY MKCALENDAR MKCOL MOVE NOTIFY OPTIONS PATCH POST PROPFIND PROPPATCH PURGE PUT QUERY REBIND REPORT SEARCH SOURCE SUBSCRIBE TRACE UNBIND UNLINK UNLOCK UNSUBSCRIBE ";
/// The address, the names and the values together stay below this.
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_HEADERS: usize = 1000;
const HEADERS_TIMEOUT: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);
/// Node says 5 seconds and waits one more, so that a request sent at the last moment still arrives.
const KEEP_ALIVE_TIMEOUT: Duration = Duration::from_secs(6);
/// Of these a repeated header is ignored; `cookie` is joined with `; `, the others with `, `.
const ONCE: [&str; 17] = [
    "age", "authorization", "content-length", "content-type", "etag", "expires", "from", "host", "if-modified-since", "if-unmodified-since",
    "last-modified", "location", "max-forwards", "proxy-authorization", "referer", "retry-after", "user-agent",
];

pub struct Request {
    pub method: String,
    /// As it stood in the first line.
    pub target: String,
    headers: HashMap<String, String>,
    http11: bool,
    keep_alive: bool,
}

impl Request {
    /// The value of a header by its lower-case name, `""` when there is none. Bytes above 127 are read as Latin-1.
    pub fn header(&self, name: &str) -> &str {
        self.headers.get(name).map_or("", String::as_str)
    }
}

pub struct Response {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

/// Why a request was dropped before it could be answered in the usual way.
#[derive(Debug, PartialEq, Eq)]
enum Broken {
    /// Answered with this status line and nothing else, then closed.
    Status(&'static str),
    /// The other side is gone.
    Gone,
}

const BAD_REQUEST: Broken = Broken::Status("400 Bad Request");
const TIMED_OUT: Broken = Broken::Status("408 Request Timeout");

enum Framing {
    Length(u64),
    /// Bytes left in the current chunk; `None` before the first one.
    Chunked(Option<u64>),
    Done,
}

struct Connection {
    stream: TcpStream,
    /// Bytes read from the socket and not used yet, from `at` on.
    buffer: Vec<u8>,
    at: usize,
    deadline: Instant,
}

impl Connection {
    /// Reads more from the socket. False at its end.
    fn fill(&mut self) -> Result<bool, Broken> {
        if self.at > 0 {
            self.buffer.drain(..self.at);
            self.at = 0;
        }
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || self.stream.set_read_timeout(Some(left)).is_err() {
            return Err(TIMED_OUT);
        }
        let mut chunk = [0; 64 * 1024];
        loop {
            match self.stream.read(&mut chunk) {
                Ok(0) => return Ok(false),
                Ok(size) => {
                    self.buffer.extend_from_slice(&chunk[..size]);
                    return Ok(true);
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => return Err(TIMED_OUT),
                Err(_) => return Err(Broken::Gone),
            }
        }
    }

    fn fill_or_bad(&mut self) -> Result<(), Broken> {
        if self.fill()? { Ok(()) } else { Err(BAD_REQUEST) }
    }

    fn byte(&mut self) -> Result<u8, Broken> {
        while self.at == self.buffer.len() {
            self.fill_or_bad()?;
        }
        self.at += 1;
        Ok(self.buffer[self.at - 1])
    }

    /// A line up to its CR LF, at most `limit` bytes of it.
    fn line(&mut self, limit: usize) -> Result<Vec<u8>, Broken> {
        let mut line = Vec::new();
        loop {
            match self.byte()? {
                b'\r' => return if self.byte()? == b'\n' { Ok(line) } else { Err(BAD_REQUEST) },
                b'\n' => return Err(BAD_REQUEST),
                byte => line.push(byte),
            }
            if line.len() > limit {
                return Err(Broken::Status("431 Request Header Fields Too Large"));
            }
        }
    }

    /// The first line and the headers. `None` when the connection ended before anything came.
    fn head(&mut self) -> Result<Option<(Request, Framing)>, Broken> {
        loop {
            while self.at == self.buffer.len() {
                match self.fill() {
                    Ok(true) => {}
                    // The end, or nothing came in time: closed without a word.
                    Ok(false) | Err(TIMED_OUT) => return Ok(None),
                    Err(broken) => return Err(broken),
                }
            }
            if !matches!(self.buffer[self.at], b'\r' | b'\n') {
                break;
            }
            self.at += 1;
        }
        self.deadline = Instant::now() + HEADERS_TIMEOUT;
        let first = self.line(MAX_HEADER_BYTES + 64)?;
        let (method, rest) = split_at_byte(&first, b' ').ok_or(BAD_REQUEST)?;
        let method = String::from_utf8_lossy(method).into_owned();
        if !METHODS.contains(&format!(" {method} ")) || method.contains(' ') {
            return Err(BAD_REQUEST);
        }
        let rest = &rest[rest.iter().take_while(|b| **b == b' ').count()..];
        let (target, version) = split_at_byte(rest, b' ').unwrap_or((rest, b"HTTP/0.9"));
        let version = match version {
            b"HTTP/1.1" => 11,
            b"HTTP/0.9" | b"HTTP/1.0" | b"HTTP/2.0" => 10,
            _ => return Err(BAD_REQUEST),
        };
        if target.is_empty() || !target.iter().all(|b| (0x21..0x7f).contains(b)) || !(target[0] == b'/' || target[0] == b'*' || has_scheme(target) || method == "CONNECT") {
            return Err(BAD_REQUEST);
        }
        let mut request = Request { method, target: latin1(target), headers: HashMap::new(), http11: version == 11, keep_alive: version == 11 };
        let mut size = target.len();
        let mut count = 0;
        let (mut length, mut encodings) = (None, None);
        loop {
            let line = self.line(MAX_HEADER_BYTES + 64)?;
            if line.is_empty() {
                break;
            }
            let (name, value) = split_at_byte(&line, b':').ok_or(BAD_REQUEST)?;
            if name.is_empty() || !name.iter().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(b)) {
                return Err(BAD_REQUEST);
            }
            if !value.iter().all(|b| *b == b'\t' || (*b >= 0x20 && *b != 0x7f)) {
                return Err(BAD_REQUEST);
            }
            let value = latin1(value.trim_ascii());
            let name = latin1(name).to_ascii_lowercase();
            size += name.len() + value.chars().count();
            count += 1;
            if size >= MAX_HEADER_BYTES || count > MAX_HEADERS {
                return Err(Broken::Status("431 Request Header Fields Too Large"));
            }
            match name.as_str() {
                "content-length" => {
                    let digits = !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
                    if length.is_some() || !digits {
                        return Err(BAD_REQUEST);
                    }
                    length = Some(value.parse::<u64>().map_err(|_| BAD_REQUEST)?);
                }
                "transfer-encoding" => {
                    if encodings.is_some() {
                        return Err(BAD_REQUEST);
                    }
                    encodings = Some(value.to_ascii_lowercase());
                }
                "connection" => {
                    let words: Vec<String> = value.split(',').map(|word| word.trim().to_ascii_lowercase()).collect();
                    if words.iter().any(|word| word == "close") {
                        request.keep_alive = false;
                    }
                }
                _ => {}
            }
            match request.headers.get_mut(&name) {
                None => {
                    request.headers.insert(name, value);
                }
                Some(_) if ONCE.contains(&name.as_str()) => {}
                Some(before) => {
                    before.push_str(if name == "cookie" { "; " } else { ", " });
                    before.push_str(&value);
                }
            }
        }
        let framing = match (encodings, length) {
            (Some(_), Some(_)) => return Err(BAD_REQUEST),
            // Where the body ends can only be read when `chunked` is named last, and only there.
            (Some(names), None) => match names.split(',').position(|name| name.trim() == "chunked") {
                Some(at) if at == names.matches(',').count() => Framing::Chunked(None),
                _ => return Err(BAD_REQUEST),
            },
            (None, Some(length)) if length > 0 => Framing::Length(length),
            _ => Framing::Done,
        };
        Ok(Some((request, framing)))
    }

    fn write(&mut self, bytes: &[u8]) -> Result<(), Broken> {
        self.stream.write_all(bytes).map_err(|_| Broken::Gone)
    }
}

fn split_at_byte(bytes: &[u8], byte: u8) -> Option<(&[u8], &[u8])> {
    let at = bytes.iter().position(|b| *b == byte)?;
    Some((&bytes[..at], &bytes[at + 1..]))
}

fn has_scheme(target: &[u8]) -> bool {
    let letters = target.iter().take_while(|b| b.is_ascii_alphabetic()).count();
    letters > 0 && target[letters..].starts_with(b"://")
}

fn latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|b| *b as char).collect()
}

/// The body of the request being answered. A route that does not read it leaves it to be skipped afterwards.
pub struct Body<'a> {
    connection: &'a mut Connection,
    framing: Framing,
    declared: u64,
    broken: Option<Broken>,
}

impl Body<'_> {
    /// The next piece, `None` at the end.
    fn piece(&mut self) -> Result<Option<Vec<u8>>, Broken> {
        loop {
            let left = match self.framing {
                Framing::Done => return Ok(None),
                Framing::Length(left) => left,
                Framing::Chunked(Some(left)) if left > 0 => left,
                Framing::Chunked(state) => {
                    if state.is_some() && (self.connection.byte()?, self.connection.byte()?) != (b'\r', b'\n') {
                        return Err(BAD_REQUEST);
                    }
                    let size = self.chunk_size()?;
                    self.framing = Framing::Chunked(Some(size));
                    if size == 0 {
                        // Trailers are read and not used.
                        while !self.connection.line(MAX_HEADER_BYTES)?.is_empty() {}
                        self.framing = Framing::Done;
                    }
                    continue;
                }
            };
            let connection = &mut *self.connection;
            if connection.at == connection.buffer.len() {
                connection.fill_or_bad()?;
                continue;
            }
            let size = ((connection.buffer.len() - connection.at) as u64).min(left) as usize;
            let bytes = connection.buffer[connection.at..connection.at + size].to_vec();
            connection.at += size;
            let left = left - size as u64;
            self.framing = match self.framing {
                Framing::Chunked(_) => Framing::Chunked(Some(left)),
                _ if left == 0 => Framing::Done,
                _ => Framing::Length(left),
            };
            return Ok(Some(bytes));
        }
    }

    fn chunk_size(&mut self) -> Result<u64, Broken> {
        let line = self.connection.line(MAX_HEADER_BYTES)?;
        let digits = line.iter().take_while(|b| b.is_ascii_hexdigit()).count();
        if digits == 0 || !matches!(line.get(digits), None | Some(b';')) {
            return Err(BAD_REQUEST);
        }
        let text = std::str::from_utf8(&line[..digits]).map_err(|_| BAD_REQUEST)?;
        u64::from_str_radix(text, 16).map_err(|_| BAD_REQUEST)
    }

    /// The whole body, or 413 as soon as it is known to be longer than `limit`.
    pub fn read(&mut self, limit: usize) -> Result<Vec<u8>, Error> {
        let too_large = || http_error(413, "request body too large");
        if self.declared > limit as u64 {
            return Err(too_large());
        }
        let mut whole = Vec::new();
        loop {
            match self.piece() {
                Ok(None) => return Ok(whole),
                Ok(Some(bytes)) => {
                    if whole.len() + bytes.len() > limit {
                        return Err(too_large());
                    }
                    whole.extend_from_slice(&bytes);
                }
                Err(broken) => {
                    // Nobody reads the answer the route makes of this: the connection is closed with Node's own.
                    self.broken = Some(broken);
                    return Err(Error::new("aborted"));
                }
            }
        }
    }

    fn skip(&mut self) -> Result<(), Broken> {
        while self.piece()?.is_some() {}
        Ok(())
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        303 => "See Other",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        417 => "Expectation Failed",
        421 => "Misdirected Request",
        422 => "Unprocessable Entity",
        428 => "Precondition Required",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Unknown",
    }
}

/// `Mon, 28 Dec 2026 09:19:42 GMT`
fn http_date() -> String {
    let at = date::utc_fields(date::now_ms());
    let day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at.weekday as usize];
    let month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][at.month as usize - 1];
    format!("{day}, {:02} {month} {} {:02}:{:02}:{:02} GMT", at.day, at.year, at.hour, at.minute, at.second)
}

fn encode(response: &Response, head_only: bool, keep_alive: bool) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 {} {}\r\n", response.status, reason(response.status));
    for (name, value) in &response.headers {
        out.push_str(&format!("{name}: {value}\r\n"));
    }
    out.push_str(&format!("Date: {}\r\n", http_date()));
    out.push_str(if keep_alive { "Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n" } else { "Connection: close\r\n" });
    if head_only {
        out.push_str("\r\n");
        return out.into_bytes();
    }
    out.push_str(&format!("Content-Length: {}\r\n\r\n", response.body.len()));
    let mut bytes = out.into_bytes();
    bytes.extend_from_slice(&response.body);
    bytes
}

pub type Handler = dyn Fn(&Request, &mut Body) -> Response + Send + Sync;

/// The open connections, and which of them are between two requests.
#[derive(Default)]
struct Open {
    connections: Mutex<HashMap<u64, (TcpStream, bool)>>,
    changed: Condvar,
}

impl Open {
    fn lock(&self) -> MutexGuard<'_, HashMap<u64, (TcpStream, bool)>> {
        self.connections.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn set_idle(&self, id: u64, idle: bool) {
        if let Some(entry) = self.lock().get_mut(&id) {
            entry.1 = idle;
        }
    }
}

pub struct Server {
    port: u16,
    closing: AtomicBool,
    next_id: AtomicU64,
    open: Open,
}

impl Server {
    pub fn new(port: u16) -> Arc<Server> {
        Arc::new(Server { port, closing: AtomicBool::new(false), next_id: AtomicU64::new(0), open: Open::default() })
    }

    /// Takes connections until `close`. `listener` listens on this server's port.
    pub fn serve(self: &Arc<Self>, listener: TcpListener, handler: Arc<Handler>) {
        for stream in listener.incoming() {
            if self.closing.load(Ordering::SeqCst) {
                return;
            }
            let Ok(stream) = stream else {
                // Out of file descriptors, most likely: wait for some to be given back instead of spinning.
                std::thread::sleep(Duration::from_millis(50));
                continue;
            };
            let Ok(copy) = stream.try_clone() else { continue };
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            self.open.lock().insert(id, (copy, true));
            let (server, handler) = (self.clone(), handler.clone());
            let started = std::thread::Builder::new().name("request".into()).spawn(move || {
                let _ = stream.set_nodelay(true);
                let now = Instant::now();
                let mut connection = Connection { stream, buffer: Vec::new(), at: 0, deadline: now + HEADERS_TIMEOUT };
                if let Err(Broken::Status(line)) = server.talk(&mut connection, id, &*handler) {
                    let _ = connection.write(format!("HTTP/1.1 {line}\r\nConnection: close\r\n\r\n").as_bytes());
                }
                let _ = connection.stream.shutdown(Shutdown::Both);
                server.open.lock().remove(&id);
                server.open.changed.notify_all();
            });
            if started.is_err() {
                self.open.lock().remove(&id);
            }
        }
    }

    /// Answers the requests of one connection, one after the other.
    fn talk(&self, connection: &mut Connection, id: u64, handler: &Handler) -> Result<(), Broken> {
        let mut answered = false;
        loop {
            // A broken request that came in the same packet as the one before gets no answer of its own.
            let pipelined = connection.at < connection.buffer.len();
            let (request, framing) = match connection.head() {
                Ok(Some(read)) => read,
                Ok(None) => return Ok(()),
                Err(BAD_REQUEST) if pipelined && answered => return Ok(()),
                Err(broken) => return Err(broken),
            };
            self.open.set_idle(id, false);
            connection.deadline = Instant::now() + REQUEST_TIMEOUT;
            if request.method == "CONNECT" {
                return Ok(());
            }
            if request.http11 && request.header("host").is_empty() && !request.headers.contains_key("host") {
                let answer = format!("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nDate: {}\r\nContent-Length: 0\r\n\r\n", http_date());
                return connection.write(answer.as_bytes());
            }
            let expect = request.header("expect").to_ascii_lowercase();
            let refused = request.http11 && !expect.is_empty() && expect != "100-continue";
            if request.http11 && expect == "100-continue" {
                connection.write(b"HTTP/1.1 100 Continue\r\n\r\n")?;
            }
            let declared = if let Framing::Length(length) = framing { length } else { 0 };
            let mut body = Body { connection, framing, declared, broken: None };
            let response = if refused {
                Response { status: 417, headers: Vec::new(), body: Vec::new() }
            } else {
                // One request that fails in an unforeseen way must not take the server with it: the page would be left with
                // a window that can never save.
                catch_unwind(AssertUnwindSafe(|| handler(&request, &mut body))).unwrap_or_else(|_| {
                    let text = "{\"ok\":false,\"message\":\"internal server error\"}";
                    Response { status: 500, headers: vec![("Content-Type", "application/json; charset=utf-8".into())], body: text.into() }
                })
            };
            if let Some(broken) = body.broken.take() {
                return Err(broken);
            }
            let keep_alive = request.keep_alive && !self.closing.load(Ordering::SeqCst);
            let bytes = encode(&response, request.method == "HEAD", keep_alive);
            body.connection.write(&bytes)?;
            if !keep_alive {
                return Ok(());
            }
            body.skip()?;
            answered = true;
            self.open.set_idle(id, true);
            if self.closing.load(Ordering::SeqCst) {
                return Ok(());
            }
            connection.deadline = Instant::now() + KEEP_ALIVE_TIMEOUT;
        }
    }

    /// Takes no new connections, closes those without a request, gives the others a second to finish.
    pub fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        // The thread in `serve` waits for a connection: this one wakes it, and it gives up the port.
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        let mut open = self.open.lock();
        for (stream, idle) in open.values() {
            if *idle {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
        let until = Instant::now() + Duration::from_secs(1);
        while !open.is_empty() {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            open = self.open.changed.wait_timeout(open, left).unwrap_or_else(PoisonError::into_inner).0;
        }
    }
}
