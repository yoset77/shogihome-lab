//! `.env` formatting, upsert, and merge.
//!
//! Decoding and parsing are re-exported from `shogihome-env-file`, shared
//! with the wrapper. Saved values must also round-trip through the server's
//! Node `parseEnv` reader. In particular, values containing `#` are quoted
//! because Node also strips hashes without a preceding space.
//!
//! Formatting tries bare, single-quoted, then double-quoted values, checking
//! each candidate with the shared parser. Node round-trips are covered by
//! integration tests. Unrepresentable values fail before any file is touched.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::error::LauncherError;

pub use shogihome_env_file::{
    copy_file_atomic, decode_env_bytes, is_valid_key, parse_env, read_env_file,
    strip_export_prefix, write_atomic, UTF8_SIG,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnvValue {
    Str(String),
    Int(i64),
    Bool(bool),
}

/// Typed read mirroring `load_env_value`, with the bool/int bug fixed:
/// booleans are detected before integers (`"true"` with a `false` default
/// must read back `true`).
pub fn load_env_value(content: &str, key: &str, default: EnvValue) -> EnvValue {
    let map = parse_env(content);
    let raw = match map.get(key) {
        Some(v) => v,
        None => return default,
    };
    match default {
        EnvValue::Bool(_) => match raw.trim().to_lowercase().as_str() {
            "true" | "1" | "yes" | "on" => EnvValue::Bool(true),
            "false" | "0" | "no" | "off" | "" => EnvValue::Bool(false),
            _ => default,
        },
        EnvValue::Int(_) => match raw.trim().parse::<i64>() {
            Ok(n) => EnvValue::Int(n),
            Err(_) => default,
        },
        EnvValue::Str(_) => EnvValue::Str(raw.clone()),
    }
}

/// Lookup an already-exported process variable with the platform's name
/// semantics: case-insensitive on Windows (like Node's `process.env` on the
/// main thread), case-sensitive elsewhere. An exact-case match always wins;
/// on Windows a real process environment cannot hold two names that differ
/// only by case, so any remaining tie is broken deterministically by key
/// order and only matters for hand-built test maps.
pub fn parent_lookup<'a>(parent: &'a HashMap<String, String>, key: &str) -> Option<&'a String> {
    parent_lookup_with(parent, key, cfg!(windows))
}

/// Same as [`parent_lookup`] with an explicit case-sensitivity switch so
/// Windows behavior is testable on every platform.
pub fn parent_lookup_with<'a>(
    parent: &'a HashMap<String, String>,
    key: &str,
    case_insensitive: bool,
) -> Option<&'a String> {
    if let Some(value) = parent.get(key) {
        return Some(value);
    }
    if !case_insensitive {
        return None;
    }
    let mut best: Option<&'a String> = None;
    let mut best_key: Option<&str> = None;
    for (name, value) in parent {
        if name.eq_ignore_ascii_case(key) && best_key.is_none_or(|b| name.as_str() < b) {
            best = Some(value);
            best_key = Some(name.as_str());
        }
    }
    best
}

/// Overlay parent values onto a resolved file map, preserving the file's key
/// casing. Keys absent from the file are left alone: the supervised children
/// inherit the parent process environment, so parent-only keys already reach
/// them without an explicit snapshot entry.
pub fn overlay_parent_vars(
    resolved: &mut HashMap<String, String>,
    parent: &HashMap<String, String>,
) {
    overlay_parent_vars_with(resolved, parent, cfg!(windows));
}

/// Same as [`overlay_parent_vars`] with an explicit case-sensitivity switch
/// so Windows behavior is testable on every platform.
pub fn overlay_parent_vars_with(
    resolved: &mut HashMap<String, String>,
    parent: &HashMap<String, String>,
    case_insensitive: bool,
) {
    let keys: Vec<String> = resolved.keys().cloned().collect();
    for key in keys {
        if let Some(value) = parent_lookup_with(parent, &key, case_insensitive) {
            resolved.insert(key, value.clone());
        }
    }
}

/// Render a value so the wrapper and Node `parseEnv` read it back
/// identically. Errors before writing when no representation round-trips.
pub fn format_env_value(key: &str, value: &str) -> Result<String, LauncherError> {
    if value.contains('\n') || value.contains('\r') {
        return Err(LauncherError::msg(format!(
            "Value for '{key}' must not contain newlines"
        )));
    }
    let mut candidates = Vec::new();
    if !value.contains('#')
        && value == value.trim()
        && !matches!(value.chars().next(), Some('\'' | '"' | '`'))
    {
        candidates.push(value.to_string());
    }
    // Single quotes keep Windows paths literal; Node never unescapes them.
    for quote in ['\'', '"'] {
        if !value.contains(quote) {
            candidates.push(format!("{quote}{value}{quote}"));
        }
    }
    for candidate in candidates {
        let parsed = parse_env(&format!("{key}={candidate}\n"));
        if parsed.get(key).map(String::as_str) == Some(value) {
            return Ok(candidate);
        }
    }
    Err(LauncherError::msg(format!(
        "Value for '{key}' cannot be represented consistently in wrapper and Node .env files"
    )))
}

#[derive(Debug)]
struct Entry {
    line: String,
    key: Option<String>,
    commented: bool,
}

/// Return the assignment body of a commented-out entry, if the line is one.
///
/// `#+` followed by optional whitespace (or containing `=`) marks a
/// commented entry; ordinary prose after `#` is not treated as one.
fn commented_entry_body(line: &str) -> Option<&str> {
    let stripped = line.trim();
    let after = stripped.strip_prefix('#')?;
    let after_hashes = after.trim_start_matches('#');
    if after_hashes.is_empty()
        || after_hashes.starts_with(char::is_whitespace)
        || after_hashes.contains('=')
    {
        Some(after_hashes.trim_start())
    } else {
        None
    }
}

fn split_entries(content: &str) -> (Vec<Entry>, std::collections::HashSet<String>) {
    let mut entries = Vec::new();
    let mut active = std::collections::HashSet::new();
    for line in content.split_inclusive('\n') {
        let stripped = line.trim();
        let (rest, commented) = match commented_entry_body(line) {
            Some(rest) => (rest, true),
            None => (stripped, false),
        };
        let mut key = None;
        if commented || !stripped.starts_with('#') {
            // Single scanner shared with `parse_env`: `export ` and
            // `export\t` (plus extra whitespace) all count as active.
            let body = strip_export_prefix(rest);
            if let Some(eq) = body.find('=') {
                let candidate = body[..eq].trim();
                if is_valid_key(candidate) {
                    key = Some(candidate.to_string());
                }
            }
        }
        if let Some(ref k) = key {
            if !commented {
                active.insert(k.clone());
            }
        }
        entries.push(Entry {
            line: line.to_string(),
            key,
            commented,
        });
    }
    // Trailing content without newline forms one last entry.
    if !content.ends_with('\n') && !content.is_empty() {
        // Already covered: split_inclusive yields the tail as an entry.
    }
    (entries, active)
}

/// Update keys while preserving comments and unknown lines.
///
/// - Every active `KEY=` line is replaced in place at the first occurrence;
///   later active duplicates are dropped (dedup).
/// - A commented `# KEY=` line is activated only when no active definition
///   exists.
/// - Missing keys are appended. The file is written back as UTF-8 via a
///   temporary file + rename. Empty updates touch nothing.
pub fn upsert_env_values(
    path: &Path,
    updates: &HashMap<String, String>,
) -> Result<(), LauncherError> {
    if updates.is_empty() {
        return Ok(());
    }
    let mut formatted = HashMap::new();
    for (key, value) in updates {
        formatted.insert(key.clone(), format_env_value(key, value)?);
    }

    let content = read_env_file(path)
        .map_err(|e| LauncherError::io(format!("reading {}", path.display()), e))?;
    let (entries, active_keys) = split_entries(&content);
    let mut remaining = formatted.clone();
    let mut out: Vec<String> = Vec::new();

    for entry in &entries {
        match &entry.key {
            Some(key) if formatted.contains_key(key) => {
                if entry.commented && active_keys.contains(key) {
                    out.push(entry.line.clone());
                } else if let Some(rep) = remaining.remove(key) {
                    out.push(format!("{key}={rep}\n"));
                } else if entry.commented {
                    out.push(entry.line.clone());
                }
                // else: later active duplicate → dropped (dedup).
            }
            _ => out.push(entry.line.clone()),
        }
    }
    if !remaining.is_empty() {
        if let Some(last) = out.last_mut() {
            if !last.ends_with('\n') {
                last.push('\n');
            }
        }
        // Deterministic order for tests: sorted by key.
        let mut rest: Vec<_> = remaining.into_iter().collect();
        rest.sort_by(|a, b| a.0.cmp(&b.0));
        for (key, rep) in rest {
            out.push(format!("{key}={rep}\n"));
        }
    }

    write_atomic(path, out.join("").as_bytes())
        .map_err(|e| LauncherError::io(format!("writing {}", path.display()), e))
}

fn split_line_ending(line: &str) -> (&str, &str) {
    if let Some(body) = line.strip_suffix("\r\n") {
        (body, "\r\n")
    } else if let Some(body) = line.strip_suffix('\n') {
        (body, "\n")
    } else {
        (line, "")
    }
}

/// Keys that the old file defines only in commented-out lines.
///
/// Active keys come exclusively from the parser's `old_values`, so syntax
/// the line scanner interprets differently cannot enable a disabled setting.
fn old_commented_keys(old_content: &str, old_values: &HashMap<String, String>) -> HashSet<String> {
    let (entries, _) = split_entries(old_content);
    let mut keys = HashSet::new();
    for entry in entries {
        let Some(key) = entry.key else {
            continue;
        };
        if entry.commented && !old_values.contains_key(&key) {
            keys.insert(key);
        }
    }
    keys
}

fn replace_assignment_value(body: &str, value: &str) -> String {
    match body.find('=') {
        Some(eq) => format!("{}{}", &body[..=eq], value),
        None => body.to_string(),
    }
}

/// Merge values and key states from an old file onto a new template.
///
/// Template comments, ordering and keys absent from the old file are kept.
/// A key present in the old file keeps its active/commented state, and active
/// keys also keep their value; keys removed from the template are not carried
/// over.
pub(crate) fn merge_env_content(
    old_content: &str,
    old_values: &HashMap<String, String>,
    new_content: &str,
) -> Result<String, LauncherError> {
    let old_commented = old_commented_keys(old_content, old_values);
    let (new_entries, _) = split_entries(new_content);
    let mut merged = String::with_capacity(new_content.len());
    for entry in &new_entries {
        let Some(key) = entry.key.as_deref() else {
            merged.push_str(&entry.line);
            continue;
        };
        if let Some(old) = old_values.get(key) {
            let formatted = format_env_value(key, old)?;
            let (_, eol) = split_line_ending(&entry.line);
            let body = if entry.commented {
                commented_entry_body(&entry.line).unwrap_or_else(|| entry.line.trim())
            } else {
                split_line_ending(&entry.line).0
            };
            merged.push_str(&replace_assignment_value(body, &formatted));
            merged.push_str(eol);
        } else if !entry.commented && old_commented.contains(key) {
            let (body, eol) = split_line_ending(&entry.line);
            merged.push_str("# ");
            merged.push_str(body);
            merged.push_str(eol);
        } else {
            merged.push_str(&entry.line);
        }
    }
    Ok(merged)
}

/// Merge an old user file onto a new template file (ported from
/// `smart_merge_env`): the new file wins structurally, while keys present in
/// the old file retain their active/commented state and active keys retain
/// their value. Old-only keys are dropped.
pub fn smart_merge_env(
    old_path: &Path,
    new_path: &Path,
    dest_path: &Path,
) -> Result<(), LauncherError> {
    let old_content = read_env_file(old_path)
        .map_err(|e| LauncherError::io(format!("reading {}", old_path.display()), e))?;
    if old_content.is_empty() && !old_path.exists() {
        if new_path != dest_path && new_path.exists() {
            let bytes = std::fs::read(new_path)
                .map_err(|e| LauncherError::io(format!("reading {}", new_path.display()), e))?;
            std::fs::write(dest_path, bytes)
                .map_err(|e| LauncherError::io(format!("writing {}", dest_path.display()), e))?;
        }
        return Ok(());
    }
    let old_values = parse_env(&old_content);
    if !new_path.exists() {
        if old_path != dest_path {
            std::fs::write(
                dest_path,
                decode_env_bytes(&std::fs::read(old_path).map_err(|e| {
                    LauncherError::io(format!("reading {}", old_path.display()), e)
                })?)
                .as_bytes(),
            )
            .map_err(|e| LauncherError::io(format!("writing {}", dest_path.display()), e))?;
        }
        return Ok(());
    }
    let new_content = std::fs::read_to_string(new_path)
        .map_err(|e| LauncherError::io(format!("reading {}", new_path.display()), e))?;
    let merged = merge_env_content(&old_content, &old_values, &new_content)?;
    write_atomic(dest_path, merged.as_bytes())
        .map_err(|e| LauncherError::io(format!("writing {}", dest_path.display()), e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bool_before_int_fix() {
        // Regression: default False + "true" must read True.
        assert_eq!(
            load_env_value("TRUST_PROXY=true\n", "TRUST_PROXY", EnvValue::Bool(false)),
            EnvValue::Bool(true)
        );
        assert_eq!(
            load_env_value("PORT=abc\n", "PORT", EnvValue::Int(0)),
            EnvValue::Int(0)
        );
        assert_eq!(
            load_env_value("PORT=8140\n", "PORT", EnvValue::Int(0)),
            EnvValue::Int(8140)
        );
    }

    #[test]
    fn format_special_values() {
        assert_eq!(format_env_value("K", "C:/kifu").unwrap(), "C:/kifu");
        assert_eq!(
            format_env_value("K", "C:/Shogi #1/kifu").unwrap(),
            "'C:/Shogi #1/kifu'"
        );
        assert_eq!(format_env_value("K", "abc#def").unwrap(), "'abc#def'");
        assert_eq!(format_env_value("K", "a'b #c").unwrap(), "\"a'b #c\"");
        assert_eq!(format_env_value("K", "").unwrap(), "");
        assert!(format_env_value("K", "both'\"#quotes").is_err());
        assert!(format_env_value("K", "a\nb").is_err());
    }

    #[test]
    fn upsert_replaces_dedups_and_activates() {
        let dir = std::env::temp_dir().join(format!("upsert-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(".env");
        std::fs::write(
            &path,
            "# PORT=8140\nPORT=9000\nexport FOO=1\nPORT=9001\n# PORT=8000\nCUSTOM=keep\n",
        )
        .unwrap();
        upsert_env_values(
            &path,
            &HashMap::from([("PORT".to_string(), "9999".to_string())]),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "# PORT=8140\nPORT=9999\nexport FOO=1\n# PORT=8000\nCUSTOM=keep\n"
        );
        // export counts as active; FOO untouched.
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("export FOO=1"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upsert_activates_comment_when_no_active() {
        let dir = std::env::temp_dir().join(format!("upsert2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(".env");
        std::fs::write(&path, "# REMOTE_ENGINE_PORT=4082\n").unwrap();
        upsert_env_values(
            &path,
            &HashMap::from([("REMOTE_ENGINE_PORT".to_string(), "5000".to_string())]),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "REMOTE_ENGINE_PORT=5000\n"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upsert_appends_and_normalizes_newline() {
        let dir = std::env::temp_dir().join(format!("upsert3-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(".env");
        std::fs::write(&path, "PORT=8140").unwrap();
        upsert_env_values(
            &path,
            &HashMap::from([("BIND_ADDRESS".to_string(), "127.0.0.1".to_string())]),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "PORT=8140\nBIND_ADDRESS=127.0.0.1\n"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn upsert_treats_export_tab_like_export_space() {
        // Single-scanner parity: `parse_env` accepts `export\t`, so the
        // writer must update (not duplicate) such lines.
        let dir = std::env::temp_dir().join(format!("upsert-tab-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(".env");
        std::fs::write(&path, "export\tPORT=9000\n").unwrap();
        upsert_env_values(
            &path,
            &HashMap::from([("PORT".to_string(), "9999".to_string())]),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "PORT=9999\n");
        assert_eq!(parse_env("export\tPORT=9000\n")["PORT"], "9000");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn merge_overlays_export_prefixed_template_keys() {
        let dir = std::env::temp_dir().join(format!("merge-export-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old.env");
        let new = dir.join("new.env");
        let dest = dir.join("dest.env");
        std::fs::write(&old, "PORT=9000\n").unwrap();
        std::fs::write(&new, "export PORT=8140\nexport\tOTHER=1\n").unwrap();
        smart_merge_env(&old, &new, &dest).unwrap();
        let merged = std::fs::read_to_string(&dest).unwrap();
        assert!(merged.contains("export PORT=9000"), "{merged}");
        assert!(merged.contains("export\tOTHER=1"), "{merged}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn merge_preserves_old_key_states_values_and_template_structure() {
        let dir = std::env::temp_dir().join(format!("merge-state-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old.env");
        let new = dir.join("new.env");
        let dest = dir.join("dest.env");
        std::fs::write(
            &old,
            "# ACTIVE_TO_COMMENTED=old comment\n\
             ACTIVE_TO_COMMENTED=old value\n\
             ACTIVE_TO_ACTIVE=9000\n\
             # COMMENTED_TO_ACTIVE=old-off\n\
             # COMMENTED_TO_COMMENTED=true\n\
             # DUP=old-commented\n\
             DUP=first\n\
             DUP=last\n\
             EMPTY_ACTIVE=\n\
             QUOTED=old \"#value\"\n\
             export EXPORTED=old\n\
             OLD_ONLY=drop\n",
        )
        .unwrap();
        std::fs::write(
            &new,
            "# ACTIVE_TO_COMMENTED=default\n\
             ACTIVE_TO_ACTIVE=8140\n\
             COMMENTED_TO_ACTIVE=default\n\
             # COMMENTED_TO_COMMENTED=true\n\
             DUP=default\n\
             EMPTY_ACTIVE=default\n\
             # QUOTED=default\n\
             export EXPORTED=new\n\
             ABSENT_ACTIVE=new\n\
             # ABSENT_COMMENTED=new\n\
             \n\
             # trailing comment\n",
        )
        .unwrap();

        smart_merge_env(&old, &new, &dest).unwrap();
        let merged = std::fs::read_to_string(&dest).unwrap();
        assert_eq!(
            merged,
            "ACTIVE_TO_COMMENTED=old value\n\
             ACTIVE_TO_ACTIVE=9000\n\
             # COMMENTED_TO_ACTIVE=default\n\
             # COMMENTED_TO_COMMENTED=true\n\
             DUP=last\n\
             EMPTY_ACTIVE=\n\
             QUOTED='old \"#value\"'\n\
             export EXPORTED=old\n\
             ABSENT_ACTIVE=new\n\
             # ABSENT_COMMENTED=new\n\
             \n\
             # trailing comment\n"
        );
        assert!(!merged.contains("OLD_ONLY"));
        // Merging the result again is a no-op.
        std::fs::write(&old, &merged).unwrap();
        smart_merge_env(&old, &new, &dest).unwrap();
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), merged);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn merge_decides_active_state_from_parsed_values() {
        let dir = std::env::temp_dir().join(format!("merge-parser-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let old = dir.join("old.env");
        let new = dir.join("new.env");
        let dest = dir.join("dest.env");
        std::fs::write(
            &old,
            "# BIND_ADDRESS=0.0.0.0\n\
             BIND_ADDRESS=\"unterminated\n\
             PORT=9000\n",
        )
        .unwrap();
        std::fs::write(&new, "BIND_ADDRESS=0.0.0.0\nPORT=8140\n").unwrap();

        smart_merge_env(&old, &new, &dest).unwrap();
        assert_eq!(
            std::fs::read_to_string(&dest).unwrap(),
            "# BIND_ADDRESS=0.0.0.0\nPORT=9000\n"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn parent_lookup_is_case_sensitive_by_default() {
        let parent = HashMap::from([("port".to_string(), "9000".to_string())]);
        assert_eq!(parent_lookup(&parent, "PORT"), {
            #[cfg(windows)]
            {
                Some(&"9000".to_string())
            }
            #[cfg(not(windows))]
            {
                None
            }
        });
        assert_eq!(
            parent_lookup_with(&parent, "PORT", true),
            Some(&"9000".to_string())
        );
        assert_eq!(parent_lookup_with(&parent, "PORT", false), None);
        // Exact case always wins over a differently-cased duplicate.
        let dup = HashMap::from([
            ("PORT".to_string(), "8140".to_string()),
            ("port".to_string(), "9000".to_string()),
        ]);
        assert_eq!(
            parent_lookup_with(&dup, "PORT", true),
            Some(&"8140".to_string())
        );
    }

    #[test]
    fn overlay_parent_vars_keeps_file_key_casing() {
        let parent = HashMap::from([
            ("port".to_string(), "9000".to_string()),
            ("UNRELATED".to_string(), "x".to_string()),
        ]);
        let mut resolved = HashMap::from([("PORT".to_string(), "8140".to_string())]);
        overlay_parent_vars_with(&mut resolved, &parent, true);
        // Value comes from the lowercase parent entry, but the snapshot key
        // stays uppercase so the child observes one unambiguous variable.
        assert_eq!(resolved.get("PORT").map(String::as_str), Some("9000"));
        assert!(!resolved.contains_key("port"));
        assert!(!resolved.contains_key("UNRELATED"));
        // Case-sensitive mode ignores the lowercase entry.
        let mut resolved = HashMap::from([("PORT".to_string(), "8140".to_string())]);
        overlay_parent_vars_with(&mut resolved, &parent, false);
        assert_eq!(resolved.get("PORT").map(String::as_str), Some("8140"));
    }
}
