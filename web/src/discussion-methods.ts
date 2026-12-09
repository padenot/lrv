import { el } from './dom';
import { appendLinkifiedText } from './linkify';
import { commentEndLine, commentLineLabel } from './comments';
import type { Discussion } from './discussions';
import { openInlineReplyForm } from './comment-form';
import type { AppContext } from './types/app';

export class DiscussionMethods {
  declare discussionManager: AppContext['discussionManager'];
  declare reviewNoteManager: AppContext['reviewNoteManager'];
  declare openCommitDiscussionDraft: AppContext['openCommitDiscussionDraft'];
  declare isStacked: AppContext['isStacked'];
  declare showCommentDialog: AppContext['showCommentDialog'];
  declare showStackedDiscussionDraft: AppContext['showStackedDiscussionDraft'];
  declare discardStackedDiscussionDraft: AppContext['discardStackedDiscussionDraft'];
  declare currentWidget: AppContext['currentWidget'];
  declare currentFileIsCommit: AppContext['currentFileIsCommit'];
  declare files: AppContext['files'];
  declare loadFile: AppContext['loadFile'];
  declare revealLineInStacked: AppContext['revealLineInStacked'];

  deleteDiscussion(root: Discussion): Promise<void> {
    return this.discussionManager.delete(root.id, () => {
      this.reviewNoteManager.removeDiscussionReplies(root.id);
      if (this.currentWidget?.discussionId === root.id) {
        this.currentWidget.close();
      }
      this.discardStackedDiscussionDraft(root.id);
    });
  }

  async summarizeDiscussion(root: Discussion): Promise<string> {
    // Wait from before sending, so a fast reply can't be missed.
    const summary = this.reviewNoteManager.nextSummary(root.id);
    await this.discussionManager.send({
      thread_id: root.id,
      body: 'Summarize this thread as a review comment.',
      summarize: true,
    });
    return (await summary).body;
  }

  buildDiscussionNode(root: Discussion) {
    const box = el('div', { className: 'discussion' });
    for (const eventName of ['pointerdown', 'mousedown', 'click', 'dblclick']) {
      box.addEventListener(eventName, (event) => event.stopPropagation());
    }
    const entries = [
      { body: root.body, time: root.created_at, author: 'You', agent: false },
      ...this.discussionManager.getFollowUps(root.id).map((d) => ({
        body: d.body,
        time: d.created_at,
        author: 'You',
        agent: false,
      })),
      ...this.reviewNoteManager.getDiscussionReplies(root.id).map((note) => ({
        body: note.body,
        time: Date.parse(note.date!),
        author: note.author || 'Agent',
        agent: true,
      })),
    ].sort((a, b) => a.time - b.time);
    for (const entry of entries) {
      const node = el('div', {
        className: `discussion-entry${entry.agent ? ' discussion-entry-agent' : ''}`,
      });
      const meta = el('div', {
        className: 'discussion-meta',
        text: `${entry.author} · ${new Date(entry.time).toLocaleTimeString()} · ${root.side} line ${commentLineLabel(root)}`,
      });
      const body = el('div', { className: 'discussion-body' });
      appendLinkifiedText(body, entry.body);
      node.append(meta, body);
      box.appendChild(node);
    }
    const reply = el('button', {
      className: 'btn-primary discussion-reply-btn',
      text: 'Reply',
    });
    const actions = el('div', { className: 'discussion-actions' });
    const layout = () => {
      box.dispatchEvent(new Event('discussion-layout'));
      box.scrollTop = box.scrollHeight;
    };
    reply.addEventListener('click', () =>
      openInlineReplyForm(actions, {
        submitLabel: 'Reply',
        placeholder: 'Follow up with the agent...',
        onSubmit: async (body) => {
          await this.discussionManager.send({ thread_id: root.id, body });
        },
        onLayout: layout,
      }),
    );
    const deleteButton = el('button', {
      className: 'btn-danger discussion-delete-btn',
      text: 'Delete',
    });
    const deleteError = el('div', { className: 'comment-error' });
    deleteError.hidden = true;
    deleteButton.addEventListener('click', async () => {
      deleteButton.disabled = true;
      deleteError.hidden = true;
      try {
        await this.deleteDiscussion(root);
      } catch (err) {
        deleteButton.disabled = false;
        deleteError.textContent =
          err instanceof Error ? err.message : 'Failed to delete discussion';
        deleteError.hidden = false;
        box.dispatchEvent(new Event('discussion-layout'));
      }
    });
    const convert = el('button', {
      className: 'btn-secondary discussion-convert-btn',
      text: 'Convert',
    });
    convert.addEventListener('click', async () => {
      if (this.currentFileIsCommit && root.file !== '(commit)') {
        const index = this.files.findIndex((file) => file.path === root.file);
        if (index < 0) {
          return;
        }
        const line = commentEndLine(root);
        if (this.isStacked) {
          await this.revealLineInStacked(index, root.side, line);
        } else {
          await this.loadFile(index, { side: root.side, line });
        }
      }
      if (root.file === '(commit)') {
        this.openCommitDiscussionDraft(root);
      } else if (this.isStacked) {
        this.showStackedDiscussionDraft(root);
      } else {
        this.showCommentDialog(root.file, root.line, commentEndLine(root), root.side, root);
      }
    });
    actions.append(reply, convert, deleteButton);
    box.append(actions, deleteError);
    requestAnimationFrame(() => {
      box.scrollTop = box.scrollHeight;
    });
    return box;
  }
}
