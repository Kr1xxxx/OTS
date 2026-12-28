//! scripts/test-backup-attachments.js, and the rule of scripts/test-attachment-cleanup-after-save.js.
use crate::common::*;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ots_server::attachment_cleanup::{compressed_successors, replaced_originals};
use ots_server::attachments::{Attachments, available_file_name, safe_file_part};
use ots_server::backup_attachments::Copier;
use ots_server::tinify::Tinify;
use ots_server::{node, obj};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn morning() -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(1_577_869_200)
}

struct Place(Folder);

impl Place {
    fn write(&self, relative: &str, text: &str, at: SystemTime) {
        let file = self.live(relative);
        fs::create_dir_all(node::dirname(&file)).unwrap();
        fs::write(&file, text).unwrap();
        fs::File::options().write(true).open(&file).unwrap().set_modified(at).unwrap();
    }

    fn live(&self, relative: &str) -> String {
        self.0.path(&format!("attachments/{relative}"))
    }

    fn kept(&self, backup: &str, relative: &str) -> String {
        self.0.path(&format!("backups/{backup}.attachments/{relative}"))
    }

    /// What the server does for one backup: every picture into the backup's own folder. Returns cloned, linked, copied.
    fn back_up(&self, backup: &str, files: &[&str], mut copier: Copier) -> [usize; 3] {
        for relative in files {
            let target = self.kept(backup, relative);
            fs::create_dir_all(node::dirname(&target)).unwrap();
            copier.place(&self.live(relative), &target, relative).unwrap();
        }
        [copier.cloned, copier.linked, copier.copied]
    }

    fn after(&self, backup: &str) -> Copier {
        Copier::without_clones(self.0.path(&format!("backups/{backup}.attachments")))
    }

    fn text(&self, backup: &str, relative: &str) -> String {
        fs::read_to_string(self.kept(backup, relative)).unwrap()
    }
}

#[test]
fn a_backup_shares_what_the_one_before_has() {
    let place = Place(Folder::new());
    let inode = |file: &str| fs::metadata(file).unwrap().ino();
    let (photo, thumb, invoice) = ("o1/photo.webp", "o1/photo-thumb.webp", "o2/invoice.png");
    place.write(photo, "photo-bytes", morning());
    place.write(thumb, "thumb", morning());

    // The first one has nothing to share with. A copy keeps the time of its source, so the next backup knows it again.
    assert_eq!(place.back_up("b1", &[photo, thumb], Copier::without_clones(String::new())), [0, 0, 2]);
    let copy = fs::metadata(place.kept("b1", photo)).unwrap();
    assert_eq!((copy.modified().unwrap(), copy.mode() & 0o777), (morning(), 0o600));
    assert_eq!(place.text("b1", photo), "photo-bytes");
    assert_ne!(copy.ino(), inode(&place.live(photo)), "never a link to the picture itself");

    place.write(invoice, "invoice", morning() + Duration::from_secs(3600));
    assert_eq!(place.back_up("b2", &[photo, thumb, invoice], place.after("b1")), [0, 2, 1]);
    assert_eq!(inode(&place.kept("b2", photo)), inode(&place.kept("b1", photo)));
    fs::remove_dir_all(place.0.path("backups/b1.attachments")).unwrap();
    assert_eq!(place.text("b2", photo), "photo-bytes", "each is complete without the older one");

    // Another file under the name of one that is gone: the same size with another time, the same time with another size.
    place.write(photo, "PHOTO-BYTES", morning() + Duration::from_secs(24 * 3600));
    place.write(thumb, "thumb+", morning());
    assert_eq!(place.back_up("b3", &[photo, thumb, invoice], place.after("b2")), [0, 1, 2]);
    assert_eq!((place.text("b3", photo), place.text("b2", photo)), ("PHOTO-BYTES".into(), "photo-bytes".into()));

    assert_eq!(place.back_up("b4", &[invoice], place.after("nowhere")), [0, 0, 1]);

    // As the app does it: a disk that can clone does so for every file, another one is asked once.
    let real = place.back_up("b5", &[photo, invoice], Copier::new(place.0.path("backups/b3.attachments")));
    assert!(real == [2, 0, 0] || real == [0, 2, 0], "{real:?}");
    assert_eq!((place.text("b5", photo), place.text("b5", invoice)), ("PHOTO-BYTES".into(), "invoice".into()));
    assert_ne!(inode(&place.kept("b5", photo)), inode(&place.live(photo)));
}

#[test]
fn times_may_be_rounded() {
    let place = Place(Folder::new());
    for (index, (off_by_ms, shared)) in [(999, true), (1999, true), (2000, false)].into_iter().enumerate() {
        let name = format!("{index}.png");
        place.write(&name, "bytes", morning());
        place.back_up("old", &[&name], Copier::without_clones(String::new()));
        let kept = fs::File::options().write(true).open(place.kept("old", &name)).unwrap();
        kept.set_modified(morning() + Duration::from_millis(off_by_ms)).unwrap();
        assert_eq!(place.back_up("new", &[&name], place.after("old"))[1] == 1, shared, "{off_by_ms}");
    }
}

#[test]
fn originals_replaced_by_their_compressed_copy() {
    let original = r#""name":"K1-1","time":"2026-10-01 10:00""#;
    let compressed = format!(r#"{{{original},"fileUrl":"/attachments/K1/K1-1-1.webp","compressed":true}}"#);
    let backup = format!(
        r#"[{{"id":"o1","attachments":[{{{original},"fileUrl":"/attachments/K1/K1-1.png","thumbUrl":"/attachments/K1/K1-1-thumb.webp"}},
            {{"name":"K1-2","time":"2026-10-01 10:00","fileUrl":"/attachments/K1/K1-2.png"}},{{"name":"PI","time":"2026-10-01 10:00","link":"https://example.com/pi"}}]}},
            {{"id":"o2","attachments":[{{{original},"fileUrl":"/attachments/K2/K1-1.png"}}]}}]"#
    );
    let replaced = |attachments: &str, backup: &str| {
        let current = value(&format!(r#"[{{"id":"o1","attachments":[{attachments}]}}]"#));
        let urls = replaced_originals(&compressed_successors(current.as_arr().unwrap().iter()), value(backup).as_arr().unwrap().iter());
        urls.iter().map(ToString::to_string).collect::<Vec<_>>().join(" ")
    };
    // Only the same picture of the same order: not one the person deleted, not another order's, no link.
    assert_eq!(replaced(&compressed, &backup), "/attachments/K1/K1-1.png /attachments/K1/K1-1-thumb.webp");
    let same_file = format!(r#"{{{original},"fileUrl":"/attachments/K1/K1-1.png","compressed":true}}"#);
    assert_eq!(replaced(&same_file, &backup), "", "marked where it was");
    assert_eq!(replaced(&compressed, &format!(r#"[{{"id":"o1","attachments":[{same_file}]}}]"#)), "", "the backup has a compressed one");
    let without_time = r#"[{"id":"o1","attachments":[{"name":"K1-1","time":"","fileUrl":"/attachments/K1/K1-1.png"}]}]"#;
    assert_eq!(replaced(&compressed, without_time), "");
}

#[test]
fn an_address_never_leads_out_of_the_folder() {
    let attachments = Attachments::new("/data/attachments");
    let target = |url: &str| attachments.target(&url.into());
    assert_eq!(target("/attachments/K1/%E5%9B%BE%201.png?x=1").unwrap(), "/data/attachments/K1/图 1.png");
    assert_eq!(target("http://example.com/attachments/a.png").unwrap(), "/data/attachments/a.png", "only the path counts");
    for url in ["/attachments/../secrets/a", "/other/a.png", "/attachments/%zz", "", "attachments"] {
        invalid(target(url), "unsupported attachment url");
    }
    for url in ["/attachments/%2e%2e%2fsecrets/a", "/attachments/a/..%2f..%2f..%2fetc/passwd", "/attachments/%2Fetc/passwd", "/attachments/", "/attachments/..%2fattachments-2/a"] {
        invalid(target(url), "unsupported attachment path");
    }
}

#[test]
fn names_of_pictures() {
    for (given, name) in [("PI 图片 1", "PI-1"), ("Ａ①ﬁ", "A1fi"), ("..", "file"), ("--", "file"), ("", "file"), ("a/b\\c", "a-b-c")] {
        assert_eq!(safe_file_part(&given.into()), name, "{given}");
    }
    assert_eq!(safe_file_part(&"x".repeat(90).as_str().into()).len(), 80);
    let folder = Folder::new();
    for name in ["a.png", "a-2.png"] {
        assert_eq!(available_file_name(&folder.path(""), "a", "png"), name);
        fs::write(folder.path(name), "x").unwrap();
    }
    assert_eq!(available_file_name(&folder.path(""), "a", "png"), "a-3.png");
}

#[test]
fn pictures_of_the_same_name_at_the_same_moment_keep_a_file_each() {
    let folder = Folder::new();
    let attachments = Attachments::new(&folder.path("attachments"));
    let tinify = Tinify::new(folder.path("no-key"), "https://unused.example.com/shrink".into());
    // Each stored file and what has to be in it.
    let upload = &|content: String| {
        let data = format!("data:image/png;base64,{}", STANDARD.encode(&content));
        let body = obj! { "orderId" => "K1", "fileName" => "x.png", "data" => &data, "thumbData" => &data, "compressed" => true };
        let answer = attachments.save(&body, &tinify).unwrap();
        ["fileUrl", "thumbUrl"].map(|part| (folder.path(string(&answer, part).trim_start_matches('/')), content.clone()))
    };
    let stored: Vec<_> = std::thread::scope(|scope| {
        let threads: Vec<_> = (0..8).map(|thread| scope.spawn(move || (0..40).flat_map(|turn| upload(format!("{thread} {turn} ").repeat(500))).collect::<Vec<_>>())).collect();
        threads.into_iter().flat_map(|thread| thread.join().unwrap()).collect()
    });
    assert_eq!(fs::read_dir(folder.path("attachments/K1")).unwrap().count(), stored.len());
    for (file, content) in stored {
        assert_eq!(fs::read_to_string(&file).unwrap(), content, "{file}");
    }
}
