#![deny(clippy::print_stderr, clippy::print_stdout)]
use ots_server::app::App;
use ots_server::http::{Handler, Server};
use ots_server::{lock, log, node};
use std::net::TcpListener;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// How the program ends after a fault of its own, see `end_on_panic`.
const PANICKED: i32 = 70;

/// How often to look whether the app that started this server is still there.
const PARENT_CHECK: Duration = Duration::from_secs(2);

fn fail(error: &ots_server::error::Error) -> ! {
    log!("{}", error.message);
    lock::exit(1)
}

fn main() {
    // The first argument is the word server.js, which only the instance lock of other versions looks at.
    if std::env::args().nth(1).as_deref() == Some("whatsapp-host") {
        return ots_server::whatsapp_host::run();
    }
    allow_many_open_files();
    // Asked at once: an app that goes while the server starts must not leave it behind.
    let parent = std::os::unix::process::parent_id();
    // Every thread started from here on leaves these two signals to the one that waits for them.
    let signals = block_signals();
    let app = Arc::new(App::from_env());
    // TRADE_ALLOW_SHARED_DATA_DIR=1 is for a test: what happens when two servers write to one folder after all.
    if std::env::var("TRADE_ALLOW_SHARED_DATA_DIR").as_deref() != Ok("1") {
        let support_dir = app.storage().paths.support_dir.clone();
        lock::acquire(&support_dir, app.port).unwrap_or_else(|error| fail(&error));
    }
    app.move_old_keys().unwrap_or_else(|error| fail(&error));
    let opened = app.storage().initialize();
    opened.unwrap_or_else(|error| fail(&error));
    let cleaned = app.storage().clean_up_attachments();
    cleaned.unwrap_or_else(|error| fail(&error));

    // A port that is taken ends the program at once with a code of its own: the Mac app tries the next port.
    let listener = TcpListener::bind(("127.0.0.1", app.port)).unwrap_or_else(|error| {
        let taken = error.kind() == std::io::ErrorKind::AddrInUse;
        let code = node::system_error(&error, "listen", "").code;
        let text = if taken { "address already in use" } else { "cannot listen on" };
        log!("Server error: {code} listen {code}: {text} 127.0.0.1:{}", app.port);
        lock::exit(if taken { 98 } else { 1 })
    });
    let server = Server::new(app.port);
    std::thread::spawn({
        let (app, server) = (app.clone(), server.clone());
        move || {
            let handler: Arc<Handler> = Arc::new(move |request, body| app.handle(request, body));
            server.serve(listener, handler);
        }
    });
    app.start_background();
    app.open_page();

    if std::env::var("TRADE_EXIT_ON_PANIC").as_deref() == Ok("1") {
        end_on_panic(app.clone(), server.clone());
    }

    if std::env::var("TRADE_APP_EXIT_WITH_PARENT").as_deref() == Ok("1") {
        let (app, server) = (app.clone(), server.clone());
        std::thread::spawn(move || {
            while std::os::unix::process::parent_id() == parent {
                std::thread::sleep(PARENT_CHECK);
            }
            log!("Host app {parent} is gone; shutting down");
            shut_down(&app, &server, "parent-exit", 0);
        });
    }

    let signal = wait_for(&signals);
    std::thread::spawn({
        let (app, server) = (app.clone(), server.clone());
        move || shut_down(&app, &server, if signal == libc::SIGINT { "SIGINT" } else { "SIGTERM" }, 0)
    });
    // Asked a second time, it does not finish anything any more.
    let signal = wait_for(&signals);
    lock::exit(128 + signal)
}

/// Puts everything into the database file and ends. A request still being received must not hold that up until the app
/// loses patience and kills this process, so the database goes first and the connections after it.
fn shut_down(app: &App, server: &Server, why: &str, code: i32) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(5));
        lock::exit(1)
    });
    let stored = app.storage().shut_down();
    if let Err(error) = &stored {
        log!("Storage shutdown failed after {why}: {}", error.message);
    }
    server.close();
    lock::exit(if stored.is_err() { 1 } else { code })
}

/// The Mac app has the Node server to go on with. A panic is a fault that Node does not have, so the request it happened in
/// gets its 500 and then this program makes room: the page sends the save again, and Node answers it.
fn end_on_panic(app: Arc<App>, server: Arc<Server>) {
    let print = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        print(panic);
        let (app, server) = (app.clone(), server.clone());
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            shut_down(&app, &server, "panic", PANICKED);
        });
    }));
}

/// A program started by a Mac app may have 256 files open at once, connections included, unless it asks for more. Node asks for
/// all it can get as well.
fn allow_many_open_files() {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // Safe: the pointers are to a value that outlives both calls. Refused, the limit stays as it was.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) == 0 {
            // macOS refuses more than 10240, also when it names no upper limit.
            let most = if cfg!(target_os = "macos") { limit.rlim_max.min(10240) } else { limit.rlim_max };
            limit.rlim_cur = limit.rlim_cur.max(most);
            libc::setrlimit(libc::RLIMIT_NOFILE, &limit);
        }
    }
}

fn block_signals() -> libc::sigset_t {
    // Safe: the set belongs to this function and is filled before it is used.
    unsafe {
        let mut signals = std::mem::zeroed();
        libc::sigemptyset(&mut signals);
        libc::sigaddset(&mut signals, libc::SIGTERM);
        libc::sigaddset(&mut signals, libc::SIGINT);
        libc::pthread_sigmask(libc::SIG_BLOCK, &signals, std::ptr::null_mut());
        signals
    }
}

fn wait_for(signals: &libc::sigset_t) -> i32 {
    let mut signal = 0;
    // Safe: both pointers are to values that outlive the call.
    while unsafe { libc::sigwait(signals, &mut signal) } != 0 {}
    signal
}
