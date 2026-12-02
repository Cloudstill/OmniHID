use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        static NEXT_ID: AtomicUsize = AtomicUsize::new(0);
        let created = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "omnihid-db-test-{created}-{}-{}",
            std::process::id(),
            NEXT_ID.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("webhid-directory")).unwrap();
        fs::create_dir(root.join("devices")).unwrap();
        fs::write(
            root.join("conflicts.json"),
            r#"{"schema_version":1,"conflicts":[]}"#,
        )
        .unwrap();
        fs::write(
            root.join("webhid-directory/vendors.json"),
            r#"{"schema_version":1,"entries":[]}"#,
        )
        .unwrap();
        Self(root)
    }

    fn validate(&self) -> Output {
        Command::new(env!("CARGO_BIN_EXE_omnihid-cli"))
            .arg("--db-dir")
            .arg(&self.0)
            .arg("validate-db")
            .output()
            .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn accepts_a_valid_empty_fixture() {
    let db = Fixture::new();
    assert!(db.validate().status.success());
}

#[test]
fn rejects_valid_json_with_wrong_shape_and_missing_devices_directory() {
    let db = Fixture::new();
    fs::write(db.0.join("conflicts.json"), "[]").unwrap();
    fs::remove_dir(db.0.join("devices")).unwrap();
    let result = db.validate();
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(!result.status.success(), "{stderr}");
    assert!(stderr.contains("conflicts.json"), "{stderr}");
    assert!(stderr.contains("devices"), "{stderr}");
}

#[test]
fn rejects_invalid_vid_and_usage_without_a_page() {
    let db = Fixture::new();
    fs::write(
        db.0.join("conflicts.json"),
        r#"{"schema_version":1,"conflicts":[{"vendor":"Demo","vids":["0x10000"],"driver_name":"Demo","processes":["demo.exe"],"advice":""}]}"#,
    )
    .unwrap();
    fs::write(
        db.0.join("webhid-directory/vendors.json"),
        r#"{"schema_version":1,"entries":[{"id":"demo","vendor":"Demo","label":"Demo","category":"mouse","vids":["0x1234"],"match_usage":"0x0002","url":"https://example.com","allowed_origins":["https://example.com"]}]}"#,
    )
    .unwrap();
    let result = db.validate();
    let stderr = String::from_utf8_lossy(&result.stderr);
    assert!(!result.status.success(), "{stderr}");
    assert!(stderr.contains("conflicts[0].vids"), "{stderr}");
    assert!(
        stderr.contains("match_usage requires match_usage_page"),
        "{stderr}"
    );
}

#[test]
fn rejects_intersecting_active_specs_and_accepts_disjoint_interfaces() {
    let db = Fixture::new();
    let spec = |id: &str, page: Option<u16>, usage: Option<u16>| {
        let mut rule = String::from("  - vid: 123\n    pid: 456\n");
        if let Some(value) = page {
            rule.push_str(&format!("    usage_page: {value}\n"));
        }
        if let Some(value) = usage {
            rule.push_str(&format!("    usage: {value}\n"));
        }
        format!(
            "schema_version: 1\nid: {id}\nname: Example\nvendor: Example\ncategory: mouse\nmatch_rules:\n{rule}protocol:\n  type: declarative_hid_v1\n  report_size: 8\n  commands: {{}}\n"
        )
    };

    // The selectors intersect even though neither is a subset of the other.
    let a = db.0.join("devices/a.yaml");
    let b = db.0.join("devices/b.yaml");
    fs::write(&a, spec("left", Some(1), None)).unwrap();
    fs::write(&b, spec("right", None, Some(2))).unwrap();
    let output = db.validate();
    let err = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success(), "{err}");
    for token in ["overlapping", "a.yaml", "b.yaml", "left", "right", "007B:01C8"] {
        assert!(err.contains(token), "{err}");
    }

    fs::write(&a, spec("left", Some(1), Some(1))).unwrap();
    fs::write(&b, spec("right", Some(1), Some(2))).unwrap();
    assert!(db.validate().status.success());
    fs::write(&b, spec("right", Some(2), Some(1))).unwrap();
    assert!(db.validate().status.success());
    fs::write(&b, spec("right", Some(1), Some(1))).unwrap();
    assert!(!db.validate().status.success());
}
