//! JavaScript regular expressions, taken over as they stand. `regress` follows ECMAScript: `\d` and `\w` are ASCII without
//! the `u` flag, `\s` is JavaScript's list, look-ahead works.

/// `regex!("^a.c$", "i")`: compiled once, on first use.
#[macro_export]
macro_rules! regex {
    ($pattern:expr) => {
        $crate::regex!($pattern, "")
    };
    ($pattern:expr, $flags:expr) => {{
        static COMPILED: std::sync::OnceLock<regress::Regex> = std::sync::OnceLock::new();
        COMPILED.get_or_init(|| regress::Regex::with_flags($pattern, $flags).expect("a pattern from the source"))
    }};
}
