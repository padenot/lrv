import { DiscussionError, type Discussion } from './discussions';
import { el } from './dom';
import { MOD_KEY_LABEL } from './platform';
import {
  commentDisplayText,
  commentEndLine,
  commentLineLabel,
  commentStartLine,
  type CommentLine,
} from './comments';
import type { AppContext, Side } from './types/app';
import type { editor } from 'monaco-editor';

type EditorSelection = NonNullable<ReturnType<editor.IStandaloneCodeEditor['getSelection']>>;

export class CommentsUIMethods {
  declare editor: AppContext['editor'];
  declare files: AppContext['files'];
  declare currentFileIndex: number;
  declare commentManager: AppContext['commentManager'];
  declare discussionManager: AppContext['discussionManager'];
  declare deleteDiscussion: AppContext['deleteDiscussion'];
  declare summarizeDiscussion: AppContext['summarizeDiscussion'];
  declare agentAttached: boolean;
  declare modifiedDecorations: string[];
  declare originalDecorations: string[];
  declare currentWidget: AppContext['currentWidget'];
  declare renderFileList: () => void;
  declare lastModifiedRangeSelection: EditorSelection | null;
  declare lastOriginalRangeSelection: EditorSelection | null;
  declare commentLineFromEditorSelection: (
    editor: editor.IStandaloneCodeEditor,
    clickedLine: number,
    fallbackSelection: EditorSelection | null,
  ) => CommentLine;

  updateDecorations() {
    if (!this.editor) {
      return;
    }

    const file = this.files[this.currentFileIndex];
    if (!file) {
      return;
    }
    const comments = this.commentManager.getCommentsForFile(file.path);
    const modifiedEditor = this.editor.getModifiedEditor();
    const originalEditor = this.editor.getOriginalEditor();

    // Decorations for modified (new) side
    const modifiedDecorations = comments
      .filter((c) => c.side === 'new')
      .map((comment) => ({
        range: new monaco.Range(commentStartLine(comment), 1, commentEndLine(comment), 1),
        options: {
          isWholeLine: true,
          glyphMarginClassName: 'codicon codicon-comment',
          glyphMarginHoverMessage: { value: commentDisplayText(comment) },
        },
      }));

    // Decorations for original (old) side
    const originalDecorations = comments
      .filter((c) => c.side === 'old')
      .map((comment) => ({
        range: new monaco.Range(commentStartLine(comment), 1, commentEndLine(comment), 1),
        options: {
          isWholeLine: true,
          glyphMarginClassName: 'codicon codicon-comment',
          glyphMarginHoverMessage: { value: commentDisplayText(comment) },
        },
      }));

    this.modifiedDecorations = modifiedEditor.deltaDecorations(
      this.modifiedDecorations,
      modifiedDecorations,
    );
    this.originalDecorations = originalEditor.deltaDecorations(
      this.originalDecorations,
      originalDecorations,
    );
  }

  // With `discussion`, saving converts that thread into the comment.
  showCommentDialog(
    file: string,
    commentLine: CommentLine,
    monacoLineNumber: number,
    side: Side,
    discussion?: Discussion,
  ) {
    if (!this.editor) {
      return;
    }
    const targetEditor =
      side === 'new' ? this.editor.getModifiedEditor() : this.editor.getOriginalEditor();
    if (!discussion && !Array.isArray(commentLine)) {
      const resolvedCommentLine = this.commentLineFromEditorSelection(
        targetEditor,
        monacoLineNumber,
        side === 'new' ? this.lastModifiedRangeSelection : this.lastOriginalRangeSelection,
      );
      if (Array.isArray(resolvedCommentLine)) {
        commentLine = resolvedCommentLine;
      }
    }

    this.currentWidget?.close();

    // Check for existing comment
    const existingIndex = discussion
      ? -1
      : this.commentManager.findComment(file, monacoLineNumber, side);
    const existingComment = existingIndex >= 0 ? this.commentManager.comments[existingIndex] : null;

    const domNode = el('div', { className: 'inline-comment-box' });
    const updateMaxWidth = () => {
      const pane = domNode.closest('.monaco-editor')?.getBoundingClientRect();
      const editorNode = targetEditor.getDomNode();
      const availableWidth = pane
        ? pane.width - 32
        : (editorNode?.getBoundingClientRect().width ?? 0);
      domNode.style.maxWidth = `${Math.max(0, Math.min(availableWidth, window.innerWidth - 32))}px`;
    };
    const modKey = MOD_KEY_LABEL;
    const title = el('h3', {
      text: `Line ${existingComment ? commentLineLabel(existingComment) : this.commentLineLabel(commentLine)}${existingComment ? ' - Edit' : ''}`,
    });
    const textarea = el('textarea', {
      className: 'comment-textarea',
      attrs: { placeholder: 'Add your comment...' },
    });
    const discuss =
      existingComment || discussion
        ? null
        : el('button', { className: 'btn-secondary discuss-btn', text: 'Discuss' });
    const summarize = discussion
      ? el('button', { className: 'btn-secondary summarize-btn', text: 'Summarize' })
      : null;
    const error = el('div', { className: 'comment-error', attrs: { hidden: true } });
    const actions = el('div', { className: 'comment-actions' }, [
      el('button', { className: 'btn-primary save-btn', text: 'Save' }),
      el('button', { className: 'btn-secondary cancel-btn', text: 'Cancel' }),
      el('div', { className: 'comment-actions-alt' }, [
        existingComment
          ? el('button', { className: 'btn-danger delete-btn', text: 'Delete' })
          : null,
        discuss,
        discuss
          ? el('span', {
              className: 'shortcut-hint discuss-hint',
              text: `${modKey}+Alt+Enter to discuss`,
            })
          : null,
        summarize,
      ]),
      el('span', { className: 'shortcut-hint save-hint', text: `${modKey}+Enter to save` }),
    ]);
    domNode.appendChild(title);
    domNode.appendChild(textarea);
    domNode.appendChild(error);
    domNode.appendChild(actions);

    const widget = {
      getId: () => 'inline.comment.widget',
      allowEditorOverflow: true,
      suppressMouseDown: false,
      getDomNode: () => domNode,
      getPosition: () => ({
        position: {
          lineNumber: monacoLineNumber,
          column: 1,
        },
        preference: [
          monaco.editor.ContentWidgetPositionPreference.BELOW,
          monaco.editor.ContentWidgetPositionPreference.ABOVE,
        ],
      }),
    };

    targetEditor.addContentWidget(widget);
    updateMaxWidth();
    targetEditor.layoutContentWidget(widget);
    const layoutListener = targetEditor.onDidLayoutChange(() => {
      updateMaxWidth();
      targetEditor.layoutContentWidget(widget);
    });

    const saveBtn = domNode.querySelector<HTMLButtonElement>('.save-btn');
    const cancelBtn = domNode.querySelector<HTMLButtonElement>('.cancel-btn');
    const autoResize = () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${textarea.scrollHeight}px`;
    };
    textarea.addEventListener('input', autoResize);

    if (existingComment) {
      textarea.value = existingComment.body;
    }

    // Keyboard shortcuts
    const handleKeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close();
      } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (e.altKey) {
          if (this.agentAttached && !existingComment) {
            void sendDiscussion();
          }
          return;
        }
        void saveComment();
      }
    };
    textarea.addEventListener('keydown', handleKeydown);

    const close = () => {
      if (this.currentWidget?.close !== close) {
        return;
      }
      clearTimeout(focusTimer);
      targetEditor.removeContentWidget(widget);
      layoutListener.dispose();
      this.currentWidget = null;
      textarea.removeEventListener('keydown', handleKeydown);
      textarea.removeEventListener('input', autoResize);
    };
    this.currentWidget = { discussionId: discussion?.id, close };
    const relayout = () => {
      if (this.currentWidget?.close === close) {
        targetEditor.layoutContentWidget(widget);
      }
    };

    const saveComment = async () => {
      const body = textarea.value;
      if (!body.trim()) {
        textarea.focus();
        return;
      }
      const commitIdx = this.commentManager.currentCommitIdx;
      if (discussion) {
        try {
          await this.deleteDiscussion(discussion);
        } catch (err) {
          error.textContent = err instanceof Error ? err.message : 'Failed to delete discussion';
          error.hidden = false;
          relayout();
          return;
        }
      }

      if (existingIndex >= 0) {
        this.commentManager.updateComment(existingIndex, body);
      } else {
        const comment = {
          file,
          line: commentLine,
          side,
          body,
          ...(commitIdx === null ? {} : { commit_idx: commitIdx }),
        };
        this.commentManager.addComment(comment);
      }
      this.updateDecorations();
      close();
    };

    const sendDiscussion = async () => {
      const body = textarea.value.trim();
      if (!body) {
        textarea.focus();
        return;
      }
      if (!discuss || discuss.disabled) {
        return;
      }
      discuss.disabled = true;
      error.hidden = true;
      try {
        await this.discussionManager.send({ file, line: commentLine, side, body });
        close();
      } catch (err) {
        error.textContent =
          err instanceof DiscussionError && err.status === 409
            ? 'No agent is listening any more'
            : 'Failed to send discussion. Try again.';
        error.hidden = false;
        relayout();
      } finally {
        discuss.disabled = false;
      }
    };
    if (discuss) {
      discuss.onclick = () => void sendDiscussion();
    }
    if (summarize && discussion) {
      summarize.onclick = async () => {
        summarize.disabled = true;
        summarize.textContent = 'Summarizing…';
        error.hidden = true;
        try {
          textarea.value = await this.summarizeDiscussion(discussion);
          autoResize();
        } catch (err) {
          error.textContent =
            err instanceof DiscussionError && err.status === 409
              ? 'No agent is listening any more'
              : 'Failed to request a summary. Try again.';
          error.hidden = false;
        } finally {
          summarize.disabled = false;
          summarize.textContent = 'Summarize';
          relayout();
        }
      };
    }

    if (saveBtn) {
      saveBtn.onclick = () => void saveComment();
    }
    if (cancelBtn) {
      cancelBtn.onclick = close;
    }

    // Delete button (only present for existing comments)
    const deleteBtnEl = domNode.querySelector<HTMLButtonElement>('.delete-btn');
    if (deleteBtnEl) {
      deleteBtnEl.onclick = () => {
        this.commentManager.removeComment(existingIndex);
        this.updateDecorations();
        close();
      };
    }

    // Focus after a brief delay to let Monaco position the widget, then
    // size to content (needed when pre-filling an existing comment).
    const focusTimer = setTimeout(() => {
      textarea.focus({ preventScroll: true });
      autoResize();
      targetEditor.layoutContentWidget(widget);
    }, 100);
  }

  private commentLineLabel(line: CommentLine) {
    if (Array.isArray(line)) {
      return line[0] === line[1] ? String(line[0]) : `${line[0]}-${line[1]}`;
    }
    return String(line);
  }

  updateUI() {
    const count = this.commentManager.getComments().length;
    const countEl = document.getElementById('comment-count');
    if (countEl) {
      countEl.textContent = count.toString();
    }
    this.renderFileList();
  }
}
