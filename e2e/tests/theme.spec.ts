import { test, expect, Page } from '@playwright/test';
import { promisify } from 'util';
import { exec } from 'child_process';
import * as path from 'path';
import * as os from 'os';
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

test.describe('Theme + Accent', () => {
  test.beforeEach(async () => {
    const suffix = `${Date.now()}-${process.pid}-${Math.floor(Math.random() * 1e9)}`;
    testRepoPath = path.join(os.tmpdir(), `lrv-theme-${suffix}`);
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

  test('devtools dark accent is pink and no flash', async ({ page }) => {
    const url = server!.url + '/';

    // Navigate to DOMContentLoaded to check initial visibility (no flash of default theme)
    await page.goto(url + `?r=${Date.now()}`, { waitUntil: 'domcontentloaded' });
    const [attr, initialVis] = await page.evaluate(() => [
      document.documentElement.getAttribute('data-ui-ready'),
      getComputedStyle(document.body).visibility,
    ]);
    if (attr === '1') {
      expect(initialVis).toBe('visible');
    } else {
      expect(initialVis).toBe('hidden');
    }

    // Set config to firefox devtools dark theme
    const newConfig = {
      color_scheme: 'firefox-devtools-dark',
      split_view: true,
      font: 'JetBrains Mono',
      auto_close_tab: false,
    };
    await page.request.put(url + 'api/config', { data: newConfig });

    // Reload to apply config from server and allow Monaco to load
    await page.goto(url + `?r=${Date.now()}-2`, { waitUntil: 'load' });

    // Wait for editor to appear and body to be visible
    await page.waitForSelector('.monaco-editor', { state: 'attached', timeout: 15000 });
    await page.waitForFunction(() => getComputedStyle(document.body).visibility === 'visible', {
      timeout: 10000,
    });
    const vis = await page.evaluate(() => getComputedStyle(document.body).visibility);
    expect(vis).toBe('visible');

    // Accent should be the DevTools pink (#ff7de9) — variables store rgb()
    // Wait for accent derivation to complete
    await page.waitForFunction(() => (window as any).__ACCENT_READY === true, { timeout: 15000 });
    const accent = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--accent-color').trim(),
    );
    expect(accent.replace(/\s+/g, '')).toBe('rgb(255,125,233)');

    // Also verify a primary button uses the accent color
    const btnBg = await page.evaluate(() => {
      const b = document.createElement('button');
      b.className = 'btn-primary';
      document.body.appendChild(b);
      const v = getComputedStyle(b).backgroundColor;
      b.remove();
      return v;
    });
    expect(btnBg).toBe('rgb(255, 125, 233)');
  });

  test('accent survives switching between files', async ({ page }) => {
    // On a file's first paint the `import` token can still be drawn in the
    // plain foreground color.
    await stopServer();
    await execAsync(
      `cd "${testRepoPath}" && printf "import { a } from 'b';\\nexport const c = a;\\n" > mod.ts && git add mod.ts`,
    );
    await startServer();
    const url = server!.url + '/';
    await page.request.put(url + 'api/config', {
      data: {
        color_scheme: 'firefox-devtools-dark',
        split_view: true,
        font: 'JetBrains Mono',
        auto_close_tab: false,
      },
    });
    await page.goto(url + `?r=${Date.now()}`, { waitUntil: 'load' });
    await page.waitForSelector('.monaco-editor', { state: 'attached', timeout: 15000 });
    await page.waitForFunction(() => (window as any).__ACCENT_READY === true, { timeout: 15000 });

    const loadAndCheckAccent = async (target: string) => {
      const loadsBefore = await page.evaluate(
        () => performance.getEntriesByName('loadFile:total').length,
      );
      await page.evaluate((t) => {
        const app = (window as any).__APP;
        return app.loadFile(app.files.findIndex((f: { path: string }) => f.path === t));
      }, target);
      await page.waitForFunction(
        (n) => performance.getEntriesByName('loadFile:total').length > n,
        loadsBefore,
        { timeout: 10000 },
      );
      const accent = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--accent-color').trim(),
      );
      expect(accent.replace(/\s+/g, '')).toBe('rgb(255,125,233)');
      await expect(page.locator('#submit-review')).toHaveCSS(
        'background-color',
        'rgb(255, 125, 233)',
      );
    };

    await loadAndCheckAccent('mod.ts');
    await loadAndCheckAccent('test.txt');
    await loadAndCheckAccent('mod.ts');
  });
});
