//! The ledger part of scripts/test-ai-usage.js. What the AI chat records comes with the chat itself (R3).
use crate::common::*;
use ots_server::ai_usage::{AiUsage, Call};
use ots_server::js::Value;
use std::os::unix::fs::PermissionsExt;

const HERE: &str = "https://openrouter.ai/api/v1";

#[test]
fn what_calls_cost() {
    let folder = Folder::new();
    let file = folder.path("usage.json");
    let ledger = AiUsage::new(&file);
    assert_eq!(picked(&ledger.read("", "", "").unwrap(), "totalCostUsd totalCalls"), "[0,0]");
    let record = |base_url: &str, model: &str, purpose: &str, success: bool, data: &str| {
        ledger.record(&Call { base_url, model, purpose, success, test_only: false, duration_ms: 1200.0, data: Some(&value(data)) }).unwrap();
    };
    let first = r#"{"id":"gen-a","model":"model-a","usage":{"cost":0.01,"prompt_tokens":20,"completion_tokens":10},"messages":["PRIVATE_INPUT"],"apiKey":"PRIVATE_KEY"}"#;
    record(HERE, "model-a", "customer", true, first);
    record(HERE, "model-a", "customer", true, first);
    record(HERE, "model-a", "test", true, r#"{"id":"gen-b","usage":{"cost":0.02}}"#);
    record(HERE, "model-a", "customer", false, r#"{"id":"gen-c","usage":{"cost":null}}"#);
    record("https://other.example/v1", "model-a", "customer", true, r#"{"id":"gen-d","usage":{"cost":99}}"#);
    record(HERE, "free", "customer", true, r#"{"id":"gen-e","usage":{"cost":0}}"#);

    let ledger_file = object(&std::fs::read_to_string(&file).unwrap());
    assert_eq!(ledger_file.get("startedAt"), list(&ledger_file, "records")[0].get("time"), "when the first call was made");
    let all = AiUsage::new(&file).read("1", "", "").unwrap();
    assert_eq!(picked(&all, "totalCostUsd totalCalls unknownCostCalls pages"), "[0.03,5,2,1]", "known costs count once per generation");
    let chosen = ledger.read("1", "model-a", "openrouter.ai").unwrap();
    assert_eq!(picked(&chosen, "totalCostUsd totalCalls unknownCostCalls"), "[0.03,3,1]", "not the other endpoint's or model's");
    assert!(list(&chosen, "records").iter().all(|row| picked(row, "model endpointHost") == r#"["model-a","openrouter.ai"]"#));
    assert_eq!(list(&chosen, "models").len(), 3, "the models of the whole ledger");
    assert_eq!(picked(&ledger.read("", "free", "openrouter.ai").unwrap(), "totalCostUsd totalCalls"), "[0,1]");
    assert_eq!(picked(&ledger.read("", "not-yet-used", "openrouter.ai").unwrap(), "totalCalls"), "[0]");

    let text = std::fs::read_to_string(&file).unwrap();
    assert!(!text.contains("PRIVATE_INPUT") && !text.contains("PRIVATE_KEY"), "no customer text and no key in the ledger");
    assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);

    for number in 0..18 {
        record(HERE, "free", "order", true, &format!(r#"{{"id":"gen-more-{number}"}}"#));
    }
    let pages = ["1", "2", "3", "x"].map(|page| ledger.read(page, "", "").unwrap());
    assert_eq!(pages.each_ref().map(|page| (list(page, "records").len(), page.get("pages").map(Value::to_number))), [(20, Some(2.0)), (3, Some(2.0)), (3, Some(2.0)), (20, Some(2.0))]);
}

#[test]
fn a_broken_ledger_is_not_started_anew() {
    let folder = Folder::new();
    let file = folder.path("usage.json");
    for broken in ["broken ledger", r#"{"version":2,"records":[]}"#, r#"{"version":1,"records":[{"id":5}]}"#] {
        std::fs::write(&file, broken).unwrap();
        assert!(AiUsage::new(&file).read("", "", "").is_err());
        assert!(AiUsage::new(&file).record(&Call { base_url: HERE, model: "m", ..Call::default() }).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), broken);
    }
}
