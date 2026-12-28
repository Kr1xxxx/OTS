//! `JSON.parse` and `JSON.stringify`. Orders and customers are stored as JSON text that the server reads and writes again,
//! fields it does not know included, so what comes out has to be what JavaScript would write.
//!
//! The messages of a failed parse are V8's: a broken settings or backup file shows them to the person.
use super::number::number_to_string;
use super::string::JsStr;
use super::value::{Obj, Value};
use crate::text;
use std::fmt::Write;

#[derive(Debug, Clone, PartialEq)]
pub struct JsonError(pub JsStr);

/// Deeper than this nothing is built any more; the text is only checked. No file of the app comes near it, and recursion
/// over a value (printing, comparing, dropping) stays far from the end of a thread's stack.
const MAX_DEPTH: usize = 1000;

pub struct Parsed {
    pub value: Value,
    /// How deep the value nests: `[]` is 1, `1` is 0.
    pub depth: usize,
}

/// `JSON.parse(text)`
pub fn parse(text: &JsStr) -> Result<Value, JsonError> {
    let parsed = parse_with_depth(text)?;
    if parsed.depth > MAX_DEPTH {
        return Err(JsonError("Maximum call stack size exceeded".into()));
    }
    Ok(parsed.value)
}

pub fn parse_with_depth(text: &JsStr) -> Result<Parsed, JsonError> {
    let mut parser = Parser { text, bytes: text.bytes(), at: 0, depth: 0 };
    let value = parser.document().map_err(|fault| parser.message(fault))?;
    // A key that comes twice keeps its last value, and only that one counts. Of what is too deep to be built the text has to do.
    let depth = if parser.depth > MAX_DEPTH { parser.depth } else { depth_of(&value) };
    Ok(Parsed { value, depth })
}

fn depth_of(value: &Value) -> usize {
    match value {
        Value::Arr(items) => 1 + items.iter().map(depth_of).max().unwrap_or(0),
        Value::Obj(object) => 1 + object.values().map(depth_of).max().unwrap_or(0),
        _ => 0,
    }
}

struct Parser<'a> {
    text: &'a JsStr,
    bytes: &'a [u8],
    at: usize,
    depth: usize,
}

/// Something open: an array, or an object with the key whose value is being read.
enum Open {
    Array(Vec<Value>),
    Object(Obj, JsStr),
}

const AFTER_JSON: &str = "Unexpected non-whitespace character after JSON";

/// What V8 says about the character at the current place: either a sentence of its own, or what kind of token was found.
enum Fault {
    At(&'static str),
    Unexpected,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }

    fn skip_space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn take(&mut self, byte: u8) -> bool {
        self.skip_space();
        let found = self.peek() == Some(byte);
        self.at += usize::from(found);
        found
    }

    fn expect(&mut self, byte: u8, otherwise: &'static str) -> Result<(), Fault> {
        if self.take(byte) { Ok(()) } else { Err(Fault::At(otherwise)) }
    }

    fn document(&mut self) -> Result<Value, Fault> {
        let mut open: Vec<Open> = Vec::new();
        'value: loop {
            self.skip_space();
            let mut value = match self.peek() {
                Some(b'"') => {
                    self.at += 1;
                    Value::Str(self.string()?)
                }
                Some(b'-' | b'0'..=b'9') => Value::Num(self.number()?),
                Some(b'{') => {
                    self.at += 1;
                    self.depth = self.depth.max(open.len() + 1);
                    if !self.take(b'}') {
                        self.expect(b'"', "Expected property name or '}'")?;
                        let key = self.key()?;
                        open.push(Open::Object(Obj::new(), key));
                        continue;
                    }
                    Value::Obj(Obj::new())
                }
                Some(b'[') => {
                    self.at += 1;
                    self.depth = self.depth.max(open.len() + 1);
                    if !self.take(b']') {
                        open.push(Open::Array(Vec::new()));
                        continue;
                    }
                    Value::Arr(Vec::new())
                }
                Some(b't') => self.literal("true", Value::Bool(true))?,
                Some(b'f') => self.literal("false", Value::Bool(false))?,
                Some(b'n') => self.literal("null", Value::Null)?,
                _ => return Err(Fault::Unexpected),
            };
            // The value is complete: put it where it belongs, and close whatever ends with it.
            loop {
                let level = open.len();
                match open.pop() {
                    None => {
                        self.skip_space();
                        if self.at < self.bytes.len() {
                            return Err(Fault::At(AFTER_JSON));
                        }
                        return Ok(value);
                    }
                    Some(Open::Array(mut items)) => {
                        if level < MAX_DEPTH {
                            items.push(value);
                        }
                        if self.take(b',') {
                            open.push(Open::Array(items));
                            continue 'value;
                        }
                        self.expect(b']', "Expected ',' or ']' after array element")?;
                        value = Value::Arr(items);
                    }
                    Some(Open::Object(mut object, key)) => {
                        if level < MAX_DEPTH {
                            object.set(key, value);
                        }
                        if self.take(b',') {
                            self.expect(b'"', "Expected double-quoted property name")?;
                            let key = self.key()?;
                            open.push(Open::Object(object, key));
                            continue 'value;
                        }
                        self.expect(b'}', "Expected ',' or '}' after property value")?;
                        value = Value::Obj(object);
                    }
                }
            }
        }
    }

    fn key(&mut self) -> Result<JsStr, Fault> {
        let key = self.string()?;
        self.expect(b':', "Expected ':' after property name")?;
        Ok(key)
    }

    fn literal(&mut self, word: &str, value: Value) -> Result<Value, Fault> {
        for byte in word.bytes() {
            if self.peek() != Some(byte) {
                return Err(Fault::Unexpected);
            }
            self.at += 1;
        }
        Ok(value)
    }

    fn digits(&mut self) -> usize {
        let start = self.at;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        self.at - start
    }

    fn number(&mut self) -> Result<f64, Fault> {
        let start = self.at;
        self.at += usize::from(self.peek() == Some(b'-'));
        match self.peek() {
            Some(b'0') => {
                self.at += 1;
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err(Fault::Unexpected);
                }
            }
            Some(b'1'..=b'9') => {
                self.digits();
            }
            _ => return Err(Fault::At("No number after minus sign")),
        }
        if self.peek() == Some(b'.') {
            self.at += 1;
            if self.digits() == 0 {
                return Err(Fault::At("Unterminated fractional number"));
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            self.at += usize::from(matches!(self.peek(), Some(b'+' | b'-')));
            if self.digits() == 0 {
                return Err(Fault::At("Exponent part is missing a number"));
            }
        }
        let text = std::str::from_utf8(&self.bytes[start..self.at]).unwrap_or("");
        Ok(text.parse().unwrap_or(f64::NAN))
    }

    /// After the opening quote.
    fn string(&mut self) -> Result<JsStr, Fault> {
        let mut out = JsStr::new();
        loop {
            let start = self.at;
            while !matches!(self.peek(), None | Some(b'"' | b'\\' | 0..0x20)) {
                self.at += 1;
            }
            out.push_wtf8(&self.bytes[start..self.at]);
            match self.peek() {
                None => return Err(Fault::At("Unterminated string")),
                Some(b'"') => {
                    self.at += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.at += 1;
                    let unit = match self.peek() {
                        Some(c @ (b'"' | b'\\' | b'/')) => c as u16,
                        Some(b'b') => 8,
                        Some(b'f') => 12,
                        Some(b'n') => 10,
                        Some(b'r') => 13,
                        Some(b't') => 9,
                        Some(b'u') => {
                            let mut unit = 0;
                            for _ in 0..4 {
                                self.at += 1;
                                let digit = self.peek().and_then(|c| (c as char).to_digit(16));
                                unit = unit << 4 | digit.ok_or(Fault::At("Bad Unicode escape"))? as u16;
                            }
                            unit
                        }
                        // Beyond U+00FF V8 has another sentence.
                        None | Some(0xc4..) => return Err(Fault::Unexpected),
                        Some(_) => return Err(Fault::At("Bad escaped character")),
                    };
                    self.at += 1;
                    out.push_unit(unit);
                }
                Some(_) => return Err(Fault::At("Bad control character in string literal")),
            }
        }
    }

    fn message(&self, fault: Fault) -> JsonError {
        let units: Vec<u16> = self.text.units().collect();
        let before = JsStr::from_wtf8(&self.bytes[..self.at]);
        let position = before.len16();
        let sentence = match (fault, self.peek()) {
            (Fault::At(sentence), _) => sentence,
            (Fault::Unexpected, None) => return JsonError("Unexpected end of JSON input".into()),
            (Fault::Unexpected, Some(b'-' | b'0'..=b'9')) => "Unexpected number",
            (Fault::Unexpected, Some(b'"')) => "Unexpected string",
            (Fault::Unexpected, Some(_)) => {
                if ["NaN", "Infinity", "undefined", "[object Object]"].iter().any(|word| *self.text == **word) {
                    return JsonError(text!["\"", self.text, "\" is not valid JSON"]);
                }
                // Up to ten characters on each side, with dots where something was left out.
                const AROUND: usize = 10;
                let whole = units.len() <= 2 * AROUND;
                let from = if whole || position < AROUND { None } else { Some(position - AROUND) };
                let to = if whole || position >= units.len() - AROUND { None } else { Some(position + AROUND) };
                let token = JsStr::from_units([units[position]]);
                let around = JsStr::from_units(units[from.unwrap_or(0)..to.unwrap_or(units.len())].iter().copied());
                let before = if from.is_some() { "...\"" } else { "\"" };
                let after = if to.is_some() { "\"..." } else { "\"" };
                return JsonError(text!["Unexpected token '", token, "', ", before, around, after, " is not valid JSON"]);
            }
        };
        let (mut line, mut column) = (1, 1);
        let seen = &units[..position];
        for (index, unit) in seen.iter().enumerate() {
            if *unit == 10 || *unit == 13 && seen.get(index + 1) != Some(&10) {
                line += 1;
                column = 1;
            } else {
                column += 1;
            }
        }
        let sentence = if sentence == AFTER_JSON { sentence.to_string() } else { format!("{sentence} in JSON") };
        JsonError(format!("{sentence} at position {position} (line {line} column {column})").into())
    }
}

/// `JSON.stringify(value)`
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_value(&mut out, value, 0, 0);
    out
}

/// `JSON.stringify(value, null, 2)`
pub fn stringify_pretty(value: &Value) -> String {
    let mut out = String::new();
    write_value(&mut out, value, 2, 0);
    out
}

/// `JSON.stringify(object)`
pub fn stringify_obj(object: &Obj) -> String {
    let mut out = String::new();
    write_object(&mut out, object, 0, 0);
    out
}

fn new_line(out: &mut String, indent: usize, depth: usize) {
    if indent > 0 {
        out.push('\n');
        out.extend(std::iter::repeat_n(' ', indent * depth));
    }
}

fn write_value(out: &mut String, value: &Value, indent: usize, depth: usize) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Num(number) if number.is_finite() => out.push_str(&number_to_string(*number)),
        Value::Num(_) => out.push_str("null"),
        Value::Str(text) => write_string(out, text),
        Value::Arr(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                new_line(out, indent, depth + 1);
                write_value(out, item, indent, depth + 1);
            }
            if !items.is_empty() {
                new_line(out, indent, depth);
            }
            out.push(']');
        }
        Value::Obj(object) => write_object(out, object, indent, depth),
    }
}

fn write_object(out: &mut String, object: &Obj, indent: usize, depth: usize) {
    out.push('{');
    for (index, (key, value)) in object.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        new_line(out, indent, depth + 1);
        write_string(out, &key);
        out.push_str(if indent > 0 { ": " } else { ":" });
        write_value(out, value, indent, depth + 1);
    }
    if !object.is_empty() {
        new_line(out, indent, depth);
    }
    out.push('}');
}

fn write_string(out: &mut String, text: &JsStr) {
    let bytes = text.bytes();
    out.push('"');
    let mut start = 0;
    // Everything between two escapes is well-formed UTF-8: a lone half of a pair is one of the escapes.
    let copy = |out: &mut String, from: usize, to: usize| out.push_str(std::str::from_utf8(&bytes[from..to]).unwrap_or("\u{fffd}"));
    for (at, &byte) in bytes.iter().enumerate() {
        let short = match byte {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            8 => "\\b",
            9 => "\\t",
            10 => "\\n",
            12 => "\\f",
            13 => "\\r",
            0..0x20 => "",
            0xed if bytes[at + 1] >= 0xa0 => "",
            _ => continue,
        };
        copy(out, start, at);
        start = at + 1;
        if !short.is_empty() {
            out.push_str(short);
        } else if byte == 0xed {
            let unit = 0xd000 | (bytes[at + 1] as u32 & 0x3f) << 6 | (bytes[at + 2] as u32 & 0x3f);
            let _ = write!(out, "\\u{unit:04x}");
            start = at + 3;
        } else {
            let _ = write!(out, "\\u{byte:04x}");
        }
    }
    copy(out, start, bytes.len());
    out.push('"');
}
