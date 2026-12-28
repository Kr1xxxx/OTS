//! The login with a company mailbox (company-login.js). Here so far: whether somebody is logged in, which every route asks.
//! Codes, logging in and out talk to 来财 and come with step R3.
use crate::file_store::read_json;
use crate::js::{JsStr, Maybe, Obj};
use crate::obj;
use sha2::{Digest, Sha256};

/// SHA-256 of the addresses that may log in. The repository is public and the owner does not want the address in it.
const ALLOWED: [&str; 1] = ["637c78fa52342678257c00d3c3d256b2dc59ad5ebfb3f61995d98d40f70f4e6b"];

pub struct CompanyLogin {
    file: String,
    /// Only the app the owner runs asks for a login; tests and a server started by hand do not.
    required: bool,
    hashes: Vec<String>,
}

#[derive(Clone)]
struct Record {
    email: JsStr,
    name: JsStr,
    token: String,
}

fn norm_email(email: &JsStr) -> JsStr {
    email.trim().to_lower()
}

fn email_hash(email: &JsStr) -> String {
    crate::node::hex(&Sha256::digest(norm_email(email).to_utf8().as_bytes()))
}

fn valid_token(token: &JsStr) -> bool {
    token.bytes().len() == 43 && token.bytes().iter().all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

/// `^[^\s@]+@[^\s@]+\.[^\s@]+$`
fn looks_like_email(email: &str) -> bool {
    let Some((name, domain)) = email.split_once('@') else { return false };
    let plain = |text: &str| !text.is_empty() && !text.contains(|c| c == '@' || crate::js::is_js_space(c));
    plain(name) && plain(domain) && domain.char_indices().any(|(at, c)| c == '.' && at > 0 && at + 1 < domain.len())
}

impl CompanyLogin {
    /// `allowed` replaces the built-in list of addresses.
    pub fn new(file: String, required: bool, allowed: Option<Vec<String>>) -> CompanyLogin {
        let hashes = match allowed {
            Some(emails) => emails.iter().map(|email| email_hash(&email.into())).collect(),
            None => ALLOWED.iter().map(|hash| hash.to_string()).collect(),
        };
        CompanyLogin { file, required, hashes }
    }

    /// The address the page may ask a code for: nothing when allowed, else the sentence to show.
    fn email_problem(&self, email: &JsStr) -> Option<&'static str> {
        if email.is_empty() {
            return Some("请填写公司邮箱");
        }
        if email.len16() > 254 || !looks_like_email(&email.to_utf8()) {
            return Some("邮箱格式不对");
        }
        (!self.hashes.contains(&email_hash(email))).then_some("这个邮箱不能登录")
    }

    fn read(&self) -> Option<Record> {
        let raw = read_json(&self.file).ok()?;
        let token = raw.get("token").map(|token| token.to_js_string()).filter(valid_token)?;
        Some(Record { email: norm_email(&raw.get("email").text_or_empty()), name: raw.get("name").text_or_empty().head(40), token: token.to_string() })
    }

    /// Logged in: a token for an address that is still on the list.
    fn current(&self) -> Option<Record> {
        self.read().filter(|record| !record.token.is_empty() && self.email_problem(&record.email).is_none())
    }

    pub fn is_open(&self) -> bool {
        !self.required || self.current().is_some()
    }

    pub fn status(&self) -> Obj {
        let record = self.current();
        obj! {
            "required" => self.required,
            "loggedIn" => record.is_some(),
            "email" => record.as_ref().map(|record| record.email.clone()).unwrap_or_default(),
            "name" => record.map(|record| record.name).unwrap_or_default(),
        }
    }
}
