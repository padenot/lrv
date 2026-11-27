import type { Discussion } from './discussions';
import { el } from './dom';
import { buildCommentForm, type CommentFormAction } from './comment-form';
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

    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    const close = () => {
      if (this.currentWidget?.close !== close) {
        return;
      }
      clearTimeout(focusTimer);
      targetEditor.removeContentWidget(widget);
      layoutListener.dispose();
      this.currentWidget = null;
    };
    const relayout = () => {
      if (this.currentWidget?.close === close) {
        targetEditor.layoutContentWidget(widget);
      }
    };

    const saveComment = async (body: string) => {
      const commitIdx = this.commentManager.currentCommitIdx;
      if (discussion) {
        await this.deleteDiscussion(discussion);
      }
      if (existingIndex >= 0) {
        this.commentManager.updateComment(existingIndex, body);
      } else {
        this.commentManager.addComment({
          file,
          line: commentLine,
          side,
          body,
          ...(commitIdx === null ? {} : { commit_idx: commitIdx }),
        });
      }
      this.updateDecorations();
      close();
    };
    const alternatives: CommentFormAction[] = [];
    if (existingComment) {
      alternatives.push({
        label: 'Delete',
        variant: 'danger',
        className: 'delete-btn',
        needsText: false,
        run: () => {
          this.commentManager.removeComment(existingIndex);
          this.updateDecorations();
          close();
        },
      });
    } else if (discussion) {
      alternatives.push({
        label: 'Summarize',
        className: 'summarize-btn',
        busyLabel: 'Summarizing…',
        needsText: false,
        failure: 'Failed to request a summary. Try again.',
        run: async () => form.setValue(await this.summarizeDiscussion(discussion)),
      });
    } else {
      alternatives.push({
        label: 'Discuss',
        className: 'discuss-btn',
        failure: 'Failed to send discussion. Try again.',
        altShortcut: {
          hint: `${MOD_KEY_LABEL}+Alt+Enter to discuss`,
          enabled: () => this.agentAttached,
        },
        run: async (body) => {
          await this.discussionManager.send({ file, line: commentLine, side, body });
          close();
        },
      });
    }

    const form = buildCommentForm({
      className: 'inline-comment-form',
      title: `Line ${existingComment ? commentLineLabel(existingComment) : this.commentLineLabel(commentLine)}${existingComment ? ' - Edit' : ''}`,
      placeholder: 'Add your comment...',
      value: existingComment?.body,
      autoGrow: true,
      submit: { label: 'Save', run: saveComment },
      alternatives,
      onCancel: close,
      onLayout: relayout,
    });
    // Monaco sets an inline `display: block` on the widget node, so the
    // flex form must sit inside it rather than be it.
    const domNode = el('div', { className: 'inline-comment-box' }, [form.root]);
    const updateMaxWidth = () => {
      const pane = domNode.closest('.monaco-editor')?.getBoundingClientRect();
      const editorNode = targetEditor.getDomNode();
      const availableWidth = pane
        ? pane.width - 32
        : (editorNode?.getBoundingClientRect().width ?? 0);
      domNode.style.maxWidth = `${Math.max(0, Math.min(availableWidth, window.innerWidth - 32))}px`;
    };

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
    this.currentWidget = { discussionId: discussion?.id, close };

    // Focus after a brief delay to let Monaco position the widget, then
    // size to content (needed when pre-filling an existing comment).
    focusTimer = setTimeout(() => {
      form.textarea.focus({ preventScroll: true });
      form.resize();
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
