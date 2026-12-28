//! The HTTP layer with a handler of its own: what holds whatever the routes do.
use ots_server::http::{Response, Server};
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::Arc;

fn serve() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = Server::new(port);
    std::thread::spawn(move || {
        server.serve(
            listener,
            Arc::new(|request, body| {
                if request.target == "/panic" {
                    panic!("made up");
                }
                // One route reads its body, the other leaves it.
                let read = if request.target == "/read" { body.read(5).unwrap_or_else(|_| "too long".into()) } else { b"left".to_vec() };
                Response { status: 200, headers: Vec::new(), body: read }
            }),
        )
    });
    port
}

/// All answers to what is sent on one connection.
fn send(port: u16, text: &str) -> String {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
    stream.write_all(text.replace('|', "\r\n").as_bytes()).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut answer = Vec::new();
    let _ = stream.read_to_end(&mut answer);
    String::from_utf8_lossy(&answer).into_owned()
}

fn bodies(answer: &str) -> Vec<&str> {
    answer.split("HTTP/1.1 ").skip(1).map(|one| one.split_once("\r\n\r\n").map_or("", |(_, body)| body)).collect()
}

#[test]
fn a_panic_ends_one_request_and_not_the_server() {
    let port = serve();
    assert!(send(port, "GET /panic HTTP/1.1|Host: x||").starts_with("HTTP/1.1 500 "));
    assert_eq!(bodies(&send(port, "GET / HTTP/1.1|Host: x||")), ["left"]);
}

#[test]
fn requests_on_one_connection_do_not_run_into_each_other() {
    let port = serve();
    let next = "POST /read HTTP/1.1|Host: x|Transfer-Encoding: chunked||2|ab|1;note=1|c|0|Trailer: x||";
    // A body nobody read is skipped, not taken for the next request.
    assert_eq!(bodies(&send(port, &format!("POST / HTTP/1.1|Host: x|Content-Length: 19||GET /panic HTTP/1.1{next}"))), ["left", "abc"]);
    assert_eq!(bodies(&send(port, &format!("{next}{next}"))), ["abc", "abc"]);
}

#[test]
fn a_request_that_can_be_read_two_ways_is_refused() {
    let port = serve();
    for head in ["Content-Length: +1", "Content-Length: 1, 1", "Content-Length: 1|Content-Length: 1", "Transfer-Encoding: chunked|Content-Length: 1", "Transfer-Encoding: x", "Transfer-Encoding: chunked, chunked", "Transfer-Encoding: chunked, gzip", "Bad Name: x", "X: a|\u{1}: b"] {
        let answer = send(port, &format!("POST /read HTTP/1.1|Host: x|{head}||a"));
        assert!(answer.starts_with("HTTP/1.1 400 "), "{head}: {answer}");
    }
    assert!(send(port, &format!("GET / HTTP/1.1|Host: x|X: {}||", "a".repeat(17000))).starts_with("HTTP/1.1 431 "));
}
