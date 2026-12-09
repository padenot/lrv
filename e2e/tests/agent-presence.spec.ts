import { test, expect } from '@playwright/test';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isolateConfig } from '../test-config';
import { LRV_BIN, lrvEnv, startLrv, type LrvServer } from '../lrv-server';

const execFileAsync = promisify(execFile);

test('agent presence follows the listen poll and lease expiry', async ({ page }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lrv-agent-presence-'));
  const diffPath = path.join(root, 'review.diff');
  const env = lrvEnv(root, { LRV_AGENT_LEASE_SECS: '1' });
  let server: LrvServer | undefined;
  try {
    execFileSync('git', ['init', '-q', root]);
    fs.writeFileSync(path.join(root, 'a.txt'), 'new\n');
    fs.writeFileSync(
      diffPath,
      'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n',
    );
    await isolateConfig(page);
    server = await startLrv(['--file', diffPath], { cwd: root, env });
    const url = server.url;
    await page.route('**/api/agent/models', async (route) => {
      await route.fulfill({
        json: {
          claude: {
            models: ['fable', 'opus', 'sonnet', 'haiku'].map((id) => ({
              id,
              label: id,
              efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
            })),
          },
          codex: {
            models: [
              {
                id: 'test-model',
                label: 'Test model',
                efforts: ['low', 'high', 'ultra'],
                default_effort: 'high',
              },
              {
                id: 'other-model',
                label: 'Other model',
                efforts: ['medium', 'high'],
                default_effort: 'medium',
              },
            ],
          },
        },
      });
    });
    await page.goto(url);
    await expect(page.locator('.monaco-diff-editor')).toBeVisible();
    const badge = page.locator('#agent-status');
    await expect(badge).toBeHidden();
    await expect(page.locator('#request-review')).toBeHidden();
    const connect = page.locator('#connect-agent');
    const options = page.locator('#connect-agent-options');
    const popover = page.locator('#connect-agent-popover');
    await expect(connect).toBeVisible();
    await expect(options).toBeVisible();
    await options.click();
    await expect(popover).toBeVisible();
    await expect(options).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#agent-initial-review')).toHaveCount(0);
    await expect(page.locator('#agent-provider')).toBeFocused();
    await expect(page.locator('#agent-model option')).toHaveText([
      'default',
      'fable',
      'opus',
      'sonnet',
      'haiku',
      'Custom…',
    ]);
    await expect(page.locator('#agent-effort option').first()).toHaveText('default');
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    await expect(options).toBeFocused();
    await options.click();
    await page.locator('#agent-provider').selectOption('codex');
    await page.locator('#agent-model').selectOption('test-model');
    await expect(page.locator('#agent-effort option[value="high"]')).toHaveText('high (default)');
    await page.locator('#agent-effort').selectOption('ultra');
    await page.locator('#agent-model').selectOption('other-model');
    await expect(page.locator('#agent-effort')).toHaveValue('');
    await expect(page.locator('#agent-effort option[value="ultra"]')).toHaveCount(0);
    await page.locator('#agent-model').selectOption('test-model');
    await page.locator('#agent-effort').selectOption('high');
    let payload: unknown;
    await page.route('**/api/agent/launch', async (route) => {
      payload = route.request().postDataJSON();
      await route.fulfill({ status: 422, body: 'Test CLI missing' });
    });
    await page.locator('#agent-launch-submit').click();
    await expect(page.locator('#agent-launch-error')).toContainText('Test CLI missing');
    expect(payload).toEqual({
      provider: 'codex',
      model: 'test-model',
      effort: 'high',
    });
    await page.locator('#settings-btn').click();
    await expect(popover).toBeHidden();
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(connect).toBeVisible();
    await options.click();
    await expect(page.locator('#agent-provider')).toHaveValue('codex');
    await expect(page.locator('#agent-model')).toHaveValue('test-model');
    await expect(page.locator('#agent-effort')).toHaveValue('high');
    await page.keyboard.press('Escape');
    // The main button launches directly with the saved options; a failure
    // opens the popover with the error.
    payload = undefined;
    await connect.click();
    await expect(popover).toBeVisible();
    await expect(page.locator('#agent-launch-error')).toContainText('Test CLI missing');
    expect(payload).toEqual({
      provider: 'codex',
      model: 'test-model',
      effort: 'high',
    });
    await page.locator('#agent-model').selectOption('__custom__');
    await page.locator('#agent-model-custom').fill('pinned-model-1');
    await page.reload();
    await expect(connect).toBeVisible();
    await options.click();
    await expect(page.locator('#agent-model')).toHaveValue('__custom__');
    await expect(page.locator('#agent-model-custom')).toHaveValue('pinned-model-1');
    await expect(page.locator('#agent-effort')).toHaveValue('high');
    // Discovery failure retains both free-text fields and saved values.
    await page.route('**/api/agent/models', async (route) => {
      await route.fulfill({ json: { claude: null, codex: null } });
    });
    await page.reload();
    await expect(connect).toBeVisible();
    await options.click();
    await expect(page.locator('#agent-model-custom')).toHaveValue('pinned-model-1');
    await expect(page.locator('#agent-effort-custom')).toBeVisible();
    await expect(page.locator('#agent-effort-custom')).toHaveValue('high');
    await page.keyboard.press('Escape');
    const listening = execFileAsync(LRV_BIN, ['--listen', '--listen-timeout', '10'], {
      cwd: root,
      env,
      timeout: 15000,
    });
    await expect(badge).toBeVisible();
    await expect(connect).toBeHidden();
    await expect(badge).not.toHaveClass(/busy/);
    const review = page.locator('#request-review');
    await expect(review).toBeVisible();
    await expect(page.locator('#commit-bar')).toBeVisible();
    await expect(review).toHaveAttribute('aria-label', 'Request review of commit 1');
    await review.click();
    const result = JSON.parse((await listening).stdout);
    expect(result.status).toBe('events');
    expect(result.events[0]).toMatchObject({ type: 'review_request', commit_idx: 0 });
    await expect(badge).toHaveClass(/busy/);
    await expect(review).toBeDisabled();
    await expect(badge).toBeHidden({ timeout: 10000 });
    await expect(connect).toBeVisible();
    await expect(review).toBeHidden();
    await page.route('**/api/agent/launch', async (route) => {
      await route.fulfill({ status: 202, json: { launch: 'running' } });
    });
    await connect.click();
    await expect(connect).toBeHidden();
    await expect(popover).toBeHidden();
    await expect(badge).toHaveText('Connected');
    await expect(badge).toHaveClass(/busy/);
    // Request Review is usable while the agent starts; the server queues it.
    await expect(review).toBeVisible();
    await expect(review).toBeEnabled();
    let reviewRequested = false;
    await page.route('**/api/agent/review', async (route) => {
      reviewRequested = true;
      await route.fulfill({ status: 202, json: { seq: 1 } });
    });
    await review.click();
    await expect.poll(() => reviewRequested).toBe(true);
    await expect(review).toBeDisabled();
    await expect(review).toHaveAttribute('title', /once it has started/);
    server.child.kill('SIGINT');
    await expect.poll(() => server!.child.exitCode).toBe(130);
  } finally {
    await server?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
