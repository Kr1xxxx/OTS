//! `encodeURIComponent` and `decodeURIComponent`.
use super::JsStr;

pub fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `None` where JavaScript throws "URI malformed": a `%` without two hex digits, or bytes that are not UTF-8.
pub fn decode_component(text: &str) -> Option<JsStr> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = |i: usize| (*bytes.get(i)? as char).to_digit(16);
            out.push((hex(at + 1)? << 4 | hex(at + 2)?) as u8);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok().map(JsStr::from)
}
