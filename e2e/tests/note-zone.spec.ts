import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isolateConfig } from '../test-config';
import { lrvEnv, startLrv, type LrvServer } from '../lrv-server';

const NOTE_BODY = Array.from({ length: 60 }, (_, i) => `Finding line ${i + 1}`).join('\n');

async function openNote(page: Page, root: string, longLine: boolean) {
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
  lines[2] = 'new3';
  if (longLine) {
    lines[3] = 'x'.repeat(600);
  }
  fs.writeFileSync(path.join(root, 'a.txt'), `${lines.join('\n')}\n`);
  fs.writeFileSync(
    path.join(root, 'review.diff'),
    'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -3 +3 @@\n-old3\n+new3\n',
  );
  fs.writeFileSync(
    path.join(root, 'notes.json'),
    JSON.stringify([{ file: 'a.txt', line: 3, side: 'new', body: NOTE_BODY }]),
  );
  const server = await startLrv(['--file', 'review.diff', '--review-notes-file', 'notes.json'], {
    cwd: root,
    env: lrvEnv(root),
  });
  await isolateConfig(page);
  await page.setViewportSize({ width: 1200, height: 800 });
  await page.goto(server.url);
  await expect(page.locator('.monaco-diff-editor')).toBeVisible();
  const note = page.locator('.review-note').filter({ hasText: 'Finding line 1' });
  await expect(note).toBeVisible();
  await expect(page.locator('#editor-container')).not.toHaveClass(/diff-loading/);
  return { server, note };
}

const editorScrollTop = (page: Page) =>
  page.evaluate(() => window.__APP!.editor!.getModifiedEditor().getScrollTop());

test('wheel over a scrollable note scrolls the note, not the editor', async ({ page }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrv-note-zone-'));
  let server: LrvServer | undefined;
  try {
    const opened = await openNote(page, root, false);
    server = opened.server;
    const body = opened.note.locator('.review-note-body');
    expect(await body.evaluate((n) => n.scrollHeight > n.clientHeight)).toBe(true);
    const before = await editorScrollTop(page);
    const box = (await body.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => body.evaluate((n) => n.scrollTop)).toBeGreaterThan(0);
    expect(await editorScrollTop(page)).toBe(before);

    await body.evaluate((n) => {
      n.scrollTop = n.scrollHeight;
    });
    await page.mouse.wheel(0, 120);
    await expect.poll(() => editorScrollTop(page)).toBeGreaterThan(before);
  } finally {
    await server?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a note stays inside the visible pane when lines are wider than it', async ({ page }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrv-note-zone-'));
  let server: LrvServer | undefined;
  try {
    const opened = await openNote(page, root, true);
    server = opened.server;
    // Monaco widens .view-zones to the scroll width once it has measured the long line.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const editorNode = window.__APP!.editor!.getModifiedEditor().getDomNode()!;
          const zones = editorNode.querySelector('.view-zones')!;
          const wide = () =>
            zones.getBoundingClientRect().width > editorNode.getBoundingClientRect().width;
          if (wide()) {
            resolve();
            return;
          }
          const observer = new ResizeObserver(() => {
            if (wide()) {
              observer.disconnect();
              resolve();
            }
          });
          observer.observe(zones);
        }),
    );
    const right = await opened.note.evaluate((n) => n.getBoundingClientRect().right);
    const edge = await page.evaluate(() => {
      const editorNode = window.__APP!.editor!.getModifiedEditor().getDomNode()!;
      const edges = [
        editorNode.querySelector('.monaco-scrollable-element > .scrollbar.vertical'),
        editorNode.querySelector('.minimap'),
      ]
        .map((part) => part?.getBoundingClientRect())
        .filter((rect) => rect && rect.width > 0)
        .map((rect) => rect!.left);
      return Math.min(...edges);
    });
    expect(right).toBeLessThanOrEqual(edge);
    expect(right).toBeGreaterThan(edge - 40);
  } finally {
    await server?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
