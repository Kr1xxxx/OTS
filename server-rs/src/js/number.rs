//! Numbers the way JavaScript writes, reads and rounds them. A JavaScript number is always an f64.
use super::string::js_trim;

/// `String(x)`
pub fn number_to_string(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if x == 0.0 {
        return "0".into();
    }
    if x.fract() == 0.0 && x.abs() < 1e15 {
        return (x as i64).to_string();
    }
    // As few digits as still give this number back, and of those texts the closest, a tie going to the even digit. Rust's
    // own shortest text sends such a tie up.
    let shortest = format!("{:e}", x.abs());
    let count = shortest.bytes().take_while(|b| *b != b'e').filter(u8::is_ascii_digit).count();
    let text = format!("{:.*e}", count - 1, x.abs());
    let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let count = digits.len() as i32;
    let point = exponent.parse::<i32>().unwrap_or(0) + 1;
    let body = if count <= point && point <= 21 {
        format!("{digits}{}", "0".repeat((point - count) as usize))
    } else if 0 < point && point <= 21 {
        format!("{}.{}", &digits[..point as usize], &digits[point as usize..])
    } else if -6 < point && point <= 0 {
        format!("0.{}{digits}", "0".repeat(-point as usize))
    } else {
        let sign = if point > 0 { '+' } else { '-' };
        let rest = if count > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{rest}e{sign}{}", &digits[..1], (point - 1).abs())
    };
    if x < 0.0 { format!("-{body}") } else { body }
}

/// `x.toFixed(digits)`: a tie goes up (away from zero for a negative number), and only a true tie is one: 1.005 is less.
pub fn to_fixed(x: f64, digits: usize) -> String {
    if !x.is_finite() || x.abs() >= 1e21 {
        return number_to_string(x);
    }
    let size = x.abs();
    // Rust rounds the exact value and sends a tie to the even neighbour. x is a tie exactly when x * 2^(digits+1) is odd;
    // its text with one digit more then ends in a 5 that is exact.
    let doubled = size * 2f64.powi(digits as i32 + 1);
    let body = if doubled.fract() == 0.0 && doubled % 2.0 == 1.0 {
        let exact = format!("{:.*}", digits + 1, size);
        one_more(exact[..exact.len() - 1].trim_end_matches('.'))
    } else {
        format!("{size:.digits$}")
    };
    if x < 0.0 { format!("-{body}") } else { body }
}

/// Adds one to the last digit of a decimal text.
fn one_more(text: &str) -> String {
    let mut digits = text.as_bytes().to_vec();
    for digit in digits.iter_mut().rev() {
        match digit {
            b'9' => *digit = b'0',
            b'.' => {}
            _ => {
                *digit += 1;
                return String::from_utf8(digits).unwrap_or_default();
            }
        }
    }
    format!("1{}", String::from_utf8(digits).unwrap_or_default())
}

/// `Math.round(x)`: a tie goes towards plus infinity.
pub fn round(x: f64) -> f64 {
    let floor = x.floor();
    (if x - floor >= 0.5 { floor + 1.0 } else { floor }).copysign(x)
}

/// `Number(text)`
pub fn string_to_number(text: &str) -> f64 {
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    if let Some((prefix, digits)) = text.split_at_checked(2) {
        let radix = match prefix {
            "0x" | "0X" => 16,
            "0o" | "0O" => 8,
            "0b" | "0B" => 2,
            _ => 0,
        };
        if radix > 0 {
            return integer_in(digits, radix);
        }
    }
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    if unsigned == "Infinity" {
        return if text.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY };
    }
    if decimal_length(unsigned) != unsigned.len() {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

/// How much of the start of `text` is a decimal number without a sign: `12`, `12.`, `.5`, `1.5e-3`.
fn decimal_length(text: &str) -> usize {
    let bytes = text.as_bytes();
    let digits = |from: usize| bytes[from..].iter().take_while(|b| b.is_ascii_digit()).count();
    let whole = digits(0);
    let mut end = whole;
    let mut fraction = 0;
    if bytes.get(end) == Some(&b'.') {
        fraction = digits(end + 1);
        if whole + fraction > 0 {
            end += 1 + fraction;
        }
    }
    if whole + fraction == 0 {
        return 0;
    }
    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(bytes.get(end + 1), Some(b'+' | b'-')));
        let exponent = digits((end + 1 + sign).min(bytes.len()));
        if exponent > 0 {
            end += 1 + sign + exponent;
        }
    }
    end
}

fn integer_in(digits: &str, radix: u32) -> f64 {
    if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
        return f64::NAN;
    }
    // Exact up to 2^53; above that only the last digit may differ from JavaScript.
    digits.chars().fold(0f64, |sum, c| sum * radix as f64 + c.to_digit(radix).unwrap_or(0) as f64)
}

/// `Number.parseInt(text, 10)`
pub fn parse_int(text: &str) -> f64 {
    let text = js_trim(text);
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    let digits = &unsigned[..unsigned.bytes().take_while(u8::is_ascii_digit).count()];
    let size = digits.parse().unwrap_or(f64::NAN);
    if text.starts_with('-') { -size } else { size }
}

pub fn is_integer(x: f64) -> bool {
    x.is_finite() && x.fract() == 0.0
}

/// `Number.isSafeInteger(x)`
pub fn is_safe_integer(x: f64) -> bool {
    is_integer(x) && x.abs() <= 9007199254740991.0
}

/// `x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })` for a finite number: rounded from its
/// shortest decimal form, half away from zero, so 1.005 gives 1.01 where `toFixed` gives 1.00.
pub fn with_cents(x: f64) -> String {
    let shortest = format!("{:e}", x.abs());
    let (digits, exponent) = shortest.split_once('e').unwrap_or((&shortest, "0"));
    let digits = digits.replace('.', "");
    // The digits up to the cents, as a whole number of them.
    let whole = exponent.parse::<i32>().unwrap_or(0) + 1;
    let kept = whole + 2;
    let digit = |at: i32| digits.as_bytes().get(usize::try_from(at).unwrap_or(usize::MAX)).copied().unwrap_or(b'0');
    let mut cents: Vec<u8> = (0..kept.max(0)).map(digit).collect();
    if kept >= 0 && digit(kept) >= b'5' {
        let mut at = cents.len();
        loop {
            if at == 0 {
                cents.insert(0, b'1');
                break;
            }
            at -= 1;
            if cents[at] < b'9' {
                cents[at] += 1;
                break;
            }
            cents[at] = b'0';
        }
    }
    while cents.len() < 3 {
        cents.insert(0, b'0');
    }
    let text = String::from_utf8(cents).unwrap_or_default();
    let (units, cents) = text.split_at(text.len() - 2);
    let mut grouped = String::new();
    for (index, digit) in units.chars().enumerate() {
        if index > 0 && (units.len() - index) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(digit);
    }
    format!("{}{grouped}.{cents}", if x.is_sign_negative() { "-" } else { "" })
}
