//! Requests to the outside: carriers, exchange rates, the AI provider, 来财, TinyPNG (outbound-http.js).
//!
//! HTTP/1.1 written by hand, one connection per request, and to the letter what Node sends: same headers, a body in one chunk
//! unless its length is given. No redirects. Time runs out in two ways, when nothing moves for a while and when the whole
//! takes too long; an answer that is cut off is an error, not a short answer. Mozilla's root certificates, no proxies.
use crate::error::Error;
use crate::js::json;
use crate::js::number::string_to_number;
use crate::js::{JsStr, Obj, Value};
use crate::{node, obj};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName};
use rustls::{CertificateError, ClientConfig, ClientConnection, RootCertStore, Stream};
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::{Duration, Instant};
use url::{Host, Url};

const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const MAX_DECODED_BYTES: usize = 64 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const DEFAULT_DEADLINE: Duration = Duration::from_secs(120);
/// How long one address of several may take before the next is tried.
const NEXT_ADDRESS_AFTER: Duration = Duration::from_millis(250);

/// Why there is no answer, or for `request_text` no good one.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Failure {
    pub message: JsStr,
    pub timeout: bool,
    /// The far side did answer, with this.
    pub status: Option<u16>,
    /// Seconds
    pub retry_after: Option<f64>,
}

impl Failure {
    pub fn new(message: impl Into<JsStr>) -> Failure {
        Failure { message: message.into(), ..Failure::default() }
    }

    /// The text for the page
    pub fn or_unknown(&self) -> JsStr {
        if self.message.is_empty() { "未知错误".into() } else { self.message.clone() }
    }

    fn timeout() -> Failure {
        Failure { timeout: true, ..Failure::new("request timeout") }
    }

    fn parse(what: &str) -> Failure {
        Failure::new(format!("Parse Error: {what}"))
    }
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Error {
        Error::new(failure.message)
    }
}

#[derive(Clone)]
pub struct Options<'a> {
    pub method: &'a str,
    pub headers: Vec<(&'a str, String)>,
    /// Sent in one chunk, or as it is when the headers name its length.
    pub body: Option<&'a [u8]>,
    /// Without a sign of life for this long
    pub timeout: Duration,
    /// For everything together
    pub deadline: Duration,
    pub max_bytes: usize,
}

impl Default for Options<'_> {
    fn default() -> Self {
        Options { method: "GET", headers: Vec::new(), body: None, timeout: Duration::from_secs(15), deadline: DEFAULT_DEADLINE, max_bytes: MAX_RESPONSE_BYTES }
    }
}

#[derive(Debug)]
pub struct Answer {
    pub status: u16,
    /// Names in small letters
    headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Answer {
    /// One that is there more than once counts the first time, as in Node for all that is asked here.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(known, _)| known == name).map(|(_, value)| value.as_str())
    }
}

// ---- the connection ----

/// The connection as TLS reads and writes it: as often as one step needs, and all of them together have the time of that step.
/// With a time for each, a far side that lets one byte through now and then would hold us for ever.
struct Timed {
    tcp: TcpStream,
    until: Instant,
}

impl Timed {
    fn left(&self) -> std::io::Result<Option<Duration>> {
        let left = self.until.saturating_duration_since(Instant::now());
        if left.is_zero() { Err(ErrorKind::TimedOut.into()) } else { Ok(Some(left)) }
    }
}

// macOS refuses to set a limit on a connection the other side has reset (EINVAL), though its answer may still be waiting to be
// read. Such a connection never blocks, so it needs none.
impl Read for Timed {
    fn read(&mut self, into: &mut [u8]) -> std::io::Result<usize> {
        let left = self.left()?;
        let _ = self.tcp.set_read_timeout(left);
        self.tcp.read(into)
    }
}

impl Write for Timed {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let left = self.left()?;
        let _ = self.tcp.set_write_timeout(left);
        self.tcp.write(bytes)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.tcp.flush()
    }
}

struct Wire {
    tcp: Timed,
    tls: Option<ClientConnection>,
    idle: Duration,
    until: Instant,
    buffer: Vec<u8>,
    at: usize,
}

/// How long the next step may take.
fn time_left(idle: Duration, until: Instant) -> Result<Duration, Failure> {
    let left = until.saturating_duration_since(Instant::now()).min(idle);
    if left.is_zero() { Err(Failure::timeout()) } else { Ok(left) }
}

fn tls_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let mut roots = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
            // Node's own variable for one more authority (a company's proxy, the stand-in of a test).
            if let Some(file) = std::env::var_os("NODE_EXTRA_CA_CERTS") {
                roots.add_parsable_certificates(CertificateDer::pem_file_iter(file).into_iter().flatten().flatten());
            }
            // The smaller of the two there are. What rustls misses in it, the key exchange against quantum computers, Node 22 has not either.
            #[allow(deprecated)]
            let ring = rustls::crypto::ring::default_provider();
            let builder = ClientConfig::builder_with_provider(ring.into());
            let mut config = builder.with_safe_default_protocol_versions().expect("ring speaks TLS 1.2 and 1.3").with_root_certificates(roots).with_no_client_auth();
            config.alpn_protocols = vec![b"http/1.1".to_vec()];
            Arc::new(config)
        })
        .clone()
}

/// OpenSSL's words for what is wrong with a certificate.
fn tls_message(error: &rustls::Error) -> String {
    let rustls::Error::InvalidCertificate(problem) = error else { return error.to_string() };
    match problem {
        CertificateError::Expired | CertificateError::ExpiredContext { .. } => "certificate has expired".into(),
        CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. } => "certificate is not yet valid".into(),
        CertificateError::UnknownIssuer => "unable to get local issuer certificate".into(),
        CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. } => "Hostname/IP does not match certificate's altnames".into(),
        other => other.to_string(),
    }
}

/// The addresses of a host, asked on a thread of its own because the system's own waiting time is not ours.
fn look_up(host: &str, port: u16, wait: Duration) -> Result<Vec<SocketAddr>, Failure> {
    let (sender, receiver) = mpsc::channel();
    let name = host.to_string();
    std::thread::spawn(move || {
        let _ = sender.send((name.as_str(), port).to_socket_addrs().map(Iterator::collect::<Vec<_>>));
    });
    let found = receiver.recv_timeout(wait).map_err(|_| Failure::timeout())?;
    let failed = |code: &str| Failure::new(format!("getaddrinfo {code} {host}"));
    match found {
        Ok(addresses) if !addresses.is_empty() => Ok(in_turns(addresses)),
        Err(error) if error.to_string().contains("Temporary failure") => Err(failed("EAI_AGAIN")),
        _ => Err(failed("ENOTFOUND")),
    }
}

/// The two kinds of address one after the other, beginning with the kind that came first.
fn in_turns(addresses: Vec<SocketAddr>) -> Vec<SocketAddr> {
    let first_kind = addresses[0].is_ipv4();
    let (first, second): (Vec<_>, Vec<_>) = addresses.into_iter().partition(|address| address.is_ipv4() == first_kind);
    let mut mixed = Vec::with_capacity(first.len() + second.len());
    for at in 0..first.len().max(second.len()) {
        mixed.extend(first.get(at));
        mixed.extend(second.get(at));
    }
    mixed
}

fn connect(url: &Url, idle: Duration, until: Instant) -> Result<TcpStream, Failure> {
    let port = url.port_or_known_default().unwrap_or(443);
    let addresses = match url.host() {
        Some(Host::Ipv4(ip)) => vec![SocketAddr::new(IpAddr::V4(ip), port)],
        Some(Host::Ipv6(ip)) => vec![SocketAddr::new(IpAddr::V6(ip), port)],
        Some(Host::Domain(name)) => look_up(name, port, time_left(idle, until)?)?,
        None => return Err(Failure::new("Invalid URL")),
    };
    // The waiting time counts from the start and not for each address.
    let until = until.min(Instant::now() + idle);
    let mut why = String::new();
    for (at, address) in addresses.iter().enumerate() {
        let left = time_left(idle, until)?;
        let last = at + 1 == addresses.len();
        match TcpStream::connect_timeout(address, if last { left } else { left.min(NEXT_ADDRESS_AFTER) }) {
            Ok(tcp) => return Ok(tcp),
            Err(error) if last && error.kind() == ErrorKind::TimedOut && error.raw_os_error().is_none() => return Err(Failure::timeout()),
            Err(error) => why = format!("connect {} {}:{}", node::error_code(&error), address.ip(), address.port()),
        }
    }
    // Node says nothing when several addresses failed.
    Err(Failure::new(if addresses.len() > 1 { String::new() } else { why }))
}

impl Wire {
    fn open(url: &Url, options: &Options) -> Result<Wire, Failure> {
        let until = Instant::now() + options.deadline;
        let tcp = connect(url, options.timeout, until)?;
        let _ = tcp.set_nodelay(true);
        let tls = if url.scheme() == "https" {
            let host = url.host_str().unwrap_or_default().trim_matches(['[', ']']).to_string();
            let name = ServerName::try_from(host).map_err(|_| Failure::new("Invalid URL"))?;
            Some(ClientConnection::new(tls_config(), name).map_err(|error| Failure::new(tls_message(&error)))?)
        } else {
            None
        };
        let mut wire = Wire { tcp: Timed { tcp, until }, tls, idle: options.timeout, until, buffer: Vec::new(), at: 0 };
        // The handshake is one step. Node starts its clock a second time in the middle of it.
        wire.tcp.until = Instant::now() + time_left(options.timeout * 2, until)?;
        while wire.tls.as_ref().is_some_and(|tls| tls.is_handshaking()) {
            let Wire { tcp, tls: Some(tls), .. } = &mut wire else { break };
            tls.complete_io(tcp).map_err(|error| match error.kind() {
                ErrorKind::UnexpectedEof => Failure::new("Client network socket disconnected before secure TLS connection was established"),
                _ => failed(&error, "read"),
            })?;
        }
        Ok(wire)
    }

    /// Until something has been sent or has come in, there is the time for standing still, and never more than the whole has left.
    fn start_step(&mut self) -> Result<(), Failure> {
        self.tcp.until = Instant::now() + time_left(self.idle, self.until)?;
        Ok(())
    }

    fn send(&mut self, mut bytes: &[u8]) -> Result<(), Failure> {
        while !bytes.is_empty() {
            self.start_step()?;
            // In pieces, so that a slow line that does move is not taken for a dead one.
            let piece = &bytes[..bytes.len().min(64 * 1024)];
            let sent = match &mut self.tls {
                Some(tls) => Stream::new(tls, &mut self.tcp).write(piece),
                None => self.tcp.write(piece),
            };
            match sent {
                Ok(count) => bytes = &bytes[count..],
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(error) => return Err(failed(&error, "write")),
            }
        }
        self.start_step()?;
        match &mut self.tls {
            Some(tls) => Stream::new(tls, &mut self.tcp).flush().map_err(|error| failed(&error, "write")),
            None => Ok(()),
        }
    }

    /// Reads more. `false`: the far side is done.
    fn fill(&mut self) -> Result<bool, Failure> {
        if self.at == self.buffer.len() {
            self.buffer.clear();
            self.at = 0;
        }
        let mut piece = [0; 16 * 1024];
        loop {
            self.start_step()?;
            let read = match &mut self.tls {
                Some(tls) => Stream::new(tls, &mut self.tcp).read(&mut piece),
                None => self.tcp.read(&mut piece),
            };
            return match read {
                Ok(count) => {
                    self.buffer.extend_from_slice(&piece[..count]);
                    Ok(count > 0)
                }
                // TLS that ends without saying so
                Err(error) if error.kind() == ErrorKind::UnexpectedEof => Ok(false),
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) => Err(failed(&error, "read")),
            };
        }
    }

    /// A line without its end. `None` when the far side is done before it.
    fn line(&mut self, budget: &mut usize) -> Result<Option<Vec<u8>>, Failure> {
        let mut seen = 0;
        loop {
            let rest = &self.buffer[self.at..];
            if let Some(end) = rest[seen..].iter().position(|b| *b == b'\n').map(|at| seen + at) {
                if end >= *budget {
                    return Err(Failure::parse("Header overflow"));
                }
                *budget -= end + 1;
                let line = rest[..end].strip_suffix(b"\r").ok_or_else(|| Failure::parse("Missing expected CR"))?.to_vec();
                self.at += end + 1;
                return Ok(Some(line));
            }
            seen = rest.len();
            if seen >= *budget {
                return Err(Failure::parse("Header overflow"));
            }
            if !self.fill()? {
                return Ok(None);
            }
        }
    }
}

fn failed(error: &std::io::Error, call: &str) -> Failure {
    if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) {
        return Failure::timeout();
    }
    if let Some(tls) = error.get_ref().and_then(|inner| inner.downcast_ref::<rustls::Error>()) {
        return Failure::new(tls_message(tls));
    }
    Failure::new(format!("{call} {}", node::error_code(error)))
}

// ---- the request ----

fn head(url: &Url, options: &Options) -> Result<Vec<u8>, Failure> {
    let mut head = format!("{} {}{} HTTP/1.1\r\n", options.method, url.path(), url.query().map(|query| format!("?{query}")).unwrap_or_default()).into_bytes();
    for (name, value) in &options.headers {
        // A key with a line break in it must not become a header of its own.
        if value.chars().any(|c| c != '\t' && (c < ' ' || c == '\u{7f}' || c > '\u{ff}')) {
            return Err(Failure::new(format!("Invalid character in header content [\"{name}\"]")));
        }
        head.extend_from_slice(format!("{name}: ").as_bytes());
        head.extend(value.chars().map(|c| c as u32 as u8));
        head.extend_from_slice(b"\r\n");
    }
    let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
    head.extend_from_slice(format!("Host: {}{port}\r\nConnection: keep-alive\r\n", url.host_str().unwrap_or_default()).as_bytes());
    if options.body.is_some() && !options.names_length() {
        head.extend_from_slice(b"Transfer-Encoding: chunked\r\n");
    }
    head.extend_from_slice(b"\r\n");
    Ok(head)
}

impl Options<'_> {
    fn names_length(&self) -> bool {
        self.headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("content-length"))
    }
}

/// Connects, agrees on a cipher and hangs up: no request, so no key and no data (examples/handshake.rs).
pub fn handshake(url: &Url, options: &Options) -> Result<String, Failure> {
    let wire = Wire::open(url, options)?;
    let agreed = wire.tls.as_ref().and_then(|tls| Some(format!("{:?} {:?}", tls.protocol_version()?, tls.negotiated_cipher_suite()?.suite())));
    Ok(agreed.unwrap_or_else(|| "no TLS".into()))
}

/// One request and its answer, whatever its status. Plain http only where the caller allows it.
pub fn exchange(url: &Url, options: &Options) -> Result<Answer, Failure> {
    let head = head(url, options)?;
    let mut wire = Wire::open(url, options)?;
    let sent = wire.send(&head).and_then(|_| match options.body {
        None => Ok(()),
        Some(body) if options.names_length() => wire.send(body),
        Some(body) => {
            let mut chunked = format!("{:x}\r\n", body.len()).into_bytes();
            chunked.extend_from_slice(body);
            chunked.extend_from_slice(b"\r\n0\r\n\r\n");
            wire.send(&chunked)
        }
    });
    let answer = answer(&mut wire, options);
    // The far side may refuse a body before it has read it all: then its answer counts and not that it hung up.
    match (sent, answer) {
        (Err(why), Err(_)) => Err(why),
        (_, answer) => answer,
    }
}

fn answer(wire: &mut Wire, options: &Options) -> Result<Answer, Failure> {
    let hung_up = || Failure::new("socket hang up");
    loop {
        let mut budget = MAX_HEADER_BYTES;
        let mut first = wire.line(&mut budget)?.ok_or_else(hung_up)?;
        if first.is_empty() {
            first = wire.line(&mut budget)?.ok_or_else(hung_up)?;
        }
        let status = status_of(&first)?;
        let mut headers: Vec<(String, String)> = Vec::new();
        loop {
            let line = wire.line(&mut budget)?.ok_or_else(hung_up)?;
            if line.is_empty() {
                break;
            }
            headers.push(header_of(&line)?);
        }
        // Not the answer yet
        if (100..200).contains(&status) {
            if status == 101 {
                return Err(hung_up());
            }
            continue;
        }
        let mut answer = Answer { status, headers, body: Vec::new() };
        if options.method != "HEAD" && status != 204 && status != 304 {
            answer.body = body(wire, &answer, options.max_bytes)?;
        }
        return Ok(answer);
    }
}

fn status_of(line: &[u8]) -> Result<u16, Failure> {
    let version = |rest: &[u8]| rest.len() > 4 && rest[0].is_ascii_digit() && rest[1] == b'.' && rest[2].is_ascii_digit() && rest[3] == b' ';
    let rest = line.strip_prefix(b"HTTP/").filter(|rest| version(rest)).ok_or_else(|| Failure::parse("Expected HTTP/, RTSP/ or ICE/"))?;
    let digits = &rest[4..];
    let length = digits.iter().take_while(|b| b.is_ascii_digit()).count();
    let status = std::str::from_utf8(&digits[..length]).ok().filter(|_| length == 3).and_then(|text| text.parse().ok()).filter(|status| *status >= 100);
    status.filter(|_| matches!(digits.get(3), None | Some(b' '))).ok_or_else(|| Failure::parse("Invalid status code"))
}

fn header_of(line: &[u8]) -> Result<(String, String), Failure> {
    let token = |b: &u8| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(b);
    let at = line.iter().position(|b| *b == b':').filter(|at| *at > 0 && line[..*at].iter().all(token));
    let at = at.ok_or_else(|| Failure::parse("Invalid header token"))?;
    let value = line[at + 1..].trim_ascii();
    if value.iter().any(|b| (*b < 0x20 && *b != b'\t') || *b == 0x7f) {
        return Err(Failure::parse("Invalid header value char"));
    }
    let text = |bytes: &[u8]| bytes.iter().map(|b| *b as char).collect::<String>();
    Ok((text(&line[..at]).to_ascii_lowercase(), text(value)))
}

fn body(wire: &mut Wire, answer: &Answer, max_bytes: usize) -> Result<Vec<u8>, Failure> {
    let cut_off = || Failure::new("aborted");
    let all = |name: &str| answer.headers.iter().filter(|(known, _)| known == name).map(|(_, value)| value.as_str()).collect::<Vec<_>>();
    let (encodings, lengths) = (all("transfer-encoding"), all("content-length"));
    let mut whole = Vec::new();
    // `count` bytes, or all there is.
    let mut take = |wire: &mut Wire, count: Option<usize>| -> Result<(), Failure> {
        let mut left = count.unwrap_or(usize::MAX);
        while left > 0 {
            if wire.at == wire.buffer.len() && !wire.fill()? {
                return if count.is_some() { Err(cut_off()) } else { Ok(()) };
            }
            let size = left.min(wire.buffer.len() - wire.at);
            if whole.len() + size > max_bytes {
                return Err(Failure::new("response too large"));
            }
            whole.extend_from_slice(&wire.buffer[wire.at..wire.at + size]);
            wire.at += size;
            left -= size;
        }
        Ok(())
    };
    if !encodings.is_empty() && !lengths.is_empty() {
        return Err(Failure::parse("Transfer-Encoding can't be present with Content-Length"));
    }
    if let [length, more @ ..] = lengths.as_slice() {
        if !more.is_empty() {
            return Err(Failure::parse("Duplicate Content-Length"));
        }
        let digits = !length.is_empty() && length.bytes().all(|b| b.is_ascii_digit());
        let length = length.parse().ok().filter(|_| digits).ok_or_else(|| Failure::parse("Invalid character in Content-Length"))?;
        take(wire, Some(length))?;
    } else if encodings.last().and_then(|names| names.rsplit(',').next()).is_some_and(|name| name.trim().eq_ignore_ascii_case("chunked")) {
        loop {
            let line = wire.line(&mut { MAX_HEADER_BYTES })?.ok_or_else(cut_off)?;
            let digits = line.iter().take_while(|b| b.is_ascii_hexdigit()).count();
            let size = std::str::from_utf8(&line[..digits]).ok().and_then(|text| usize::from_str_radix(text, 16).ok());
            let size = size.filter(|_| matches!(line.get(digits), None | Some(b';' | b' '))).ok_or_else(|| Failure::parse("Invalid character in chunk size"))?;
            if size == 0 {
                // What may follow the last chunk is not used.
                let mut budget = MAX_HEADER_BYTES;
                while !wire.line(&mut budget)?.ok_or_else(cut_off)?.is_empty() {}
                break;
            }
            take(wire, Some(size))?;
            if !wire.line(&mut 2)?.ok_or_else(cut_off)?.is_empty() {
                return Err(Failure::parse("Expected LF after chunk data"));
            }
        }
    } else {
        take(wire, None)?;
    }
    Ok(whole)
}

// ---- what the callers use ----

/// Bytes that are not what they claim to be stay as they came.
fn decode(bytes: Vec<u8>, encoding: &str) -> Vec<u8> {
    let read_all = |reader: &mut dyn Read| -> Option<Vec<u8>> {
        let mut decoded = Vec::new();
        reader.take(MAX_DECODED_BYTES as u64 + 1).read_to_end(&mut decoded).ok()?;
        (decoded.len() <= MAX_DECODED_BYTES).then_some(decoded)
    };
    let decoded = if encoding.contains("gzip") {
        gunzip(&bytes, read_all)
    } else if encoding.contains("br") {
        read_all(&mut brotli_decompressor::Decompressor::new(bytes.as_slice(), 4096))
    } else if encoding.contains("deflate") {
        read_all(&mut flate2::bufread::ZlibDecoder::new(bytes.as_slice()))
    } else {
        None
    };
    decoded.unwrap_or(bytes)
}

/// Several files one after the other are one; anything else behind the first is left out.
fn gunzip(bytes: &[u8], read_all: impl Fn(&mut dyn Read) -> Option<Vec<u8>>) -> Option<Vec<u8>> {
    let (mut rest, mut whole) = (bytes, Vec::new());
    loop {
        let mut reader = flate2::bufread::GzDecoder::new(rest);
        whole.append(&mut read_all(&mut reader)?);
        rest = reader.into_inner();
        if whole.len() > MAX_DECODED_BYTES {
            return None;
        }
        if !rest.starts_with(&[0x1f, 0x8b]) {
            return Some(whole);
        }
    }
}

/// https, and http only for this Mac itself, where the stand-ins of the tests are.
fn allowed_url(target: &str) -> Result<Url, Failure> {
    let url = Url::parse(target).map_err(|_| Failure::new("Invalid URL"))?;
    let wanted = if target.starts_with("http://127.0.0.1") { "http" } else { "https" };
    if url.scheme() != wanted {
        return Err(Failure::new(format!("Protocol \"{}:\" not supported. Expected \"{wanted}:\"", url.scheme())));
    }
    Ok(url)
}

fn ask(target: &str, options: &Options) -> Result<Answer, Failure> {
    let url = allowed_url(target)?;
    let mut options = options.clone();
    options.headers.insert(0, ("Accept-Encoding", "identity".into()));
    let mut answer = exchange(&url, &options)?;
    let encoding = answer.header("content-encoding").unwrap_or_default().to_string();
    answer.body = decode(answer.body, &encoding);
    Ok(answer)
}

/// The body of a good answer (2xx), as bytes: some pages are not UTF-8. Any other status is a failure.
pub fn request_text(target: &str, options: &Options) -> Result<Vec<u8>, Failure> {
    let answer = ask(target, &Options { timeout: Duration::from_secs(12), ..options.clone() })?;
    if (200..300).contains(&answer.status) {
        return Ok(answer.body);
    }
    let retry_after = answer.header("retry-after").map(string_to_number).filter(|seconds| seconds.is_finite() && *seconds > 0.0);
    let text = JsStr::from_utf8_lossy(&answer.body).head(300);
    let mut message = JsStr::from(format!("HTTP {}: ", answer.status));
    message.push(&text);
    Err(Failure { status: Some(answer.status), retry_after, ..Failure::new(message) })
}

#[derive(Clone, Debug)]
pub struct JsonAnswer {
    pub status: u16,
    pub data: Value,
}

/// The answer with any status; what is not JSON comes as `{ raw: text }`.
pub fn request_json(target: &str, options: &Options) -> Result<JsonAnswer, Failure> {
    let answer = ask(target, options)?;
    let text = JsStr::from_utf8_lossy(&answer.body);
    let data = if text.is_empty() { Value::Obj(Obj::new()) } else { json::parse(&text).unwrap_or_else(|_| obj! { "raw" => text }.into()) };
    Ok(JsonAnswer { status: answer.status, data })
}
