//! SQLite as the Node server used it. `node:sqlite` hands every JavaScript number over as a double, so 5 in a TEXT column is
//! '5.0' and data written by either program has to look the same: numbers go in through `Value` or f64, never as integers.
use crate::error::{Error, Result};
use crate::js::{JsStr, Maybe, Obj, Value};
use rusqlite::types::{Assign, ValueRef};
use rusqlite::{Connection, OpenFlags, ToSql, params_from_iter};
use std::borrow::Cow;
use std::time::Duration;

pub struct Db(Connection);

/// A value on its way into the database. There is no integer here on purpose.
pub enum Bound<'a> {
    Null,
    Num(f64),
    Text(Cow<'a, str>),
}

impl ToSql for Bound<'_> {
    fn to_sql(&self, to: Assign) -> rusqlite::Result<()> {
        match self {
            Bound::Null => ValueRef::Null.to_sql(to),
            Bound::Num(number) => number.to_sql(to),
            Bound::Text(text) => text.as_ref().to_sql(to),
        }
    }
}

impl<'a> From<&'a str> for Bound<'a> {
    fn from(text: &'a str) -> Self {
        Bound::Text(text.into())
    }
}

impl<'a> From<&'a String> for Bound<'a> {
    fn from(text: &'a String) -> Self {
        Bound::Text(text.as_str().into())
    }
}

/// A lone half of a surrogate pair becomes U+FFFD, as in Node.
impl<'a> From<&'a JsStr> for Bound<'a> {
    fn from(text: &'a JsStr) -> Self {
        Bound::Text(text.to_utf8())
    }
}

impl From<f64> for Bound<'_> {
    fn from(number: f64) -> Self {
        Bound::Num(number)
    }
}

impl From<usize> for Bound<'_> {
    fn from(number: usize) -> Self {
        Bound::Num(number as f64)
    }
}

/// One row: the columns by name.
pub type Row = Obj;

impl Db {
    pub fn open(file: &str) -> Result<Db> {
        Db::from(Connection::open(file)?)
    }

    /// For a backup: it is only looked at.
    pub fn open_read_only(file: &str) -> Result<Db> {
        Db::from(Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?)
    }

    fn from(connection: Connection) -> Result<Db> {
        connection.set_prepared_statement_cache_capacity(64);
        // As in Node, a database someone else holds is an error at once until the schema says how long to wait.
        connection.busy_timeout(Duration::ZERO)?;
        Ok(Db(connection))
    }

    pub fn exec(&self, sql: &str) -> Result<()> {
        Ok(self.0.execute_batch(sql)?)
    }

    /// Runs a statement and says how many rows it changed.
    pub fn run(&self, sql: &str, values: &[Bound]) -> Result<usize> {
        Ok(self.0.prepare_cached(sql)?.execute(params_from_iter(values))?)
    }

    pub fn all(&self, sql: &str, values: &[Bound]) -> Result<Vec<Row>> {
        let mut statement = self.0.prepare_cached(sql)?;
        let names: Vec<String> = statement.column_names().map(String::from).collect();
        let mut rows = statement.query(params_from_iter(values))?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let mut object = Obj::new();
            for (index, name) in names.iter().enumerate() {
                object.set(name, column(row.get_ref(index)?)?);
            }
            out.push(object);
        }
        Ok(out)
    }

    pub fn get(&self, sql: &str, values: &[Bound]) -> Result<Option<Row>> {
        Ok(self.all(sql, values)?.into_iter().next())
    }

    /// The number a `SELECT COUNT(*) AS count` gives.
    pub fn count(&self, sql: &str) -> Result<f64> {
        Ok(self.get(sql, &[])?.as_ref().and_then(|row| row.get("count")).number())
    }

    /// Adds the columns a table of an older version does not have. Says whether one was missing.
    pub fn add_missing_columns(&self, table: &str, columns: &[(&str, &str)]) -> Result<bool> {
        let known = self.all(&format!("PRAGMA table_info({table})"), &[])?;
        let mut added = false;
        for (name, kind) in columns {
            if !known.iter().any(|column| column.get("name") == Some(&Value::from(*name))) {
                self.exec(&format!("ALTER TABLE {table} ADD COLUMN {name} {kind}"))?;
                added = true;
            }
        }
        Ok(added)
    }

    pub fn has_table(&self, name: &str) -> Result<bool> {
        Ok(self.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", &[name.into()])?.is_some())
    }

    /// Gives back an open transaction after a request that failed in an unforeseen way.
    pub fn leave_transaction(&self) {
        if !self.0.is_autocommit() {
            let _ = self.exec("ROLLBACK");
        }
    }

    pub fn close(self) -> Result<()> {
        self.0.close().map_err(|(_, error)| error.into())
    }
}

fn column(value: ValueRef) -> Result<Value> {
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) if number.unsigned_abs() > 9_007_199_254_740_991 => {
            return Err(Error::new(format!("Value is too large to be represented as a JavaScript number: {number}")));
        }
        ValueRef::Integer(number) => Value::Num(number as f64),
        ValueRef::Real(number) => Value::Num(number),
        // As node:sqlite reads it: a text ends at its first NUL, though the database holds all of it.
        ValueRef::Text(bytes) => Value::Str(JsStr::from_utf8_lossy(bytes.split(|byte| *byte == 0).next().unwrap_or_default())),
        ValueRef::Blob(_) => return Err(Error::new("a table of the app holds no binary values")),
    })
}
