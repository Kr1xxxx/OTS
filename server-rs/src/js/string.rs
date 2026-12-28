//! A JavaScript string.
//!
//! JavaScript strings are UTF-16 and may hold half of a surrogate pair: the page cuts texts by length, and a cut through an
//! emoji leaves one. Such a half has to survive a save. The bytes here are WTF-8: UTF-8, plus three bytes for a lone half.
//! A high half directly followed by a low one is always stored as the one character they make.
use std::borrow::Cow;
use std::cmp::Ordering;
use std::fmt;
use std::hash::{Hash, Hasher};

#[derive(Clone, Default, PartialEq, Eq)]
pub struct JsStr(Vec<u8>);

/// What `trim()` and `\s` take as white space.
pub fn is_js_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// One step through WTF-8: the code point at `at` (a lone half gives its own number) and how many bytes it takes.
fn code_point(bytes: &[u8], at: usize) -> (u32, usize) {
    let first = bytes[at] as u32;
    let next = |n: usize| (bytes[at + n] & 0x3f) as u32;
    match first {
        0..0x80 => (first, 1),
        0x80..0xe0 => ((first & 0x1f) << 6 | next(1), 2),
        0xe0..0xf0 => ((first & 0x0f) << 12 | next(1) << 6 | next(2), 3),
        _ => ((first & 0x07) << 18 | next(1) << 12 | next(2) << 6 | next(3), 4),
    }
}

pub struct Units<'a> {
    bytes: &'a [u8],
    at: usize,
    low: Option<u16>,
}

impl Iterator for Units<'_> {
    type Item = u16;
    fn next(&mut self) -> Option<u16> {
        if let Some(low) = self.low.take() {
            return Some(low);
        }
        if self.at >= self.bytes.len() {
            return None;
        }
        let (code, size) = code_point(self.bytes, self.at);
        self.at += size;
        if code < 0x10000 {
            return Some(code as u16);
        }
        let rest = code - 0x10000;
        self.low = Some(0xdc00 | (rest & 0x3ff) as u16);
        Some(0xd800 | (rest >> 10) as u16)
    }
}

impl JsStr {
    pub fn new() -> Self {
        JsStr(Vec::new())
    }

    /// Bytes read as UTF-8 the way `buffer.toString('utf8')` does it: what is broken becomes U+FFFD.
    pub fn from_utf8_lossy(bytes: &[u8]) -> Self {
        JsStr(String::from_utf8_lossy(bytes).into_owned().into_bytes())
    }

    /// Bytes that came out of another JsStr, cut between characters.
    pub(crate) fn from_wtf8(bytes: &[u8]) -> Self {
        JsStr(bytes.to_vec())
    }

    pub fn from_units(units: impl IntoIterator<Item = u16>) -> Self {
        let mut text = JsStr::new();
        for unit in units {
            text.push_unit(unit);
        }
        text
    }

    pub fn push_unit(&mut self, unit: u16) {
        if (0xdc00..0xe000).contains(&unit)
            && let Some(high) = self.last_high_half()
        {
            self.0.truncate(self.0.len() - 3);
            let code = 0x10000 + ((high as u32 - 0xd800) << 10) + (unit as u32 - 0xdc00);
            self.push_char(char::from_u32(code).unwrap_or('\u{fffd}'));
            return;
        }
        match char::from_u32(unit as u32) {
            Some(c) => self.push_char(c),
            None => self.0.extend_from_slice(&[0xed, 0x80 | (unit >> 6 & 0x3f) as u8, 0x80 | (unit & 0x3f) as u8]),
        }
    }

    pub fn push_char(&mut self, c: char) {
        self.0.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
    }

    /// Takes well-formed UTF-8 or WTF-8 of another JsStr, not any bytes.
    pub(crate) fn push_wtf8(&mut self, bytes: &[u8]) {
        if bytes.first() == Some(&0xed) && bytes[1] >= 0xb0 && self.last_high_half().is_some() {
            let (low, size) = code_point(bytes, 0);
            self.push_unit(low as u16);
            self.0.extend_from_slice(&bytes[size..]);
        } else {
            self.0.extend_from_slice(bytes);
        }
    }

    pub fn push(&mut self, text: &JsStr) {
        self.push_wtf8(&text.0);
    }

    pub fn push_str(&mut self, text: &str) {
        self.0.extend_from_slice(text.as_bytes());
    }

    fn last_high_half(&self) -> Option<u16> {
        let tail = self.0.last_chunk::<3>()?;
        (tail[0] == 0xed && (0xa0..0xb0).contains(&tail[1])).then(|| code_point(tail, 0).0 as u16)
    }

    pub fn bytes(&self) -> &[u8] {
        &self.0
    }

    pub fn units(&self) -> Units<'_> {
        Units { bytes: &self.0, at: 0, low: None }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// `.length`
    pub fn len16(&self) -> usize {
        if self.0.is_ascii() { self.0.len() } else { self.units().count() }
    }

    /// `.slice(start, end)`; a negative place counts from the end.
    pub fn slice(&self, start: isize, end: isize) -> JsStr {
        let length = self.len16() as isize;
        let place = |at: isize| (if at < 0 { (length + at).max(0) } else { at.min(length) }) as usize;
        let (start, end) = (place(start), place(end));
        if start >= end {
            return JsStr::new();
        }
        if start == 0 && end == length as usize {
            return self.clone();
        }
        if self.0.is_ascii() {
            return JsStr(self.0[start..end].to_vec());
        }
        JsStr::from_units(self.units().skip(start).take(end - start))
    }

    /// `.slice(0, length)`
    pub fn head(&self, length: usize) -> JsStr {
        self.slice(0, length as isize)
    }

    /// The text as it reaches a file, a socket or SQLite: a lone half becomes U+FFFD.
    pub fn to_utf8(&self) -> Cow<'_, str> {
        match std::str::from_utf8(&self.0) {
            Ok(text) => Cow::Borrowed(text),
            Err(_) => Cow::Owned(char::decode_utf16(self.units()).map(|c| c.unwrap_or('\u{fffd}')).collect()),
        }
    }

    /// The text when it holds no lone half.
    pub fn as_str(&self) -> Option<&str> {
        std::str::from_utf8(&self.0).ok()
    }

    /// Applies `f` to the well-formed stretches and keeps lone halves as they are.
    fn map_text(&self, f: impl Fn(&str) -> String) -> JsStr {
        if let Some(text) = self.as_str() {
            return f(text).into();
        }
        let mut out = JsStr::new();
        for chunk in self.0.utf8_chunks() {
            if !chunk.valid().is_empty() {
                out.push_str(&f(chunk.valid()));
            }
            out.0.extend_from_slice(chunk.invalid());
        }
        out
    }

    pub fn trim(&self) -> JsStr {
        let mut start = 0;
        let mut end = self.0.len();
        let space = |code: u32| char::from_u32(code).is_some_and(is_js_space);
        while start < end {
            let (code, size) = code_point(&self.0, start);
            if !space(code) {
                break;
            }
            start += size;
        }
        while end > start {
            let mut at = end - 1;
            while self.0[at] & 0xc0 == 0x80 {
                at -= 1;
            }
            if !space(code_point(&self.0, at).0) {
                break;
            }
            end = at;
        }
        JsStr(self.0[start..end].to_vec())
    }

    pub fn to_lower(&self) -> JsStr {
        self.map_text(str::to_lowercase)
    }

    pub fn to_upper(&self) -> JsStr {
        self.map_text(str::to_uppercase)
    }
}

impl From<&str> for JsStr {
    fn from(text: &str) -> Self {
        JsStr(text.as_bytes().to_vec())
    }
}

impl From<String> for JsStr {
    fn from(text: String) -> Self {
        JsStr(text.into_bytes())
    }
}

impl From<&String> for JsStr {
    fn from(text: &String) -> Self {
        text.as_str().into()
    }
}

impl PartialEq<str> for JsStr {
    fn eq(&self, other: &str) -> bool {
        self.0 == other.as_bytes()
    }
}

impl PartialEq<&str> for JsStr {
    fn eq(&self, other: &&str) -> bool {
        self.0 == other.as_bytes()
    }
}

// The same hash as its bytes, so that a map can be asked with a &str (see Obj).
impl Hash for JsStr {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.hash(state);
    }
}

/// `<` and `.sort()`: by UTF-16 unit, which is not the order of the bytes once a character needs two units.
impl Ord for JsStr {
    fn cmp(&self, other: &Self) -> Ordering {
        let same = self.0.iter().zip(&other.0).take_while(|(a, b)| a == b).count();
        if same == self.0.len() || same == other.0.len() {
            return self.0.len().cmp(&other.0.len());
        }
        let mut start = same;
        while start > 0 && (self.0[start] & 0xc0 == 0x80 || other.0[start] & 0xc0 == 0x80) {
            start -= 1;
        }
        let units = |bytes| Units { bytes, at: start, low: None };
        units(&self.0).cmp(units(&other.0))
    }
}

impl PartialOrd for JsStr {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for JsStr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_utf8())
    }
}

impl fmt::Debug for JsStr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&self.to_utf8(), f)
    }
}

/// Something `text!` can put into a JsStr.
pub trait Part {
    fn add_to(&self, text: &mut JsStr);
}

impl Part for JsStr {
    fn add_to(&self, text: &mut JsStr) {
        text.push(self);
    }
}

impl Part for str {
    fn add_to(&self, text: &mut JsStr) {
        text.push_str(self);
    }
}

impl Part for String {
    fn add_to(&self, text: &mut JsStr) {
        text.push_str(self);
    }
}

impl<T: Part + ?Sized> Part for &T {
    fn add_to(&self, text: &mut JsStr) {
        (**self).add_to(text);
    }
}

/// Puts texts together without losing a lone half of a pair, which `format!` would.
#[macro_export]
macro_rules! text {
    ($($part:expr),* $(,)?) => {{
        #[allow(unused_mut)]
        let mut text = $crate::js::JsStr::new();
        $( $crate::js::Part::add_to(&$part, &mut text); )*
        text
    }};
}
