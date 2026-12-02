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
      viewEl.style.padding = '16px';
      viewEl.style.overflow = 'auto';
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

    const reviewNotes = this.reviewNoteManager.getNotesForFile('(commit)');
    const comments = this.commentManager.getCommentsForFile('(commit)');

    if (reviewNotes.length > 0) {
      const reviewNotesHeader = el('h3', { text: 'Review Notes' });
      reviewNotesHeader.style.marginTop = '24px';
      reviewNotesHeader.style.fontSize = '14px';
      viewEl.appendChild(reviewNotesHeader);

      const noteList = el('div');
      reviewNotes.forEach((note) => {
        const row = this.buildReviewNoteNode(note);
        row.style.height = 'auto';
        row.style.margin = '0 0 8px 0';
        noteList.appendChild(row);
      });
      viewEl.appendChild(noteList);
    }

    const commentsHeader = el('h3', { text: 'Comments' });
    commentsHeader.style.marginTop = reviewNotes.length > 0 ? '16px' : '24px';
    commentsHeader.style.fontSize = '14px';
    viewEl.appendChild(commentsHeader);

    const list = el('div');
    if (comments.length === 0) {
      const empty = el('div');
      empty.style.color = 'var(--text-secondary)';
      empty.style.fontSize = '12px';
      empty.style.padding = '8px 0';
      empty.textContent = this.diff?.commit_message
        ? 'No commit-level comments yet. Click the commit title above to comment on the message.'
        : 'No commit-message comments yet.';
      list.appendChild(empty);
    } else {
      comments.forEach((c) => {
        const row = el('div');
        row.style.display = 'flex';
        row.style.flexDirection = 'column';
        row.style.gap = '8px';
        row.style.padding = '12px';
        row.style.marginBottom = '8px';
        row.style.border = '1px solid var(--border-color)';
        row.style.borderRadius = '4px';
        row.style.background = 'var(--bg-elevated)';

        const lineLabel = el('div');
        lineLabel.style.fontSize = '11px';
        lineLabel.style.color = 'var(--text-secondary)';
        lineLabel.textContent =
          !this.diff?.commit_message && commentStartLine(c) === 1
            ? 'Summary'
            : `Commit message line ${commentLineLabel(c)}`;

        const bodyRow = el('div');
        bodyRow.style.display = 'flex';
        bodyRow.style.justifyContent = 'space-between';
        bodyRow.style.alignItems = 'flex-start';
        bodyRow.style.gap = '12px';

        const body = el('div');
        body.style.whiteSpace = 'pre-wrap';
        body.style.fontFamily = 'var(--font-sans)';
        body.style.fontSize = '13px';
        body.style.flex = '1';
        body.textContent = commentDisplayText(c);

        const del = el('button', { className: 'btn-danger', text: 'Delete' });
        del.style.fontSize = '11px';
        del.style.padding = '4px 8px';
        del.onclick = () => {
          const absIndex = this.commentManager.findComment('(commit)', commentStartLine(c), c.side);
          if (absIndex >= 0) {
            this.commentManager.removeComment(absIndex);
          }
        };

        bodyRow.appendChild(body);
        bodyRow.appendChild(del);
        row.appendChild(lineLabel);
        row.appendChild(bodyRow);
        list.appendChild(row);
      });
    }
    viewEl.appendChild(list);
    this.renderFileList();
  }
}
