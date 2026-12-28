//! The program as the Mac app runs it: the guard on every request, one server per folder, and how it ends.
//! scripts/server-diff.js compares the same with the Node server, answer by answer; here is what must hold without it.
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

mod common;
use common::Folder;

const TOKEN: &str = "a-made-up-token-for-this-test";

fn free_port() -> u16 {
    TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port()
}

fn command(program: &str, folder: &Folder, port: u16) -> Command {
    let mut command = Command::new(program);
    command
        .env("TRADE_APP_PORT", port.to_string())
        .env("TRADE_APP_DATA_DIR", folder.path("data"))
        .env("TRADE_API_TOKEN", TOKEN)
        .env("TRADE_APP_NO_OPEN", "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    // As many open files as a Mac app's programs start with.
    // Safe: between fork and exec only these two calls are made, on a value of the closure's own.
    unsafe {
        command.pre_exec(|| {
            let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
            libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit);
            limit.rlim_cur = 256;
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
            Ok(())
        });
    }
    command
}

struct Server {
    child: Child,
    port: u16,
}

impl Server {
    fn start(folder: &Folder) -> Server {
        let port = free_port();
        let child = command(env!("CARGO_BIN_EXE_ots-server"), folder, port).arg("server.js").spawn().unwrap();
        let server = Server { child, port };
        wait_until("the server answers", || is_up(port));
        server
    }

    fn signal(&self, signal: i32) {
        kill(self.child.id() as i32, signal);
    }

    /// The exit code, or 128 and the signal that ended it.
    fn end(&mut self) -> i32 {
        end(&mut self.child)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn kill(pid: i32, signal: i32) -> bool {
    // Safe: a signal to a process this test started; signal 0 only asks whether it is there.
    unsafe { libc::kill(pid, signal) == 0 }
}

fn end(child: &mut Child) -> i32 {
    let until = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status.code().unwrap_or_else(|| 128 + status.signal().unwrap());
        }
        assert!(Instant::now() < until, "the program does not end");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn wait_until(what: &str, mut test: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(20);
    while !test() {
        assert!(Instant::now() < until, "never: {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn is_up(port: u16) -> bool {
    TcpStream::connect(("127.0.0.1", port)).is_ok()
}

/// The whole answer to one request, written as it goes over the wire with `|` for the end of a line.
fn ask(port: u16, request: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let host = format!("127.0.0.1:{port}");
    stream.write_all(request.replace("HOST", &host).replace('|', "\r\n").as_bytes()).unwrap();
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    answer
}

#[test]
fn every_request_passes_the_guard() {
    let folder = Folder::new();
    let server = Server::start(&folder);
    let own = format!("Host: HOST|Connection: close|Authorization: Bearer {TOKEN}|");
    let json = format!("{own}Content-Type: application/json|");
    let deep = format!("{}1{}", "{\"a\":".repeat(65), "}".repeat(65));
    let page = ask(server.port, &format!("GET /trade-order-system.html?token={TOKEN} HTTP/1.1|Host: HOST|Connection: close||"));
    let cookie = page.lines().find_map(|line| line.strip_prefix("Set-Cookie: ")?.split(';').next()).expect("the page sets its cookie");
    let cases = [
        (format!("GET /api/revision HTTP/1.1|{own}|"), 200),
        ("GET /api/revision HTTP/1.1|Host: HOST|Connection: close||".into(), 401),
        ("GET /api/revision HTTP/1.1|Host: HOST|Connection: close|Authorization: Bearer x||".into(), 401),
        // The page's cookie opens the page and its pictures, not the data.
        (format!("GET /api/revision HTTP/1.1|Host: HOST|Connection: close|Cookie: {cookie}||"), 401),
        (format!("GET /attachments/o1/a.png HTTP/1.1|Host: HOST|Connection: close|Cookie: {cookie}||"), 404),
        ("GET /attachments/o1/a.png HTTP/1.1|Host: HOST|Connection: close||".into(), 401),
        (format!("GET /attachments/..%2f..%2fserver.lock HTTP/1.1|{own}|"), 404),
        // Another name for this Mac (DNS rebinding), another site, another port.
        (format!("GET /api/revision HTTP/1.1|{}|", own.replace("HOST", "evil.example.com")), 421),
        (format!("GET /api/revision HTTP/1.1|{own}Origin: https://evil.example.com||"), 403),
        (format!("GET /api/revision HTTP/1.1|{own}Origin: http://127.0.0.1:1||"), 403),
        (format!("GET /api/revision HTTP/1.1|{own}Origin: http://HOST||"), 200),
        (format!("GET /api/revision HTTP/1.1|{own}Sec-Fetch-Site: cross-site||"), 403),
        // Bodies: their kind, their size, their depth.
        (format!("POST /api/ui-prefs HTTP/1.1|{json}Content-Length: 10||{{\"set\":{{}}}}"), 200),
        (format!("POST /api/ui-prefs HTTP/1.1|{own}Content-Type: text/plain|Content-Length: 10||{{\"set\":{{}}}}"), 415),
        (format!("POST /api/ui-prefs HTTP/1.1|{json}Content-Length: 1048577||"), 413),
        (format!("POST /api/ui-prefs HTTP/1.1|{json}Content-Length: {}||{deep}", deep.len()), 400),
        (format!("POST /api/ui-prefs HTTP/1.1|{json}Content-Length: 1||{{"), 400),
        // Two lengths, or a length and pieces: where the next request starts would be a matter of opinion.
        (format!("POST /api/ui-prefs HTTP/1.1|{json}Content-Length: 2|Content-Length: 3||{{}}"), 400),
        (format!("POST /api/ui-prefs HTTP/1.1|{json}Content-Length: 2|Transfer-Encoding: chunked||{{}}"), 400),
    ];
    for (request, status) in cases {
        let answer = ask(server.port, &request);
        assert!(answer.starts_with(&format!("HTTP/1.1 {status} ")), "{}\n{}", &request[..request.len().min(300)], &answer[..answer.len().min(300)]);
    }
}

#[test]
fn many_open_connections_do_not_use_up_the_files() {
    let folder = Folder::new();
    let server = Server::start(&folder);
    let idle: Vec<_> = (0..150).map(|_| TcpStream::connect(("127.0.0.1", server.port)).unwrap()).collect();
    let answer = ask(server.port, "GET /api/health HTTP/1.1|Host: HOST|Connection: close||");
    assert!(answer.starts_with("HTTP/1.1 "), "no answer with {} connections open", idle.len());
}

#[test]
fn one_server_per_folder_and_per_port() {
    let (folder, other) = (Folder::new(), Folder::new());
    let mut first = Server::start(&folder);
    let run = |folder: &Folder, port| end(&mut command(env!("CARGO_BIN_EXE_ots-server"), folder, port).arg("server.js").spawn().unwrap());
    assert_eq!(run(&folder, free_port()), 75, "the folder is in use");
    assert_eq!(run(&other, first.port), 98, "the port is in use");
    assert!(!std::fs::exists(other.path("data/server.lock")).unwrap(), "the one that could not start leaves no lock");
    assert!(is_up(first.port));

    // Killed: the lock stays and is taken over.
    first.signal(libc::SIGKILL);
    assert_eq!(first.end(), 128 + libc::SIGKILL);
    assert!(std::fs::exists(folder.path("data/server.lock")).unwrap());
    let mut next = Server::start(&folder);
    next.signal(libc::SIGTERM);
    assert_eq!(next.end(), 0);
    assert!(!std::fs::exists(folder.path("data/server.lock")).unwrap());
}

#[test]
fn a_request_in_the_middle_does_not_hold_up_the_end() {
    let folder = Folder::new();
    let mut server = Server::start(&folder);
    let mut half = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
    write!(half, "POST /api/save HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{{", server.port).unwrap();
    std::thread::sleep(Duration::from_millis(100));
    let asked = Instant::now();
    server.signal(libc::SIGINT);
    assert_eq!(server.end(), 0);
    assert!(asked.elapsed() < Duration::from_secs(3), "it took {:?}", asked.elapsed());
    // Everything is in the one file: nothing is left beside it.
    let left: Vec<_> = std::fs::read_dir(folder.path("data")).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).filter(|name| name.ends_with("-wal") || name.ends_with("-shm")).collect();
    assert!(left.is_empty(), "{left:?}");
}

/// A shell that starts the server in the background and stays until it is killed, as an app that is force-quit. As with the app,
/// nobody reads any more what the server writes after that.
fn start_under_an_app(folder: &Folder, port: u16, with_parent: bool) -> (Child, i32) {
    let mut app = command("/bin/sh", folder, port)
        .env("TRADE_APP_EXIT_WITH_PARENT", if with_parent { "1" } else { "0" })
        .args(["-c", "\"$0\" server.js >/dev/null & echo $!; exec sleep 60", env!("CARGO_BIN_EXE_ots-server")])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut pid = String::new();
    let mut out = app.stdout.take().unwrap();
    while !pid.ends_with('\n') {
        let mut byte = [0];
        assert_eq!(out.read(&mut byte).unwrap(), 1);
        pid.push(byte[0] as char);
    }
    wait_until("the server under the app answers", || is_up(port));
    app.kill().unwrap();
    app.wait().unwrap();
    drop(app.stderr.take());
    (app, pid.trim().parse().unwrap())
}

#[test]
fn the_server_goes_with_its_app() {
    let folder = Folder::new();
    let (_, pid) = start_under_an_app(&folder, free_port(), true);
    wait_until("the server ends after its app", || !kill(pid, 0));
    assert!(!std::fs::exists(folder.path("data/server.lock")).unwrap());
}

#[test]
fn a_server_left_behind_is_stopped_by_the_next() {
    let folder = Folder::new();
    let (_, pid) = start_under_an_app(&folder, free_port(), false);
    std::thread::sleep(Duration::from_millis(300));
    assert!(kill(pid, 0), "without being told to it stays");
    let _next = Server::start(&folder);
    wait_until("the one left behind is gone", || !kill(pid, 0));
}

#[test]
fn programs_it_starts_can_be_stopped() {
    // As in main.rs: this thread, and what it starts, does not get SIGTERM.
    unsafe {
        let mut term = std::mem::zeroed();
        libc::sigemptyset(&mut term);
        libc::sigaddset(&mut term, libc::SIGTERM);
        libc::pthread_sigmask(libc::SIG_BLOCK, &term, std::ptr::null_mut());
    }
    let mut child = ots_server::node::command("/bin/sh").args(["-c", "kill -TERM $$; exit 0"]).spawn().unwrap();
    assert_eq!(end(&mut child), 128 + libc::SIGTERM);
}
