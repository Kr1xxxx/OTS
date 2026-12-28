//! What a restore would change: the current data against the data in a backup (state-diff.js).
use crate::js::{JsStr, Maybe, Obj, Value, json};
use crate::obj;
use crate::state::BUCKETS;
use indexmap::IndexMap;

pub fn payload_counts(data: &Obj) -> Obj {
    let mut counts = Obj::new();
    BUCKETS.iter().for_each(|bucket| counts.set(*bucket, data.get(bucket).items().len()));
    counts.set("customers", data.get("customers").and_then(Value::as_obj).map_or(0, Obj::len));
    counts
}

fn orders_by_id(data: &Obj) -> IndexMap<JsStr, (&'static str, &Value)> {
    let orders = BUCKETS.into_iter().flat_map(|bucket| data.get(bucket).items().iter().map(move |order| (bucket, order)));
    orders.filter_map(|(bucket, order)| Some((order.get("id").or_none()?.to_js_string(), (bucket, order)))).collect()
}

/// An order as far as the person sees it. A backup from before customers had ids, or before single payments were recorded,
/// differs from the current data in every order: the page turns an old total into one payment marked `legacy`.
fn seen_of_order(order: &Value) -> String {
    let mut order = order.as_obj().cloned().unwrap_or_default();
    order.remove("feishuNotification");
    order.remove("customerId");
    let only_legacy = order.get("payments").and_then(Value::as_arr).is_some_and(|list| list.iter().all(|item| item.get("legacy") == Some(&Value::Bool(true))));
    if only_legacy {
        order.remove("payments");
    }
    json::stringify_obj(&order)
}

fn seen_of_profile(profile: &Value) -> String {
    let mut profile = profile.clone();
    if let Value::Obj(profile) = &mut profile {
        profile.remove("id");
    }
    json::stringify(&profile)
}

/// Compares orders by id and customers by name: how many are new, changed and gone, and the first few that would go.
pub fn diff_states(current: &Obj, next: &Obj) -> Obj {
    let (before, after) = (orders_by_id(current), orders_by_id(next));
    let (mut added, mut changed) = (0, 0);
    for (id, (bucket, order)) in &after {
        match before.get(id) {
            None => added += 1,
            Some((was_in, was)) if was_in != bucket || seen_of_order(was) != seen_of_order(order) => changed += 1,
            _ => {}
        }
    }
    let gone: Vec<Value> = before.iter().filter(|(id, _)| !after.contains_key(*id)).map(|(id, (_, order))| order.get("num").or_none().map_or(id.into(), |num| num.to_js_string().into())).collect();
    let orders = obj! { "added" => added, "changed" => changed, "removed" => gone.len(), "removedNums" => gone.into_iter().take(8).collect::<Vec<_>>() };

    let none = Obj::new();
    let customers = |data: &'_ Obj| data.get("customers").and_then(Value::as_obj).unwrap_or(&none).clone();
    let (before, after) = (customers(current), customers(next));
    let (mut added, mut changed) = (0, 0);
    for (name, profile) in after.iter() {
        match before.get_js(&name) {
            None => added += 1,
            Some(was) if seen_of_profile(was) != seen_of_profile(profile) => changed += 1,
            _ => {}
        }
    }
    let gone: Vec<Value> = before.iter().filter(|(name, _)| after.get_js(name).is_none()).map(|(name, _)| name.into()).collect();
    let customers = obj! { "added" => added, "changed" => changed, "removed" => gone.len(), "removedNames" => gone.into_iter().take(8).collect::<Vec<_>>() };
    obj! { "orders" => orders, "customers" => customers }
}
