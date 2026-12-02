use crate::types::*;
use anyhow::Result;

pub fn parse_diff(diff_text: &str) -> Result<DiffResponse> {
    let mut files = Vec::new();
    let mut total_additions = 0;
    let mut total_deletions = 0;

    let mut commit_hash: Option<String> = None;
    let mut commit_author: Option<String> = None;
    let mut commit_date: Option<String> = None;
    let mut commit_message: Option<String> = None;
    let mut jj_change_id: Option<String> = None;

    // Parse commit metadata if present (from git show / jj show / jj diff output)
    let diff_start_idx = if let Some(first_line) = diff_text.lines().next() {
        let extracted_hash = first_line
            .strip_prefix("commit ")
            .or_else(|| first_line.strip_prefix("Commit ID: "));

        if let Some(hash) = extracted_hash {
            commit_hash = Some(hash.split_whitespace().next().unwrap_or(hash).to_string());

            let mut message_lines = Vec::new();
            let mut in_message = false;
            let mut diff_line_idx = 0;

            for (idx, line) in diff_text.lines().enumerate() {
                if line.starts_with("diff --git") {
                    diff_line_idx = idx;
                    break;
                }

                // git: "Author: name", jj: "Author   : name (date)"
                if let Some(id) = line.strip_prefix("Change ID:") {
                    jj_change_id = Some(id.trim().to_string());
                }
                let is_author = line.starts_with("Author:") || line.starts_with("author ");
                let is_author_jj = !is_author
                    && line.starts_with("Author")
                    && line.contains(':')
                    && !line.starts_with("AuthorDate:");
                if is_author {
                    let author = line
                        .strip_prefix("Author:")
                        .or_else(|| line.strip_prefix("author "))
                        .unwrap_or("");
                    commit_author = Some(author.trim().to_string());
                } else if is_author_jj {
                    if let Some((_, val)) = line.split_once(':') {
                        commit_author = Some(val.trim().to_string());
                    }
                } else if let Some(date) = line
                    .strip_prefix("Date:")
                    .or_else(|| line.strip_prefix("AuthorDate:"))
                {
                    commit_date = Some(date.trim().to_string());
                } else if line.is_empty() {
                    if in_message {
                        message_lines.push("");
                    } else {
                        in_message = true;
                    }
                } else if in_message && line.starts_with("    ") {
                    message_lines.push(line.strip_prefix("    ").unwrap_or(line));
                }
            }

            // Strip trailing blank lines only
            while message_lines.last() == Some(&"") {
                message_lines.pop();
            }
            // `jj show` prints this placeholder for an undescribed change; the series
            // path reads jj's empty description, so treat it as no message to match.
            let jj_placeholder =
                jj_change_id.is_some() && message_lines == ["(no description set)"];
            if !message_lines.is_empty() && !jj_placeholder {
                commit_message = Some(message_lines.join("\n"));
            }

            diff_line_idx
        } else {
            0
        }
    } else {
        0
    };

    let mut current_file: Option<(String, Option<String>, FileStatus)> = None;
    let mut current_hunks: Vec<Hunk> = Vec::new();
    let mut current_lines: Vec<DiffLine> = Vec::new();
    let mut old_line = 0;
    let mut new_line = 0;
    let mut hunk_header = String::new();
    let mut hunk_old_start = 0;
    let mut hunk_new_start = 0;
    let mut old_path_temp: Option<String> = None;
    let mut is_rename = false;
    let mut is_copy = false;
    let mut rename_from: Option<String> = None;
    let mut current_old_blob: Option<String> = None;
    let mut current_new_blob: Option<String> = None;
    let mut is_deleted_file = false;
    let mut is_binary_file = false;

    for line in diff_text.lines().skip(diff_start_idx) {
        if line.starts_with("diff --git") {
            // Save previous file
            if let Some((path, old_path, status)) = current_file.take() {
                if !current_lines.is_empty() {
                    current_hunks.push(Hunk {
                        header: hunk_header.clone(),
                        old_start: hunk_old_start,
                        new_start: hunk_new_start,
                        lines: current_lines,
                    });
                    current_lines = Vec::new();
                }
                // Include renames and copies without hunks (100% similarity) and binary files
                if !current_hunks.is_empty()
                    || status == FileStatus::Renamed
                    || status == FileStatus::Copied
                    || is_binary_file
                {
                    files.push(FileDiff {
                        path,
                        old_path,
                        status,
                        hunks: current_hunks,
                        old_blob: current_old_blob.take(),
                        new_blob: current_new_blob.take(),
                        is_binary: is_binary_file,
                    });
                }
                current_hunks = Vec::new();
            }
            // Reset state for new file
            old_path_temp = None;
            is_rename = false;
            is_copy = false;
            rename_from = None;
            current_old_blob = None;
            current_new_blob = None;
            is_deleted_file = false;
            is_binary_file = false;
        } else if let Some(rest) = line.strip_prefix("index ") {
            // Example: index 2d81a82fc6..0dca82f7e2 100644
            let mut parts = rest.split_whitespace();
            if let Some(range) = parts.next() {
                if let Some((a, b)) = range.split_once("..") {
                    if !a.is_empty() {
                        current_old_blob = Some(a.to_string());
                    }
                    if !b.is_empty() {
                        current_new_blob = Some(b.to_string());
                    }
                }
            }
        } else if let Some(stripped) = line.strip_prefix("rename from ") {
            is_rename = true;
            rename_from = Some(stripped.to_string());
        } else if let Some(stripped) = line.strip_prefix("rename to ") {
            // For pure renames (100% similarity), there's no +++ line
            // So we need to create the file entry here
            let new_path = stripped.to_string();
            current_file = Some((new_path, rename_from.clone(), FileStatus::Renamed));
        } else if let Some(stripped) = line.strip_prefix("copy from ") {
            is_copy = true;
            rename_from = Some(stripped.to_string());
        } else if let Some(stripped) = line.strip_prefix("copy to ") {
            // For pure copies (100% similarity), there's no +++ line
            let new_path = stripped.to_string();
            current_file = Some((new_path, rename_from.clone(), FileStatus::Copied));
        } else if line.starts_with("new file mode") {
            // Mark as new file
            old_path_temp = Some("/dev/null".to_string());
        } else if line.starts_with("deleted file mode") {
            is_deleted_file = true;
        } else if let Some(stripped) = line.strip_prefix("Binary files ") {
            // e.g. "Binary files /dev/null and b/path differ"
            //      "Binary files a/path and b/path differ"
            //      "Binary files a/path and /dev/null differ"
            is_binary_file = true;
            if let Some(rest) = stripped.strip_suffix(" differ") {
                if let Some((a_part, b_part)) = rest.split_once(" and ") {
                    let (path, old_path, status) = if b_part == "/dev/null" || is_deleted_file {
                        let p = a_part.trim_start_matches("a/").to_string();
                        (p, None, FileStatus::Deleted)
                    } else if a_part == "/dev/null" || old_path_temp.as_deref() == Some("/dev/null")
                    {
                        let p = b_part.trim_start_matches("b/").to_string();
                        (p, None, FileStatus::Added)
                    } else {
                        let p = b_part.trim_start_matches("b/").to_string();
                        (p, None, FileStatus::Modified)
                    };
                    current_file = Some((path, old_path, status));
                }
            }
        } else if let Some(stripped) = line.strip_prefix("--- ") {
            // Old file path
            let old_path = stripped.trim_start_matches("a/").to_string();
            old_path_temp = Some(old_path);
        } else if let Some(stripped) = line.strip_prefix("+++ ") {
            // New file path
            let new_path = stripped.trim_start_matches("b/").to_string();

            // Determine status based on collected information
            let (final_path, final_old_path, status) = if is_rename {
                // Renamed file
                (new_path.clone(), rename_from.clone(), FileStatus::Renamed)
            } else if is_copy {
                (new_path.clone(), rename_from.clone(), FileStatus::Copied)
            } else if new_path == "/dev/null" {
                // Deleted file
                (
                    old_path_temp
                        .clone()
                        .unwrap_or_else(|| "unknown".to_string()),
                    None,
                    FileStatus::Deleted,
                )
            } else if old_path_temp.as_deref() == Some("/dev/null") {
                // New file
                (new_path.clone(), None, FileStatus::Added)
            } else {
                // Modified file
                (new_path.clone(), None, FileStatus::Modified)
            };

            current_file = Some((final_path, final_old_path, status));
        } else if line.starts_with("@@") {
            // Save previous hunk
            if !current_lines.is_empty() {
                current_hunks.push(Hunk {
                    header: hunk_header,
                    old_start: hunk_old_start,
                    new_start: hunk_new_start,
                    lines: current_lines,
                });
                current_lines = Vec::new();
            }

            // Parse hunk header: @@ -old_start,old_count +new_start,new_count @@
            hunk_header = line.to_string();
            if let Some(captures) = parse_hunk_header(line) {
                old_line = captures.0;
                new_line = captures.1;
                hunk_old_start = captures.0;
                hunk_new_start = captures.1;
            }
        } else if line.starts_with('+') && !line.starts_with("+++ ") {
            total_additions += 1;
            current_lines.push(DiffLine {
                line_type: LineType::Add,
                content: line.strip_prefix('+').unwrap_or("").to_string(),
                old_line: None,
                new_line: Some(new_line),
            });
            new_line += 1;
        } else if line.starts_with('-') && !line.starts_with("--- ") {
            total_deletions += 1;
            current_lines.push(DiffLine {
                line_type: LineType::Delete,
                content: line.strip_prefix('-').unwrap_or("").to_string(),
                old_line: Some(old_line),
                new_line: None,
            });
            old_line += 1;
        } else if let Some(stripped) = line.strip_prefix(' ') {
            current_lines.push(DiffLine {
                line_type: LineType::Context,
                content: stripped.to_string(),
                old_line: Some(old_line),
                new_line: Some(new_line),
            });
            old_line += 1;
            new_line += 1;
        }
    }

    // Save last file
    if let Some((path, old_path, status)) = current_file {
        if !current_lines.is_empty() {
            current_hunks.push(Hunk {
                header: hunk_header,
                old_start: hunk_old_start,
                new_start: hunk_new_start,
                lines: current_lines,
            });
        }
        // Include renames and copies without hunks (100% similarity) and binary files
        if !current_hunks.is_empty()
            || status == FileStatus::Renamed
            || status == FileStatus::Copied
            || is_binary_file
        {
            files.push(FileDiff {
                path,
                old_path,
                status,
                hunks: current_hunks,
                old_blob: current_old_blob,
                new_blob: current_new_blob,
                is_binary: is_binary_file,
            });
        }
    }

    let file_count = files.len();
    Ok(DiffResponse {
        files,
        stats: DiffStats {
            additions: total_additions,
            deletions: total_deletions,
            files_changed: file_count,
        },
        commit_hash,
        commit_author,
        commit_date,
        commit_message,
        jj_change_id,
    })
}

/// Where a line sits in one commit's view of a file.
enum LineState {
    /// Changed by this commit (added on the new side, deleted on the old side).
    Changed,
    /// Shown unchanged inside a hunk; carries the line number on the other side.
    Context(usize),
    /// Outside every hunk; carries the line number on the other side.
    Outside(usize),
}

/// Locate `line` on `side` of `file` and translate it to the other side.
fn locate_line(file: &FileDiff, line: usize, side: Side) -> LineState {
    let mut offset: isize = 0;
    for hunk in &file.hunks {
        let (mine, other): (Vec<_>, Vec<_>) = match side {
            Side::New => (
                hunk.lines.iter().map(|l| l.new_line).collect(),
                hunk.lines.iter().map(|l| l.old_line).collect(),
            ),
            Side::Old => (
                hunk.lines.iter().map(|l| l.old_line).collect(),
                hunk.lines.iter().map(|l| l.new_line).collect(),
            ),
        };
        for (i, m) in mine.iter().enumerate() {
            if *m == Some(line) {
                return match other[i] {
                    Some(o) => LineState::Context(o),
                    None => LineState::Changed,
                };
            }
        }
        let last = mine.iter().flatten().max().copied();
        let before = match last {
            Some(last) => last < line,
            None => match side {
                Side::New => hunk.new_start < line,
                Side::Old => hunk.old_start < line,
            },
        };
        if !before {
            break;
        }
        let mine_count = mine.iter().flatten().count() as isize;
        let other_count = other.iter().flatten().count() as isize;
        offset += other_count - mine_count;
    }
    LineState::Outside((line as isize + offset).max(1) as usize)
}

/// Trace a comment made on a combined diff (base..head) back to the series
/// commit responsible for the line, like an in-memory blame.
///
/// `line` is a head-file line for `Side::New` and a base-file line for
/// `Side::Old`. Returns `(commit_idx, line)` where `line` is the number on
/// that same side within the commit's own diff. For a line no commit changed,
/// falls back to the latest (new side) or earliest (old side) commit that
/// shows it as context, then to any commit touching the file.
pub fn attribute_line(
    diffs: &[DiffResponse],
    path: &str,
    line: usize,
    side: Side,
) -> Option<(usize, usize)> {
    let order: Vec<usize> = match side {
        Side::New => (0..diffs.len()).rev().collect(),
        Side::Old => (0..diffs.len()).collect(),
    };
    let mut cur_path = path.to_string();
    let mut cur_line = line;
    let mut shown: Option<(usize, usize)> = None;
    let mut touched: Option<(usize, usize)> = None;

    for i in order {
        let file = diffs[i].files.iter().find(|f| match side {
            Side::New => f.path == cur_path,
            Side::Old => f.old_path.as_deref().unwrap_or(&f.path) == cur_path,
        });
        let Some(file) = file else { continue };
        touched.get_or_insert((i, cur_line));
        let next = match locate_line(file, cur_line, side) {
            LineState::Changed => return Some((i, cur_line)),
            LineState::Context(o) => {
                shown.get_or_insert((i, cur_line));
                o
            }
            LineState::Outside(o) => o,
        };
        cur_line = next;
        cur_path = match side {
            Side::New => file.old_path.clone().unwrap_or_else(|| file.path.clone()),
            Side::Old => file.path.clone(),
        };
    }
    shown.or(touched)
}

/// Whether `diff` itself shows `line` on `side` of `path` (changed or context).
pub fn diff_shows_line(diff: &DiffResponse, path: &str, line: usize, side: Side) -> bool {
    diff.files
        .iter()
        .find(|f| f.path == path)
        .is_some_and(|f| !matches!(locate_line(f, line, side), LineState::Outside(_)))
}

fn parse_hunk_header(line: &str) -> Option<(usize, usize)> {
    // Parse: @@ -old_start,old_count +new_start,new_count @@
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 3 {
        return None;
    }

    let old_part = parts[1].trim_start_matches('-');
    let new_part = parts[2].trim_start_matches('+');

    let old_start = old_part.split(',').next()?.parse().ok()?;
    let new_start = new_part.split(',').next()?.parse().ok()?;

    Some((old_start, new_start))
}
