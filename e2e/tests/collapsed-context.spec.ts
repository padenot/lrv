import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isolateConfig } from '../test-config';

for (const stacked of [false, true]) {
  for (const side of ['old', 'new'] as const) {
    for (const preserveCollapsed of [false, true]) {
      test(`${preserveCollapsed ? 'unrelated comments preserve collapsed context' : 'annotations expand collapsed context'} in ${stacked ? 'stacked' : 'Monaco'} on ${side}`, async ({
        page,
      }) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrv-context-'));
        let server: ChildProcess | undefined;
        try {
          const original = Array.from({ length: 240 }, (_, i) => `context line ${i + 1}\n`);
          const modified = [...original];
          modified[2] = 'changed line\n';
          const diff = path.join(root, 'review.diff');
          fs.writeFileSync(
            diff,
            'diff --git a/context.txt b/context.txt\n--- a/context.txt\n+++ b/context.txt\n@@ -1,5 +1,5 @@\n context line 1\n context line 2\n-context line 3\n+changed line\n context line 4\n context line 5\n' +
              'diff --git a/other.txt b/other.txt\nnew file mode 100644\n--- /dev/null\n+++ b/other.txt\n@@ -0,0 +1 @@\n+other file\n',
          );
          await isolateConfig(page);
          await page.route('**/api/file?**', (route) => {
            const params = new URL(route.request().url()).searchParams;
            const old = params.get('side') === 'old';
            return route.fulfill({
              json: {
                content:
                  params.get('path') === 'other.txt'
                    ? old
                      ? ''
                      : 'other file\n'
                    : (old ? original : modified).join(''),
              },
            });
          });
          await page.route('**/api/review-notes', (route) =>
            route.fulfill({
              json: [
                {
                  id: 'initial',
                  file: 'context.txt',
                  line: 100,
                  side,
                  body: 'Initial hidden note',
                },
              ],
            }),
          );
          const binary = process.env.LRV_BIN || path.resolve(__dirname, '../../target/debug/lrv');
          server = spawn(binary, ['--file', diff, '--no-open', '--port', '0'], {
            cwd: root,
            env: {
              ...process.env,
              XDG_CONFIG_HOME: path.join(root, 'config'),
              LRV_SERVER_DIR: path.join(root, 'servers'),
              LRV_COMMENT_DB: path.join(root, 'comments.db'),
            },
          });
          const url = await new Promise<string>((resolve, reject) => {
            let output = '';
            const timer = setTimeout(
              () => reject(new Error(`Server startup timeout: ${output}`)),
              15000,
            );
            server!.stderr!.on('data', (data: Buffer) => {
              output += data.toString();
              const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
              if (match) {
                clearTimeout(timer);
                resolve(match[0]);
              }
            });
            server!.on('error', (error) => {
              clearTimeout(timer);
              reject(error);
            });
          });
          await page.goto(url);
          await expect(page.locator('.monaco-diff-editor')).toBeVisible();
          if (stacked) {
            await page.evaluate(() => window.__APP!.showStackedView());
          }
          const container = page.locator(stacked ? '#stacked-container' : '#editor-container');
          if (!stacked) {
            await expect
              .poll(() => page.evaluate(() => window.__APP!.editor!.getLineChanges()?.length))
              .toBeGreaterThan(0);
          }
          const scrollToAnnotation = async (body: string) => {
            const annotation = container.getByText(body, { exact: true });
            if (stacked) {
              await expect(container.locator('.stacked-code-view')).toBeVisible();
              for (let step = 0; step < 30 && !(await annotation.isVisible()); step++) {
                await container.locator('.stacked-code-view').evaluate((node) => {
                  node.scrollTop += 200;
                });
                await page.waitForTimeout(50);
              }
            }
            await expect(annotation).toBeVisible();
          };
          if (!stacked) {
            await expect(async () => {
              await page.evaluate(
                ({ side }) => {
                  const diff = window.__APP!.editor!;
                  const editor =
                    side === 'old' ? diff.getOriginalEditor() : diff.getModifiedEditor();
                  editor.setScrollTop(editor.getTopForLineNumber(100) - 100);
                },
                { side },
              );
              await expect(container.getByText('Initial hidden note', { exact: true })).toBeVisible(
                {
                  timeout: 500,
                },
              );
            }).toPass({ timeout: 3000 });
          } else {
            await scrollToAnnotation('Initial hidden note');
          }
          if (preserveCollapsed) {
            const isCollapsed = () =>
              page.evaluate(
                ({ stacked, side }) => {
                  const app = window.__APP!;
                  if (stacked) {
                    const internal = app as unknown as {
                      stackedInstances: Map<
                        string,
                        { isLineInCollapsedContext(line: number, side: string): boolean }
                      >;
                    };
                    return internal.stackedInstances
                      .get('context.txt')!
                      .isLineInCollapsedContext(100, side === 'old' ? 'deletions' : 'additions');
                  }
                  const diff = app.editor!;
                  const editor =
                    side === 'old' ? diff.getOriginalEditor() : diff.getModifiedEditor();
                  return editor.getTopForLineNumber(100) === editor.getTopForLineNumber(99);
                },
                { stacked, side },
              );
            await page.evaluate(
              ({ stacked }) => {
                const app = window.__APP!;
                if (stacked) {
                  // Pierre has no collapse control; reset its expansion state to simulate one.
                  const internal = app as unknown as {
                    stackedInstances: Map<
                      string,
                      {
                        hunksRenderer: { getExpandedHunksMap(): Map<number, unknown> };
                        render(options: { forceRender: boolean }): void;
                      }
                    >;
                  };
                  const instance = internal.stackedInstances.get('context.txt')!;
                  instance.hunksRenderer.getExpandedHunksMap().clear();
                  instance.render({ forceRender: true });
                } else {
                  (
                    app.editor! as unknown as { collapseAllUnchangedRegions(): void }
                  ).collapseAllUnchangedRegions();
                }
              },
              { stacked },
            );
            await expect.poll(isCollapsed).toBe(true);
            await page.evaluate(() => {
              window.__APP!.commentManager.addComment({
                file: 'other.txt',
                line: 1,
                side: 'new',
                body: 'Unrelated comment',
              });
            });
            await page.waitForTimeout(250);
            await expect.poll(isCollapsed).toBe(true);
            await page.getByRole('button', { name: 'Review overview', exact: true }).click();
            const note = page.locator('.commit-view .review-note', {
              hasText: 'Initial hidden note',
            });
            await note.locator('..').locator('.overview-location').click();
            await expect(
              container.getByText('Initial hidden note', { exact: true }),
            ).toBeInViewport();
            return;
          }
          await page.evaluate(
            ({ side }) => {
              const app = window.__APP!;
              app.commentManager.addComment({
                file: 'context.txt',
                line: 160,
                side,
                body: 'Hidden user comment',
              });
              app.reviewNoteManager.setNotes([
                ...app.reviewNoteManager.getNotes(),
                {
                  id: 'live',
                  origin: 'host',
                  file: 'context.txt',
                  line: [195, 200],
                  side,
                  body: 'Live hidden note',
                },
              ]);
              app.discussionManager.setDiscussions([
                {
                  id: 'thread',
                  file: 'context.txt',
                  line: 60,
                  side,
                  body: 'Hidden discussion',
                  created_at: Date.now(),
                },
              ]);
            },
            { side },
          );
          if (stacked) {
            await scrollToAnnotation('Hidden user comment');
          } else {
            // User comments use gutter decorations; the editable body lives in a view zone.
            await page.evaluate(
              ({ side }) => {
                const diff = window.__APP!.editor!;
                const editor = side === 'old' ? diff.getOriginalEditor() : diff.getModifiedEditor();
                editor.setScrollTop(editor.getTopForLineNumber(160) - 100);
              },
              { side },
            );
            await page.evaluate(
              ({ side }) => window.__APP!.showCommentDialog('context.txt', 160, 160, side),
              { side },
            );
            await expect(container.locator('.comment-form-text')).toHaveValue(
              'Hidden user comment',
            );
            await expect(container.locator('.comment-form-text')).toBeVisible();
            await container.getByRole('button', { name: 'Cancel', exact: true }).click();
          }
          // Overview navigation must reveal and scroll, including after returning to the file.
          await page.getByRole('button', { name: 'Review overview', exact: true }).click();
          const note = page.locator('.commit-view .review-note', { hasText: 'Live hidden note' });
          await note.locator('..').locator('.overview-location').click();
          await expect(container.getByText('Live hidden note', { exact: true })).toBeInViewport();
          await expect(container.getByText('Hidden discussion', { exact: true })).toBeAttached();
          if (!stacked) {
            // A later diff recompute must preserve the user's new position.
            await page.waitForTimeout(250);
            await page.evaluate(
              async ({ side }) => {
                const app = window.__APP!;
                app.setFocusedLine(side, 3, true);
                const diff = app.editor!;
                await new Promise<void>((resolve) => {
                  const listener = diff.onDidUpdateDiff(() => {
                    listener.dispose();
                    resolve();
                  });
                  diff.updateOptions({ ignoreTrimWhitespace: false });
                });
              },
              { side },
            );
            await page.waitForTimeout(250);
            expect(await page.evaluate(() => window.__APP!.currentFocusedLine)).toMatchObject({
              side,
              line: 3,
            });
          }
        } finally {
          server?.kill('SIGTERM');
          if (server && server.exitCode === null) {
            await new Promise<void>((resolve) => server!.once('exit', () => resolve()));
          }
          fs.rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }
}
