//! scripts/test-customer-ids.js, the parts without a server.
use crate::common::*;
use ots_server::customer_ids::{Counts, database_needs_ids, fill, fill_in_database, fill_with, id_of, renames_by_id};
use ots_server::db::Db;
use ots_server::error::{Error, Result};
use ots_server::js::{Obj, json};

fn counter() -> impl FnMut() -> String {
    let mut number = 0;
    move || {
        number += 1;
        format!("cust-{number:04}")
    }
}

#[test]
fn only_the_two_fields_are_added() {
    let mut data = object(
        r#"{"customers":{"Birch Beauty":{"country":"US"},"Aster Lash Studio":{"country":"UK","id":"kept-id-1"},"Cedar Wigs":{"id":"kept-id-1"},"Dune Supply":{"id":"no"}},
            "orders":[{"id":"o1","client":"Aster Lash Studio"},{"id":"o2","client":"Birch Beauty","customerId":"stale-id-9"},{"id":"o3","client":"Walk-in Buyer"}],
            "trashOrders":[{"id":"t1","client":"Cedar Wigs"}],"deletedOrders":[{"id":"d1","client":"Aster Lash Studio","customerId":"kept-id-1"}]}"#,
    );
    assert_eq!(fill_with(&mut data, &mut counter()), Counts { profiles: 3, orders: 3 });
    // An id that is there stays; the second profile with the same one gets its own; one that is no id is replaced. An order
    // follows the profile its client names, and a client without a profile has no id to give.
    let expected = r#"{"customers":{"Birch Beauty":{"country":"US","id":"cust-0001"},"Aster Lash Studio":{"country":"UK","id":"kept-id-1"},"Cedar Wigs":{"id":"cust-0002"},"Dune Supply":{"id":"cust-0003"}},
            "orders":[{"id":"o1","client":"Aster Lash Studio","customerId":"kept-id-1"},{"id":"o2","client":"Birch Beauty","customerId":"cust-0001"},{"id":"o3","client":"Walk-in Buyer"}],
            "trashOrders":[{"id":"t1","client":"Cedar Wigs","customerId":"cust-0002"}],"deletedOrders":[{"id":"d1","client":"Aster Lash Studio","customerId":"kept-id-1"}]}"#;
    assert_eq!(json::stringify_obj(&data), json::stringify(&value(expected)));
    assert_eq!(fill(&mut data), Counts::default());

    let mut fresh = object(r#"{"customers":{"A":{},"B":{}}}"#);
    assert_eq!(fill(&mut fresh).profiles, 2);
    let id = |name: &str| id_of(at(&fresh, "customers").get(name)).cloned().expect("an id");
    assert_ne!(id("A"), id("B"));
}

#[test]
fn an_id_that_moved_to_another_name_is_a_rename() {
    let stored = object(r#"{"Aster":{"id":"id-aster"},"Birch":{"id":"id-birch"},"Cedar":{"id":"id-cedar"},"Old":{}}"#);
    let renames = |arriving: &str| {
        let mut found: Vec<String> = renames_by_id(&stored, &object(arriving)).iter().map(|(from, to)| format!("{from}>{to}")).collect();
        found.sort();
        found.join(" ")
    };
    assert_eq!(renames(r#"{"Aster":{"id":"id-aster"},"Birch":{"id":"id-birch"},"Cedar":{"id":"id-cedar"},"Old":{}}"#), "");
    assert_eq!(renames(r#"{"Aster 2":{"id":"id-aster"},"Birch":{"id":"id-birch"},"Cedar":{"id":"id-cedar"}}"#), "Aster>Aster 2");
    let two_and_a_new_one = r#"{"Aster 2":{"id":"id-aster"},"Birch 2":{"id":"id-birch"},"Cedar":{"id":"id-cedar"},"Fresh":{"id":"id-fresh"}}"#;
    assert_eq!(renames(two_and_a_new_one), "Aster>Aster 2 Birch>Birch 2");
    let took_each_others_name = r#"{"Birch":{"id":"id-aster"},"Aster":{"id":"id-birch"},"Cedar":{"id":"id-cedar"}}"#;
    assert_eq!(renames(took_each_others_name), "Aster>Birch Birch>Aster");
    let a_chain = r#"{"Birch":{"id":"id-aster"},"Cedar":{"id":"id-birch"},"Dune":{"id":"id-cedar"}}"#;
    assert_eq!(renames(a_chain), "Aster>Birch Birch>Cedar Cedar>Dune");
    let an_older_copy_beside_it = r#"{"Aster":{"id":"id-other-copy"},"Aster 2":{"id":"id-aster"},"Birch":{"id":"id-birch"},"Cedar":{"id":"id-cedar"}}"#;
    assert_eq!(renames(an_older_copy_beside_it), "");
    let one_id_twice = r#"{"Aster 2":{"id":"id-aster"},"Aster 3":{"id":"id-aster"},"Birch":{"id":"id-birch"}}"#;
    assert_eq!(renames(one_id_twice), "");
    assert_eq!(renames(r#"{"Birch":{"id":"id-birch"},"Cedar":{"id":"id-cedar"}}"#), "", "a deleted customer is not a rename");
}

fn dump(db: &Db) -> String {
    let rows = |sql: &str| db.all(sql, &[]).unwrap().iter().map(json::stringify_obj).collect::<Vec<_>>().join("\n");
    ["SELECT * FROM customers ORDER BY name", "SELECT * FROM orders ORDER BY id", "SELECT * FROM metadata"].map(rows).join("\n")
}

#[test]
fn a_database_is_filled_whole_or_not_at_all() {
    let folder = Folder::new();
    let db = Db::open(&folder.path("old.sqlite")).unwrap();
    db.exec(
        r#"CREATE TABLE customers (name TEXT PRIMARY KEY, data_json TEXT NOT NULL);
           CREATE TABLE orders (id TEXT PRIMARY KEY, data_json TEXT NOT NULL);
           CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
           INSERT INTO metadata VALUES('revision', '7');
           INSERT INTO customers VALUES('Aster Lash Studio', '{"country":"UK","note":"pays by transfer"}'), ('__proto__', '{"country":"US"}');
           INSERT INTO orders VALUES('o1', '{"id":"o1","client":"Aster Lash Studio","amount":120.5}'), ('o2', '{"id":"o2","client":"Walk-in Buyer","amount":40}');"#,
    )
    .unwrap();
    let untouched = dump(&db);
    assert!(database_needs_ids(&db).unwrap());
    assert_eq!(dump(&db), untouched, "looking changes nothing");
    let failed: Result<Counts> = fill_in_database(&db, || Err(Error::new("disk went away")));
    assert_eq!(failed.unwrap_err().message.to_string(), "disk went away");
    assert_eq!(dump(&db), untouched);

    let raise = || db.run("UPDATE metadata SET value = '8' WHERE key = 'revision'", &[]).map(|_| ());
    assert_eq!(fill_in_database(&db, raise).unwrap(), Counts { profiles: 2, orders: 1 });
    let stored = |sql: &str| -> Obj { object(&string(&db.get(sql, &[]).unwrap().unwrap(), "data_json")) };
    let aster = stored("SELECT data_json FROM customers WHERE name = 'Aster Lash Studio'");
    assert_eq!(picked(&aster, "country note"), r#"["UK","pays by transfer"]"#);
    assert!(id_of(Some(&aster.clone().into())).is_some());
    assert!(id_of(Some(&stored("SELECT data_json FROM customers WHERE name = '__proto__'").into())).is_some());
    let first = stored("SELECT data_json FROM orders WHERE id = 'o1'");
    assert_eq!(first.get("customerId"), aster.get("id"));
    assert_eq!(json::stringify_obj(&stored("SELECT data_json FROM orders WHERE id = 'o2'")), r#"{"id":"o2","client":"Walk-in Buyer","amount":40}"#);
    assert_eq!(string(&db.get("SELECT value FROM metadata", &[]).unwrap().unwrap(), "value"), "8");
    assert!(!database_needs_ids(&db).unwrap());
}
