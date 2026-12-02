import { test, expect, Page, Route } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { exec } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { isolateConfig } from '../test-config';

const execAsync = promisify(exec);

test.beforeEach(async ({ page }) => isolateConfig(page));

let serverProcess: ChildProcess | null = null;
let serverUrl: string | null = null;
let testRepoPath: string | null = null;
let serverLogPath: string | null = null;

/// `range: null` starts a plain (non-series) review whose input comes from `extraArgs`.
async function startSeriesServer(
  port: number = 0,
  range: string | null = 'HEAD~2..HEAD',
  extraArgs: string = '',
  extraEnv: Record<string, string> = {},
): Promise<void> {
  if (!testRepoPath) {
    throw new Error('Test repo not initialized');
  }

  return new Promise((resolve, reject) => {
    const cargoPath = process.env.LRV_BIN || path.resolve(__dirname, '../../target/debug/lrv');
    const series = range === null ? '' : `--series "${range}"`;
    const cmd = `cd "${testRepoPath}" && "${cargoPath}" ${series} --port ${port} --no-open ${extraArgs}`;

    serverUrl = null;
    const resultsDir = path.resolve(__dirname, '../test-results');
    try {
      fs.mkdirSync(resultsDir, { recursive: true });
    } catch {}
    serverLogPath = path.join(resultsDir, `series-server-${Date.now()}.log`);

    serverProcess = spawn('bash', ['-c', cmd], {
      stdio: ['inherit', 'pipe', 'pipe'],
      detached: true,
      env: {
        ...process.env,
        ...extraEnv,
        XDG_CONFIG_HOME: path.join(testRepoPath, '.config'),
        LRV_COMMENT_DB: path.join(testRepoPath, '.config', 'lrv-comments.db'),
      },
    });

    let output = '';
    let errorOutput = '';

    const appendLog = (chunk: string) => {
      try {
        if (serverLogPath) {
          fs.appendFileSync(serverLogPath, chunk);
        }
      } catch {}
    };

    let settled = false;
    const startupTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Server startup timeout. Output: ${output}. Error: ${errorOutput}`));
      }
    }, 15000);

    const checkForReady = (data: Buffer) => {
      const text = data.toString();
      output += text;
      appendLog(text);
      const urlMatch = output.match(/http:\/\/[^\s]+:\d+/);
      if (urlMatch && !serverUrl && !settled) {
        serverUrl = urlMatch[0];
        settled = true;
        clearTimeout(startupTimer);
        setTimeout(resolve, 500);
      }
    };

    serverProcess.stdout?.on('data', checkForReady);
    serverProcess.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      errorOutput += text;
      appendLog(text);
      checkForReady(Buffer.from(text));
    });
    serverProcess.on('error', reject);
    serverProcess.on('exit', (code) => {
      if (code !== 0 && code !== null && !settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(new Error(`Server exited with code ${code}. Error: ${errorOutput}`));
      }
    });
  });
}

async function stopServer(): Promise<void> {
  return new Promise((resolve) => {
    // Capture the process so the fallback timer can't kill a server started after this one.
    const p = serverProcess;
    if (!p) {
      resolve();
      return;
    }
    serverProcess = null;
    const timer = setTimeout(() => {
      try {
        if (p.pid) {
          process.kill(-p.pid, 'SIGKILL');
        }
      } catch {}
      resolve();
    }, 2000);
    p.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
    if (p.pid) {
      try {
        process.kill(-p.pid, 'SIGTERM');
      } catch {}
    }
  });
}

async function openApp(page: Page) {
  const url = (serverUrl ?? 'http://localhost:9999') + '/';
  await page.goto(url);
  await page.waitForFunction(() => (window as any).require !== undefined, { timeout: 10000 });
  await page.locator('#file-list').waitFor({ state: 'attached', timeout: 10000 });
  await page.waitForFunction(
    () => document.querySelector('file-tree-container.lrv-file-tree') !== null,
    { timeout: 10000 },
  );
  if (!(await page.locator('.monaco-editor:visible').count())) {
    await page.evaluate(() => (window as any).__APP?.loadFile?.(0));
  }
  await page.waitForSelector('.monaco-editor:visible', { timeout: 20000 });
}

function fileTreeRows(page: Page) {
  return page.locator(
    'file-tree-container.lrv-file-tree [data-type="item"][data-item-type="file"]',
  );
}

function fileTreeRow(page: Page, pathOrName: string) {
  const escaped = pathOrName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return page.locator(
    `file-tree-container.lrv-file-tree [data-type="item"][data-item-type="file"][data-item-path="${escaped}"], ` +
      `file-tree-container.lrv-file-tree [data-type="item"][data-item-type="file"][data-item-path$="/${escaped}"]`,
  );
}

// Fetch the actual response, then hold its delivery until the test releases it.
// This controls ordering without relying on network speed or timing sleeps.
async function holdResponses(page: Page, url: string, limit = Infinity) {
  let release!: () => void;
  let arrived!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const requested = new Promise<void>((resolve) => (arrived = resolve));
  let heldCount = 0;
  const handler = async (route: Route) => {
    if (heldCount++ >= limit) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    arrived();
    await released;
    await route.fulfill({ response });
  };
  await page.route(url, handler);
  return { requested, release };
}

async function makeSeriesRepo(dir: string): Promise<void> {
  await execAsync(`
    set -e
    rm -rf "${dir}"
    mkdir -p "${dir}"
    cd "${dir}"
    git init
    git config user.name "Test User"
    git config user.email "test@example.com"

    # Commit 1: initial file
    echo "alpha content" > alpha.txt
    git add alpha.txt
    git commit -m "Add alpha"

    # Commit 2: add beta
    echo "beta content" > beta.txt
    git add beta.txt
    git commit -m "Add beta"

    # Commit 3: modify alpha
    echo "alpha modified" > alpha.txt
    git add alpha.txt
    git commit -m "Modify alpha"
  `);
}

test.describe('Series mode E2E', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    const suffix = `${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
    testRepoPath = path.join(os.tmpdir(), `lrv-series-test-${suffix}`);
    await makeSeriesRepo(testRepoPath);
    await startSeriesServer(0, 'HEAD~2..HEAD');
  });

  test.afterAll(async () => {
    await stopServer();
    await new Promise((r) => setTimeout(r, 2000));
    if (testRepoPath) {
      await execAsync(`rm -rf "${testRepoPath}"`);
      testRepoPath = null;
    }
  });

  test('Request Review is disabled only for commits with a pending request', async ({ page }) => {
    await openApp(page);
    const setAgentState = (state: object) =>
      page.evaluate((s) => (window as any).__APP.setAgentState(s), state);
    await setAgentState({ attached: true, busy: false, launch: 'idle', acked: 0 });
    const button = page.locator('#request-review');
    const commits = page.locator('#commit-strip .series-commit');
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute('aria-label', 'Request review of commit 1');
    await commits.nth(1).click();
    await expect(button).toHaveAttribute('aria-label', 'Request review of commit 2');
    const payloads: unknown[] = [];
    await page.route('**/api/agent/review', async (route) => {
      payloads.push(route.request().postDataJSON());
      await route.fulfill({ status: 202, json: { seq: payloads.length } });
    });
    await button.click();
    await expect(button).toBeDisabled();
    expect(payloads).toEqual([{ commit_idx: 1 }]);
    // Other commits stay requestable while the agent works; the server queues them.
    await setAgentState({ attached: true, busy: true, launch: 'idle', acked: 0 });
    await commits.first().click();
    await expect(button).toBeEnabled();
    await expect(button).toHaveAttribute('title', /will be queued/);
    await button.click();
    await expect(button).toBeDisabled();
    expect(payloads).toEqual([{ commit_idx: 1 }, { commit_idx: 0 }]);
    // A request ends once the agent polls past its seq.
    await setAgentState({ attached: true, busy: true, launch: 'idle', acked: 1 });
    await expect(button).toBeDisabled();
    await commits.nth(1).click();
    await expect(button).toBeEnabled();
    await commits.first().click();
    await setAgentState({ attached: true, busy: false, launch: 'idle', acked: 2 });
    await expect(button).toBeEnabled();
    // A departing agent drops pending requests.
    await button.click();
    await expect(button).toBeDisabled();
    await setAgentState({ attached: false, busy: false, launch: 'idle', acked: 2 });
    await setAgentState({ attached: true, busy: false, launch: 'idle', acked: 2 });
    await expect(button).toBeEnabled();
    await page.route('**/api/agent/review', async (route) => {
      await route.fulfill({ status: 409, body: 'No attached agent' });
    });
    await button.click();
    await expect(button).toHaveText('Request failed');
    await expect(button).toHaveAttribute('title', 'The agent is no longer connected.');
    await expect(button).toBeEnabled();
    await expect(button).toHaveText('Request Review', { timeout: 5000 });
  });

  test('commit strip shows correct number of commits', async ({ page }) => {
    await openApp(page);

    const strip = page.locator('#commit-strip');
    await expect(strip).toBeVisible({ timeout: 5000 });

    // HEAD~2..HEAD is 2 commits
    const commits = strip.locator('.series-commit');
    await expect(commits).toHaveCount(2, { timeout: 5000 });
  });

  test('Phabricator strip waits for status and shows accepted, closed and other reviewers', async ({
    page,
  }) => {
    await page.route('**/api/context', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          phabricator_available: true,
          phabricator_revisions: ['D122', 'D123'],
        },
      });
    });
    let releaseStatus!: () => void;
    const statusReady = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    await page.route('**/api/phabricator', async (route) => {
      await statusReady;
      await route.fulfill({
        json: {
          user: 'reviewer',
          revisions: [
            {
              id: 'D122',
              title: 'First',
              url: 'https://phab.example/D122',
              commit_idxs: [0],
              own: false,
              closed: true,
              status: 'accepted',
              status_name: 'Accepted',
              my_review: 'done',
              via_group: false,
              reviewers_pending: 0,
              publishable: true,
              published: false,
            },
            {
              id: 'D123',
              title: 'Second',
              url: 'https://phab.example/D123',
              commit_idxs: [1],
              own: false,
              closed: false,
              status: 'needs-review',
              status_name: 'Needs Review',
              my_review: 'none',
              via_group: false,
              reviewers_pending: 2,
              publishable: true,
              published: false,
            },
          ],
        },
      });
    });
    await openApp(page);
    await expect(page.locator('.series-revision-id')).toHaveText(['D122', 'D123']);
    await expect(page.locator('.series-review-summary')).toHaveCount(0);
    await expect(page.locator('.series-revision-status')).toHaveCount(0);
    releaseStatus();
    await expect(page.locator('.series-review-summary')).toHaveText(
      '0 need your review · 1 accepted · 1 other',
    );
    await expect(page.locator('.series-waiting-jump')).toBeDisabled();
    await expect(page.locator('.series-revision-status.revision-accepted')).toHaveText('Accepted');
    await expect(page.locator('.series-review-icon')).toHaveCount(0);
    await expect(page.locator('.series-commit').nth(0)).toHaveClass(/revision-closed/);
    await page.locator('.series-commit').nth(1).click();
    await expect(page.locator('#commit-revision')).toContainText(
      'Needs Review · waiting on 2 others',
    );
  });

  test('Publish follows the selected commit and Finish excludes its published comments', async ({
    page,
  }) => {
    await page.route('**/api/context', async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          phabricator_available: true,
          phabricator_revisions: [null, 'D123'],
        },
      });
    });
    await page.route('**/api/phabricator', (route) =>
      route.fulfill({
        json: {
          user: 'reviewer',
          revisions: [
            {
              id: 'D123',
              title: 'Second commit',
              url: 'https://phab.example/D123',
              commit_idxs: [1],
              own: false,
              closed: false,
              status: 'needs-review',
              status_name: 'Needs Review',
              my_review: 'waiting',
              via_group: true,
              reviewers_pending: 1,
              publishable: true,
              published: false,
            },
          ],
        },
      }),
    );
    let published: any;
    await page.route('**/api/phabricator/publish', async (route) => {
      published = route.request().postDataJSON();
      await route.fulfill({ json: { url: 'https://phab.example/D123' } });
    });
    let finished: any;
    await page.route('**/api/complete', async (route) => {
      finished = route.request().postDataJSON();
      await route.fulfill({ status: 200 });
    });
    await openApp(page);
    await expect(page.locator('.series-revision-id')).toHaveText(['D123']);
    await expect(page.locator('.series-revision-status')).toHaveText('Needs Review');
    await expect(page.locator('.series-review-icon')).toHaveAttribute(
      'title',
      'Waiting on your review (via group)',
    );
    await expect(page.locator('.series-review-summary')).toHaveText(
      '1 needs your review · 0 accepted · 0 other',
    );
    await expect(page.locator('#publish-commit')).toBeHidden();
    await page.locator('.series-waiting-jump').click();
    await expect(page.locator('#publish-commit')).toHaveText('Publish');
    await expect(page.locator('#publish-commit')).toHaveAccessibleName('Publish D123');
    await expect(page.locator('#commit-revision')).toContainText(
      'D123 · Needs Review · waiting on your review',
    );
    await page.locator('.series-commit').nth(0).click();
    await page.locator('.series-waiting-jump').click();
    await expect(page.locator('.series-commit').nth(1)).toHaveClass(/active/);
    await page.evaluate(() =>
      window.__APP!.commentManager.addComment({
        file: '(commit)',
        line: 1,
        side: 'new',
        body: 'Publish this comment',
        commit_idx: 1,
      }),
    );
    await page.locator('#publish-commit').click();
    const dialog = page.locator('.publish-dialog');
    await expect(dialog.getByRole('tab')).toHaveCount(0);
    await expect(dialog).toContainText('Publish this comment');
    await dialog.locator('.publish-revision').click();
    await expect(dialog).toHaveCount(0);
    expect(published.comments).toHaveLength(1);
    expect(published.comments[0].commit_idx).toBe(1);
    await expect(page.locator('#publish-commit')).toHaveText('Published ✓');
    await expect(page.locator('#publish-commit')).toBeDisabled();
    await expect(page.locator('.series-revision-id')).toHaveText(['D123 ✓']);
    await page.locator('.series-commit').nth(0).click();
    await expect(page.locator('#publish-commit')).toBeHidden();
    await page.locator('#submit-review').click();
    await expect(page.locator('.submit-review-modal')).toContainText('Already published to D123');
    await page.locator('.confirm-submit-btn').click();
    await expect(page.locator('#submit-review')).toHaveText('Review finished');
    expect(finished.comments).toEqual([]);
  });

  test('first commit is active on load', async ({ page }) => {
    await openApp(page);

    const strip = page.locator('#commit-strip');
    await expect(strip).toBeVisible({ timeout: 5000 });

    const activeCommit = strip.locator('.series-commit.active');
    await expect(activeCommit).toHaveCount(1, { timeout: 5000 });

    // First commit (idx 0) should be active
    const firstCommit = strip.locator('.series-commit').first();
    await expect(firstCommit).toHaveClass(/active/, { timeout: 5000 });
  });

  test('clicking second commit loads its files', async ({ page }) => {
    await openApp(page);

    const strip = page.locator('#commit-strip');
    await expect(strip).toBeVisible({ timeout: 5000 });

    const commits = strip.locator('.series-commit');
    await expect(commits).toHaveCount(2, { timeout: 5000 });

    // File items (not the commit summary row which has data-commit="1")
    // First commit ("Add beta") contains beta.txt
    await expect(fileTreeRow(page, 'beta.txt')).toBeVisible({ timeout: 5000 });

    // Click second commit ("Modify alpha")
    await commits.nth(1).click();

    // Active marker should move
    await expect(commits.nth(1)).toHaveClass(/active/, { timeout: 5000 });

    // File list should now show alpha.txt (the file modified in commit 2)
    await expect(fileTreeRow(page, 'alpha.txt')).toBeVisible({ timeout: 10000 });
    // beta.txt should no longer be listed
    await expect(fileTreeRow(page, 'beta.txt')).toHaveCount(0, { timeout: 5000 });
  });

  test('commit bar follows commit navigation', async ({ page }) => {
    await openApp(page);
    await expect(page.locator('#commit-bar')).toBeVisible();
    await expect(page.locator('#commit-bar-title')).toHaveText('Add beta');
    const commits = await page.request.get(`${serverUrl}/api/series`).then((r) => r.json());
    await expect(page.locator('#commit-bar-hash')).toHaveText(
      commits.commits[0].commit_hash.slice(0, 8),
    );
    await expect(page.getByRole('button', { name: 'Previous commit', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: 'Next commit', exact: true }).click();
    await expect(page.locator('#commit-bar-title')).toHaveText('Modify alpha');
    await expect(page.locator('#commit-bar-hash')).toHaveText(
      commits.commits[1].commit_hash.slice(0, 8),
    );
    await expect(page.getByRole('button', { name: 'Next commit', exact: true })).toBeDisabled();
  });

  test('commit strip shows commit message preview', async ({ page }) => {
    await openApp(page);

    const strip = page.locator('#commit-strip');
    await expect(strip).toBeVisible({ timeout: 5000 });

    // Each commit row should display something from the commit message
    const firstMsg = strip.locator('.series-commit-msg').first();
    await expect(firstMsg).not.toBeEmpty({ timeout: 5000 });
  });

  test('commit-message drop-down follows the selected commit', async ({ page }) => {
    await openApp(page);

    const overviewRow = page.locator('li[data-commit="1"] .summary-row-button');
    await expect(overviewRow).toContainText('Overview');
    await expect(overviewRow).toHaveAccessibleName('Review overview');
    await expect(overviewRow.locator('.tree-toggle-spacer')).toHaveCount(0);
    expect(await overviewRow.evaluate((button) => getComputedStyle(button).alignItems)).toBe(
      'center',
    );
    const commits = await page.request.get(`${serverUrl}/api/series`).then((r) => r.json());
    await overviewRow.click();
    await expect(page.locator('.commit-view .commit-message-card')).toHaveCount(0);
    await expect(page.locator('.commit-view-hash')).toHaveText(commits.commits[0].commit_hash);
    await expect(page.locator('.commit-view textarea')).toHaveCount(0);

    await page.locator('#commit-bar-title').click();
    const panel = page.locator('#commit-message-panel');
    await expect(panel).toContainText('Add beta');
    await expect(panel.locator('.commit-message-comment-button').first()).toHaveAccessibleName(
      'Comment on commit message line 1',
    );
    await expect(page.locator('#commit-bar-title')).toHaveAttribute('aria-expanded', 'true');

    await page.locator('#commit-strip .series-commit').nth(1).click();

    await expect(panel).toContainText('Modify alpha');
    await expect(page.locator('.commit-view-hash')).toHaveText(commits.commits[1].commit_hash);
    await expect(page.locator('.commit-view .commit-message-card')).toHaveCount(0);
    await expect(page.locator('#commit-bar-title')).toContainText('Modify alpha');
    await expect(page.locator('li[data-commit="1"]')).toHaveClass(/active/);
  });

  test('drop-down line comments open inline and appear in Overview', async ({ page }) => {
    await openApp(page);
    await page.locator('#commit-bar-title').click();
    const panel = page.locator('#commit-message-panel');
    await panel
      .getByRole('button', { name: 'Comment on commit message line 1', exact: true })
      .click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const form = panel.locator('.commit-message-comment-form');
    await expect(form.locator('textarea')).toBeFocused();
    await form.locator('textarea').fill('Explain why beta is needed');
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(panel.locator('.commit-message-thread')).toContainText(
      'Explain why beta is needed',
    );
    await expect(fileTreeRow(page, 'beta.txt')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('li[data-commit="1"] .file-comment-badge')).toHaveText('1');

    // Edit inline.
    await panel.getByRole('button', { name: 'Edit', exact: true }).click();
    await panel.locator('.commit-message-thread textarea').fill('Explain why beta exists');
    await panel.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(panel.locator('.commit-message-thread')).toContainText('Explain why beta exists');

    // Escape in a form closes only the form; a second Escape closes the panel.
    await panel.locator('.commit-message-line-text').first().click();
    await expect(form.locator('textarea')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(page.locator('#commit-bar-title')).toHaveAttribute('aria-expanded', 'false');

    await page.getByRole('button', { name: 'Review overview', exact: true }).click();
    await expect(page.locator('.commit-view .overview-section h3')).toHaveText('Your comments');
    await expect(page.locator('.commit-view')).toContainText('Explain why beta exists');
    await expect(page.locator('.commit-view')).toContainText('Commit message line 1');
    await page.locator('.commit-view').getByRole('button', { name: 'Delete' }).click();
    await expect(page.locator('li[data-commit="1"] .file-comment-badge')).toHaveCount(0);
    await expect(page.locator('.overview-section')).toHaveCount(0);
    await expect(page.locator('.overview-empty')).toHaveText('No comments yet.');
    await page.locator('#commit-bar-title').click();
    await expect(panel.locator('.commit-message-thread')).toHaveCount(0);
  });

  test('Overview summarizes all comments and notes for the current commit', async ({ page }) => {
    await openApp(page);
    await page.evaluate(() => {
      const app = (window as any).__APP;
      // Insert file comments first so display sorting differs from the stored indexes.
      app.commentManager.addComment({
        file: 'beta.txt',
        line: [1, 2],
        side: 'old',
        body: 'File feedback',
      });
      app.commentManager.addComment({
        file: '(commit)',
        line: 1,
        side: 'new',
        body: 'Message feedback',
      });
      app.commentManager.addComment({
        file: 'beta.txt',
        line: 3,
        side: 'new',
        body: 'Later feedback',
      });
      app.commentManager.addComment({
        file: '(commit)',
        line: 1,
        side: 'new',
        body: 'Other commit feedback',
        commit_idx: 1,
      });
      app.reviewNoteManager.setNotes([
        {
          id: 'open',
          file: 'beta.txt',
          line: 2,
          side: 'new',
          body: 'Open agent note',
          commit_idx: 0,
        },
        {
          id: 'accepted',
          origin: 'agent',
          file: '(commit)',
          line: 1,
          side: 'new',
          body: 'Accepted agent note',
          commit_idx: 0,
        },
        {
          id: 'ignored',
          file: 'beta.txt',
          line: 1,
          side: 'old',
          body: 'Ignored agent note',
          commit_idx: 0,
        },
        {
          id: 'host',
          origin: 'host',
          file: 'beta.txt',
          line: 1,
          side: 'new',
          body: 'Host inline note',
          commit_idx: 0,
        },
        {
          id: 'overall',
          origin: 'host',
          file: '(commit)',
          line: 1,
          side: 'new',
          body: 'Host overall note',
          read_only: true,
          commit_idx: 0,
        },
        {
          id: 'other',
          file: '(commit)',
          line: 1,
          side: 'new',
          body: 'Other commit note',
          commit_idx: 1,
        },
        {
          id: 'discussion',
          discussion_id: 'thread',
          file: 'beta.txt',
          line: 1,
          side: 'new',
          body: 'Discussion reply',
          date: new Date().toISOString(),
          commit_idx: 0,
        },
      ]);
      app.discussionManager.setDiscussions([
        {
          id: 'thread',
          file: 'beta.txt',
          line: 2,
          side: 'new',
          body: 'Question about agent note',
          created_at: Date.now(),
          commit_idx: 0,
          note: { id: 'open', body: 'Open agent note' },
        },
        {
          id: 'host-thread',
          file: 'beta.txt',
          line: 1,
          side: 'new',
          body: 'Question about host note',
          created_at: Date.now(),
          commit_idx: 0,
          note: { id: 'host', origin: 'host', body: 'Host inline note' },
        },
        {
          id: 'line-thread',
          file: 'beta.txt',
          line: 3,
          side: 'new',
          body: 'Standalone line discussion',
          created_at: Date.now(),
          commit_idx: 0,
        },
        {
          id: 'other-thread',
          file: 'beta.txt',
          line: 1,
          side: 'new',
          body: 'Other commit discussion',
          created_at: Date.now(),
          commit_idx: 1,
        },
      ]);
    });
    await page.getByRole('button', { name: 'Review overview', exact: true }).click();
    const overview = page.locator('.commit-view');
    await expect(overview.locator('.overview-section h3')).toHaveText([
      'Your comments',
      'Agent notes',
      'Phabricator / GitHub',
    ]);
    await expect(overview.locator('.overview-comment .overview-location')).toHaveText([
      'Commit message line 1',
      'beta.txt:1-2 (old)',
      'beta.txt:3',
    ]);
    const agentSection = overview.locator('.overview-section').nth(1);
    await agentSection
      .locator('.review-note', { hasText: 'Accepted agent note' })
      .getByRole('button', { name: 'Accept', exact: true })
      .click();
    await agentSection
      .locator('.review-note', { hasText: 'Ignored agent note' })
      .getByRole('button', { name: 'Ignore', exact: true })
      .click();
    await expect(agentSection.locator('.review-note-body')).toHaveText([
      'Accepted agent note',
      'Ignored agent note',
      'Open agent note',
    ]);
    await expect(agentSection.locator('.review-note-accepted')).toContainText(
      'Accepted agent note',
    );
    await expect(agentSection.locator('.review-note-ignored')).toContainText('Ignored agent note');
    await expect(
      overview.locator('.overview-section').nth(2).locator('.review-note-body'),
    ).toHaveText(['Host overall note', 'Host inline note']);
    await expect(overview).not.toContainText('Other commit');
    await expect(
      agentSection.locator('.overview-note', { hasText: 'Open agent note' }).locator('.discussion'),
    ).toContainText('Discussion reply');
    await expect(
      overview
        .locator('.overview-section')
        .nth(2)
        .locator('.overview-note', { hasText: 'Host inline note' })
        .locator('.discussion'),
    ).toContainText('Question about host note');
    await expect(
      overview.locator('.overview-section').first().locator('.discussion'),
    ).toContainText('Standalone line discussion');
    await expect(page.locator('li[data-commit="1"] .file-comment-badge')).toHaveText('8');
    await overview
      .locator('.overview-comment', { hasText: 'File feedback' })
      .getByRole('button', { name: 'Delete' })
      .click();
    await expect(overview.locator('.overview-comment-body')).toHaveText([
      'Message feedback',
      'Later feedback',
    ]);
    await overview
      .locator('.overview-comment', { hasText: 'Later feedback' })
      .getByRole('button', { name: 'beta.txt:3', exact: true })
      .click();
    await expect(overview).toBeHidden();
    await expect(fileTreeRow(page, 'beta.txt')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('.monaco-editor:visible').first()).toBeVisible();

    // In stacked mode the location scrolls the stacked view instead of opening Monaco over it.
    await page.locator('#toggle-stacked').click();
    await expect(page.locator('.stacked-code-view')).toBeVisible();
    await page.getByRole('button', { name: 'Review overview', exact: true }).click();
    await overview
      .locator('.overview-note', { hasText: 'Host inline note' })
      .getByRole('button', { name: 'beta.txt:1', exact: true })
      .click();
    await expect(overview).toBeHidden();
    await expect(page.locator('#editor-container')).toBeHidden();
    await expect(page.locator('.stacked-code-view')).toBeVisible();
    await expect(
      page.locator('.stacked-code-view .review-note', { hasText: 'Host inline note' }),
    ).toBeVisible();
  });

  for (const stacked of [false, true]) {
    test(`Overview discussions support replies, deletion and conversion (${stacked ? 'stacked' : 'Monaco'})`, async ({
      page,
    }) => {
      await openApp(page);
      if (stacked) {
        await page.locator('#toggle-stacked').click();
        await expect(page.locator('.stacked-code-view')).toBeVisible();
      }
      let requestCount = 0;
      await page.route('**/api/discussions', async (route) => {
        const request = route.request().postDataJSON();
        await route.fulfill({
          json: { ...request, id: `overview-thread-${++requestCount}`, created_at: Date.now() },
        });
      });
      await page.route('**/api/discussions/*', (route) => route.fulfill({ status: 204 }));
      await page.evaluate((host) => {
        const app = (window as any).__APP;
        app.agentAttached = true;
        document.body.classList.add('agent-attached');
        app.reviewNoteManager.setNotes([
          {
            id: 'overview-note',
            file: 'beta.txt',
            line: 1,
            side: 'new',
            body: 'Discuss this note',
            commit_idx: 0,
            origin: host ? 'host' : 'agent',
          },
        ]);
      }, stacked);
      await page.getByRole('button', { name: 'Review overview', exact: true }).click();
      const overview = page.locator('.commit-view');
      const note = overview.locator('.overview-note');
      const startDiscussion = async () => {
        await note.getByRole('button', { name: 'Discuss', exact: true }).click();
        await note.locator('textarea').fill('Question from Overview');
        await note.locator('textarea').press('ControlOrMeta+Enter');
        await expect(note.locator('.discussion')).toContainText('Question from Overview');
      };
      await startDiscussion();
      const thread = note.locator('.discussion');
      await thread.locator('.discussion-reply-btn').click();
      await thread.locator('textarea').fill('Follow up from Overview');
      await thread.locator('textarea').press('ControlOrMeta+Enter');
      await expect(thread).toContainText('Follow up from Overview');
      await page.evaluate(() => {
        const app = (window as any).__APP;
        const root = app.discussionManager.getForFile('beta.txt')[0];
        app.reviewNoteManager.mergeNotes([
          {
            id: 'overview-answer',
            file: root.file,
            line: root.line,
            side: root.side,
            body: 'Live agent answer',
            discussion_id: root.id,
            commit_idx: 0,
            date: new Date().toISOString(),
            read_only: true,
          },
          {
            id: 'overview-summary',
            file: root.file,
            line: root.line,
            side: root.side,
            body: 'Hidden summary',
            discussion_id: root.id,
            summary: true,
            commit_idx: 0,
          },
        ]);
      });
      await expect(thread.locator('.discussion-entry-agent')).toContainText('Live agent answer');
      await expect(overview).not.toContainText('Hidden summary');
      expect(await page.evaluate(() => (window as any).__APP.commentManager.getComments())).toEqual(
        [],
      );
      await thread.locator('.discussion-delete-btn').click();
      await expect(thread).toHaveCount(0);
      await expect(note).toContainText('Discuss this note');
      await startDiscussion();
      await thread.locator('.discussion-convert-btn').click();
      await expect(overview).toBeHidden();
      const form = page.locator(stacked ? '.stacked-comment-form' : '.inline-comment-form');
      await expect(form.locator('.summarize-btn')).toBeVisible();
      await form.locator('textarea').fill('Converted from Overview');
      await form.locator('textarea').press('ControlOrMeta+Enter');
      await page.getByRole('button', { name: 'Review overview', exact: true }).click();
      await expect(overview.locator('.discussion')).toHaveCount(0);
      await expect(overview.locator('.overview-comment-body')).toHaveText(
        'Converted from Overview',
      );
    });
  }

  test('commit-message panel dismisses on toggle and outside clicks, keeping a draft', async ({
    page,
  }) => {
    await openApp(page);
    const title = page.locator('#commit-bar-title');
    const panel = page.locator('#commit-message-panel');
    await title.click();
    await title.click();
    await expect(panel).toHaveCount(0);
    await title.click();
    await panel.locator('.commit-message-line-text').first().click();
    await panel.locator('.commit-message-comment-form textarea').fill('half-written');
    await page.locator('#commit-bar-hash').click();
    await expect(panel).toBeVisible();
    await page.getByRole('button', { name: 'Review overview', exact: true }).click();
    await expect(panel).toHaveCount(0);
    await title.click();
    await expect(panel.locator('.commit-message-comment-form textarea')).toHaveValue(
      'half-written',
    );
  });

  test('commit-message drafts and edits survive commit switches and panel rebuilds', async ({
    page,
  }) => {
    await openApp(page);
    await page.locator('#commit-bar-title').click();
    const panel = page.locator('#commit-message-panel');
    const textarea = panel.locator('.commit-message-comment-form textarea');
    const commits = page.locator('#commit-strip .series-commit');
    await panel.locator('.commit-message-line-text').first().click();
    await textarea.fill('beta draft');
    await commits.nth(1).click();
    await expect(textarea).toHaveCount(0);
    await panel.locator('.commit-message-line-text').first().click();
    await textarea.fill('alpha draft');
    await commits.nth(0).click();
    await expect(textarea).toHaveValue('beta draft');
    await page.evaluate(() => {
      (window as any).__APP.commentManager.addComment({
        file: 'beta.txt',
        line: 1,
        side: 'new',
        body: 'Earlier comment',
      });
    });
    await textarea.press('ControlOrMeta+Enter');
    await panel.getByRole('button', { name: 'Edit', exact: true }).click();
    await textarea.fill('beta edit');
    await page.evaluate(() => {
      const app = (window as any).__APP;
      app.commentManager.addComment({
        file: 'beta.txt',
        line: 1,
        side: 'new',
        body: 'Other comment',
      });
      // Removing an earlier comment must not leave an edit pointing at the wrong index.
      app.commentManager.removeComment(0);
      app.renderCommitBar();
    });
    await expect(textarea).toHaveValue('beta edit');
    await commits.nth(1).click();
    await expect(textarea).toHaveValue('alpha draft');
    await textarea.press('ControlOrMeta+Enter');
    await commits.nth(0).click();
    await expect(textarea).toHaveValue('beta edit');
    await textarea.press('Escape');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.stacked-comment-body')).toHaveText('beta draft');
    await panel.getByRole('button', { name: 'Edit', exact: true }).click();
    await textarea.fill('saved beta edit');
    await page.evaluate(() => (window as any).__APP.renderCommitBar());
    await textarea.press('ControlOrMeta+Enter');
    await expect(panel.locator('.stacked-comment-body')).toHaveText('saved beta edit');
    expect(await page.evaluate(() => (window as any).__APP.commentManager.getComments())).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: '(commit)', commit_idx: 0, body: 'saved beta edit' }),
        expect.objectContaining({ file: '(commit)', commit_idx: 1, body: 'alpha draft' }),
      ]),
    );
  });

  for (const stacked of [false, true]) {
    test(`commit-message shared forms and discussions in ${stacked ? 'stacked' : 'Monaco'} view`, async ({
      page,
    }) => {
      await openApp(page);
      if (stacked) {
        await page.locator('#toggle-stacked').click();
      }
      let fail = true;
      let requests = 0;
      await page.route('**/api/discussions', async (route) => {
        const req = route.request().postDataJSON();
        requests++;
        if (fail) {
          await route.fulfill({ status: 409, body: 'No agent' });
        } else {
          await route.fulfill({
            json: { ...req, id: `commit-thread-${requests}`, created_at: Date.now() },
          });
        }
      });
      await page.route('**/api/discussions/*', (route) => route.fulfill({ status: 204 }));
      await page.locator('#commit-bar-title').click();
      const panel = page.locator('#commit-message-panel');
      const form = panel.locator('.commit-message-comment-form');
      const textarea = form.locator('textarea');
      await panel.locator('.commit-message-line-text').first().click();
      await expect(form.locator('.discuss-btn')).toBeHidden();
      await textarea.fill('No agent yet');
      await textarea.press('ControlOrMeta+Alt+Enter');
      expect(requests).toBe(0);
      await page.evaluate(() => {
        const app = (window as any).__APP;
        app.agentAttached = true;
        document.body.classList.add('agent-attached');
        const manager = app.commentManager;
        const add = manager.addComment;
        manager.addComment = () => {
          manager.addComment = add;
          throw new Error('Save failed');
        };
      });
      await textarea.press('ControlOrMeta+Enter');
      await expect(form.locator('.comment-error')).toHaveText('Save failed');
      await expect(textarea).toHaveValue('No agent yet');
      await textarea.fill('');
      await expect(form.locator('.discuss-btn')).toBeVisible();
      await textarea.press('ControlOrMeta+Enter');
      await expect(form).toBeVisible();
      await textarea.fill('Discuss the message');
      await textarea.press('ControlOrMeta+Alt+Enter');
      await expect(form.locator('.comment-error')).toHaveText('No agent is listening any more');
      await expect(textarea).toHaveValue('Discuss the message');
      fail = false;
      await form.locator('.discuss-btn').click();
      await expect(form).toHaveCount(0);
      const thread = panel.locator('.discussion');
      await expect(thread).toContainText('Discuss the message');
      await page.evaluate(() => {
        const app = (window as any).__APP;
        const root = app.discussionManager.getForFile('(commit)')[0];
        app.reviewNoteManager.mergeNotes([
          {
            file: '(commit)',
            line: 1,
            side: 'new',
            body: 'Agent answer',
            discussion_id: root.id,
            id: 'commit-answer',
            date: new Date().toISOString(),
            read_only: true,
            commit_idx: 0,
          },
        ]);
      });
      await expect(thread.locator('.discussion-entry-agent')).toContainText('Agent answer');
      await thread.locator('.discussion-reply-btn').click();
      await thread.locator('textarea').fill('Follow up');
      await thread.locator('textarea').press('ControlOrMeta+Enter');
      await expect(thread).toContainText('Follow up');
      expect(await page.evaluate(() => (window as any).__APP.commentManager.getComments())).toEqual(
        [],
      );
      await thread.locator('.discussion-convert-btn').click();
      await expect(form.locator('.summarize-btn')).toBeVisible();
      await form.locator('.summarize-btn').click();
      await page.evaluate(() => {
        const app = (window as any).__APP;
        const root = app.discussionManager.getForFile('(commit)')[0];
        app.reviewNoteManager.mergeNotes([
          {
            file: '(commit)',
            line: 1,
            side: 'new',
            body: 'Message summary',
            discussion_id: root.id,
            summary: true,
            id: 'commit-summary',
            commit_idx: 0,
          },
        ]);
      });
      await expect(textarea).toHaveValue('Message summary');
      await textarea.press('ControlOrMeta+Enter');
      await expect(thread).toHaveCount(0);
      await expect(panel.locator('.stacked-comment-body')).toHaveText('Message summary');
      expect(await page.evaluate(() => (window as any).__APP.commentManager.getComments())).toEqual(
        [expect.objectContaining({ file: '(commit)', commit_idx: 0, body: 'Message summary' })],
      );
    });
  }

  test('empty Overview guidance matches commit-message availability', async ({ page }) => {
    await openApp(page);
    await page.getByRole('button', { name: 'Review overview', exact: true }).click();
    await expect(page.locator('.overview-help')).toContainText('Click the commit title above');
    await page.evaluate(() => {
      const app = (window as any).__APP;
      app.diff.commit_message = '';
      app.seriesInfo.commits[0].commit_message = '';
      app.renderCommitBar();
      app.loadCommitView();
    });
    await expect(page.locator('#commit-bar-title')).toHaveJSProperty('tagName', 'SPAN');
    await expect(page.locator('.overview-help')).toHaveText(
      'No commit message available. Select a file to comment on code.',
    );
    await page.locator('#commit-bar-title').click();
    await expect(page.locator('#commit-message-panel')).toHaveCount(0);
  });

  test('collapsed sidebar hides its contents and can be reopened', async ({ page }) => {
    await openApp(page);

    const sidebar = page.locator('#sidebar');
    const toggle = page.locator('#sidebar-collapse-btn');
    await toggle.click();

    await expect(sidebar).toHaveClass(/collapsed/);
    await expect(page.locator('#overall-review-summary')).toBeHidden();
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAccessibleName('Open sidebar');

    await toggle.click();

    await expect(sidebar).not.toHaveClass(/collapsed/);
    await expect(page.locator('#overall-review-summary')).toBeVisible();
    await expect(toggle).toHaveAccessibleName('Collapse sidebar');
  });
});

test.describe('Series: first commit has no file changes', () => {
  test.describe.configure({ mode: 'serial' });

  // Own isolated server state — does not touch module-level serverProcess/testRepoPath
  let repoDir: string | null = null;
  let proc: import('child_process').ChildProcess | null = null;
  let localUrl: string | null = null;

  test.beforeAll(async () => {
    const suffix = `${Date.now()}-${process.pid}`;
    repoDir = path.join(os.tmpdir(), `lrv-empty-first-${suffix}`);
    await execAsync(`
      set -e
      rm -rf "${repoDir}"
      mkdir -p "${repoDir}"
      cd "${repoDir}"
      git init
      git config user.name "Test User"
      git config user.email "test@example.com"
      echo "base" > base.txt && git add base.txt && git commit -m "Base"
      git commit --allow-empty -m "Empty: no file changes"
      echo "hello" > hello.txt && git add hello.txt && git commit -m "Add hello.txt"
    `);

    const cargoPath = process.env.LRV_BIN || path.resolve(__dirname, '../../target/debug/lrv');
    const cmd = `cd "${repoDir}" && "${cargoPath}" --series "HEAD~2..HEAD" --port 0 --no-open`;
    await new Promise<void>((resolve, reject) => {
      proc = spawn('bash', ['-c', cmd], {
        stdio: ['inherit', 'pipe', 'pipe'],
        detached: true,
        env: {
          ...process.env,
          XDG_CONFIG_HOME: path.join(repoDir!, '.config'),
          LRV_COMMENT_DB: path.join(repoDir!, '.config', 'lrv-comments.db'),
        },
      });
      let settled = false;
      let output = '';
      const startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('startup timeout'));
        }
      }, 15000);
      const check = (buf: Buffer) => {
        const text = buf.toString();
        output += text;
        const m = output.match(/http:\/\/[^\s]+:\d+/);
        if (m && !localUrl && !settled) {
          localUrl = m[0];
          settled = true;
          clearTimeout(startupTimer);
          setTimeout(resolve, 500);
        }
      };
      proc!.stdout?.on('data', check);
      proc!.stderr?.on('data', check);
      proc!.on('error', (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          reject(error);
        }
      });
    });
  });

  test.afterAll(async () => {
    if (proc?.pid) {
      try {
        process.kill(-proc.pid, 'SIGTERM');
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 1500));
    if (repoDir) {
      await execAsync(`rm -rf "${repoDir}"`);
      repoDir = null;
    }
    proc = null;
    localUrl = null;
  });

  test('no crash when first commit has no changed files', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto((localUrl ?? 'http://localhost:9999') + '/');
    await page.waitForFunction(() => (window as any).require !== undefined, { timeout: 10000 });
    await page.locator('#commit-strip').waitFor({ state: 'visible', timeout: 10000 });

    expect(errors, `JS errors:\n${errors.join('\n')}`).toEqual([]);

    const commits = page.locator('#commit-strip .series-commit');
    await expect(commits).toHaveCount(2, { timeout: 5000 });
    await expect(commits.first()).toHaveClass(/active/);
  });
});

test.describe('Series: stacked-mode comments stay scoped to their own commit', () => {
  test.describe.configure({ mode: 'serial' });

  // Own isolated server state — does not touch module-level serverProcess/testRepoPath
  let repoDir: string | null = null;
  let proc: import('child_process').ChildProcess | null = null;
  let localUrl: string | null = null;

  test.beforeAll(async () => {
    const suffix = `${Date.now()}-${process.pid}`;
    repoDir = path.join(os.tmpdir(), `lrv-stacked-scope-${suffix}`);
    await execAsync(`
      set -e
      rm -rf "${repoDir}"
      mkdir -p "${repoDir}"
      cd "${repoDir}"
      git init
      git config user.name "Test User"
      git config user.email "test@example.com"
      printf 'line1\\nline2\\nline3\\nline4\\nline5\\n' > shared.txt
      git add shared.txt && git commit -m "Base"
      printf 'line1\\nline2 modified once\\nline3\\nline4\\nline5\\n' > shared.txt
      git add shared.txt && git commit -m "First patch touches line2"
      printf 'line1\\nline2 modified twice\\nline3\\nline4\\nline5\\n' > shared.txt
      git add shared.txt && git commit -m "Second patch touches line2 again"
    `);

    const cargoPath = process.env.LRV_BIN || path.resolve(__dirname, '../../target/debug/lrv');
    const cmd = `cd "${repoDir}" && "${cargoPath}" --series "HEAD~2..HEAD" --port 0 --no-open`;
    await new Promise<void>((resolve, reject) => {
      proc = spawn('bash', ['-c', cmd], {
        stdio: ['inherit', 'pipe', 'pipe'],
        detached: true,
        env: {
          ...process.env,
          XDG_CONFIG_HOME: path.join(repoDir!, '.config'),
          LRV_COMMENT_DB: path.join(repoDir!, '.config', 'lrv-comments.db'),
        },
      });
      let settled = false;
      let output = '';
      const startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('startup timeout'));
        }
      }, 15000);
      const check = (buf: Buffer) => {
        const text = buf.toString();
        output += text;
        const m = output.match(/http:\/\/[^\s]+:\d+/);
        if (m && !localUrl && !settled) {
          localUrl = m[0];
          settled = true;
          clearTimeout(startupTimer);
          setTimeout(resolve, 500);
        }
      };
      proc!.stdout?.on('data', check);
      proc!.stderr?.on('data', check);
      proc!.on('error', (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          reject(error);
        }
      });
    });
  });

  test.afterAll(async () => {
    if (proc?.pid) {
      try {
        process.kill(-proc.pid, 'SIGTERM');
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 1500));
    if (repoDir) {
      await execAsync(`rm -rf "${repoDir}"`);
      repoDir = null;
    }
    proc = null;
    localUrl = null;
  });

  async function openSharedSeries(page: Page) {
    await page.goto(localUrl!);
    await page.waitForFunction(() => (window as any).__APP?.files?.length > 0);
    await page.waitForFunction(() => (window as any).monaco?.editor !== undefined);
    await page.evaluate(async () => {
      const app = (window as any).__APP;
      app.showStackedView();
      await app.renderStackedView();
    });
    await page.waitForFunction(
      () => (window as any).__APP.stackedFileMetadata.get('shared.txt')?.cacheKey !== undefined,
    );
  }

  test('late commit responses cannot replace the last selection, including switching back', async ({
    page,
  }) => {
    await openSharedSeries(page);
    // Ignore cancellation deliberately: the generation check must also protect
    // against responses which have already arrived when the user switches.
    await page.evaluate(() => {
      const originalFetch = window.fetch;
      window.fetch = (input, options) =>
        originalFetch(input, String(input).startsWith('/api/diff?') ? undefined : options);
      (window as any).__APP.loadCommitView();
    });
    const held = await holdResponses(page, '**/api/diff?commit=1');
    await page.evaluate(() => {
      (window as any).__pendingCommit = (window as any).__APP.loadCommit(1);
    });
    await held.requested;
    await expect(page.locator('.commit-view')).toBeHidden();
    await expect(fileTreeRows(page)).toHaveCount(0);
    await expect(page.locator('#commit-strip .series-commit').nth(1)).toHaveClass(/active/);
    await page.evaluate(() => (window as any).__APP.loadCommit(0));
    held.release();
    await page.evaluate(() => (window as any).__pendingCommit);
    await expect(page.locator('.commit-view-hash')).toHaveText(
      await page.evaluate(() => (window as any).__APP.seriesInfo.commits[0].commit_hash),
    );
    expect(
      await page.evaluate(() => {
        const app = (window as any).__APP;
        return app.diff.commit_hash === app.seriesInfo.commits[app.currentCommitIdx].commit_hash;
      }),
    ).toBe(true);
  });

  test('background prefetch keeps the originating commit cache key', async ({ page }) => {
    await openSharedSeries(page);
    await page.evaluate(() => {
      const app = (window as any).__APP;
      app.loadCommitView();
      app.fileCache = {};
      app._eagerPrefetchStarted = false;
    });
    const held = await holdResponses(page, '**/api/file?**commit=0');
    await page.evaluate(() => {
      (window as any).__pendingPrefetch = (window as any).__APP.eagerPrefetchAllFiles();
    });
    await held.requested;
    await page.evaluate(() => (window as any).__APP.loadCommit(1));
    held.release();
    await page.evaluate(() => (window as any).__pendingPrefetch);
    expect(
      await page.evaluate(() => (window as any).__APP.fileCache['1:shared.txt']),
    ).toBeUndefined();
    expect(
      await page.evaluate(() => (window as any).__APP.fileCache['0:shared.txt'].new),
    ).toContain('line2 modified once');
    await fileTreeRow(page, 'shared.txt').click();
    await expect(page.locator('.stacked-code-view')).toContainText('line2 modified twice');
  });

  test('switching away and back does not revive an earlier commit load', async ({ page }) => {
    await openSharedSeries(page);
    await page.evaluate(() => {
      const originalFetch = window.fetch;
      window.fetch = (input, options) =>
        originalFetch(input, String(input).startsWith('/api/diff?') ? undefined : options);
      (window as any).__APP.loadCommitView();
    });
    const held = await holdResponses(page, '**/api/diff?commit=0', 1);
    await page.evaluate(() => {
      (window as any).__pendingCommit = (window as any).__APP.loadCommit(0);
    });
    await held.requested;
    await page.evaluate(async () => {
      const app = (window as any).__APP;
      await app.loadCommit(1);
      await app.loadCommit(0);
      await app.renderStackedView();
      app.scrollToFileInStacked(0);
    });
    await expect(page.locator('.stacked-code-view')).toBeVisible();
    held.release();
    await page.evaluate(() => (window as any).__pendingCommit);
    await expect(page.locator('.stacked-code-view')).toBeVisible();
    await expect(page.locator('.commit-view')).toBeHidden();
    await expect(page.locator('#commit-strip .series-commit').first()).toHaveClass(/active/);
  });

  test('clicking a file after switching commits from Overview shows its diff', async ({ page }) => {
    await openSharedSeries(page);
    const hashes: string[] = await page.evaluate(() =>
      (window as any).__APP.seriesInfo.commits.map((c: any) => c.commit_hash),
    );
    await page.locator('li[data-commit="1"] .summary-row-button').click();
    await expect(page.locator('.commit-view-hash')).toHaveText(hashes[0]);

    await page.locator('#commit-strip .series-commit').nth(1).click();
    await expect(page.locator('.commit-view-hash')).toHaveText(hashes[1]);

    await fileTreeRow(page, 'shared.txt').click();
    await expect(page.locator('.commit-view')).toBeHidden();
    await expect(page.locator('.stacked-code-view')).toContainText('line2 modified twice');
  });

  test('old stacked hydration cannot overwrite a rebuilt view of the same path', async ({
    page,
  }) => {
    await openSharedSeries(page);
    const held = await holdResponses(page, '**/api/file?**commit=0');
    await page.evaluate(() => {
      const app = (window as any).__APP;
      app.fileCache = {};
      app.stackedHydratedFiles.clear();
      (window as any).__pendingHydration = app.hydrateStackedFile(
        app.files[0],
        app.stackedParseDiffFromFile,
      );
    });
    await held.requested;
    await page.locator('#commit-strip .series-commit').nth(1).click();
    await expect(page.locator('.stacked-code-view')).toContainText('line2 modified twice');
    await page.waitForFunction(() => (window as any).__APP.fileCache['1:shared.txt'] !== undefined);
    const currentMetadata = await page.evaluate(() =>
      JSON.stringify((window as any).__APP.stackedFileMetadata.get('shared.txt')),
    );
    held.release();
    await page.evaluate(() => (window as any).__pendingHydration);
    expect(
      await page.evaluate(() =>
        JSON.stringify((window as any).__APP.stackedFileMetadata.get('shared.txt')),
      ),
    ).toBe(currentMetadata);
    await expect(page.locator('.stacked-code-view')).toContainText('line2 modified twice');
    await expect(page.locator('#commit-strip .series-commit').nth(1)).toHaveClass(/active/);
  });

  test('late Monaco file loads cannot overwrite the selected commit', async ({ page }) => {
    await openSharedSeries(page);
    await page.evaluate(() => {
      const app = (window as any).__APP;
      app.hideStackedView();
    });
    await page.waitForFunction(() => (window as any).__APP.modifiedModel !== null);
    const held = await holdResponses(page, '**/api/file?**commit=0');
    await page.evaluate(() => {
      const app = (window as any).__APP;
      app.fileCache = {};
      (window as any).__pendingFile = app.loadFile(0);
    });
    await held.requested;
    await page.evaluate(() => (window as any).__APP.loadCommit(1));
    expect(await page.evaluate(() => (window as any).__APP.modifiedModel.getValue())).toContain(
      'line2 modified twice',
    );
    held.release();
    await page.evaluate(() => (window as any).__pendingFile);
    expect(await page.evaluate(() => (window as any).__APP.modifiedModel.getValue())).toContain(
      'line2 modified twice',
    );
  });

  test('a comment on one commit does not leak onto another commit touching the same file/line', async ({
    page,
  }) => {
    await page.goto((localUrl ?? 'http://localhost:9999') + '/');
    await page.waitForFunction(() => (window as any).require !== undefined, { timeout: 10000 });
    await page.locator('#commit-strip').waitFor({ state: 'visible', timeout: 10000 });

    // Both series commits touch shared.txt at the same line number.
    await page.locator('#toggle-stacked').click();
    await expect(page.locator('#toggle-stacked')).toHaveText('Mode: Stacked');
    await page.locator('.stacked-code-view diffs-container').first().waitFor({ timeout: 10000 });

    const commits = page.locator('#commit-strip .series-commit');
    await expect(commits).toHaveCount(2, { timeout: 5000 });
    await expect(commits.first()).toHaveClass(/active/);

    // Add a comment on the first commit's changed line.
    const lineNumber = page
      .locator('.stacked-code-view diffs-container [data-interactive-line-numbers]')
      .first();
    await lineNumber.waitFor({ state: 'visible', timeout: 10000 });
    await lineNumber.click({ position: { x: 8, y: 8 } });
    await expect(page.locator('.stacked-comment-form')).toBeVisible({ timeout: 3000 });
    await page.locator('.stacked-comment-form .comment-form-text').fill('Only for commit 1');
    await page.locator('.stacked-comment-form .save-btn').click();
    await expect(page.locator('.stacked-comment-box')).toContainText('Only for commit 1');

    // Switch to the second commit, which touches the exact same file/line.
    await commits.nth(1).click();
    await expect(commits.nth(1)).toHaveClass(/active/, { timeout: 5000 });
    await page.locator('.stacked-code-view diffs-container').first().waitFor({ timeout: 10000 });

    // The comment must NOT leak onto the second commit's view of that line.
    await expect(page.locator('.stacked-comment-box')).toHaveCount(0);
    await expect(commits.first().locator('.series-comment-badge')).toHaveText('1');
    expect(await commits.first().evaluate((row) => getComputedStyle(row).borderLeftColor)).toBe(
      'rgba(0, 0, 0, 0)',
    );
    expect(await commits.nth(1).evaluate((row) => getComputedStyle(row).borderLeftColor)).not.toBe(
      'rgba(0, 0, 0, 0)',
    );

    // Switching back to the first commit must still show the comment.
    await commits.nth(0).click();
    await expect(commits.nth(0)).toHaveClass(/active/, { timeout: 5000 });
    await page.locator('.stacked-code-view diffs-container').first().waitFor({ timeout: 10000 });
    await expect(page.locator('.stacked-comment-box')).toContainText('Only for commit 1');
  });
});

test.describe('Series: overall feedback is series-wide, not attached to a single commit', () => {
  test.describe.configure({ mode: 'serial' });

  // Own isolated server state — does not touch module-level serverProcess/testRepoPath
  let repoDir: string | null = null;
  let proc: import('child_process').ChildProcess | null = null;
  let localUrl: string | null = null;
  let logPath: string | null = null;

  test.beforeAll(async () => {
    const suffix = `${Date.now()}-${process.pid}`;
    repoDir = path.join(os.tmpdir(), `lrv-overall-comment-${suffix}`);
    await makeSeriesRepo(repoDir);

    const cargoPath = process.env.LRV_BIN || path.resolve(__dirname, '../../target/debug/lrv');
    const cmd = `cd "${repoDir}" && "${cargoPath}" --series "HEAD~2..HEAD" --port 0 --no-open`;
    const resultsDir = path.resolve(__dirname, '../test-results');
    try {
      fs.mkdirSync(resultsDir, { recursive: true });
    } catch {}
    logPath = path.join(resultsDir, `series-overall-comment-${Date.now()}.log`);

    await new Promise<void>((resolve, reject) => {
      proc = spawn('bash', ['-c', cmd], {
        stdio: ['inherit', 'pipe', 'pipe'],
        detached: true,
        env: {
          ...process.env,
          XDG_CONFIG_HOME: path.join(repoDir!, '.config'),
          LRV_COMMENT_DB: path.join(repoDir!, '.config', 'lrv-comments.db'),
        },
      });
      let settled = false;
      let output = '';
      const appendLog = (chunk: string) => {
        try {
          if (logPath) {
            fs.appendFileSync(logPath, chunk);
          }
        } catch {}
      };
      const startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('startup timeout'));
        }
      }, 15000);
      const check = (buf: Buffer) => {
        const text = buf.toString();
        output += text;
        appendLog(text);
        const m = output.match(/http:\/\/[^\s]+:\d+/);
        if (m && !localUrl && !settled) {
          localUrl = m[0];
          settled = true;
          clearTimeout(startupTimer);
          setTimeout(resolve, 500);
        }
      };
      proc!.stdout?.on('data', check);
      proc!.stderr?.on('data', check);
      proc!.on('error', (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          reject(error);
        }
      });
    });
  });

  test.afterAll(async () => {
    if (proc?.pid) {
      try {
        process.kill(-proc.pid, 'SIGTERM');
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 1500));
    if (repoDir) {
      await execAsync(`rm -rf "${repoDir}"`);
      repoDir = null;
    }
    proc = null;
    localUrl = null;
  });

  test('submitting overall feedback produces a top-level overall_comment, not a per-commit comment', async ({
    page,
  }) => {
    await page.goto((localUrl ?? 'http://localhost:9999') + '/');
    await page.waitForFunction(() => (window as any).require !== undefined, { timeout: 10000 });
    await page.locator('#commit-strip').waitFor({ state: 'visible', timeout: 10000 });

    // Overall feedback is entered at submission, not in the per-commit message view.
    await page.locator('#submit-review').click();
    await page.locator('.submit-summary-input').fill('Looks good across the whole series');
    await page.locator('.confirm-submit-btn').click();
    await expect(page.locator('text=Review finished')).toBeVisible({ timeout: 3000 });

    // Wait for the server process (which prints its JSON result to stdout on
    // shutdown) to exit, then inspect what it actually printed.
    await new Promise<void>((resolve) => {
      if (!proc || proc.exitCode !== null) {
        resolve();
        return;
      }
      proc.once('exit', () => resolve());
      setTimeout(resolve, 5000);
    });

    const log = logPath ? fs.readFileSync(logPath, 'utf-8') : '';
    const jsonStart = log.lastIndexOf('{\n  "status"');
    expect(jsonStart, `expected JSON output in log:\n${log}`).toBeGreaterThanOrEqual(0);
    const result = JSON.parse(log.slice(jsonStart));

    expect(result.overall_comment).toBe('Looks good across the whole series');
    expect(Array.isArray(result.commits)).toBe(true);
    for (const commit of result.commits) {
      expect(commit.comments).toEqual([]);
    }
  });
});

test.describe('Commit-message notes in a one-commit series', () => {
  test.beforeAll(async () => {
    const suffix = `${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
    testRepoPath = path.join(os.tmpdir(), `lrv-series-notes-${suffix}`);
    await makeSeriesRepo(testRepoPath);
    const notesPath = path.join(testRepoPath, 'notes.json');
    fs.writeFileSync(
      notesPath,
      JSON.stringify([
        { file: '(commit)', line: 1, side: 'new', body: 'commit-level note' },
        { file: '(commit)', line: 1, side: 'new', body: 'overall note', read_only: true },
      ]),
    );
    await startSeriesServer(0, 'HEAD~1..HEAD', `--review-notes-file "${notesPath}"`);
  });

  test.afterAll(async () => {
    await stopServer();
    await new Promise((r) => setTimeout(r, 2000));
    if (testRepoPath) {
      await execAsync(`rm -rf "${testRepoPath}"`);
      testRepoPath = null;
    }
  });

  test('untagged notes are pinned to the commit', async ({ page }) => {
    await openApp(page);

    const commitRow = page.locator('.tree-row-summary', { hasText: 'Overview' });
    await expect(commitRow.locator('.file-comment-badge')).toHaveText('2');
    await commitRow.click();
    await expect(page.locator('.commit-view .overview-section h3')).toHaveText('Agent notes');
    await expect(page.locator('.commit-view .overview-location')).toHaveText([
      'Commit message line 1',
      'Commit message line 1',
    ]);
    await expect(page.locator('.commit-view')).toContainText('commit-level note');
  });

  test('read-only notes have no actions', async ({ page }) => {
    await openApp(page);
    await page.locator('.tree-row-summary', { hasText: 'Overview' }).click();

    const actionable = page.locator('.review-note', { hasText: 'commit-level note' });
    await expect(actionable.getByRole('button', { name: 'Accept' })).toBeVisible();
    const readOnly = page.locator('.review-note', { hasText: 'overall note' });
    await expect(readOnly).toBeVisible();
    await expect(readOnly.locator('.review-note-actions')).toHaveCount(0);
  });
});

for (const { input, commits } of [
  { input: 'git show HEAD', commits: 1 },
  { input: 'git diff HEAD~1 HEAD', commits: 0 },
]) {
  test.describe(`Commit strip outside series mode: ${input}`, () => {
    test.beforeAll(async () => {
      const suffix = `${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
      testRepoPath = path.join(os.tmpdir(), `lrv-single-strip-${suffix}`);
      await makeSeriesRepo(testRepoPath);
      await startSeriesServer(0, null, `--cmd "${input}"`);
    });

    test.afterAll(async () => {
      await stopServer();
      await new Promise((r) => setTimeout(r, 2000));
      if (testRepoPath) {
        await execAsync(`rm -rf "${testRepoPath}"`);
        testRepoPath = null;
      }
    });

    test(commits ? 'lists the piped commit' : 'is hidden without a commit', async ({ page }) => {
      await openApp(page);
      const strip = page.locator('#commit-strip');
      if (commits) {
        await expect(strip).toBeVisible({ timeout: 5000 });
        const row = strip.locator('.series-commit');
        await expect(row).toHaveCount(1);
        await expect(row).toHaveClass(/active/);
        await expect(row).toContainText('Modify alpha');
      } else {
        await expect(strip).toBeHidden();
      }
    });
  });
}

test.describe('Series spanning several GitHub PRs', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    const suffix = `${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
    testRepoPath = path.join(os.tmpdir(), `lrv-series-prs-${suffix}`);
    await execAsync(`
      set -e
      rm -rf "${testRepoPath}"
      mkdir -p "${testRepoPath}"
      cd "${testRepoPath}"
      git init
      git config user.name "Test User"
      git config user.email "test@example.com"
      git remote add origin https://github.com/o/r.git
      for n in base one two three four; do
        echo "$n" > "$n.txt"
        git add "$n.txt"
        git commit -m "Add $n"
      done
    `);
    const { stdout } = await execAsync(
      `cd "${testRepoPath}" && git rev-list --reverse HEAD~4..HEAD`,
    );
    const [one, two, three, four] = stdout.trim().split('\n');

    // one -> PR 7; two is in PR 9 and PR 7 (7 wins); three is in no PR; four -> PR 9.
    const fakeGh = path.join(testRepoPath, 'gh');
    fs.writeFileSync(
      fakeGh,
      `#!/bin/bash
case "$*" in
  *"commits/${one}/pulls"*) echo '[["o/r",7,"First PR","https://github.com/o/r/pull/7","author"]]' ;;
  *"commits/${two}/pulls"*) echo '[["o/r",9,"Second PR","https://github.com/o/r/pull/9","author"],["o/r",7,"First PR","https://github.com/o/r/pull/7","author"]]' ;;
  *"commits/${three}/pulls"*) echo '[]' ;;
  *"commits/${four}/pulls"*) echo '[["o/r",9,"Second PR","https://github.com/o/r/pull/9","author"]]' ;;
  *"pulls/7/comments"*)
    echo '{"id":1,"body":"note on first","path":"one.txt","line":1,"side":"RIGHT","commit_id":"${one}","user":{"login":"alice"}}' ;;
  *"/comments"* | *"/reviews"*) ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    await startSeriesServer(0, 'HEAD~4..HEAD', '--github-pr', { LRV_GH_BIN: fakeGh });
  });

  test.afterAll(async () => {
    await stopServer();
    await new Promise((r) => setTimeout(r, 2000));
    if (testRepoPath) {
      await execAsync(`rm -rf "${testRepoPath}"`);
      testRepoPath = null;
    }
  });

  test('commits are grouped under PR headers in commit order', async ({ page }) => {
    await openApp(page);

    const strip = page.locator('#commit-strip');
    await expect(strip.locator('.series-commit')).toHaveCount(4);

    // Headers and commits interleave: PR 7 (2 commits), No PR (1), PR 9 (1).
    const rows = strip.locator('.pr-row, .series-commit');
    await expect(rows).toHaveCount(7);
    const kinds = await rows.evaluateAll((els) =>
      els.map((e) => (e.classList.contains('pr-row') ? 'header' : 'commit')),
    );
    expect(kinds).toEqual(['header', 'commit', 'commit', 'header', 'commit', 'header', 'commit']);

    const headers = strip.locator('.pr-row');
    await expect(headers.nth(0)).toContainText('PR #7 First PR');
    await expect(headers.nth(1)).toHaveText('No PR');
    await expect(headers.nth(2)).toContainText('PR #9 Second PR');
  });

  test('the PR number links to the PR', async ({ page }) => {
    await openApp(page);

    const link = page.locator('#commit-strip .pr-row').first().locator('a');
    await expect(link).toHaveText('#7');
    await expect(link).toHaveAttribute('href', 'https://github.com/o/r/pull/7');
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(page.locator('#commit-strip .pr-row.no-pr a')).toHaveCount(0);
  });

  test('all commits stay visible and the active PR header follows the current commit', async ({
    page,
  }) => {
    await openApp(page);

    const strip = page.locator('#commit-strip');
    const headers = strip.locator('.pr-row');
    await expect(headers.nth(0)).toHaveClass(/active/);

    await strip.locator('.series-commit').nth(3).click();

    await expect(strip.locator('.series-commit')).toHaveCount(4);
    await expect(strip.locator('.series-commit').nth(3)).toHaveClass(/active/);
    await expect(headers.nth(2)).toHaveClass(/active/);
    await expect(headers.nth(0)).not.toHaveClass(/active/);
  });

  test("a PR's comments are shown on its own commit and counted in its header", async ({
    page,
  }) => {
    await openApp(page);

    const strip = page.locator('#commit-strip');
    await expect(strip.locator('.pr-row').first().locator('.series-comment-badge')).toHaveText('1');
    await expect(
      strip.locator('.series-commit').first().locator('.series-comment-badge'),
    ).toHaveText('1');
    await expect(
      strip.locator('.series-commit').nth(1).locator('.series-comment-badge'),
    ).toHaveCount(0);
  });
});
