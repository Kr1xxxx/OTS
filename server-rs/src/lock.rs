//! One server per data folder (instance-lock.js): two of them writing the same database in turn, a second copy of the app
//! started from the DMG for example, would make every save a conflict.
//!
//! - The lock file names its owner's process. Gone, or another program by now: the lock is stale and taken over.
//! - The owner's own parent is gone (the app was killed and left its server behind): that server is stopped first.
//! - The owner belongs to a running app: this one ends with code 75, and the Mac app says that another window is open.
use crate::error::Result;
use crate::js::{Maybe, date, json, number};
use crate::{node, obj};
use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const LOCKED: i32 = 75;

/// The lock this process holds, to be removed at its end.
static HELD: Mutex<Option<String>> = Mutex::new(None);

fn sleep(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

fn alive(pid: i32) -> bool {
    // Safe: signal 0 only asks whether the process is there.
    unsafe { libc::kill(pid, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
}

/// The parent and the command line of a process, from `ps`, which gets three seconds.
fn process_info(pid: i32) -> Option<(i32, String)> {
    let mut ps = node::command("ps")
        .args(["-o", "ppid=,command=", "-p", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let until = Instant::now() + Duration::from_secs(3);
    let mut text = Vec::new();
    let mut out = ps.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let _ = out.read_to_end(&mut text);
        text
    });
    let status = loop {
        match ps.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < until => sleep(5),
            _ => {
                let _ = ps.kill();
                let _ = ps.wait();
                return None;
            }
        }
    };
    let text = String::from_utf8_lossy(&reader.join().ok()?).trim().to_string();
    let (parent, command) = text.split_once(char::is_whitespace)?;
    status.success().then_some((parent.parse().ok()?, command.trim_start().to_string()))
}

pub fn acquire(support_dir: &str, port: u16) -> Result<()> {
    node::mkdir_all(support_dir)?;
    let file = node::join(support_dir, "server.lock");
    for attempt in 0..4 {
        match OpenOptions::new().write(true).create_new(true).mode(0o600).open(&file) {
            Ok(mut lock) => {
                let owner = obj! { "pid" => std::process::id(), "ppid" => std::os::unix::process::parent_id(), "port" => port, "startedAt" => date::now_iso() };
                lock.write_all(json::stringify_obj(&owner).as_bytes()).map_err(|error| node::system_error(&error, "write", ""))?;
                *HELD.lock().unwrap() = Some(file);
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(node::system_error(&error, "open", &file)),
        }
        let owner = crate::file_store::read_json(&file).ok();
        let number_of = |key: &str| owner.as_ref().and_then(|owner| owner.get(key)).number();
        let pid = Some(number_of("pid")).filter(|pid| number::is_integer(*pid) && *pid > 0.0 && *pid < i32::MAX as f64).map_or(0, |pid| pid as i32);
        let running = if pid > 0 && pid != std::process::id() as i32 && alive(pid) { process_info(pid) } else { None };
        // `server.js` is in the command line of the Node server and, as an argument it ignores, of this one.
        let Some((parent, _)) = running.filter(|(_, command)| command.contains("server.js")) else {
            // A lock just created may not be written yet: look again before taking a starting server for a stale lock.
            if owner.as_ref().is_none_or(|owner| !owner.truthy()) && attempt == 0 {
                sleep(200);
                continue;
            }
            node::remove(&file)?;
            continue;
        };
        // Its parent is gone: the system gave it another one.
        let first_parent = number_of("ppid");
        if parent == 1 || (first_parent > 0.0 && parent as f64 != first_parent) {
            crate::log!("Stopping orphaned server {pid} that still holds {support_dir}");
            // Safe: a signal to a process just seen to be a server of this app.
            unsafe { libc::kill(pid, libc::SIGTERM) };
            for _ in 0..60 {
                if !alive(pid) {
                    break;
                }
                sleep(100);
            }
            if alive(pid) {
                unsafe { libc::kill(pid, libc::SIGKILL) };
                sleep(200);
            }
            node::remove(&file)?;
            continue;
        }
        break;
    }
    crate::log!("另一个外贸订单跟进系统正在使用这份数据（{support_dir}）。请先退出另一个窗口，再打开这个。");
    std::process::exit(LOCKED);
}

/// Removes the lock if it is still this process's. Every way out of the program goes through `exit`.
fn release() {
    let Some(file) = HELD.lock().ok().and_then(|mut held| held.take()) else { return };
    let owner = crate::file_store::read_json(&file).ok();
    if owner.and_then(|owner| owner.get("pid")?.as_num()) == Some(std::process::id() as f64) {
        let _ = node::remove(&file);
    }
}

pub fn exit(code: i32) -> ! {
    release();
    std::process::exit(code)
}
