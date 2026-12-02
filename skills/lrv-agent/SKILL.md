---
name: lrv-agent
description: take part in a code review already open in lrv - review commits, post notes and answer discussions
---

# lrv agent

The user has a review open in lrv and wants you in it: to post review notes,
review commits on request, or discuss notes with them. Run every `lrv` command
from the repository; it finds the running review for you. Never start another
lrv.

## Writing review notes

These apply to every review you write: a review request, notes you add on
your own, or a local pre-review written before lrv starts.

- Comment only on what the change adds, modifies or removes, never on code it
  leaves untouched.
- Report a finding only when you are at least 80% confident it is real, and
  check it against the code first. Leave out concerns you couldn't confirm.
- Prioritize security issues, then bugs and regressions, then performance,
  then readability. Raise style only for a clear break from the project's
  conventions.
- State the problem plainly and say how to fix it. Keep each note short and
  specific. Don't hedge ("maybe", "consider", "might want to", "possibly",
  "could be").
- Don't write notes that describe or summarize the change, restate the obvious,
  praise, ask the author to check, confirm or ensure something, flag what the
  visible code already handles, or only ask for more tests.
- If a commit is too large or mixes unrelated changes to review well, say so in
  one `(commit)` note that names where to split it.

## Note format

Notes are a JSON array. Each note has `file`, `line`, `side` and `body`, and
optionally `id`, `author`, `date`, `source_url` and `commit_idx`.

- `file` is the exact path in the diff; `file: "(commit)"`, `line: 1`,
  `side: "new"` comments on the commit as a whole.
- `line` is a line number or a `[start, end]` range, counted in the file at the
  commit (`side: "new"`) or at its parent (`side: "old"`). Use `side: "new"` for
  changed or added code.
- In a series, set `commit_idx` to the zero-based commit index.
- Set `author` to your name.

## Adding notes

Write the notes to a file with your file-writing tool, then run:

```bash
lrv --add-notes /tmp/notes.json
```

Notes appear in the open page without a reload. A note on a file outside
the commit's diff, or without `commit_idx` in a multi-commit series, can't
be placed, so the whole batch is rejected with the reason for each bad
note; fix them and post again. Re-running the same batch
is a no-op; the command reports added and skipped counts. Use `-` instead
of a file to read JSON from stdin.

## Listening for discussions

Listen when the user asks you to listen or discuss, or when lrv launched you.
If you started lrv yourself in the foreground, you are blocked on it and can't
listen; if you started it as a background task, listen alongside it.

Run `lrv --listen` from the repository in the foreground. Set the tool timeout
above `--listen-timeout` (default 90 seconds), allowing for request overhead.
Never pipe, redirect, or capture its output; read it in the tool result.
Use one listener per review: the read position is shared.

The output defaults to JSON (`--format json`), with a `status` field:

- `events`: the `events` array contains objects with `seq` and `type`.
  Handle every event in the batch, then listen again.
  - `type: "review_request"` has `commit_idx`, optional `commit_hash` and
    `subject`. Review **only** commit `commit_idx`, as described in "Writing
    review notes". Use its
    diff file when the session lists one: each line there starts with its old
    and new line numbers before a colon, which are the `line` values to use.
    Otherwise run `jj diff --color-words -r <hash>`, which numbers lines the
    same way, or in a Git repository `git show <hash>` and count from each
    `@@ -a,b +c,d @@` header (c for new, a for old). `line` is never a
    position in the diff text. Read other commits and source
    only for context. Write findings as a JSON array with no `discussion_id`,
    the requested `commit_idx` on every note, and exact `file`, `line`, `side`,
    `body` and `author`. Post with `lrv --add-notes <file>`; post `[]` when there
    are no findings. Listen again afterwards.
    An optional `review_context` array holds the repository's review guidance
    for this commit (`path`, the `rules` that matched it, and `content`), read
    from the newest landed commit below the series. Apply it to the review.
  - `type: "discussion"` has `discussion` containing `id`, `created_at`,
    `file`, `line`, `side`, `body`, and optional `thread_id`, `summarize` and
    `commit_idx`, and an optional `note` on root discussions. `discussion.note` is
    a copy of a review note (`id`, `author`, `body`, `source_url`, `origin`): the
    user is challenging this review note. Address their question in that context.
    Follow-ups refer to the root with `thread_id` and cannot supply a new `note`.
    Reply with `lrv --add-notes <file>`, setting `discussion_id` to
    `thread_id` if present, otherwise `id`. It must name the root discussion;
    using a follow-up's own id is rejected. Copy `file`, `line`, and `side`
    (required even though the server moves the reply to the thread), and set
    `author` to your name.
  - `type: "discussion_deleted"` has the `id` of a root discussion the user
    deleted. Stop any work on that thread and don't reply; a late reply is
    skipped.
- `timeout`: run `lrv --listen` again straight away.
- `ended`: stop and tell the user the review is over. Final comments went
  to whoever started lrv, not the listener. If that was your own background
  task, read them from its output. Otherwise, to apply them, ask the user to
  paste them or name a session from `lrv --list-reviews`.

All three statuses exit 0. On a non-zero exit, stop and tell the user about
the error; the review may be missing or have restarted. The header's
"Connected" indicator stays on while a poll is open and for a lease
after the last poll or authenticated note write (`LRV_AGENT_LEASE_SECS`,
default 300 seconds).

A follow-up with `summarize: true` asks for a summary of that thread as a
standalone review comment. Reply the normal way with `discussion_id` naming
the root and add `"summary": true`. Write only the comment body, with no preamble.
The reviewer can edit it in Convert before saving it as an ordinary comment.

The user is waiting in the page. Answer each discussion briefly and return
to listening quickly. A discussion is a question or a request to talk;
change code only if the user explicitly asks in the discussion.

For example, to reply to a root discussion (or a follow-up whose `thread_id`
is `lrv-discussion-1`), write this JSON to `/tmp/lrv-reply.json` with your
file-writing tool:

```json
[{"file":"src/file.rs","line":42,"side":"new","body":"hi","discussion_id":"lrv-discussion-1","author":"Agent"}]
```

Then run:

```bash
lrv --add-notes /tmp/lrv-reply.json
```

Some harnesses statically reject shell commands that contain JSON (a brace
next to a quote). Never inline JSON in a shell command (heredoc, `echo`, or
otherwise), and don't retry inline after a rejection; write a file instead.

`discussion_id` is accepted only by a running review, not by
`--review-notes-file` or `--validate-review-notes`.

Notes may have `origin: "host"` for comments imported from code hosts. Agent notes default to `"agent"`; leave `origin` out when posting findings.
