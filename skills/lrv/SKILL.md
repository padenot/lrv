---
name: lrv
description: show diffs for human code review in lrv
---

# lrv

Run `lrv` to open a diff in a browser UI for code review. The user finishes
the review and comments are returned as JSON or text. Apply all comments as
code fixes.

## NEVER pipe or redirect lrv's output

`lrv`'s **stdout is how the review comments reach you**. It is the entire point
of running the tool. NEVER pipe it, NEVER redirect it, NEVER capture it.

NEVER do any of these:

```
git diff | lrv > /tmp/review.json      # WRONG — comments lost
git diff | lrv | tee /tmp/review.json  # WRONG — comments lost
git diff | lrv | jq .                  # WRONG — comments lost
git diff | lrv | cat                   # WRONG — comments lost
RESULT=$(git diff | lrv)               # WRONG — comments lost
git diff | lrv &                       # WRONG — comments lost
```

Do this instead — `lrv` is the last command in the pipeline, nothing after it:

```
git diff | lrv --title="description"
```

Piping a diff *into* `lrv` is required and correct. It is `lrv`'s own output
that must never be piped, redirected, backgrounded with `&`, or captured into a
variable or file. If you redirect it, the user's review is thrown away and their work is
wasted.

## Usage

```
# Uncommitted changes
jj diff --git | lrv --title="description"
git diff | lrv --title="description"

# Single committed revision
lrv --cmd "jj show --git -r <rev>"
lrv --cmd "git show HEAD"

# Full branch as a series of commits
lrv --series "trunk()..@"    # jj revset
lrv --series "main..HEAD"    # git range

# Local LLM pre-review requested by the user
# 1. Review the diff yourself before launching lrv.
# 2. Write findings as review notes JSON.
# 3. Launch lrv with those notes.
git diff > /tmp/lrv.diff
lrv --file /tmp/lrv.diff --review-notes-file /tmp/lrv-local-review.json
```

## Loading external review comments

```bash
# Validate a review notes JSON file
lrv --validate-review-notes /tmp/notes.json

# GitHub PR comments (pipe gh output, don't let lrv call gh itself)
gh api --paginate repos/OWNER/REPO/pulls/N/comments > /tmp/pr-comments.json
git diff main..HEAD | lrv --github-pr-comments /tmp/pr-comments.json
# or with process substitution
git diff main..HEAD | lrv --github-pr-comments <(gh api --paginate repos/OWNER/REPO/pulls/N/comments)

# Phabricator — with API token (PHABRICATOR_API_KEY env var)
lrv --phab-revision D123456 ...

# Phabricator — without token, using mcp__moz__get_phabricator_revision
# 1. Call the MCP tool and write its output to a file
# 2. Pass to lrv
lrv --phab-mcp-comments /tmp/phab.md ...
```

## Behavior

- Never run `lrv` in a sub-agent.
- If your harness can run a command as a background task that keeps its output
  and notifies you when it exits (e.g. Claude Code's `run_in_background`), run
  `lrv` that way. A foreground call blocks you until the user finishes, so you
  can't listen for discussions, and the tool's timeout can end the review
  early. Some harnesses also keep a CPU core busy while a foreground command
  waits, which can make the review page sluggish on a slower machine.
  Only if background is not an option, run it in the
  foreground with the longest timeout allowed. If the timeout kills it, tell
  the user the review was cut short. Comments from `lrv --recover` are then
  unfinished drafts, so ask before applying them.
- Never pipe, redirect, `&`-background, or capture `lrv`'s output. Read the
  comments from the tool result, or from the background task's output once it
  exits. Don't poll for them before then.
- Always print the URL(s) so the user can open them. From a background task,
  read them from its output once lrv has started.
- Wait for the user to finish the review.
- If the overall feedback is `LGTM. No comments.`, the reviewer approved the
  diff and there are no fixes to apply.
- Plan one fix per comment before touching any code. Never skip a comment.
- Apply all fixes directly. No explanations or commentary.
- A comment with `in_reply_to` responds to a review note (`author`, `body`,
  `source_url`). An empty `body` means the user accepted that note for the agent to address; otherwise `body` is
  the user's reply, which tells you how they want it handled.
- If the user asks for a local LLM pre-review, perform the review as the
  `lrv-agent` skill's "Writing review notes" describes before starting `lrv`, write a JSON array of review notes, and pass it with
  `--review-notes-file`. Do not make `lrv` call a model.
- Local pre-review note schema: `file`, `line`, `side`, and `body` are
  required. Optional fields: `id`, `author`, `date`, `source_url`,
  `commit_idx`. Use exact diff file paths; use `side: "new"` for comments on
  changed/new code; use `file: "(commit)"`, `line: 1`, `side: "new"` for
  global comments. In series mode, set `commit_idx` to the zero-based commit
  index.
- Single-commit mode: put the change in the correct commit (amend, absorb, squash).
- If comments are somehow lost anyway, they are also stored in a local SQLite
  database: `lrv --list-reviews` lists stored review sessions and
  `lrv --recover [<id>]` prints one session's comments as JSON.
- Series mode: output is a `commits` array, each entry has `commit_hash`,
  `commit_message`, and a `comments` list. Work through the array in order:
  for each commit that has comments, edit that commit and apply all its fixes,
  then return to the top of the stack before moving on.
- A comment with `in_reply_to` may carry `origin: "host"` when the note it
  answers was imported from a code host.

## Working in a running review

To review commits, add notes, or listen for and answer discussions in a
review the user already has open, use the `lrv-agent` skill. Never start a
second lrv for that.
