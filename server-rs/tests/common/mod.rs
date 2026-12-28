//! A folder that is gone when the test is over, and short ways to write and read JavaScript objects.
#![allow(dead_code)]
use ots_server::error::Result;
use ots_server::js::{Obj, Value, json};
use std::path::PathBuf;

pub fn value(text: &str) -> Value {
    json::parse(&text.into()).unwrap_or_else(|error| panic!("{text}: {}", error.0))
}

pub fn object(text: &str) -> Obj {
    let Value::Obj(object) = value(text) else { panic!("{text} is not an object") };
    object
}

/// `{ ...base, ...changes }`
pub fn with(base: &Obj, changes: &str) -> Obj {
    let mut object = base.clone();
    for (key, value) in self::object(changes).iter() {
        object.set(key, value);
    }
    object
}

pub fn without(base: &Obj, key: &str) -> Obj {
    let mut object = base.clone();
    object.remove(key);
    object
}

/// The named fields as a JSON list, `null` for one that is not there.
pub fn picked(object: &Obj, names: &str) -> String {
    let fields = names.split(' ').map(|name| object.get(name).cloned().unwrap_or(Value::Null));
    json::stringify(&Value::Arr(fields.collect()))
}

/// The object at `key`.
pub fn at<'a>(object: &'a Obj, key: &str) -> &'a Obj {
    object.get(key).and_then(Value::as_obj).unwrap_or_else(|| panic!("no object at {key} in {}", json::stringify_obj(object)))
}

/// The objects in the list at `key`.
pub fn list(object: &Obj, key: &str) -> Vec<Obj> {
    object.get(key).and_then(Value::as_arr).unwrap().iter().map(|item| item.as_obj().unwrap().clone()).collect()
}

pub fn string(object: &Obj, key: &str) -> String {
    object.get(key).and_then(Value::as_str).unwrap_or_else(|| panic!("no text at {key} in {}", json::stringify_obj(object))).to_string()
}

/// The error had this status and text; returns what else it tells the page.
#[track_caller]
pub fn refused<T>(result: Result<T>, status: u16, message: &str) -> Obj {
    let Err(error) = result else { panic!("not refused: {message}") };
    assert_eq!((error.status, error.message.to_string().as_str()), (Some(status), message));
    error.details.map(|details| *details).unwrap_or_default()
}

#[track_caller]
pub fn invalid<T>(result: Result<T>, message: &str) {
    refused(result, 400, message);
}

pub struct Folder(PathBuf);

impl Folder {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Folder {
        let path = std::env::temp_dir().join(format!("ots-server-test-{}", ots_server::node::random_uuid()));
        std::fs::create_dir(&path).unwrap();
        Folder(path)
    }

    pub fn path(&self, name: &str) -> String {
        self.0.join(name).to_str().unwrap().into()
    }

    pub fn names(&self) -> Vec<String> {
        let mut names: Vec<_> = std::fs::read_dir(&self.0).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
