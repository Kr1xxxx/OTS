//! Whether this program and every host the app talks to agree on a cipher: rustls knows fewer of them than Node. It connects and
//! hangs up, without a request. Run by hand (it needs the internet), before the first release and when the list changes:
//! `cargo run --example handshake [https://another.host …]`. The hosts are those in PORTING.md.
use ots_server::outbound::{Options, handshake};
use url::Url;

const HOSTS: [&str; 11] = [
    "api-eu.dhl.com",
    "apis.fedex.com",
    "apis-sandbox.fedex.com",
    "www.boc.cn",
    "papi.icbc.com.cn",
    "www.ecb.europa.eu",
    "laicrm.com",
    "api.tinify.com",
    // The AI providers the settings page offers.
    "api.deepseek.com",
    "openrouter.ai",
    "open.bigmodel.cn",
];

fn main() {
    let mut failed = false;
    for address in HOSTS.iter().map(|host| format!("https://{host}/")).chain(std::env::args().skip(1)) {
        let url = Url::parse(&address).expect("an address");
        match handshake(&url, &Options::default()) {
            Ok(agreed) => println!("ok      {address}  {agreed}"),
            Err(failure) => {
                failed = true;
                println!("FAILED  {address}  {}", failure.message);
            }
        }
    }
    std::process::exit(failed.into());
}
