import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isolateConfig } from '../test-config';
import { startLrv, type LrvServer } from '../lrv-server';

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
