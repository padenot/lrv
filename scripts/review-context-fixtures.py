"""Records what bugbug makes of review-context.toml cases, for lrv's tests.

lrv reimplements bugbug's review-context.toml matching in Rust. This runs
bugbug's own parser and matcher over the cases below and writes the results to
tests/fixtures/review_context_bugbug.json, which tests/review_context_test.rs
checks lrv against. Rerun it against a newer bugbug to catch drift:

    <bugbug>/.venv/bin/python scripts/review-context-fixtures.py <bugbug>

Only the parts lrv implements are recorded: whether the rules parse, and which
local `file` loads match a diff (loads from other repositories and
`fetch_revision` are left out, as lrv skips them).
"""

import json
import re
import subprocess
import sys
from pathlib import Path

from bugbug.tools.code_review.review_context import collect_actions
from bugbug.tools.code_review.review_context_schema import (
    LoadFileAction,
    ReviewContextValidationError,
    parse_review_context_toml,
)

OUTPUT = (
    Path(__file__).resolve().parent.parent / "tests/fixtures/review_context_bugbug.json"
)


def modified(path, old="old", new="new"):
    return (
        f"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n"
        f"@@ -1,1 +1,1 @@\n-{old}\n+{new}\n"
    )


def content(path):
    return (
        f"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n"
        "@@ -1,3 +1,3 @@\n int x;\n-old_call();\n+new_call();\n int y;\n"
    )


def added(path, line="new_call();"):
    return (
        f"diff --git a/{path} b/{path}\nnew file mode 100644\n--- /dev/null\n"
        f"+++ b/{path}\n@@ -0,0 +1,1 @@\n+{line}\n"
    )


def removed(path, line="old_call();"):
    return (
        f"diff --git a/{path} b/{path}\ndeleted file mode 100644\n--- a/{path}\n"
        f"+++ /dev/null\n@@ -1,1 +0,0 @@\n-{line}\n"
    )


def renamed(old, new):
    return (
        f"diff --git a/{old} b/{new}\nrename from {old}\nrename to {new}\n"
        f"--- a/{old}\n+++ b/{new}\n@@ -1,1 +1,1 @@\n-old_call();\n+new_call();\n"
    )


DIFFS = {
    "media_cpp": modified("dom/media/Foo.cpp"),
    "media_test": modified("dom/media/test/test_foo.html"),
    "media_generated": modified("dom/media/platforms/GeneratedFoo.cpp"),
    "webidl": modified("dom/webidl/Foo.webidl"),
    "dom_cpp": modified("dom/base/Element.cpp"),
    "bindings": modified("dom/bindings/Codegen.py"),
    "frontend_js": modified("browser/components/foo/Foo.sys.mjs"),
    "frontend_test": modified("browser/components/foo/test/browser_foo.js"),
    "toolkit_snap": modified("toolkit/components/foo/bar.snap"),
    "docs": modified("docs/index.md") + modified("dom/docs/guide.rst"),
    "docs_and_code": modified("docs/index.md") + modified("dom/base/Element.cpp"),
    "security_impl": modified("dom/security/nsCSPContext.cpp"),
    "security_tests": modified("dom/security/test/test_csp.html"),
    "security_mixed": modified("dom/security/nsCSPContext.cpp")
    + modified("dom/security/test/test_csp.html"),
    "mediacontrol": modified("dom/media/mediacontrol/MediaControlService.cpp"),
    "other_rs": modified("other/Bar.rs"),
    "content": content("dom/media/Foo.cpp"),
    "content_other": content("other/Bar.rs"),
    "content_two": content("dom/media/A.cpp") + content("dom/media/B.cpp"),
    "content_one_of_two": modified("dom/media/A.cpp", "nothing", "nothing else")
    + content("dom/media/B.cpp"),
    "added": added("dom/media/New.cpp"),
    "removed": removed("dom/media/Gone.cpp"),
    "renamed": renamed("dom/media/Old.cpp", "dom/canvas/New.cpp"),
    "crlf": "diff --git a/f.cpp b/f.cpp\n--- a/f.cpp\n+++ b/f.cpp\n"
    "@@ -1,1 +1,1 @@\n-old\r\n+new\r\n",
    "no_newline": "diff --git a/f.cpp b/f.cpp\n--- a/f.cpp\n+++ b/f.cpp\n"
    "@@ -1,1 +1,1 @@\n-old_call();\n\\ No newline at end of file\n+new_call();\n",
    "regex_bait": modified("src/a.js", "foo(foo)", "foobar(x); bar(y)")
    + modified("src/b.js", "let x = 1;", "let x = 1; // TODO: remove"),
}


def rule(name, when, *paths, priority=None):
    loads = ", ".join(f'{{ type = "file", path = "{path}" }}' for path in paths)
    lines = ["[[rules]]", f"name = {json.dumps(name)}"]
    if priority is not None:
        lines.append(f"priority = {priority}")
    lines += [f"when = {when}", f"load = [{loads}]"]
    return "\n".join(lines) + "\n"


def rules(*items, header=""):
    return "version = 1\n" + header + "\n" + "\n".join(items)


def regex(pattern, side=None, **fields):
    extra = "".join(f", {key} = {json.dumps(value)}" for key, value in fields.items())
    side = f', side = "{side}"' if side else ""
    return f"{{ any_file = {{ diff_regex = {json.dumps(pattern)}{side}{extra} }} }}"


OK = rule("ok", '{ any_file = { include = ["**"] } }', "ok.md")

# (name, rules, diffs to match, or None when the rules must not parse)
CASES = [
    (
        "bugbug_test_rules",
        """version = 1

[[rules]]
name = "Audio/Video C++"
when = { any_file = { include = ["dom/media/**"], ext = [".cpp", ".h"] } }
load = [{ type = "file", path = ".claude/skills/dom-media.md" }]

[[rules]]
name = "WebIDL"
when = { any_file = { ext = [".webidl"] } }
load = [{ type = "file", path = ".claude/skills/webidl.md", repo = "mozilla-firefox/firefox" }]

[[rules]]
name = "Any JS"
when = { any_file = { ext = [".js"] } }
load = [{ type = "file", path = ".claude/skills/js-style.md" }]

[[rules]]
name = "Bugzilla component only"
when = { bugzilla = { component = ["Core::DOM: Web Audio"] } }
load = [{ type = "file", path = ".claude/skills/dom-audio.md" }]
""",
        ["media_cpp", "webidl", "frontend_test", "media_test", "other_rs"],
    ),
    (
        "priority_and_dedup",
        rules(
            rule("low", '{ any_file = { include = ["dom/**"] } }', "a.md", "shared.md"),
            rule(
                "high",
                '{ any_file = { ext = [".cpp"] } }',
                "shared.md",
                "b.md",
                priority=10,
            ),
            rule(
                "tie", '{ any_file = { include = ["dom/media/**"] } }', "c.md", "a.md"
            ),
            rule(
                "negative", '{ any_file = { include = ["**"] } }', "d.md", priority=-5
            ),
        ),
        ["media_cpp", "dom_cpp", "webidl", "other_rs"],
    ),
    (
        "boolean_composition",
        rules(
            rule(
                "not test-only",
                '{ all = [ { any_file = { include = ["dom/security/**"] } }, '
                '{ not = { all_files = { include = ["dom/security/test/**"] } } } ] }',
                "security.md",
            ),
            rule(
                "any of",
                '{ any = [ { any_file = { ext = [".webidl"] } }, '
                '{ any_file = { include = ["dom/security/test/**"] } } ] }',
                "any.md",
            ),
            rule(
                "reviewer gated",
                '{ all = [ { any_file = { include = ["**"] } }, '
                '{ review = { reviewer = ["someone"] } } ] }',
                "never.md",
            ),
            rule(
                "not patch",
                "{ not = { patch = { is_backport = true } } }",
                "not-patch.md",
            ),
        ),
        ["security_impl", "security_tests", "security_mixed", "webidl", "other_rs"],
    ),
    (
        "file_predicate_fields",
        rules(
            rule("ext only", '{ any_file = { ext = [".sys.mjs"] } }', "ext.md"),
            rule(
                "exclude only",
                '{ any_file = { exclude = ["**/test/**"] } }',
                "exclude.md",
            ),
            rule(
                "glob classes",
                '{ any_file = { include = ["dom/[mw]e*/**", "dom/b?se/*.cpp", "dom/[!m]*/*.webidl"] } }',
                "glob.md",
            ),
            rule("docs only", '{ all_files = { ext = [".md", ".rst"] } }', "docs.md"),
            rule("case", '{ any_file = { include = ["DOM/**"] } }', "case.md"),
        ),
        [
            "frontend_js",
            "frontend_test",
            "media_cpp",
            "dom_cpp",
            "webidl",
            "docs",
            "docs_and_code",
            "toolkit_snap",
        ],
    ),
    (
        "definitions_refs",
        rules(
            rule("media", '{ any_file = { ref = "files.media_impl" } }', "media.md"),
            rule(
                "no media",
                '{ not = { any_file = { ref = "files.media_impl" } } }',
                "no-media.md",
            ),
            header="""
[definitions.files.media_impl]
include = ["dom/media/**"]
exclude = ["dom/media/test/**", "dom/media/**/Generated*.cpp"]
ext = [".cpp", ".h"]
""",
        ),
        ["media_cpp", "media_test", "media_generated", "other_rs"],
    ),
    (
        "diff_regex_sides",
        rules(
            rule("old", regex("old_call", "old"), "old.md"),
            rule("new", regex("new_call", "new"), "new.md"),
            rule("any default", regex("old_call"), "any.md"),
            rule("context new", regex("^int x;$", "new"), "context-new.md"),
            rule("anchored", regex(r"^old_call\(\);$", "old"), "anchored.md"),
            rule("across lines", regex(r"int x;\s*old_call"), "across.md"),
            rule("absent", regex("absent"), "absent.md"),
            rule(
                "with include",
                regex("old_call", include=["dom/canvas/**"]),
                "include.md",
            ),
            rule(
                "with exclude",
                regex("old_call", exclude=["dom/media/**"]),
                "exclude.md",
            ),
            rule("with ext", regex("old_call", ext=[".js"]), "ext.md"),
            rule(
                "every file",
                '{ all_files = { diff_regex = "old_call", side = "old" } }',
                "every.md",
            ),
            rule("crlf", regex("^old$", "old"), "crlf.md"),
        ),
        [
            "content",
            "content_other",
            "content_two",
            "content_one_of_two",
            "added",
            "removed",
            "renamed",
            "crlf",
            "no_newline",
        ],
    ),
    (
        "diff_regex_python_syntax",
        rules(
            rule("lookahead", regex(r"foo(?!bar)"), "lookahead.md"),
            rule("negative lookbehind", regex(r"(?<!// )TODO"), "never.md"),
            rule("lookbehind", regex(r"(?<=// )TODO"), "lookbehind.md"),
            rule("backreference", regex(r"(\w+)\(\1\)"), "backref.md"),
            rule("named group", regex(r"(?P<fn>bar)\((?P=fn)?y\)"), "named.md"),
            rule("inline flags", regex(r"(?i)let X"), "flags.md"),
            rule("unicode class", regex(r"^\w+\(\w\); \w+"), "unicode.md"),
        ),
        ["regex_bait", "content"],
    ),
    # Rules bugbug rejects but lrv tolerates, in case a newer bugbug adds them.
    # tests/review_context_test.rs says what lrv loads for each.
    (
        "tolerated_unknown_rule_field",
        rules(
            '[[rules]]\nname = "x"\ndescripton = "typo"\n'
            'when = { any_file = { ext = [".cpp"] } }\n'
            'load = [{ type = "file", path = "x.md" }]\n',
            OK,
        ),
        None,
    ),
    (
        "tolerated_unknown_action_type",
        rules(
            '[[rules]]\nname = "x"\nwhen = { any_file = { ext = [".cpp"] } }\n'
            'load = [{ type = "url", path = "x" }, { type = "file", path = "x.md" }]\n',
            OK,
        ),
        None,
    ),
    (
        "tolerated_unknown_predicate",
        rules(rule("x", '{ some_file = { ext = [".cpp"] } }', "x.md"), OK),
        None,
    ),
    (
        "tolerated_unknown_predicate_under_not",
        rules(rule("x", '{ not = { some_file = { ext = [".js"] } } }', "x.md"), OK),
        None,
    ),
    (
        "tolerated_unknown_file_field",
        rules(rule("x", '{ any_file = { includes = ["dom/**"] } }', "x.md"), OK),
        None,
    ),
    (
        "tolerated_new_file_field",
        rules(
            rule(
                "x", '{ any_file = { include = ["dom/**"], max_lines = 10 } }', "x.md"
            ),
            OK,
        ),
        None,
    ),
    (
        "tolerated_empty_file_predicate",
        rules(rule("x", "{ any_file = {} }", "x.md"), OK),
        None,
    ),
    (
        "tolerated_variable_width_lookbehind",
        rules(rule("x", regex("(?<!//.*)TODO"), "x.md"), OK),
        None,
    ),
    ("rejects_missing_version", "rules = []\n", None),
    ("rejects_missing_when", 'version = 1\n[[rules]]\nname = "x"\nload = []\n', None),
    (
        "rejects_two_predicates",
        rules(
            rule(
                "x",
                '{ any_file = { ext = [".js"] }, all_files = { ext = [".js"] } }',
                "x.md",
            )
        ),
        None,
    ),
    ("rejects_empty_all", rules(rule("x", "{ all = [] }", "x.md")), None),
    (
        "rejects_unknown_ref",
        rules(rule("x", '{ any_file = { ref = "files.nope" } }', "x.md")),
        None,
    ),
    (
        "rejects_ref_with_fields",
        rules(
            rule("x", '{ any_file = { ref = "files.a", ext = [".js"] } }', "x.md"),
            header='\n[definitions.files.a]\next = [".js"]\n',
        ),
        None,
    ),
    ("rejects_invalid_regex", rules(rule("x", regex("("), "x.md")), None),
    ("rejects_huge_repeat", rules(rule("x", regex("a{99999999999}"), "x.md")), None),
    (
        "rejects_deep_nesting",
        rules(rule("x", regex("(" * 5000 + ")" * 5000), "x.md")),
        None,
    ),
    ("rejects_bad_side", rules(rule("x", regex("a", "both"), "x.md")), None),
    (
        "rejects_file_without_path",
        rules(
            '[[rules]]\nname = "x"\nwhen = { any_file = { ext = [".js"] } }\nload = [{ type = "file" }]\n'
        ),
        None,
    ),
]


def fenced_examples(markdown):
    fence = re.compile(
        r"^```(?P<info>[^\n]*)\n(?P<body>.*?)^```", re.MULTILINE | re.DOTALL
    )
    for match in fence.finditer(markdown):
        if match.group("info").split() == ["toml", "review-context"]:
            yield markdown.count("\n", 0, match.start()) + 1, match.group("body")


def matched_loads(text, diff):
    config = parse_review_context_toml(text)
    return [
        [matched.action.path, matched.matched_rules]
        for matched in collect_actions(diff, config)
        if isinstance(matched.action, LoadFileAction) and matched.action.repo is None
    ]


def record(name, text, diffs):
    try:
        parse_review_context_toml(text)
    except (ReviewContextValidationError, ValueError) as error:
        if diffs is not None:
            raise SystemExit(f"{name}: bugbug rejects rules meant to parse: {error}")
        return {"name": name, "rules": text, "error": str(error)}
    if diffs is None:
        raise SystemExit(f"{name}: bugbug accepts rules meant to be rejected")
    return {
        "name": name,
        "rules": text,
        "diffs": [
            {
                "name": diff,
                "diff": DIFFS[diff],
                "loads": matched_loads(text, DIFFS[diff]),
            }
            for diff in diffs
        ],
    }


def main():
    bugbug = Path(sys.argv[1])
    revision = subprocess.run(
        ["git", "-C", bugbug, "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.strip()
    cases = [record(name, text, diffs) for name, text, diffs in CASES]
    every_diff = list(DIFFS)
    example = (bugbug / "docs/code-review-context-example.toml").read_text()
    cases.append(record("docs_example_file", example, every_diff))
    docs = (bugbug / "docs/code-review-skills.md").read_text()
    for line, text in fenced_examples(docs):
        cases.append(record(f"code-review-skills.md:{line}", text, every_diff))
    OUTPUT.parent.mkdir(exist_ok=True)
    OUTPUT.write_text(json.dumps({"bugbug": revision, "cases": cases}, indent=1) + "\n")


if __name__ == "__main__":
    main()
