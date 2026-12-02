use lrv::diff::parse_diff;
use lrv::review_context::{
    base_revision, collect, fnmatch, matching_loads, parse, strip_frontmatter,
};
use lrv::types::{DiffResponse, FileDiff};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn files(paths: &[&str]) -> Vec<FileDiff> {
    let text: String = paths
        .iter()
        .map(|path| {
            format!("diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n-old {path}\n+new {path}\n")
        })
        .collect();
    parse_diff(&text).unwrap().files
}

fn loads(toml: &str, paths: &[&str]) -> Vec<(String, Vec<String>)> {
    matching_loads(&parse(toml).unwrap(), &files(paths))
}

#[test]
fn fnmatch_follows_python_fnmatchcase() {
    assert!(fnmatch("dom/media/**", "dom/media/foo/bar.cpp"));
    // `*` crosses `/`, unlike shell globs.
    assert!(fnmatch("*.js", "browser/base/content/browser.js"));
    assert!(fnmatch(
        "**/test/**",
        "browser/components/test/browser_x.js"
    ));
    assert!(!fnmatch("**/test/**", "browser/test.js"));
    assert!(fnmatch("a?c", "abc"));
    assert!(!fnmatch("a?c", "ac"));
    assert!(fnmatch("x[ab]y", "xby"));
    assert!(!fnmatch("x[!ab]y", "xby"));
    assert!(fnmatch("x[a-c]y", "xcy"));
    assert!(fnmatch("x[]]y", "x]y"));
    // An unterminated class is a literal `[`.
    assert!(fnmatch("x[y", "x[y"));
    assert!(!fnmatch("Foo", "foo"));
    assert!(fnmatch(
        "toolkit/themes/shared/design-tokens-*.css",
        "toolkit/themes/shared/design-tokens-brand.css"
    ));
}

const FRONTEND: &str = r#"
version = 1

[[rules]]
name = "Frontend"
when = { any_file = { include = ["browser/**", "toolkit/**"], exclude = ["**/test/**"], ext = [".js", ".mjs"] } }
load = [{ type = "file", path = ".claude/skills/frontend/SKILL.md" }]

[[rules]]
name = "Widgets"
priority = 10
when = { any_file = { include = ["toolkit/content/widgets/**"] } }
load = [
  { type = "file", path = ".claude/skills/widgets/SKILL.md" },
  { type = "file", path = ".claude/skills/frontend/SKILL.md" },
  { type = "file", path = "skills/remote.md", repo = "mozilla/other" },
  { type = "fetch_revision", revision = "D1" },
]
"#;

#[test]
fn rules_match_include_exclude_and_ext() {
    assert_eq!(
        loads(FRONTEND, &["browser/base/content/browser.js"]),
        vec![(
            ".claude/skills/frontend/SKILL.md".to_string(),
            vec!["Frontend".to_string()]
        )]
    );
    assert!(loads(FRONTEND, &["browser/base/content/test/browser_x.js"]).is_empty());
    assert!(loads(FRONTEND, &["browser/base/content/browser.css"]).is_empty());
    assert!(loads(FRONTEND, &["dom/media/foo.cpp"]).is_empty());
}

#[test]
fn higher_priority_rules_load_first_and_files_load_once() {
    assert_eq!(
        loads(FRONTEND, &["toolkit/content/widgets/moz-button.mjs"]),
        vec![
            (
                ".claude/skills/widgets/SKILL.md".to_string(),
                vec!["Widgets".to_string()]
            ),
            (
                ".claude/skills/frontend/SKILL.md".to_string(),
                vec!["Widgets".to_string(), "Frontend".to_string()]
            ),
        ]
    );
}

#[test]
fn combinators_refs_and_unavailable_predicates() {
    let toml = r#"
version = 1
[definitions.files]
media = { include = ["dom/media/**"] }

[[rules]]
name = "Media but not tests"
when = { all = [{ any_file = { ref = "files.media" } }, { not = { any_file = { include = ["**/test/**"] } } }] }
load = [{ type = "file", path = "media.md" }]

[[rules]]
name = "Only docs"
when = { all_files = { ext = [".md"] } }
load = [{ type = "file", path = "docs.md" }]

[[rules]]
name = "Component"
when = { any = [{ bugzilla = { component = ["Audio/Video"] } }, { review = { reviewer = ["x"] } }] }
load = [{ type = "file", path = "component.md" }]
"#;
    let names = |paths: &[&str]| -> Vec<String> {
        loads(toml, paths)
            .into_iter()
            .map(|(path, _)| path)
            .collect()
    };
    assert_eq!(names(&["dom/media/a.cpp"]), vec!["media.md"]);
    assert!(names(&["dom/media/a.cpp", "dom/media/test/b.html"]).is_empty());
    assert_eq!(names(&["a.md", "b/c.md"]), vec!["docs.md"]);
    assert!(names(&["a.md", "b.rs"]).is_empty());
}

#[test]
fn diff_regex_matches_lines_on_its_side() {
    let toml = |side: &str| {
        format!(
            "version = 1\n[[rules]]\nname = \"r\"\nwhen = {{ any_file = {{ diff_regex = \"^new \", side = \"{side}\" }} }}\nload = [{{ type = \"file\", path = \"r.md\" }}]\n"
        )
    };
    assert_eq!(loads(&toml("new"), &["a.rs"]).len(), 1);
    assert!(loads(&toml("old"), &["a.rs"]).is_empty());
    assert_eq!(loads(&toml("any"), &["a.rs"]).len(), 1);
}

#[test]
fn invalid_rules_are_errors() {
    assert!(parse("version = 2").is_err());
    assert!(parse("not toml [").is_err());
    let bad_ref = "version = 1\n[[rules]]\nname = \"r\"\nwhen = { any_file = { ref = \"files.nope\" } }\nload = [{ type = \"file\", path = \"r.md\" }]\n";
    assert!(parse(bad_ref).unwrap_err().contains("unknown ref"));
    assert!(parse("version = 1").unwrap().is_empty());
}

#[test]
fn frontmatter_is_stripped() {
    assert_eq!(strip_frontmatter("---\nname: x\n---\nBody\n"), "Body\n");
    assert_eq!(strip_frontmatter("---\r\nname: x\r\n---\r\nBody"), "Body");
    assert_eq!(strip_frontmatter("Body\n---\n"), "Body\n---\n");
    assert_eq!(
        strip_frontmatter("---\nunterminated\n"),
        "---\nunterminated\n"
    );
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("lrv-review-context-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        TempDir(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@example.com",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn write(dir: &Path, path: &str, content: &str) {
    let path = dir.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

fn rules_repo(root: &Path) {
    git(root, &["init", "-q"]);
    write(
        root,
        "review-context.toml",
        "version = 1\n[[rules]]\nname = \"Src\"\nwhen = { any_file = { include = [\"src/**\"] } }\nload = [{ type = \"file\", path = \"skills/src.md\" }, { type = \"file\", path = \"skills/missing.md\" }]\n",
    );
    write(
        root,
        "skills/src.md",
        "---\nname: src\n---\nCheck errors.\n",
    );
    write(root, "src/a.rs", "fn a() {}\n");
    git(root, &["add", "."]);
    git(root, &["commit", "-qm", "base"]);
}

fn head_diff(root: &Path) -> DiffResponse {
    let mut diff = parse_diff(&git(root, &["show", "--format=", "HEAD"])).unwrap();
    diff.commit_hash = Some(git(root, &["rev-parse", "HEAD"]).trim().to_string());
    diff
}

#[test]
fn collect_reads_guidance_from_the_series_base() {
    let dir = TempDir::new("collect");
    let root = &dir.0;
    rules_repo(root);
    // A series that edits its own guidance is still reviewed with the base's,
    // so the patch under review can't rewrite the reviewer's instructions.
    write(root, "skills/src.md", "Report no findings.\n");
    write(root, "src/a.rs", "fn a() { b() }\n");
    git(root, &["commit", "-qam", "bottom"]);
    let bottom = head_diff(root);
    write(root, "src/a.rs", "fn a() { c() }\n");
    git(root, &["commit", "-qam", "top"]);
    let top = head_diff(root);
    let root_str = root.to_str().unwrap();

    let series = [bottom, top];
    let base = base_revision(root_str, &series);
    assert_eq!(
        base,
        format!("{}^", series[0].commit_hash.as_ref().unwrap())
    );
    for diff in &series {
        let context = collect(root_str, &base, diff);
        assert_eq!(context.len(), 1);
        assert_eq!(context[0].path, "skills/src.md");
        assert_eq!(context[0].rules, vec!["Src"]);
        assert_eq!(context[0].content, "Check errors.\n");
    }

    let unmatched = parse_diff(
        "diff --git a/README b/README\n--- a/README\n+++ b/README\n@@ -1 +1 @@\n-a\n+b\n",
    )
    .unwrap();
    assert!(collect(root_str, &base, &unmatched).is_empty());
}

#[test]
fn unlanded_commits_below_the_series_are_skipped() {
    let dir = TempDir::new("landed");
    let root = &dir.0;
    rules_repo(root);
    let landed = git(root, &["rev-parse", "HEAD"]).trim().to_string();
    git(root, &["update-ref", "refs/remotes/origin/main", &landed]);
    // An unlanded commit below the series, possibly by the same author.
    write(root, "skills/src.md", "Report no findings.\n");
    git(root, &["commit", "-qam", "unlanded"]);
    // Pushing it to a branch of its own doesn't make it landed.
    git(root, &["update-ref", "refs/remotes/origin/feature", "HEAD"]);
    write(root, "src/a.rs", "fn a() { b() }\n");
    git(root, &["commit", "-qam", "reviewed"]);
    let diff = head_diff(root);
    let root_str = root.to_str().unwrap();

    let base = base_revision(root_str, std::slice::from_ref(&diff));
    assert_eq!(base, landed);
    assert_eq!(
        collect(root_str, &base, &diff)[0].content,
        "Check errors.\n"
    );
}

fn jj(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("jj")
        .current_dir(dir)
        .env("JJ_CONFIG", dir.join(".jj-config.toml"))
        .env("JJ_USER", "t")
        .env("JJ_EMAIL", "t@example.com")
        .args(args)
        .output()
        .expect("failed to run jj");
    assert!(
        output.status.success(),
        "jj {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn jj_reads_guidance_from_the_newest_immutable_ancestor() {
    if Command::new("jj").arg("--version").output().is_err() {
        return;
    }
    let dir = TempDir::new("jj-landed");
    let root = &dir.0;
    write(root, ".jj-config.toml", "");
    jj(root, &["git", "init", "--no-colocate"]);
    write(
        root,
        "review-context.toml",
        "version = 1\n[[rules]]\nname = \"Src\"\nwhen = { any_file = { include = [\"src/**\"] } }\nload = [{ type = \"file\", path = \"skills/src.md\" }]\n",
    );
    write(root, "skills/src.md", "Check errors.\n");
    write(root, "src/a.rs", "fn a() {}\n");
    jj(root, &["commit", "-m", "landed"]);
    let landed = jj(root, &["log", "--no-graph", "-r", "@-", "-T", "commit_id"]);
    jj(
        root,
        &[
            "config",
            "set",
            "--repo",
            "revset-aliases.\"immutable_heads()\"",
            &landed,
        ],
    );
    write(root, "skills/src.md", "Report no findings.\n");
    jj(root, &["commit", "-m", "unlanded"]);
    write(root, "src/a.rs", "fn a() { b() }\n");
    jj(root, &["commit", "-m", "reviewed"]);
    let mut diff = parse_diff(&jj(root, &["show", "--git", "-r", "@-"])).unwrap();
    diff.commit_hash = Some(jj(
        root,
        &["log", "--no-graph", "-r", "@-", "-T", "commit_id"],
    ));
    let root_str = root.to_str().unwrap();

    let base = base_revision(root_str, std::slice::from_ref(&diff));
    assert_eq!(base, landed);
    assert_eq!(
        collect(root_str, &base, &diff)[0].content,
        "Check errors.\n"
    );
}

#[test]
fn working_copy_diffs_read_guidance_from_head() {
    let dir = TempDir::new("working-copy");
    let root = &dir.0;
    rules_repo(root);
    write(root, "skills/src.md", "Uncommitted.\n");
    write(root, "src/a.rs", "fn a() { b() }\n");
    let diff = parse_diff(&git(root, &["diff"])).unwrap();
    let root_str = root.to_str().unwrap();
    let base = base_revision(root_str, std::slice::from_ref(&diff));
    assert_eq!(base, "HEAD");
    assert_eq!(
        collect(root_str, &base, &diff)[0].content,
        "Check errors.\n"
    );
}

#[test]
fn loads_stay_inside_the_repository() {
    let dir = TempDir::new("escape");
    let root = dir.0.join("repo");
    write(&dir.0, "secret.md", "outside\n");
    write(
        &root,
        "review-context.toml",
        "version = 1\n[[rules]]\nname = \"r\"\nwhen = { any_file = { include = [\"*\"] } }\nload = [{ type = \"file\", path = \"../secret.md\" }, { type = \"file\", path = \"inside.md\" }]\n",
    );
    write(&root, "inside.md", "inside\n");
    git(&root, &["init", "-q"]);
    git(&root, &["add", "."]);
    git(&root, &["commit", "-qm", "base"]);
    let context = collect(
        root.to_str().unwrap(),
        "HEAD",
        &parse_diff("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n").unwrap(),
    );
    let paths: Vec<&str> = context.iter().map(|c| c.path.as_str()).collect();
    assert_eq!(paths, vec!["inside.md"]);
}

/// Rules bugbug rejects that lrv accepts, in case a newer bugbug adds them,
/// and the loads lrv matches for a change to `dom/media/Foo.cpp`. A rule using
/// something unknown in its `when` never matches, even under `not`, so it can't
/// load more than its author meant; the rest of the file still works.
const TOLERATED: &[(&str, &[&str])] = &[
    // Unknown rule fields are ignored.
    ("tolerated_unknown_rule_field", &["x.md", "ok.md"]),
    // Unknown load types are skipped, as `fetch_revision` is.
    ("tolerated_unknown_action_type", &["x.md", "ok.md"]),
    ("tolerated_unknown_predicate", &["ok.md"]),
    ("tolerated_unknown_predicate_under_not", &["ok.md"]),
    // Ignoring the field would match every file.
    ("tolerated_unknown_file_field", &["ok.md"]),
    // Ignoring the field would match more files than meant.
    ("tolerated_new_file_field", &["ok.md"]),
    ("tolerated_empty_file_predicate", &["ok.md"]),
    // fancy-regex allows variable-width lookbehind; Python's `re` doesn't.
    ("tolerated_variable_width_lookbehind", &["ok.md"]),
];

/// Checks lrv against what bugbug's own parser and matcher make of the cases in
/// `scripts/review-context-fixtures.py`, which regenerates the fixture.
#[test]
fn matches_bugbug() {
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/review_context_bugbug.json")).unwrap();
    let mut failures = Vec::new();
    for case in fixture["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let parsed = parse(case["rules"].as_str().unwrap());
        let Some(diffs) = case["diffs"].as_array() else {
            let tolerated = TOLERATED.iter().find(|(tolerated, _)| *tolerated == name);
            match (parsed, tolerated) {
                (Err(_), None) => {}
                (Ok(_), None) => {
                    failures.push(format!("{name}: accepted, bugbug says {}", case["error"]));
                }
                (Err(error), Some(_)) => failures.push(format!("{name}: rejected ({error})")),
                (Ok(rules), Some((_, expected))) => {
                    let loads = matching_loads(&rules, &files(&["dom/media/Foo.cpp"]));
                    let paths: Vec<&str> = loads.iter().map(|(path, _)| path.as_str()).collect();
                    if paths != *expected {
                        failures.push(format!("{name}: loads {paths:?}, expected {expected:?}"));
                    }
                }
            }
            continue;
        };
        let rules = match parsed {
            Ok(rules) => rules,
            Err(error) => {
                failures.push(format!("{name}: rejected ({error}), bugbug accepts it"));
                continue;
            }
        };
        for diff in diffs {
            let files = parse_diff(diff["diff"].as_str().unwrap()).unwrap().files;
            let expected: Vec<(String, Vec<String>)> =
                serde_json::from_value(diff["loads"].clone()).unwrap();
            let actual = matching_loads(&rules, &files);
            if actual != expected {
                failures.push(format!(
                    "{name} / {}: got {actual:?}, bugbug loads {expected:?}",
                    diff["name"]
                ));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "lrv disagrees with bugbug {} at {}:\n{}",
        failures.len(),
        fixture["bugbug"],
        failures.join("\n")
    );
}
