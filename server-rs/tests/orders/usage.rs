//! scripts/test-storage-usage.js: what counts to what, in a folder made for it.
use crate::common::*;
use ots_server::js::Obj;
use ots_server::node;
use ots_server::storage_usage::{Owner, Usage};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::time::{Duration, UNIX_EPOCH};

fn write(file: &str, size: usize, day: u64) -> String {
    fs::create_dir_all(node::dirname(file)).unwrap();
    fs::write(file, vec![7; size]).unwrap();
    fs::File::options().write(true).open(file).unwrap().set_modified(UNIX_EPOCH + Duration::from_secs(day * 86_400)).unwrap();
    file.into()
}

fn sum(files: &[&String]) -> f64 {
    files.iter().map(|file| fs::symlink_metadata(file).unwrap().blocks() * 512).sum::<u64>() as f64
}

#[track_caller]
fn says(measured: &Obj, part: &str, expected: &[(&str, f64)]) {
    for (name, number) in expected {
        assert_eq!(at(measured, part).get(name).unwrap().as_num().unwrap(), *number, "{part}.{name}");
    }
}

#[test]
fn every_file_counts_once() {
    let folder = Folder::new();
    let place = |name: &str| folder.path(name);
    let app = place("TradeOrderSystem.app");
    let runtime = write(&format!("{app}/Contents/Resources/ots-server"), 300_000, 1);
    let page = write(&format!("{app}/Contents/Resources/trade-order-system.html"), 40_000, 1);
    let cache = write(&place("Caches/Cache.db"), 25_000, 1);
    let database = place("data/trade-order-system.sqlite");
    let database_files = [write(&database, 90_000, 1), write(&format!("{database}-wal"), 12_000, 1)];
    let other = [write(&place("data/backup-meta.json"), 200, 1), write(&place("data/migration-archive/old.json"), 5000, 1)];
    let picture = |name: &str, size: usize| write(&place(&format!("data/attachments/{name}")), size, 20_000);
    let (a1, a1_small, a2) = (picture("K1/IMG_1.webp", 200_000), picture("K1/IMG_1-thumb.webp", 30_000), picture("K1/IMG_2.webp", 150_000));
    let (b1, unused) = (picture("K2/IMG_3.webp", 400_000), picture("K1/IMG_old.png", 700_000));

    // The first backup has copies like clones; the second links one of them and has one that is not like the original.
    let (first, second) = (place("data/backups/trade-order-data-20260101-000000.sqlite"), place("data/backups/trade-order-data-20260102-000000.sqlite"));
    let copies = [write(&first, 80_000, 1), write(&second, 85_000, 1), write(&format!("{second}.missing.json"), 300, 1)];
    let clone = write(&format!("{first}.attachments/K1/IMG_1.webp"), 200_000, 20_000);
    let clone_of_unused = write(&format!("{first}.attachments/K1/IMG_old.png"), 700_000, 20_000);
    let changed = write(&format!("{second}.attachments/K2/IMG_3.webp"), 123_000, 19_000);
    fs::create_dir_all(format!("{second}.attachments/K1")).unwrap();
    fs::hard_link(&clone, format!("{second}.attachments/K1/IMG_1.webp")).unwrap();
    fs::hard_link(&clone_of_unused, format!("{second}.attachments/K1/IMG_old.png")).unwrap();
    // The person may have chosen this folder: what else is in it is no backup.
    for name in ["notes.sqlite", "Photos/holiday.jpg", "other.attachments/x.png"] {
        write(&place(&format!("data/backups/{name}")), 60_000, 1);
    }

    let owner = |label: &str, files: &[&String]| Owner { label: label.into(), files: files.iter().map(|file| file.to_string()).collect() };
    let missing = place("data/attachments/K3/missing.webp");
    let mut usage = Usage {
        app_dir: app.clone(),
        runtime: runtime.clone(),
        support_dir: place("data"),
        attachments_dir: place("data/attachments"),
        database_file: database,
        backup_dir: place("data/backups"),
        cache_dirs: vec![place("Caches"), place("nothing-here")],
        owners: vec![owner("K1", &[&a1, &a1_small, &a2]), owner("K2", &[&b1]), owner("K3", &[&missing])],
        thumbs: [a1_small.clone()].into(),
        ..Usage::default()
    };
    let measured = usage.measure();
    says(&measured, "app", &[("bytes", sum(&[&runtime, &page])), ("runtime", sum(&[&runtime]))]);
    says(&measured, "database", &[("bytes", sum(&[&database_files[0], &database_files[1]]))]);
    says(&measured, "caches", &[("bytes", sum(&[&cache]))]);
    says(&measured, "other", &[("bytes", sum(&[&other[0], &other[1]]))]);
    let pictures = sum(&[&a1, &a1_small, &a2, &b1, &unused]);
    says(&measured, "attachments", &[("bytes", pictures), ("files", 3.0), ("thumbBytes", sum(&[&a1_small])), ("unusedFiles", 1.0), ("unusedBytes", sum(&[&unused])), ("orderCount", 2.0)]);
    let top = list(at(&measured, "attachments"), "top");
    assert_eq!(top.iter().map(|order| picked(order, "label files")).collect::<Vec<_>>(), [r#"["K2",1]"#, r#"["K1",2]"#], "the largest first");
    let backups = sum(&[&copies[0], &copies[1], &copies[2], &changed]);
    says(&measured, "backups", &[("bytes", backups), ("sharedBytes", sum(&[&clone, &clone_of_unused, &clone, &clone_of_unused])), ("count", 2.0)]);
    assert_eq!(picked(at(&measured, "backups"), "insideData otherDisk"), "[true,false]");
    let rows = ["app", "database", "attachments", "backups", "caches", "other"].map(|part| at(&measured, part).get("bytes").unwrap().as_num().unwrap());
    assert_eq!(measured.get("total").unwrap().as_num().unwrap(), rows.iter().sum::<f64>());

    // The original is gone: the copy that is left belongs to the backups, once, however many of them link it. No app: null.
    fs::remove_file(&unused).unwrap();
    usage.app_dir = String::new();
    let later = usage.measure();
    assert_eq!(picked(&later, "app"), "[null]");
    says(&later, "backups", &[("bytes", backups + sum(&[&clone_of_unused])), ("sharedBytes", sum(&[&clone, &clone, &clone_of_unused]))]);
    says(&later, "attachments", &[("unusedFiles", 0.0)]);
}

#[test]
fn nothing_there_is_nothing() {
    let none = Folder::new().path("none");
    let inside = |name: &str| format!("{none}/{name}");
    let usage = Usage { support_dir: none.clone(), attachments_dir: inside("attachments"), database_file: inside("db.sqlite"), backup_dir: inside("backups"), ..Usage::default() };
    let measured = usage.measure();
    assert_eq!(picked(&measured, "total app"), "[0,null]");
    assert!(list(at(&measured, "attachments"), "top").is_empty());
}
