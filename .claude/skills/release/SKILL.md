---
name: release
description: Tag a new version, make a new release
---

# Release Process

Run `just release X.Y.Z` from a clean, synchronized `main`. You can also pass
`major`, `minor`, or `patch` to calculate the next version. The script runs the
release checks, commits the version bump, and pushes the tag.

Pass a Markdown summary as the second argument to put release highlights above
the commit list, for example `just release patch /path/to/highlights.md`.

The tag triggers GitHub Actions to publish the crate and create a GitHub release
with binaries and the notes from the tag annotation.
