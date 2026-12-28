//! JavaScript's own behaviour, as far as the stored data and the answers depend on it. The expected values are Node's;
//! scripts/rust-modules-diff.js compares the same functions with Node on many more.
use ots_server::js::{JsStr, Value, json, number, uri};
use ots_server::obj;

fn parsed(text: &str) -> Value {
    json::parse(&text.into()).unwrap_or_else(|error| panic!("{text}: {}", error.0))
}

#[test]
fn json_keeps_the_order_and_the_text_node_would_write() {
    for (text, expected) in [
        // Keys that look like array positions come first, in number order.
        (r#"{"b":1,"10":2,"2":3,"a":4,"01":5}"#, r#"{"2":3,"10":2,"b":1,"a":4,"01":5}"#),
        (r#"{"a":1,"b":2,"a":3}"#, r#"{"a":3,"b":2}"#),
        ("[1.0,1e21,1e-7,-0,0.1,123456789012345680000]", "[1,1e+21,1e-7,0,0.1,123456789012345680000]"),
        (r#""\u0041\/\ud83d\u2028\u001f""#, "\"A/\\ud83d\u{2028}\\u001f\""),
        (r#""\ud83d\ude00""#, "\"😀\""),
        (r#" { "__proto__" : [ ] } "#, r#"{"__proto__":[]}"#),
    ] {
        assert_eq!(json::stringify(&parsed(text)), expected, "{text}");
    }
    assert_eq!(json::stringify_pretty(&parsed(r#"{"a":[],"b":{"c":[1]}}"#)), "{\n  \"a\": [],\n  \"b\": {\n    \"c\": [\n      1\n    ]\n  }\n}");
}

#[test]
fn json_that_is_broken_is_refused_with_nodes_words() {
    for (text, message) in [
        ("", "Unexpected end of JSON input"),
        ("{", "Expected property name or '}' in JSON at position 1 (line 1 column 2)"),
        ("[1,]", "Unexpected token ']', \"[1,]\" is not valid JSON"),
        ("{\"a\":1} x", "Unexpected non-whitespace character after JSON at position 8 (line 1 column 9)"),
        ("nul", "Unexpected end of JSON input"),
        ("nux", "Unexpected token 'x', \"nux\" is not valid JSON"),
        ("\u{feff}{}", "Unexpected token '\u{feff}', \"\u{feff}{}\" is not valid JSON"),
    ] {
        assert_eq!(json::parse(&text.into()).unwrap_err().0, *message, "{text:?}");
    }
}

#[test]
fn numbers_read_and_print_like_javascript() {
    for (x, text) in [(0.1 + 0.2, "0.30000000000000004"), (1e21, "1e+21"), (1e20, "100000000000000000000"), (1e-6, "0.000001"), (1.5e-7, "1.5e-7"), (-0.0, "0"), (f64::NAN, "NaN"), (5e-324, "5e-324")] {
        assert_eq!(number::number_to_string(x), text);
    }
    for (x, digits, text) in [(1.005, 2, "1.00"), (1.45, 1, "1.4"), (2.5, 0, "3"), (-2.5, 0, "-3"), (8.345, 2, "8.35"), (0.000001, 2, "0.00")] {
        assert_eq!(number::to_fixed(x, digits), text, "{x} with {digits} digits");
    }
    // Half goes up, also below zero.
    assert_eq!([2.5, -2.5, 0.49999999999999994, -0.4].map(number::round), [3.0, -2.0, 0.0, -0.0]);
    for (text, x) in [(" 12 ", 12.0), ("", 0.0), ("0x1F", 31.0), (".5", 0.5), ("5.", 5.0), ("-Infinity", f64::NEG_INFINITY), ("\u{a0}7\u{feff}", 7.0)] {
        assert_eq!(number::string_to_number(text), x, "{text:?}");
    }
    for text in ["1_000", "12px", "-0x1", "inf", "nan", "1e", "+"] {
        assert!(number::string_to_number(text).is_nan(), "{text:?}");
    }
}

#[test]
fn text_is_counted_and_cut_in_utf16() {
    let text = JsStr::from("a😀中");
    assert_eq!(text.len16(), 4);
    // Cut through the middle of a pair, and put together again.
    let (first, second) = (text.slice(0, 2), text.slice(2, 4));
    assert_eq!(json::stringify(&Value::Str(first.clone())), "\"a\\ud83d\"");
    assert_eq!(ots_server::text![first, second], text);
    assert_eq!(JsStr::from("\u{feff}\u{3000} x\n").trim(), *"x");
    // Sorted by UTF-16 units: a pair comes before U+FF01.
    assert!(JsStr::from("😀").cmp(&"！".into()).is_lt());
}

#[test]
fn addresses_are_decoded_strictly() {
    assert_eq!(uri::decode_component("%E4%B8%AD+%2f").unwrap(), *"中+/");
    for text in ["%", "%zz", "%ff", "%c0%80", "%ed%a0%80"] {
        assert!(uri::decode_component(text).is_none(), "{text}");
    }
    assert_eq!(uri::encode_component("a b/中'~"), "a%20b%2F%E4%B8%AD'~");
}

#[test]
fn a_missing_key_is_not_null() {
    let object = obj! { "there" => Value::Null };
    assert!(object.has("there") && !object.has("gone"));
    assert_eq!(object.get("gone"), None);
}
