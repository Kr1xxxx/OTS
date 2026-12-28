//! The parts of Node's `path` and `fs` the server uses, with Node's error texts: some of them reach the page.
use crate::error::{Error, Result};
use std::ffi::CString;
use std::fs;
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::process::Command;

// ---- path ----

/// `path.normalize`: `.` and `..` are taken out by text alone, a trailing slash stays.
pub fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            _ => parts.push(part),
        }
    }
    let mut out = format!("{}{}", if absolute { "/" } else { "" }, parts.join("/"));
    if out.is_empty() {
        out.push('.');
    }
    if path.ends_with('/') && !out.ends_with('/') {
        out.push('/');
    }
    out
}

/// `path.join`
pub fn join(first: &str, second: &str) -> String {
    match (first.is_empty(), second.is_empty()) {
        (true, _) => normalize(second),
        (_, true) => normalize(first),
        _ => normalize(&format!("{first}/{second}")),
    }
}

/// `path.resolve(base, path)`
pub fn resolve(base: &str, path: &str) -> String {
    let whole = if path.starts_with('/') {
        path.to_string()
    } else if base.starts_with('/') {
        format!("{base}/{path}")
    } else {
        let here = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default();
        format!("{here}/{base}/{path}")
    };
    let out = normalize(&whole);
    if out.len() > 1 { out.trim_end_matches('/').to_string() } else { out }
}

/// `path.dirname`. Of several slashes in a row only the last goes.
pub fn dirname(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) => "/",
        Some(at) if path.starts_with('/') && at == 1 => "//",
        Some(at) => &trimmed[..at],
        None if path.starts_with('/') => "/",
        None => ".",
    }
}

/// `path.basename`
pub fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rfind('/').map_or(trimmed, |at| &trimmed[at + 1..])
}

/// `path.extname`: `.b` of `a.b`, nothing for `.a`.
pub fn extname(path: &str) -> &str {
    let name = basename(path);
    match name.rfind('.') {
        Some(at) if !name[..at].bytes().all(|b| b == b'.') || (at > 0 && name != "..") => &name[at..],
        _ => "",
    }
}

// ---- fs ----

/// libuv's name and text of an error number.
fn describe(errno: i32) -> (String, &'static str) {
    let (code, text) = match errno {
        libc::EACCES => ("EACCES", "permission denied"),
        libc::EBUSY => ("EBUSY", "resource busy or locked"),
        libc::EEXIST => ("EEXIST", "file already exists"),
        libc::EFBIG => ("EFBIG", "file too large"),
        libc::EINVAL => ("EINVAL", "invalid argument"),
        libc::EIO => ("EIO", "i/o error"),
        libc::EISDIR => ("EISDIR", "illegal operation on a directory"),
        libc::ELOOP => ("ELOOP", "too many symbolic links encountered"),
        libc::EMFILE => ("EMFILE", "too many open files"),
        libc::ENAMETOOLONG => ("ENAMETOOLONG", "name too long"),
        libc::ENFILE => ("ENFILE", "file table overflow"),
        libc::ENOENT => ("ENOENT", "no such file or directory"),
        libc::ENOSPC => ("ENOSPC", "no space left on device"),
        libc::ENOTDIR => ("ENOTDIR", "not a directory"),
        libc::ENOTEMPTY => ("ENOTEMPTY", "directory not empty"),
        libc::EPERM => ("EPERM", "operation not permitted"),
        libc::EROFS => ("EROFS", "read-only file system"),
        libc::ETIMEDOUT => ("ETIMEDOUT", "connection timed out"),
        libc::EXDEV => ("EXDEV", "cross-device link not permitted"),
        libc::EADDRINUSE => ("EADDRINUSE", "address already in use"),
        libc::EADDRNOTAVAIL => ("EADDRNOTAVAIL", "address not available"),
        libc::ECONNABORTED => ("ECONNABORTED", "software caused connection abort"),
        libc::ECONNREFUSED => ("ECONNREFUSED", "connection refused"),
        libc::ECONNRESET => ("ECONNRESET", "connection reset by peer"),
        libc::EHOSTDOWN => ("EHOSTDOWN", "host is down"),
        libc::EHOSTUNREACH => ("EHOSTUNREACH", "host is unreachable"),
        libc::ENETDOWN => ("ENETDOWN", "network is down"),
        libc::ENETUNREACH => ("ENETUNREACH", "network is unreachable"),
        libc::ENOTCONN => ("ENOTCONN", "socket is not connected"),
        libc::EPIPE => ("EPIPE", "broken pipe"),
        _ => return (format!("Unknown system error -{errno}"), "Unknown system error"),
    };
    (code.into(), text)
}

/// The error Node throws for a failed call: `ENOENT: no such file or directory, open '/x'`.
pub fn system_error(error: &io::Error, call: &str, path: &str) -> Error {
    let Some(errno) = error.raw_os_error() else { return Error::new(error.to_string()) };
    let (code, text) = describe(errno);
    let place = if path.is_empty() { String::new() } else { format!(" '{path}'") };
    Error { message: format!("{code}: {text}, {call}{place}").into(), code, ..Error::default() }
}

/// Only the name of the error: `ECONNREFUSED`.
pub fn error_code(error: &io::Error) -> String {
    error.raw_os_error().map_or_else(|| "UNKNOWN".into(), |errno| describe(errno).0)
}

trait Named<T> {
    fn named(self, call: &str, path: &str) -> Result<T>;
}

impl<T> Named<T> for io::Result<T> {
    fn named(self, call: &str, path: &str) -> Result<T> {
        self.map_err(|error| system_error(&error, call, path))
    }
}

/// `fs.existsSync`
pub fn exists(path: &str) -> bool {
    fs::metadata(path).is_ok()
}

pub fn is_file(path: &str) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.is_file())
}

/// `fs.readFileSync`
pub fn read(path: &str) -> Result<Vec<u8>> {
    let mut file = fs::File::open(path).named("open", path)?;
    let mut bytes = Vec::new();
    io::Read::read_to_end(&mut file, &mut bytes).named("read", "")?;
    Ok(bytes)
}

/// `fs.mkdirSync(path, { recursive:true })`
pub fn mkdir_all(path: &str) -> Result<()> {
    fs::DirBuilder::new().recursive(true).mode(0o777).create(path).named("mkdir", path)
}

/// `fs.chmodSync`
pub fn chmod(path: &str, mode: u32) -> Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).named("chmod", path)
}

/// `fs.renameSync`
pub fn rename(from: &str, to: &str) -> Result<()> {
    fs::rename(from, to).map_err(|error| {
        let mut error = system_error(&error, "rename", from);
        error.message.push_str(&format!(" -> '{to}'"));
        error
    })
}

/// `fs.rmSync(path, { force:true })`
pub fn remove(path: &str) -> Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error).named("rm", path),
        _ => Ok(()),
    }
}

/// `fs.readdirSync`: names in the order of the system's own listing are not promised by Node either; every caller sorts
/// or only looks for one.
pub fn read_dir(path: &str) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(path).named("scandir", path)? {
        names.push(entry.named("scandir", path)?.file_name().to_string_lossy().into_owned());
    }
    names.sort();
    Ok(names)
}

fn check_access(path: &str, mode: i32) -> Result<()> {
    let name = CString::new(path).map_err(|_| Error::new("path contains a null byte"))?;
    // Safe: the name ends in a zero byte and lives until the call returns.
    if unsafe { libc::access(name.as_ptr(), mode) } == 0 {
        return Ok(());
    }
    Err(io::Error::last_os_error()).named("access", path)
}

/// `fs.accessSync(path, W_OK)`
pub fn check_writable(path: &str) -> Result<()> {
    check_access(path, libc::W_OK)
}

pub fn is_executable(path: &str) -> bool {
    check_access(path, libc::X_OK).is_ok()
}

/// `fs.statSync(path).mtime` in whole milliseconds, rounded as Node does it.
pub fn mtime_ms(path: &str) -> Option<i64> {
    let meta = fs::metadata(path).ok()?;
    Some((meta.mtime() as f64 * 1000.0 + meta.mtime_nsec() as f64 / 1e6).round() as i64)
}

/// The home folder as `os.homedir()` finds it.
pub fn home_dir() -> String {
    std::env::home_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `os.hostname()`
pub fn hostname() -> String {
    let mut name = [0u8; 256];
    // Safe: the length is the one of the buffer, and its last byte stays 0.
    let known = unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len() - 1) } == 0;
    if known { String::from_utf8_lossy(name.split(|b| *b == 0).next().unwrap_or_default()).into_owned() } else { String::new() }
}

/// A program to start. It gets none of the signals this one has set aside for its own end (see main.rs): what is asked to
/// stop has to hear it.
pub fn command(program: &str) -> Command {
    let mut command = Command::new(program);
    // Safe: between fork and exec only these two calls are made, and both are allowed there.
    unsafe {
        command.pre_exec(|| {
            let mut none = std::mem::zeroed();
            libc::sigemptyset(&mut none);
            libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut());
            Ok(())
        });
    }
    command
}

/// Waits for a program to end, no longer than until then.
pub fn wait_until(child: &mut std::process::Child, until: std::time::Instant) -> Option<std::process::ExitStatus> {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if std::time::Instant::now() < until => std::thread::sleep(std::time::Duration::from_millis(5)),
            _ => return None,
        }
    }
}

/// Random bytes as `crypto.randomBytes`.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).expect("the system has random bytes");
    bytes
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `crypto.randomUUID()`
pub fn random_uuid() -> String {
    let mut bytes: [u8; 16] = random_bytes();
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let text = hex(&bytes);
    format!("{}-{}-{}-{}-{}", &text[..8], &text[8..12], &text[12..16], &text[16..20], &text[20..])
}

/// `buffer.toString('base64url')`
pub fn base64url(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}
