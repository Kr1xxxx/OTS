//! A customer has a fixed id from the day the profile is created (`id` in the profile), and each order of that customer
//! carries it as `customerId`. The name is still the key wherever it was: the customers table, `order.client`, the WhatsApp
//! chats. The id says who is who when a name changes: the same id under another name is a rename (customer-ids.js).
//!
//! The page gives new customers their id before it saves. What is here is the server's part: giving ids to data that has
//! none yet (a database from before this, a restored backup, the first import from the JSON file), and reading renames out
//! of a save.
use crate::db::Db;
use crate::error::Result;
use crate::js::{JsStr, Maybe, Obj, Value, json};
use crate::state::BUCKETS;
use crate::store_fields::transaction;
use crate::{node, regex};
use std::collections::{HashMap, HashSet};

pub fn new_id() -> String {
    format!("c{}", node::hex(&node::random_bytes::<9>()))
}

/// The id of a profile, when it has one that can be used.
pub fn id_of(profile: Option<&Value>) -> Option<&JsStr> {
    let id = profile?.get("id")?.as_str()?;
    regex!("^[A-Za-z0-9_-]{6,64}$").find(id.as_str()?).map(|_| id)
}

/// How many profiles and orders were written to.
#[derive(Debug, Default, PartialEq, Clone, Copy)]
pub struct Counts {
    pub profiles: usize,
    pub orders: usize,
}

impl Counts {
    pub fn any(&self) -> bool {
        self.profiles > 0 || self.orders > 0
    }
}

/// Gives every profile without a usable id one. Of two profiles with the same id the second gets a new one.
fn fill_profiles(customers: &mut Obj, new_id: &mut dyn FnMut() -> String) -> usize {
    let mut names: Vec<JsStr> = customers.iter().filter(|(_, profile)| profile.as_obj().is_some()).map(|(name, _)| name).collect();
    names.sort();
    let mut used = HashSet::new();
    let mut without = Vec::new();
    for name in names {
        match id_of(customers.get_js(&name)) {
            Some(id) if !used.contains(id) => {
                used.insert(id.clone());
            }
            _ => without.push(name),
        }
    }
    for name in &without {
        let mut id = JsStr::from(new_id());
        while used.contains(&id) {
            id = new_id().into();
        }
        used.insert(id.clone());
        if let Some(Value::Obj(profile)) = customers.get_js_mut(name) {
            profile.remove("id");
            profile.set("id", id);
        }
    }
    without.len()
}

/// Gives an order the id of its customer. An order whose customer has no profile is left alone.
fn fill_order(order: &mut Value, customers: &Obj) -> bool {
    let Value::Obj(order) = order else { return false };
    let client = order.get("client");
    if customers.get_js(&client.text_or_empty()).is_none() {
        return false;
    }
    let name = client.map_or("undefined".into(), Value::to_js_string);
    let Some(id) = id_of(customers.get_js(&name)) else { return false };
    if order.get("customerId").and_then(Value::as_str) == Some(id) {
        return false;
    }
    order.set("customerId", id);
    true
}

/// Gives every profile an id and every order of a customer with a profile that customer's id. No other value is touched.
pub fn fill_with(data: &mut Obj, new_id: &mut dyn FnMut() -> String) -> Counts {
    let mut counts = Counts::default();
    let mut nobody = Obj::new();
    let customers = match data.get_mut("customers") {
        Some(Value::Obj(customers)) => customers,
        _ => &mut nobody,
    };
    counts.profiles = fill_profiles(customers, new_id);
    let customers = std::mem::take(customers);
    for bucket in BUCKETS {
        if let Some(Value::Arr(orders)) = data.get_mut(bucket) {
            counts.orders += orders.iter_mut().filter_map(|order| fill_order(order, &customers).then_some(())).count();
        }
    }
    if let Some(Value::Obj(place)) = data.get_mut("customers") {
        *place = customers;
    }
    counts
}

pub fn fill(data: &mut Obj) -> Counts {
    fill_with(data, &mut new_id)
}

/// The same for a database, row by row. With `write` the caller has a transaction open; without it, it only counts.
fn fill_database(db: &Db, write: bool) -> Result<Counts> {
    let customer_rows = db.all("SELECT name, data_json FROM customers", &[])?;
    let order_rows = db.all("SELECT id, data_json FROM orders", &[])?;
    let parsed = |row: &Obj| json::parse(&row.get("data_json").text_or_empty());
    let mut customers = Obj::new();
    for row in &customer_rows {
        customers.set(row.get("name").text_or_empty(), parsed(row)?);
    }
    let orders = order_rows.iter().map(parsed).collect::<std::result::Result<Vec<_>, _>>()?;
    let mut data = crate::obj! { "customers" => customers, "orders" => orders };
    let counts = fill(&mut data);
    if !write || !counts.any() {
        return Ok(counts);
    }
    let changed = |row: &Obj, now: Option<&Value>| {
        let now = now.map(json::stringify).unwrap_or_default();
        (row.get("data_json").text_or_empty() != *now).then_some(now)
    };
    for row in &customer_rows {
        let name = row.get("name").text_or_empty();
        if let Some(now) = changed(row, data.get("customers").and_then(Value::as_obj).and_then(|customers| customers.get_js(&name))) {
            db.run("UPDATE customers SET data_json = ? WHERE name = ?", &[(&now).into(), (&name).into()])?;
        }
    }
    for (row, order) in order_rows.iter().zip(data.get("orders").items()) {
        if let Some(now) = changed(row, Some(order)) {
            db.run("UPDATE orders SET data_json = ? WHERE id = ?", &[(&now).into(), (&row.get("id").text_or_empty()).into()])?;
        }
    }
    Ok(counts)
}

/// Whether a profile has no id, or an order does not carry its customer's.
pub fn database_needs_ids(db: &Db) -> Result<bool> {
    Ok(fill_database(db, false)?.any())
}

/// Fills a database from before ids. Profiles, orders and what `inside_transaction` does are all written, or nothing is.
pub fn fill_in_database(db: &Db, inside_transaction: impl FnOnce() -> Result<()>) -> Result<Counts> {
    transaction(db, || {
        let counts = fill_database(db, true)?;
        inside_transaction()?;
        Ok(counts)
    })
}

/// The names by id, in the order of the profiles. An id that appears twice says nothing and is left out.
fn names_by_id(profiles: &Obj) -> Vec<(JsStr, JsStr)> {
    let mut seen: HashMap<JsStr, usize> = HashMap::new();
    let named: Vec<_> = profiles.iter().filter_map(|(name, profile)| Some((id_of(Some(profile))?.clone(), name))).collect();
    named.iter().for_each(|(id, _)| *seen.entry(id.clone()).or_default() += 1);
    named.into_iter().filter(|(id, _)| seen[id] == 1).collect()
}

/// The renames in a save, from and to: an id that was stored under one name and arrives under another.
///
/// A rename whose old name is still there with an id the database has never seen is left out: that is what importing an
/// older copy of the same data looks like (the old name comes back beside the current one), and the chats belong to the
/// current one.
pub fn renames_by_id(stored: &Obj, arriving: &Obj) -> Vec<(JsStr, JsStr)> {
    let before: HashMap<JsStr, JsStr> = names_by_id(stored).into_iter().collect();
    let mut renames = Vec::new();
    for (id, to) in names_by_id(arriving) {
        let Some(from) = before.get(&id).filter(|from| !from.is_empty() && **from != to) else { continue };
        let old_name = arriving.get_js(from);
        let went_to_another_stored_customer = id_of(old_name).is_some_and(|taken_by| *taken_by != id && before.contains_key(taken_by));
        if old_name.is_none() || went_to_another_stored_customer {
            renames.push((from.clone(), to));
        }
    }
    renames
}
