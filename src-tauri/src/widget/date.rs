//! Pure civil ISO-8601 (`YYYY-MM-DD`) date arithmetic with overflow protection.

const MIN_YEAR: i64 = 1;
const MAX_YEAR: i64 = 9999;

/// Howard Hinnant's civil-date to days-since-1970-01-01 conversion.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Inverse of `days_from_civil`.
pub(super) fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + if m <= 2 { 1 } else { 0 }, m, d)
}

pub fn parse_iso_days(date: &str) -> Result<i64, String> {
    let mut parts = date.split('-');
    let y: i64 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("日期格式不正确：{date}"))?;
    let m: i64 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("日期格式不正确：{date}"))?;
    let d: i64 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("日期格式不正确：{date}"))?;
    if parts.next().is_some()
        || !(MIN_YEAR..=MAX_YEAR).contains(&y)
        || !(1..=12).contains(&m)
        || !(1..=31).contains(&d)
    {
        return Err(format!("日期格式不正确：{date}"));
    }
    let days = days_from_civil(y, m, d);
    let (ry, rm, rd) = civil_from_days(days);
    if (ry, rm, rd) != (y, m, d) {
        return Err(format!("日期格式不正确：{date}"));
    }
    Ok(days)
}

pub fn format_iso_days(days: i64) -> Result<String, String> {
    let min_days = days_from_civil(MIN_YEAR, 1, 1);
    let max_days = days_from_civil(MAX_YEAR, 12, 31);
    if !(min_days..=max_days).contains(&days) {
        return Err("日期超出支持范围".into());
    }
    let (y, m, d) = civil_from_days(days);
    Ok(format!("{y:04}-{m:02}-{d:02}"))
}

pub fn shift_date(date: &str, delta_days: i64) -> Result<String, String> {
    let base = parse_iso_days(date)?;
    let shifted = base
        .checked_add(delta_days)
        .ok_or_else(|| "日期超出支持范围".to_string())?;
    format_iso_days(shifted)
}

pub fn days_between(from: &str, to: &str) -> Result<i64, String> {
    let a = parse_iso_days(from)?;
    let b = parse_iso_days(to)?;
    b.checked_sub(a)
        .ok_or_else(|| "日期超出支持范围".to_string())
}
