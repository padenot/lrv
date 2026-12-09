import { test, expect, Page } from '@playwright/test';
import { promisify } from 'util';
import { exec } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import { isolateConfig } from '../test-config';
import { gitDiff, lrvEnv, startLrv, type LrvServer } from '../lrv-server';

const execAsync = promisify(exec);

let server: LrvServer | null = null;
let testRepoPath: string | null = null;

async function startServer(): Promise<void> {
  const repo = testRepoPath!;
  const diff = gitDiff(repo);
  server = await startLrv([], { cwd: repo, env: lrvEnv(path.join(repo, '.config')), stdin: diff });
}

async function stopServer(): Promise<void> {
  await server?.stop();
  server = null;
}

test.describe.configure({ mode: 'serial', timeout: 120000 });

test.describe('Editor Font', () => {
  test.beforeEach(async () => {
    const suffix = `${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
    testRepoPath = path.join(os.tmpdir(), `lrv-font-${suffix}`);
    const setupScript = path.resolve(__dirname, '../setup-test-repo.sh');
    await execAsync(`"${setupScript}" "${testRepoPath}"`);
    await startServer();
  });

  test.afterEach(async () => {
    await stopServer();
    if (testRepoPath) {
      await execAsync(`rm -rf "${testRepoPath}"`);
      testRepoPath = null;
    }
  });

  test('rejects non-monospace config font and uses monospace fallback', async ({ page }) => {
    const url = server!.url + '/';

    await isolateConfig(page, { font: 'Inter' });

    // Load the app with the bad config
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForSelector('.monaco-editor', { state: 'attached', timeout: 15000 });

    // Ensure Monaco renders without depending on FileTree pointer hit-testing internals.
    await page.evaluate(() => (window as any).__APP?.loadFile?.(0));
    await page.waitForSelector('.monaco-editor', { timeout: 15000 });

    // Verify the editor font is monospace: measure 'm' and 'i' widths via canvas
    // using the font that Monaco is actually using.
    const isMonospace = await page.evaluate(() => {
      const editorEl = document.querySelector('.monaco-editor .view-lines') as HTMLElement;
      if (!editorEl) {
        return false;
      }
      const computed = getComputedStyle(editorEl);
      const fontFamily = computed.fontFamily;
      const fontSize = computed.fontSize || '13px';

      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d')!;
      ctx.font = `${fontSize} ${fontFamily}`;
      const mWidth = ctx.measureText('m').width;
      const iWidth = ctx.measureText('i').width;
      return Math.abs(mWidth - iWidth) < 1;
    });

    expect(isMonospace).toBe(true);

    // Also verify 'Inter' is NOT in the computed fontFamily of the editor
    const fontFamily = await page.evaluate(() => {
      const editorEl = document.querySelector('.monaco-editor .view-lines') as HTMLElement;
      if (!editorEl) {
        return '';
      }
      return getComputedStyle(editorEl).fontFamily;
    });

    expect(fontFamily.toLowerCase()).not.toContain('inter');
  });

  test('configured font is applied and updated in both diff views', async ({ page }) => {
    await isolateConfig(page, { font: 'monospace, serif' });
    await page.goto(server!.url + '/', { waitUntil: 'load' });
    await page.waitForSelector('.monaco-editor .view-lines', { timeout: 15000 });
    const monacoFont = () =>
      page
        .locator('.monaco-editor .view-lines')
        .first()
        .evaluate((el) => getComputedStyle(el).fontFamily);
    const stackedFont = () =>
      page
        .locator('.stacked-code-view diffs-container [data-line]')
        .first()
        .evaluate((el) => getComputedStyle(el).fontFamily);
    await expect.poll(monacoFont).toContain('serif');
    await page.locator('#toggle-stacked').click();
    await expect.poll(stackedFont).toContain('serif');
    await page.locator('#settings-btn').click();
    await page.locator('#font').fill('Menlo, monospace');
    await page.locator('.help-modal .save-btn').click();
    await expect(page.locator('#font')).toHaveCount(0);
    await expect.poll(stackedFont).toContain('Menlo');
    await page.locator('#toggle-stacked').click();
    await expect.poll(monacoFont).toContain('Menlo');
  });

  test('ligatures setting applies to Monaco and stacked views', async ({ page }) => {
    const url = server!.url + '/';
    const disabled = '"calt" 0, "liga" 0';

    const monacoFeatures = () =>
      page.evaluate(() => {
        const lines = document.querySelector('.monaco-editor .view-lines');
        return lines ? getComputedStyle(lines).fontFeatureSettings : '';
      });
    const stackedFeatures = () =>
      page
        .locator('.stacked-code-view diffs-container [data-line]')
        .first()
        .evaluate((line) => getComputedStyle(line).fontFeatureSettings);
    const setLigatures = async (on: boolean) => {
      await page.locator('#settings-btn').click();
      await page.locator('#ligatures').setChecked(on);
      await page.locator('.help-modal .save-btn').click();
      await expect(page.locator('#ligatures')).toHaveCount(0);
    };

    const savedConfig = await isolateConfig(page);
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForSelector('.monaco-editor', { state: 'attached', timeout: 15000 });
    await page.evaluate(() => (window as any).__APP?.loadFile?.(0));
    await page.waitForSelector('.monaco-editor .view-lines', { timeout: 15000 });
    await expect.poll(monacoFeatures).toBe(disabled);

    await setLigatures(true);
    await expect.poll(monacoFeatures).toBe('"calt", "liga"');

    await page.locator('#toggle-stacked').click();
    await expect.poll(stackedFeatures).toBe('normal');

    await setLigatures(false);
    await expect.poll(stackedFeatures).toBe(disabled);
    expect(savedConfig().ligatures).toBe(false);
  });
});
