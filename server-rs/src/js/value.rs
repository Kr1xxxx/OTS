//! A JavaScript value as JSON knows it, and the conversions JavaScript does without being asked.
//!
//! There is no `undefined`: a field that is not there is `None`, and the functions that JavaScript would hand `undefined`
//! take an `Option<&Value>`.
use super::number::{number_to_string, string_to_number};
use super::string::JsStr;
use indexmap::IndexMap;
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Bool(bool),
    Num(f64),
    Str(JsStr),
    Arr(Vec<Value>),
    Obj(Obj),
}

/// An object. Keys that look like an array index come first, by number; the others keep the order they were added in.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Obj {
    indexes: BTreeMap<u32, Value>,
    names: IndexMap<Key, Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Key(JsStr);

// Bytes hash the same whether they belong to a JsStr or stand alone, so a lookup needs no copy of the key.
impl std::borrow::Borrow<[u8]> for Key {
    fn borrow(&self) -> &[u8] {
        self.0.bytes()
    }
}

/// `"7"` is an index, `"07"`, `"-1"` and `"4294967295"` are names.
fn array_index(key: &[u8]) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || !key.iter().all(u8::is_ascii_digit) || (key[0] == b'0' && key.len() > 1) {
        return None;
    }
    let number = key.iter().fold(0u64, |sum, digit| sum * 10 + (digit - b'0') as u64);
    (number < u32::MAX as u64).then_some(number as u32)
}

impl Obj {
    pub fn new() -> Self {
        Obj::default()
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.get_bytes(key.as_bytes())
    }

    pub fn get_js(&self, key: &JsStr) -> Option<&Value> {
        self.get_bytes(key.bytes())
    }

    fn get_bytes(&self, key: &[u8]) -> Option<&Value> {
        match array_index(key) {
            Some(index) => self.indexes.get(&index),
            None => self.names.get(key),
        }
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut Value> {
        self.get_bytes_mut(key.as_bytes())
    }

    pub fn get_js_mut(&mut self, key: &JsStr) -> Option<&mut Value> {
        self.get_bytes_mut(key.bytes())
    }

    fn get_bytes_mut(&mut self, key: &[u8]) -> Option<&mut Value> {
        match array_index(key) {
            Some(index) => self.indexes.get_mut(&index),
            None => self.names.get_mut(key),
        }
    }

    pub fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    /// A key that is there keeps its place.
    pub fn set(&mut self, key: impl Into<JsStr>, value: impl Into<Value>) {
        let key = key.into();
        match array_index(key.bytes()) {
            Some(index) => self.indexes.insert(index, value.into()),
            None => self.names.insert(Key(key), value.into()),
        };
    }

    pub fn remove(&mut self, key: &str) -> Option<Value> {
        self.remove_bytes(key.as_bytes())
    }

    pub fn remove_js(&mut self, key: &JsStr) -> Option<Value> {
        self.remove_bytes(key.bytes())
    }

    fn remove_bytes(&mut self, key: &[u8]) -> Option<Value> {
        match array_index(key) {
            Some(index) => self.indexes.remove(&index),
            None => self.names.shift_remove(key),
        }
    }

    pub fn len(&self) -> usize {
        self.indexes.len() + self.names.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn iter(&self) -> impl Iterator<Item = (JsStr, &Value)> {
        let indexes = self.indexes.iter().map(|(index, value)| (index.to_string().into(), value));
        indexes.chain(self.names.iter().map(|(key, value)| (key.0.clone(), value)))
    }

    pub fn values(&self) -> impl Iterator<Item = &Value> {
        self.indexes.values().chain(self.names.values())
    }
}

impl<K: Into<JsStr>, V: Into<Value>> FromIterator<(K, V)> for Obj {
    fn from_iter<T: IntoIterator<Item = (K, V)>>(entries: T) -> Self {
        let mut object = Obj::new();
        for (key, value) in entries {
            object.set(key, value);
        }
        object
    }
}

/// `obj! { "ok" => true, "count" => 3 }`; `..other` first copies another object.
#[macro_export]
macro_rules! obj {
    ($(..$base:expr;)? $($key:expr => $value:expr),* $(,)?) => {{
        #[allow(unused_mut)]
        let mut object = $crate::js::Obj::new();
        $( object.clone_from(&$base); )?
        $( object.set($key, $value); )*
        object
    }};
}

impl Value {
    /// `value.key`; nothing for a value that is not an object.
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.as_obj()?.get(key)
    }

    pub fn as_obj(&self) -> Option<&Obj> {
        match self {
            Value::Obj(object) => Some(object),
            _ => None,
        }
    }

    pub fn as_arr(&self) -> Option<&[Value]> {
        match self {
            Value::Arr(items) => Some(items),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&JsStr> {
        match self {
            Value::Str(text) => Some(text),
            _ => None,
        }
    }

    pub fn as_num(&self) -> Option<f64> {
        match self {
            Value::Num(number) => Some(*number),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Value::Bool(flag) => Some(*flag),
            _ => None,
        }
    }

    /// `Boolean(value)`
    pub fn truthy(&self) -> bool {
        match self {
            Value::Null => false,
            Value::Bool(flag) => *flag,
            Value::Num(number) => *number != 0.0 && !number.is_nan(),
            Value::Str(text) => !text.is_empty(),
            Value::Arr(_) | Value::Obj(_) => true,
        }
    }

    /// `String(value)`
    pub fn to_js_string(&self) -> JsStr {
        match self {
            Value::Null => "null".into(),
            Value::Bool(flag) => flag.to_string().into(),
            Value::Num(number) => number_to_string(*number).into(),
            Value::Str(text) => text.clone(),
            Value::Arr(items) => {
                let mut text = JsStr::new();
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        text.push_str(",");
                    }
                    if *item != Value::Null {
                        text.push(&item.to_js_string());
                    }
                }
                text
            }
            Value::Obj(_) => "[object Object]".into(),
        }
    }

    /// `Number(value)`
    pub fn to_number(&self) -> f64 {
        match self {
            Value::Null => 0.0,
            Value::Bool(flag) => f64::from(*flag),
            Value::Num(number) => *number,
            Value::Obj(_) => f64::NAN,
            Value::Str(_) | Value::Arr(_) => string_to_number(&self.to_js_string().to_utf8()),
        }
    }
}

/// What JavaScript does with a value that may be missing.
pub trait Maybe<'a> {
    fn truthy(&self) -> bool;
    /// `value || other` where only a truthy value counts.
    fn or_none(&self) -> Option<&'a Value>;
    /// `String(value || '')`
    fn text_or_empty(&self) -> JsStr;
    /// `Number(value)`, NaN for a missing one.
    fn number(&self) -> f64;
    /// The items of an array, none for anything else.
    fn items(&self) -> &'a [Value];
}

impl<'a> Maybe<'a> for Option<&'a Value> {
    fn truthy(&self) -> bool {
        self.is_some_and(Value::truthy)
    }
    fn or_none(&self) -> Option<&'a Value> {
        self.filter(|value| value.truthy())
    }
    fn text_or_empty(&self) -> JsStr {
        self.or_none().map(Value::to_js_string).unwrap_or_default()
    }
    fn number(&self) -> f64 {
        self.map_or(f64::NAN, Value::to_number)
    }
    fn items(&self) -> &'a [Value] {
        self.and_then(Value::as_arr).unwrap_or_default()
    }
}

macro_rules! into_value {
    ($($from:ty => |$value:ident| $made:expr;)*) => { $(
        impl From<$from> for Value {
            fn from($value: $from) -> Self { $made }
        }
    )* };
}

into_value! {
    bool => |value| Value::Bool(value);
    f64 => |value| Value::Num(value);
    i32 => |value| Value::Num(value.into());
    u16 => |value| Value::Num(value.into());
    u32 => |value| Value::Num(value.into());
    i64 => |value| Value::Num(value as f64);
    usize => |value| Value::Num(value as f64);
    &str => |value| Value::Str(value.into());
    String => |value| Value::Str(value.into());
    &String => |value| Value::Str(value.into());
    JsStr => |value| Value::Str(value);
    &JsStr => |value| Value::Str(value.clone());
    Obj => |value| Value::Obj(value);
    Vec<Value> => |value| Value::Arr(value);
    &Value => |value| value.clone();
}

/// `None` is `null`; a key that should be left out is not set at all.
impl<T: Into<Value>> From<Option<T>> for Value {
    fn from(value: Option<T>) -> Self {
        value.map_or(Value::Null, Into::into)
    }
}
