import { clearEl, el } from './dom';
import { commentDisplayText, commentEndLine, commentLineLabel, commentStartLine } from './comments';
import type { ReviewComment } from './comments';
import { appendLinkifiedText } from './linkify';
import { openModal } from './modal';
import { MOD_KEY_LABEL } from './platform';
import type { AppContext, CommitMessageDraft } from './types/app';
import { buildCommentForm, type CommentFormAction } from './comment-form';
import type { Discussion } from './discussions';
import type { ReviewNote } from './review-notes';

export class CommitMethods {
  declare commentManager: AppContext['commentManager'];
  declare reviewNoteManager: AppContext['reviewNoteManager'];
  declare currentFileIsCommit: boolean;
  declare _commitViewEl: HTMLElement | null;
  declare diff: AppContext['diff'];
  declare files: AppContext['files'];
  declare loadFile: AppContext['loadFile'];
  declare isStacked: AppContext['isStacked'];
  declare revealLineInStacked: AppContext['revealLineInStacked'];
  declare resetFileView: AppContext['resetFileView'];
  declare renderFileList: () => void;
  declare renderCommitMessagePanel: AppContext['renderCommitMessagePanel'];
  declare buildReviewNoteNode: (note: ReviewNote) => HTMLElement;
  declare overallReviewComment: AppContext['overallReviewComment'];
  declare commitMessageDrafts: AppContext['commitMessageDrafts'];
  declare discussionManager: AppContext['discussionManager'];
  declare buildDiscussionNode: (discussion: Discussion) => HTMLElement;
  declare deleteDiscussion: AppContext['deleteDiscussion'];
  declare summarizeDiscussion: AppContext['summarizeDiscussion'];
  declare agentAttached: boolean;
  declare commitMessageOpen: boolean;

  showCommitSummaryDialog() {
    const modKey = MOD_KEY_LABEL;
    const footerContent = [
      el('button', { className: 'btn-secondary cancel-btn', text: 'Cancel' }),
      el('button', { className: 'btn-primary save-btn', text: 'Add Summary Comment' }),
    ];

    const { modal, body, close } = openModal({
      title: 'Add Review Summary',
      titleId: 'commit-summary-dialog',
      footerContent,
      onKeydown: (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          save();
        }
      },
    });

    modal.style.maxWidth = '600px';
    body.style.padding = '20px';

    const explainer = el('div', {
      className: 'commit-summary-help',
      text: 'Use this for high-level feedback that is not tied to a specific file or line.',
    });
    const ta = el('textarea', {
      className: 'comment-textarea',
      attrs: {
        placeholder: `Add summary comment… (${modKey}+Enter to save)`,
        autofocus: true,
      },
    });
    body.append(explainer, ta);

    const autoResize = () => {
      ta.style.height = 'auto';
      ta.style.height = `${ta.scrollHeight}px`;
    };
    ta.addEventListener('input', autoResize);
    ta.value = this.overallReviewComment;

    const save = () => {
      const bodyText = ta.value.trim();
      this.overallReviewComment = bodyText;
      this.renderFileList();
      if (this.currentFileIsCommit) {
        this.loadCommitView();
      }
      close();
    };

    modal.querySelector<HTMLButtonElement>('.cancel-btn')!.onclick = close;
    modal.querySelector<HTMLButtonElement>('.save-btn')!.onclick = save;
    setTimeout(() => {
      ta.focus();
      autoResize();
    }, 0);
  }

  buildCommitMessageCard(msgText: string) {
    const commitIdx = this.commentManager.currentCommitIdx;
    const currentDraft = this.commitMessageDrafts.get(commitIdx);
    const discussions = this.discussionManager.getForFile('(commit)');
    const comments = this.commentManager.getCommentsForFileIndexed('(commit)');
    const card = el('div', { className: 'commit-message-card' });
    card.appendChild(
      el('div', { className: 'commit-message-card-header' }, [
        el('span', { className: 'commit-message-card-title', text: 'Commit message' }),
        el('span', { className: 'commit-message-card-hint', text: 'Click a line to comment' }),
      ]),
    );

    if (!msgText) {
      card.appendChild(el('div', { className: 'commit-message-empty', text: '(no message)' }));
      return card;
    }
    const msgContainer = el('div', { className: 'commit-message-body' });
    const lines = msgText.split('\n');
    lines.forEach((lineText, lineIndex) => {
      const lineNum = lineIndex + 1;
      const lineDiv = el('div', { className: 'commit-message-line' });
      const lineNumber = el('span', {
        className: 'commit-message-line-number',
        text: String(lineNum),
      });
      const lineContent = el('span', { className: 'commit-message-line-text' });
      appendLinkifiedText(lineContent, lineText || ' ');
      const commentButton = el('button', {
        className: 'commit-message-comment-button',
        text: 'Comment',
        attrs: {
          type: 'button',
          'aria-label': `Comment on commit message line ${lineNum}`,
        },
      });
      commentButton.onclick = () => this.openCommitLineDraft(lineNum);
      lineDiv.append(lineNumber, lineContent, commentButton);
      lineDiv.addEventListener('click', (event) => {
        const target = event.target as Element | null;
        if (target?.closest('a, button')) {
          return;
        }
        this.openCommitLineDraft(lineNum);
      });
      msgContainer.appendChild(lineDiv);

      // Comments sit under their last line; ones past the end go under the last line.
      const isLast = lineNum === lines.length;
      const underLine = (entry: { line: ReviewComment['line'] }) => {
        const end = commentEndLine(entry);
        return end === lineNum || (isLast && end > lineNum);
      };
      const thread = comments.filter(({ comment }) => underLine(comment));
      const lineDiscussions = discussions.filter(underLine);
      const draft = currentDraft && underLine(currentDraft) ? currentDraft : null;
      if (thread.length > 0 || lineDiscussions.length > 0 || draft) {
        const threadEl = el('div', { className: 'commit-message-thread' });
        thread
          .filter(({ comment }) => comment !== draft?.editComment)
          .forEach(({ comment, index }) =>
            threadEl.appendChild(this.buildCommitLineComment(comment, index)),
          );
        lineDiscussions.forEach((discussion) =>
          threadEl.appendChild(this.buildDiscussionNode(discussion)),
        );
        if (draft) {
          threadEl.appendChild(this.buildCommitLineDraft(draft));
        }
        msgContainer.appendChild(threadEl);
      }
    });
    card.appendChild(msgContainer);
    return card;
  }

  openCommitLineDraft(lineNum: number) {
    const commitIdx = this.commentManager.currentCommitIdx;
    const draft = this.commitMessageDrafts.get(commitIdx);
    if (!draft || draft.line !== lineNum || draft.editComment || draft.discussion) {
      this.commitMessageDrafts.set(commitIdx, { line: lineNum, body: '', focus: true });
    } else {
      draft.focus = true;
    }
    this.renderCommitMessagePanel();
  }

  openCommitDiscussionDraft(discussion: Discussion) {
    this.commitMessageOpen = true;
    this.commitMessageDrafts.set(this.commentManager.currentCommitIdx, {
      line: discussion.line,
      body: '',
      discussion,
      focus: true,
    });
    this.renderCommitMessagePanel();
  }

  private buildCommitLineDraft(draft: CommitMessageDraft) {
    const commitIdx = this.commentManager.currentCommitIdx;
    const reset = () => {
      if (this.commitMessageDrafts.get(commitIdx) === draft) {
        this.commitMessageDrafts.delete(commitIdx);
        this.renderCommitMessagePanel();
      }
    };
    const alternatives: CommentFormAction[] = draft.editComment
      ? [
          {
            label: 'Delete',
            variant: 'danger',
            className: 'delete-btn',
            needsText: false,
            run: () => {
              const index = this.commentManager.comments.indexOf(draft.editComment!);
              if (index >= 0) {
                this.commentManager.removeComment(index);
              }
              reset();
            },
          },
        ]
      : draft.discussion
        ? [
            {
              label: 'Summarize',
              className: 'summarize-btn',
              busyLabel: 'Summarizing…',
              busy: draft.summarizing,
              needsText: false,
              run: async () => {
                draft.summarizing = true;
                delete draft.error;
                try {
                  draft.body = await this.summarizeDiscussion(draft.discussion!);
                } catch (err) {
                  draft.error =
                    err instanceof Error ? err.message : 'Failed to request a summary. Try again.';
                } finally {
                  delete draft.summarizing;
                  this.renderCommitMessagePanel();
                }
              },
            },
          ]
        : [
            {
              label: 'Discuss',
              className: 'discuss-btn',
              failure: 'Failed to send discussion. Try again.',
              altShortcut: {
                hint: `${MOD_KEY_LABEL}+Alt+Enter to discuss`,
                enabled: () => this.agentAttached,
              },
              run: async (body) => {
                await this.discussionManager.send({
                  file: '(commit)',
                  line: draft.line,
                  side: 'new',
                  body,
                  ...(commitIdx === null ? {} : { commit_idx: commitIdx }),
                });
                reset();
              },
            },
          ];
    const form = buildCommentForm({
      className: 'stacked-comment-form commit-message-comment-form',
      value: draft.body,
      error: draft.error,
      placeholder: `Add a comment… (${MOD_KEY_LABEL}+Enter to save)`,
      submit: {
        label: 'Save',
        run: async (body) => {
          if (draft.discussion) {
            await this.deleteDiscussion(draft.discussion);
          }
          if (draft.editComment) {
            const index = this.commentManager.comments.indexOf(draft.editComment);
            if (index < 0) {
              throw new Error('This comment has been deleted. Copy your text before cancelling.');
            }
            this.commentManager.updateComment(index, body);
          } else {
            this.commentManager.addComment({
              file: '(commit)',
              line: draft.line,
              side: 'new',
              body,
              ...(commitIdx === null ? {} : { commit_idx: commitIdx }),
            });
          }
          reset();
        },
      },
      alternatives,
      onCancel: reset,
      onInput: (body) => {
        draft.body = body;
      },
    });
    if (draft.focus) {
      draft.focus = false;
      queueMicrotask(() => form.textarea.isConnected && form.textarea.focus());
    }
    return form.root;
  }

  private buildCommitLineComment(comment: ReviewComment, index: number) {
    const box = el('div', { className: 'stacked-comment-box' });
    const meta = el('div', {
      className: 'stacked-comment-meta',
      text: `Line ${commentLineLabel(comment)}`,
    });
    const body = el('div', {
      className: 'stacked-comment-body',
      text: commentDisplayText(comment),
    });
    const edit = el('button', { className: 'stacked-comment-edit btn-secondary', text: 'Edit' });
    const del = el('button', { className: 'stacked-comment-del btn-danger', text: 'Delete' });
    edit.onclick = () => {
      this.commitMessageDrafts.set(this.commentManager.currentCommitIdx, {
        line: comment.line,
        body: comment.body,
        editComment: comment,
        focus: true,
      });
      this.renderCommitMessagePanel();
    };
    del.onclick = () => this.commentManager.removeComment(index);
    box.append(meta, body, el('div', { className: 'stacked-comment-actions-row' }, [edit, del]));
    return box;
  }

  loadCommitView() {
    this.resetFileView();
    this.currentFileIsCommit = true;
    const container = document.getElementById('editor-container');
    if (!container) {
      return;
    }
    container.style.display = 'none';
    const stackedContainer = document.getElementById('stacked-container');
    if (stackedContainer) {
      stackedContainer.style.display = 'none';
    }
    if (!this._commitViewEl) {
      const host = document.querySelector('.content');
      if (!host) {
        return;
      }
      const viewEl = el('div', { className: 'commit-view' });
      host.appendChild(viewEl);
      this._commitViewEl = viewEl;
    }
    const viewEl = this._commitViewEl;
    clearEl(viewEl);
    viewEl.style.display = '';

    const rev = this.diff?.commit_hash ?? '';
    if (rev) {
      viewEl.appendChild(el('div', { className: 'commit-view-hash', text: rev }));
    }

    const fileOrder = new Map(this.files.map((file, index) => [file.path, index]));
    const order = (entry: ReviewComment) =>
      entry.file === '(commit)' ? -1 : (fileOrder.get(entry.file) ?? this.files.length);
    const compare = (a: ReviewComment, b: ReviewComment) =>
      order(a) - order(b) || commentStartLine(a) - commentStartLine(b);
    const comments = this.commentManager
      .getCommentsForCommitIndexed()
      .sort((a, b) => compare(a.comment, b.comment));
    const notes = this.reviewNoteManager.getNotesForCommit().sort(compare);
    const discussions = this.discussionManager.getForCommit().sort(compare);
    const threadsByNote = new Map<ReviewNote, Discussion[]>();
    const standalone: Discussion[] = [];
    for (const discussion of discussions) {
      const target = discussion.note;
      const note =
        target &&
        notes.find(
          (note) =>
            note.file === discussion.file &&
            note.side === discussion.side &&
            (target.id
              ? note.id === target.id
              : note.body === target.body &&
                (note.origin ?? 'agent') === (target.origin ?? 'agent')),
        );
      if (note) {
        const threads = threadsByNote.get(note) ?? [];
        threads.push(discussion);
        threadsByNote.set(note, threads);
      } else {
        standalone.push(discussion);
      }
    }
    const agentNotes = notes.filter((note) => (note.origin ?? 'agent') === 'agent');
    const hostNotes = notes.filter((note) => note.origin === 'host');

    const appendSection = (title: string, rows: HTMLElement[]) => {
      if (rows.length === 0) {
        return;
      }
      viewEl.appendChild(
        el('section', { className: 'overview-section' }, [el('h3', { text: title }), ...rows]),
      );
    };
    const buildNoteRow = (note: ReviewNote) =>
      el('div', { className: 'overview-note' }, [
        this.buildOverviewLocation(note),
        this.buildReviewNoteNode(note),
        ...(threadsByNote.get(note) ?? []).map((thread) => this.buildDiscussionNode(thread)),
      ]);
    appendSection('Your comments', [
      ...comments.map(({ comment, index }) => this.buildOverviewCommentRow(comment, index)),
      ...standalone.map((thread) =>
        el('div', { className: 'overview-discussion' }, [
          this.buildOverviewLocation(thread),
          this.buildDiscussionNode(thread),
        ]),
      ),
    ]);
    appendSection('Agent notes', agentNotes.map(buildNoteRow));
    appendSection('Phabricator / GitHub', hostNotes.map(buildNoteRow));
    if (comments.length === 0 && notes.length === 0 && discussions.length === 0) {
      viewEl.appendChild(el('div', { className: 'overview-empty', text: 'No comments yet.' }));
      viewEl.appendChild(
        el('div', {
          className: 'overview-help',
          text: this.diff?.commit_message
            ? 'Click the commit title above to comment on its message, or select a file to comment on code.'
            : 'No commit message available. Select a file to comment on code.',
        }),
      );
    }
    this.renderFileList();
  }

  private buildOverviewLocation(entry: ReviewComment) {
    if (entry.file === '(commit)') {
      return el('div', {
        className: 'overview-location',
        text:
          !this.diff?.commit_message && commentStartLine(entry) === 1
            ? 'Summary'
            : `Commit message line ${commentLineLabel(entry)}`,
      });
    }
    const location = el('button', {
      className: 'overview-location',
      text: `${entry.file}:${commentLineLabel(entry)}${entry.side === 'old' ? ' (old)' : ''}`,
      attrs: { type: 'button' },
    });
    // Open the file in the current view, scrolled to the line the entry sits under.
    location.onclick = () => {
      const index = this.files.findIndex((file) => file.path === entry.file);
      if (index < 0) {
        return;
      }
      const line = commentEndLine(entry);
      if (this.isStacked) {
        void this.revealLineInStacked(index, entry.side, line);
      } else {
        void this.loadFile(index, { side: entry.side, line });
      }
    };
    return location;
  }

  private buildOverviewCommentRow(comment: ReviewComment, index: number) {
    const del = el('button', { className: 'btn-danger', text: 'Delete' });
    del.onclick = () => this.commentManager.removeComment(index);
    return el('div', { className: 'overview-comment' }, [
      this.buildOverviewLocation(comment),
      el('div', { className: 'overview-comment-content' }, [
        el('div', { className: 'overview-comment-body', text: commentDisplayText(comment) }),
        del,
      ]),
    ]);
  }
}
