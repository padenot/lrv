//! Review guidance from a repository's `review-context.toml`, the rules format
//! bugbug's code review agent uses: each rule matches a patch's changed files
//! and names repository files (usually review skills) to load before reviewing.
//!
//! Rules and the files they load are read from the newest landed commit below
//! the reviewed series, never from unlanded commits, so a patch under review
//! (or one of its author's commits beneath it) can't rewrite the reviewer's
//! instructions.
//! Predicates on Bugzilla, reviewers or the patch never match here, as in
//! bugbug when it has no bug to look at, and only local `file` loads are read.
//! `diff_regex` uses fancy-regex, which supports the lookaround and
//! backreferences of bugbug's Python `re`.

use crate::repository;
use crate::types::{DiffResponse, FileDiff, LineType};
use fancy_regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Component, Path};
use std::process::Command;
use toml::{Table, Value};

pub const RULES_PATH: &str = "review-context.toml";

/// One file a matching rule loads, with its frontmatter removed.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ContextFile {
    pub path: String,
    /// Names of the rules that load it, highest priority first.
    pub rules: Vec<String>,
    pub content: String,
}

#[derive(Debug)]
pub struct Rule {
    name: String,
    priority: i64,
    when: Predicate,
    /// Repository paths to load; loads from other repositories are dropped.
    load: Vec<String>,
}

#[derive(Debug)]
enum Predicate {
    All(Vec<Predicate>),
    Any(Vec<Predicate>),
    Not(Box<Predicate>),
    AnyFile(FilePredicate),
    AllFiles(FilePredicate),
    /// Bugzilla, review and patch predicates, which need data lrv doesn't have.
    Never,
    /// A predicate or file field lrv doesn't know, probably from a newer
    /// bugbug. Its rule never matches, so neither a guess nor a `not` around it
    /// can make the rule load more than its author meant.
    Unsupported,
}

#[derive(Debug, Clone, Default)]
struct FilePredicate {
    include: Vec<String>,
    exclude: Vec<String>,
    ext: Vec<String>,
    diff_regex: Option<(Regex, DiffSide)>,
}

#[derive(Debug, Clone, Copy)]
enum DiffSide {
    Old,
    New,
    Any,
}

/// Parses `review-context.toml`. lrv tolerates what a newer bugbug might add:
/// unknown rule fields are ignored, a rule using an unknown predicate or file
/// field never matches, and unknown load types are skipped. A version other
/// than 1 and malformed values for known fields are errors.
pub fn parse(text: &str) -> Result<Vec<Rule>, String> {
    let table: Table = text.parse().map_err(|e| format!("invalid TOML: {e}"))?;
    if table.get("version").and_then(Value::as_integer) != Some(1) {
        return Err("version: expected 1".into());
    }
    let files = match table.get("definitions").and_then(|d| d.get("files")) {
        Some(files) => as_table(files, "definitions.files")?
            .iter()
            .map(|(name, value)| {
                let path = format!("definitions.files.{name}");
                Ok((name.clone(), parse_file_predicate(value, &path)?))
            })
            .collect::<Result<Vec<_>, String>>()?,
        None => Vec::new(),
    };
    let Some(rules) = table.get("rules") else {
        return Ok(Vec::new());
    };
    let rules = rules
        .as_array()
        .ok_or("rules: expected list of rule tables")?;
    rules
        .iter()
        .enumerate()
        .map(|(index, rule)| parse_rule(rule, &format!("rules[{index}]"), &files))
        .collect()
}

type Definitions = [(String, Option<FilePredicate>)];

fn as_table<'a>(value: &'a Value, path: &str) -> Result<&'a Table, String> {
    value
        .as_table()
        .ok_or_else(|| format!("{path}: expected table"))
}

fn strings(value: Option<&Value>, path: &str) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    value
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .ok_or_else(|| format!("{path}: expected list of strings"))
}

fn parse_rule(value: &Value, path: &str, files: &Definitions) -> Result<Rule, String> {
    let table = as_table(value, path)?;
    let name = table
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{path}.name: required"))?
        .to_owned();
    let priority = match table.get("priority") {
        Some(value) => value
            .as_integer()
            .ok_or_else(|| format!("{path}.priority: expected integer"))?,
        None => 0,
    };
    let when = table
        .get("when")
        .ok_or_else(|| format!("{path}.when: required"))?;
    let when = parse_predicate(when, &format!("{path}.when"), files)?;
    let load = table
        .get("load")
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{path}.load: expected list"))?;
    let mut paths = Vec::new();
    for (index, action) in load.iter().enumerate() {
        let action_path = format!("{path}.load[{index}]");
        let action = as_table(action, &action_path)?;
        match action.get("type").and_then(Value::as_str) {
            Some("file") => {
                let file = action
                    .get("path")
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("{action_path}.path: required for file"))?;
                if action.get("repo").is_none() {
                    paths.push(normalise_path(file));
                }
            }
            Some(_) => {}
            None => return Err(format!("{action_path}.type: required")),
        }
    }
    Ok(Rule {
        name,
        priority,
        when,
        load: paths,
    })
}

fn parse_predicate(value: &Value, path: &str, files: &Definitions) -> Result<Predicate, String> {
    let table = as_table(value, path)?;
    let mut entries = table.iter();
    let (Some((key, value)), None) = (entries.next(), entries.next()) else {
        return Err(format!("{path}: expected exactly one predicate"));
    };
    let path = format!("{path}.{key}");
    let list = |value: &Value| -> Result<Vec<Predicate>, String> {
        let items = value
            .as_array()
            .filter(|items| !items.is_empty())
            .ok_or_else(|| format!("{path}: expected non-empty list"))?;
        items
            .iter()
            .enumerate()
            .map(|(index, item)| parse_predicate(item, &format!("{path}[{index}]"), files))
            .collect()
    };
    Ok(match key.as_str() {
        "all" => Predicate::All(list(value)?),
        "any" => Predicate::Any(list(value)?),
        "not" => Predicate::Not(Box::new(parse_predicate(value, &path, files)?)),
        "any_file" => file_predicate_or_ref(value, &path, files)?
            .map_or(Predicate::Unsupported, Predicate::AnyFile),
        "all_files" => file_predicate_or_ref(value, &path, files)?
            .map_or(Predicate::Unsupported, Predicate::AllFiles),
        "bugzilla" | "review" | "patch" => Predicate::Never,
        _ => Predicate::Unsupported,
    })
}

fn file_predicate_or_ref(
    value: &Value,
    path: &str,
    files: &Definitions,
) -> Result<Option<FilePredicate>, String> {
    let table = as_table(value, path)?;
    let Some(reference) = table.get("ref") else {
        return parse_file_predicate(value, path);
    };
    if table.len() != 1 {
        return Err(format!("{path}.ref: cannot combine with fields"));
    }
    let name = reference
        .as_str()
        .and_then(|r| r.strip_prefix("files."))
        .ok_or_else(|| format!("{path}.ref: expected files.* ref"))?;
    files
        .iter()
        .find(|(defined, _)| defined == name)
        .map(|(_, predicate)| predicate.clone())
        .ok_or_else(|| format!("{path}.ref: unknown ref files.{name}"))
}

const FILE_FIELDS: &[&str] = &["include", "exclude", "ext", "diff_regex", "side"];

/// `None` when the predicate uses a field lrv doesn't know, or none it does.
fn parse_file_predicate(value: &Value, path: &str) -> Result<Option<FilePredicate>, String> {
    let table = as_table(value, path)?;
    if table.is_empty() || table.keys().any(|key| !FILE_FIELDS.contains(&key.as_str())) {
        return Ok(None);
    }
    let side = match table.get("side").map(|s| s.as_str()) {
        None | Some(Some("any")) => DiffSide::Any,
        Some(Some("old")) => DiffSide::Old,
        Some(Some("new")) => DiffSide::New,
        Some(_) => return Err(format!("{path}.side: expected one of old, new, any")),
    };
    let diff_regex = match table.get("diff_regex") {
        Some(pattern) => {
            let pattern = pattern
                .as_str()
                .ok_or_else(|| format!("{path}.diff_regex: expected string"))?;
            let regex = Regex::new(pattern)
                .map_err(|e| format!("{path}.diff_regex: invalid regex {pattern:?}: {e}"))?;
            Some((regex, side))
        }
        None => None,
    };
    let predicate = FilePredicate {
        include: strings(table.get("include"), &format!("{path}.include"))?,
        exclude: strings(table.get("exclude"), &format!("{path}.exclude"))?,
        ext: strings(table.get("ext"), &format!("{path}.ext"))?,
        diff_regex,
    };
    let empty = predicate.include.is_empty()
        && predicate.exclude.is_empty()
        && predicate.ext.is_empty()
        && predicate.diff_regex.is_none();
    Ok((!empty).then_some(predicate))
}

impl Predicate {
    fn matches(&self, files: &[FileDiff]) -> bool {
        match self {
            Predicate::All(children) => children.iter().all(|c| c.matches(files)),
            Predicate::Any(children) => children.iter().any(|c| c.matches(files)),
            Predicate::Not(child) => !child.matches(files),
            Predicate::AnyFile(predicate) => files.iter().any(|f| predicate.matches(f)),
            Predicate::AllFiles(predicate) => {
                !files.is_empty() && files.iter().all(|f| predicate.matches(f))
            }
            Predicate::Never | Predicate::Unsupported => false,
        }
    }

    fn supported(&self) -> bool {
        match self {
            Predicate::All(children) | Predicate::Any(children) => {
                children.iter().all(Predicate::supported)
            }
            Predicate::Not(child) => child.supported(),
            Predicate::Unsupported => false,
            _ => true,
        }
    }
}

impl FilePredicate {
    fn matches(&self, file: &FileDiff) -> bool {
        let path = normalise_path(&file.path);
        if !self.include.is_empty() && !self.include.iter().any(|p| fnmatch(p, &path)) {
            return false;
        }
        if self.exclude.iter().any(|p| fnmatch(p, &path)) {
            return false;
        }
        if !self.ext.is_empty() && !self.ext.iter().any(|ext| path.ends_with(ext.as_str())) {
            return false;
        }
        let Some((regex, side)) = &self.diff_regex else {
            return true;
        };
        file.hunks.iter().flat_map(|h| &h.lines).any(|line| {
            let on_side = matches!(
                (side, &line.line_type),
                (DiffSide::Any, _)
                    | (_, LineType::Context)
                    | (DiffSide::Old, LineType::Delete)
                    | (DiffSide::New, LineType::Add)
            );
            // Python's `re` has no backtracking limit; hitting fancy-regex's is
            // treated as no match.
            on_side
                && regex
                    .is_match(line.content.trim_end_matches(['\r', '\n']))
                    .unwrap_or(false)
        })
    }
}

fn normalise_path(path: &str) -> String {
    let path = path.replace('\\', "/");
    match path.strip_prefix("./") {
        Some(rest) => rest.to_owned(),
        None => path,
    }
}

/// Python's `fnmatch.fnmatchcase`: `*` matches any run of characters, `/`
/// included, `?` one character, and `[...]`/`[!...]` a character class.
pub fn fnmatch(pattern: &str, name: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    let (mut p, mut n) = (0, 0);
    // Where the last `*` was, and how much of the name it has consumed.
    let mut star: Option<(usize, usize)> = None;
    while n < name.len() {
        let step = match pattern.get(p) {
            Some('*') => {
                star = Some((p, n));
                p += 1;
                continue;
            }
            Some('?') => Some(p + 1),
            Some('[') => match class_matches(&pattern, p, name[n]) {
                Some((true, next)) => Some(next),
                Some((false, _)) => None,
                // An unterminated class is a literal `[`.
                None => (name[n] == '[').then_some(p + 1),
            },
            Some(&c) => (c == name[n]).then_some(p + 1),
            None => None,
        };
        match (step, star) {
            (Some(next), _) => {
                p = next;
                n += 1;
            }
            (None, Some((star_p, star_n))) => {
                star = Some((star_p, star_n + 1));
                p = star_p + 1;
                n = star_n + 1;
            }
            (None, None) => return false,
        }
    }
    pattern[p..].iter().all(|&c| c == '*')
}

/// Matches `c` against the class opening at `pattern[start]`, returning whether
/// it matched and the index after the class, or `None` if it never closes.
fn class_matches(pattern: &[char], start: usize, c: char) -> Option<(bool, usize)> {
    let mut i = start + 1;
    let negate = pattern.get(i) == Some(&'!');
    if negate {
        i += 1;
    }
    let first = i;
    let mut matched = false;
    while i < pattern.len() {
        if pattern[i] == ']' && i > first {
            return Some((matched != negate, i + 1));
        }
        if i + 2 < pattern.len() && pattern[i + 1] == '-' && pattern[i + 2] != ']' {
            matched |= pattern[i] <= c && c <= pattern[i + 2];
            i += 3;
        } else {
            matched |= pattern[i] == c;
            i += 1;
        }
    }
    None
}

/// Paths the rules matching `files` load, each once, highest priority first
/// (ties in file order), with the names of every rule that loads it.
pub fn matching_loads(rules: &[Rule], files: &[FileDiff]) -> Vec<(String, Vec<String>)> {
    let mut ordered: Vec<&Rule> = rules.iter().collect();
    ordered.sort_by_key(|rule| -rule.priority);
    let mut loads: Vec<(String, Vec<String>)> = Vec::new();
    let matched = ordered
        .into_iter()
        .filter(|rule| rule.when.supported() && rule.when.matches(files));
    for rule in matched {
        for path in &rule.load {
            match loads.iter_mut().find(|(loaded, _)| loaded == path) {
                Some((_, names)) => names.push(rule.name.clone()),
                None => loads.push((path.clone(), vec![rule.name.clone()])),
            }
        }
    }
    loads
}

/// Drops a leading `---` YAML frontmatter block, as bugbug does.
pub fn strip_frontmatter(text: &str) -> &str {
    let mut lines = text.split_inclusive('\n');
    let Some(first) = lines.next() else {
        return text;
    };
    if first.trim_end() != "---" || !first.ends_with('\n') {
        return text;
    }
    let mut offset = first.len();
    for line in lines {
        offset += line.len();
        if line.trim_end() == "---" && line.ends_with('\n') {
            return &text[offset..];
        }
    }
    text
}

/// The revision review guidance is read from: the newest landed ancestor of
/// the series, below its bottom commit (or below the working copy for a diff
/// without commit metadata). Landed means immutable in jj and on a remote's
/// default branch in git. Unlanded commits under the series may come from the
/// same author, so they get no say either. In a repository with nothing
/// landed, the parent is used.
pub fn base_revision(root: &str, diffs: &[DiffResponse]) -> String {
    let bottom = diffs.first().and_then(|diff| diff.commit_hash.as_deref());
    if repository::is_jj_repo(root) {
        let parent = format!("first_parent({})", bottom.unwrap_or("@"));
        let landed = format!("latest(heads(::{parent} & immutable()))");
        return jj_commit(root, &landed)
            .or_else(|| jj_commit(root, &parent))
            .unwrap_or(parent);
    }
    let parent = bottom.map_or_else(|| "HEAD".to_owned(), |commit| format!("{commit}^"));
    git_landed(root, &parent).unwrap_or(parent)
}

fn output(root: &str, program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program)
        .args(args)
        .current_dir(root)
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// The commit id `revset` names, unless it is the root commit.
fn jj_commit(root: &str, revset: &str) -> Option<String> {
    let template = r#"if(root, "", commit_id)"#;
    let args = [
        "--ignore-working-copy",
        "log",
        "--no-graph",
        "-r",
        revset,
        "-T",
        template,
    ];
    output(root, "jj", &args).filter(|id| !id.is_empty())
}

/// The newest commit on `start`'s first-parent line that a remote's default
/// branch has. Other remote branches don't count: pushing an unlanded branch
/// would otherwise make it look landed.
fn git_landed(root: &str, start: &str) -> Option<String> {
    let mut trunks: Vec<String> = output(
        root,
        "git",
        &["for-each-ref", "--format=%(refname)", "refs/remotes/*/HEAD"],
    )?
    .lines()
    .map(str::to_owned)
    .collect();
    if trunks.is_empty() {
        let candidates = [
            "origin/main",
            "origin/master",
            "upstream/main",
            "upstream/master",
        ];
        trunks = candidates
            .iter()
            .map(|name| format!("refs/remotes/{name}"))
            .filter(|name| output(root, "git", &["rev-parse", "--verify", "-q", name]).is_some())
            .collect();
    }
    if trunks.is_empty() {
        return None;
    }
    let mut args = vec!["rev-list", "--count", "--first-parent", start, "--not"];
    args.extend(trunks.iter().map(String::as_str));
    let unlanded = output(root, "git", &args)?;
    output(
        root,
        "git",
        &[
            "rev-parse",
            "--verify",
            &format!("{start}~{unlanded}^{{commit}}"),
        ],
    )
}

/// `path` at `revision`.
fn read_at(root: &str, revision: &str, path: &str) -> Option<String> {
    // Rules name repository paths; never read outside the repository.
    if !Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return None;
    }
    let mut command = if repository::is_jj_repo(root) {
        let mut command = Command::new("jj");
        // A snapshot of a large working copy is slow and irrelevant here.
        command.args([
            "--ignore-working-copy",
            "file",
            "show",
            "-r",
            revision,
            "--",
            path,
        ]);
        command
    } else {
        let mut command = Command::new("git");
        command.args(["show", &format!("{revision}:{path}")]);
        command
    };
    let output = command.current_dir(root).output().ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout).ok()
}

/// The guidance `review-context.toml` at `base` (see [`base_revision`]) gives
/// for `diff`. Empty when the base has no rules file.
pub fn collect(root: &str, base: &str, diff: &DiffResponse) -> Vec<ContextFile> {
    let Some(text) = read_at(root, base, RULES_PATH) else {
        return Vec::new();
    };
    let rules = match parse(&text) {
        Ok(rules) => rules,
        Err(error) => {
            tracing::warn!("Ignoring {RULES_PATH} at {base}: {error}");
            return Vec::new();
        }
    };
    matching_loads(&rules, &diff.files)
        .into_iter()
        .filter_map(|(path, rules)| {
            let Some(content) = read_at(root, base, &path) else {
                tracing::warn!("{RULES_PATH}: could not read {path} at {base}");
                return None;
            };
            Some(ContextFile {
                content: strip_frontmatter(&content).to_owned(),
                path,
                rules,
            })
        })
        .collect()
}
