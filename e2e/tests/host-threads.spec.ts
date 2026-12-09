import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import { createServer } from 'http';
import * as os from 'os';
import * as path from 'path';
import { isolateConfig } from '../test-config';
import { lrvEnv, startLrv, type LrvServer } from '../lrv-server';

for (const stacked of [false, true]) {
  test(`host threads render together in ${stacked ? 'stacked' : 'Monaco'} view`, async ({
    page,
  }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrv-host-threads-'));
    let server: LrvServer | undefined;
    try {
      fs.writeFileSync(path.join(root, 'a.txt'), 'new\n');
      const diffPath = path.join(root, 'review.diff');
      fs.writeFileSync(
        diffPath,
        'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n',
      );
      const host = (id: string, body: string, reply_to?: string) => ({
        id,
        origin: 'host',
        file: 'a.txt',
        line: 1,
        side: 'new',
        body,
        ...(reply_to ? { reply_to } : {}),
      });
      const notesPath = path.join(root, 'notes.json');
      // Two threads on one line, listed by date so they interleave.
      fs.writeFileSync(
        notesPath,
        JSON.stringify([
          host('first', 'First comment'),
          host('other', 'Other thread'),
          host('answer', 'An answer', 'first'),
        ]),
      );
      await isolateConfig(page);
      server = await startLrv(['--file', diffPath, '--review-notes-file', notesPath], {
        cwd: root,
      });
      await page.goto(server.url);
      await expect(page.locator('.monaco-diff-editor')).toBeVisible();
      if (stacked) {
        await page.evaluate(() => window.__APP!.showStackedView());
      }

      const threads = page.locator('.review-note-thread');
      await expect(threads).toHaveCount(1);
      const notes = threads.locator('> .review-note');
      await expect(notes).toHaveCount(2);
      await expect(notes.nth(0)).toContainText('First comment');
      await expect(notes.nth(1)).toContainText('An answer');
      await expect(notes.nth(0).locator('button', { hasText: 'Reply' })).toHaveCount(0);
      await expect(notes.nth(1).locator('button', { hasText: 'Reply' })).toBeVisible();
      // Each note keeps its own disposition.
      await expect(notes.nth(0).locator('button', { hasText: 'Accept' })).toBeVisible();

      const other = page.locator('.review-note').filter({ hasText: 'Other thread' });
      await expect(other).toBeVisible();
      await expect(
        other.locator('xpath=ancestor::*[contains(@class,"review-note-thread")]'),
      ).toHaveCount(0);
      await expect(other.locator('button', { hasText: 'Reply' })).toBeVisible();

      // The whole thread fits without scrolling.
      const fits = await threads.evaluate((node) => node.scrollHeight <= node.clientHeight + 1);
      expect(fits).toBe(true);

      // A reply from the thread answers its newest note.
      await notes.nth(1).locator('button', { hasText: 'Reply' }).click();
      await notes.nth(1).locator('.comment-form-text').fill('Thread reply');
      await notes.nth(1).locator('.inline-reply button', { hasText: 'Reply' }).click();
      const comments = await page.evaluate(() => window.__APP!.commentManager.getComments());
      expect(comments).toMatchObject([{ body: 'Thread reply', in_reply_to: { id: 'answer' } }]);
    } finally {
      await server?.stop();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const expandDone of [false, true]) {
  test(`Phabricator done threads start ${expandDone ? 'expanded with --phab-include-done' : 'collapsed by default'} and keep their replies`, async ({
    page,
  }) => {
    page.setDefaultTimeout(5000);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrv-phab-done-'));
    const inline = (id: number, body: string, isDone: boolean, replyToCommentPHID?: string) => ({
      type: 'inline',
      dateCreated: id,
      fields: { path: 'a.txt', line: 1, isNewFile: true, isDone, replyToCommentPHID },
      comments: [{ id, phid: `PHID-XCMT-${id}`, content: { raw: body } }],
    });
    const results: Record<string, unknown> = {
      'user.whoami': { phid: 'PHID-USER-reviewer', userName: 'reviewer' },
      'differential.revision.search': {
        data: [{ id: 123, fields: { diffPHID: 'PHID-DIFF-1', authorPHID: 'PHID-USER-author' } }],
      },
      'differential.diff.search': { data: [{ id: 1, phid: 'PHID-DIFF-1' }] },
      'differential.querydiffs': {
        '1': {
          changes: [{ currentPath: 'a.txt', type: '2', hunks: [{ corpus: '-old\n+new\n' }] }],
        },
      },
      'transaction.search': {
        data: [
          inline(3, 'Author reply', false, 'PHID-XCMT-1'),
          inline(2, 'Open inline', false),
          inline(1, 'Done parent', true),
        ],
      },
    };
    const conduit = createServer((request, response) => {
      const method = request.url?.split('/').pop() ?? '';
      request.resume();
      request.on('end', () => {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ result: results[method] ?? {} }));
      });
    });
    let server: LrvServer | undefined;
    try {
      await new Promise<void>((resolve) => conduit.listen(0, '127.0.0.1', resolve));
      const address = conduit.address();
      if (!address || typeof address === 'string') {
        throw new Error('No mock server address');
      }
      fs.writeFileSync(path.join(root, 'a.txt'), 'new\n');
      fs.writeFileSync(
        path.join(root, 'review.diff'),
        'diff --git a/a.txt b/a.txt\nindex 3367afdbbf..3e757656cf 100644\n--- a/a.txt\n+++ b/a.txt\n' +
          '@@ -1 +1 @@\n-old\n+new\n',
      );
      const args = ['--file', 'review.diff', '--phab-revision', 'D123'];
      if (expandDone) {
        args.push('--phab-include-done');
      }
      server = await startLrv(args, {
        cwd: root,
        env: lrvEnv(root, {
          PHABRICATOR_BASE_URL: `http://127.0.0.1:${address.port}`,
          PHABRICATOR_API_KEY: 'test-token',
        }),
      });
      await isolateConfig(page);
      await page.goto(server.url);

      const monaco = page.locator('.monaco-diff-editor');
      const stacked = page.locator('#stacked-container');
      for (const view of [monaco, stacked]) {
        const done = view.locator('details.review-note-done');
        const summary = done.locator('summary');
        const parent = done.getByText('Done parent');
        const reply = done.getByText('Author reply');
        await expect(summary).toHaveText('Done · 1 reply');
        await expect(view.getByText('Open inline')).toBeVisible();
        if (expandDone) {
          await expect(reply).toBeVisible();
          await summary.click();
        }
        await expect(parent).toBeHidden();
        await expect(reply).toBeHidden();
        await summary.click();
        await expect(parent).toBeVisible();
        await expect(reply).toBeVisible();
        if (!expandDone) {
          await summary.click();
          await expect(reply).toBeHidden();
        }
        if (view === monaco) {
          await page.evaluate(() => window.__APP!.showStackedView());
        }
      }
    } finally {
      await server?.stop();
      await new Promise<void>((resolve) => {
        conduit.close(() => resolve());
        conduit.closeAllConnections();
      });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
