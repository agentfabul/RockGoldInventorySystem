import { chromium, expect, test, type Browser } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const projectRoot = path.resolve(__dirname, '../../..');
const devtoolsHook = path.join(__dirname, 'playwright-devtools-hook.cjs');
const v140Executable = path.join(projectRoot, 'dist', '1.4.0', 'win-unpacked', 'RockGold Inventory.exe');

test('RockGold Inventory v1.4.0: setup, stock flow, screens, and login protection', async () => {
  const isolatedUserData = await mkdtemp(path.join(tmpdir(), 'rockgold-playwright-'));
  let appProcess: ChildProcess | undefined;
  let browser: Browser | undefined;
  const appOutput: string[] = [];

  try {
    const devtoolsPort = await getFreePort();
    const isolatedAppData = path.join(isolatedUserData, 'appdata');
    await mkdir(isolatedAppData, { recursive: true });
    const electronEnv: NodeJS.ProcessEnv = {
      ...process.env,
      RGI_E2E_DEVTOOLS_PORT: String(devtoolsPort),
      APPDATA: isolatedAppData,
      LOCALAPPDATA: path.join(isolatedAppData, 'Local'),
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${devtoolsHook}`].filter(Boolean).join(' '),
    };
    // Electron's npm package sets this for Node-side consumers; the GUI process
    // must not inherit it or Electron will execute the app as plain Node.js.
    delete electronEnv.ELECTRON_RUN_AS_NODE;
    if (process.platform !== 'win32') throw new Error('The v1.4.0 Playwright target is the Windows packaged app.');
    appProcess = spawn(v140Executable, [], {
      cwd: projectRoot,
      env: electronEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    appProcess.stdout?.on('data', (chunk: Buffer) => appOutput.push(String(chunk)));
    appProcess.stderr?.on('data', (chunk: Buffer) => appOutput.push(String(chunk)));
    browser = await connectToElectron(devtoolsPort, appProcess);
    const context = browser.contexts()[0];
    const page = context.pages()[0] ?? await context.waitForEvent('page');
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await expect(page.locator('#sidebar-foot')).toContainText('v1.4.0');
    await expect(page.locator('#setup-form [name=canteenName]')).toBeVisible();
    await page.locator('#setup-form [name=canteenName]').fill('Playwright Test Canteen');
    await page.locator('#setup-form button[type=submit]').click();
    await expect(page.locator('#setup-form [name=fullName]')).toBeVisible();
    await page.locator('#setup-form [name=fullName]').fill('Test Administrator');
    await page.locator('#setup-form [name=username]').fill('admin');
    await page.locator('#setup-form [name=password]').fill('Test-admin-123');
    await page.locator('#setup-form [name=confirmPassword]').fill('Test-admin-123');
    await page.locator('#setup-form button[type=submit]').click();
    await expect(page.locator('#app-shell')).toBeVisible();
    await expect(page.locator('#page .stat-card').first()).toBeVisible();

    // Create real inventory through the form so monitoring and report screens
    // have data to render, while keeping all writes in this run's temp database.
    await page.locator('[data-page="initial"]').click();
    const firstStockLine = page.locator('#is-lines tr').first();
    await firstStockLine.locator('[data-f=itemName]').fill('Playwright Rice');
    const category = firstStockLine.locator('[data-f=categoryId]');
    await category.selectOption({ label: 'Rice and Grains' });
    await firstStockLine.locator('[data-f=unit]').selectOption({ label: 'kg' });
    await firstStockLine.locator('[data-f=quantity]').fill('20');
    await firstStockLine.locator('[data-f=unitPrice]').fill('50');
    await firstStockLine.locator('[data-f=minimumStock]').fill('5');
    await page.locator('#is-form button[type=submit]').click();
    await expect(page.locator('.modal.show [data-ok]')).toBeVisible();
    await page.locator('.modal.show [data-ok]').click();
    await expect(page.locator('.modal.show')).toContainText('Saved');
    await page.getByRole('button', { name: 'Enter more' }).click();

    // Exercise each registered primary screen and fail on its visible error UI.
    const screens = [
      'dashboard', 'inventory', 'availability', 'initial', 'additional', 'newitem',
      'stockout', 'adjustments', 'monthly', 'transactions', 'reports',
      'categories', 'suppliers', 'settings',
    ];
    for (const screen of screens) {
      await page.locator(`[data-page="${screen}"]`).click();
      await expect(page.locator('#page .page-inner')).toBeVisible();
      await expect(page.locator('#page .alert-danger')).toHaveCount(0);
      await expect(page.locator('#page .loading-block')).toHaveCount(0);
    }

    for (const tab of ['users', 'backup', 'import', 'diagnostics', 'audit', 'about']) {
      await page.locator('[data-page="settings"]').click();
      await page.locator(`[data-tab="${tab}"]`).click();
      await expect(page.locator('#set-body')).toBeVisible();
      await expect(page.locator('#set-body .alert-danger')).toHaveCount(0);
    }

    // Verify the persisted result through the inventory screen and responsive
    // shell at the app's minimum supported window size.
    await page.locator('[data-page="inventory"]').click();
    await expect(page.locator('#page')).toContainText('Playwright Rice');
    await page.setViewportSize({ width: 1024, height: 700 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2)).toBe(true);

    await page.locator('.user-btn').click();
    await page.locator('#menu-lock').click();
    await expect(page.locator('#login-form')).toBeVisible();
    await page.locator('#login-form [name=username]').fill('admin');
    await page.locator('#login-form [name=password]').fill('incorrect-password');
    await page.locator('#login-form button[type=submit]').click();
    await expect(page.locator('#login-err')).toBeVisible();
    await page.locator('#login-form [name=password]').fill('Test-admin-123');
    await page.locator('#login-form button[type=submit]').click();
    await expect(page.locator('#app-shell')).toBeVisible();

    expect(pageErrors, 'renderer JavaScript errors').toEqual([]);
  } finally {
    if (browser) await browser.close();
    if (appProcess && appProcess.exitCode === null) {
      appProcess.kill();
      await Promise.race([
        new Promise<void>((resolve) => appProcess?.once('exit', () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      ]);
    }
    if (appOutput.length) console.log(`Electron output:\n${appOutput.join('')}`);
    await rm(isolatedUserData, { recursive: true, force: true });
  }
});

async function getFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a local DevTools port.');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function connectToElectron(port: number, child: ChildProcess): Promise<Browser> {
  const endpointURL = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  let lastError: unknown;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Electron exited before DevTools was ready (code ${child.exitCode}).`);
    try {
      return await chromium.connectOverCDP(endpointURL, { timeout: 2_000 });
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`Playwright could not connect to Electron DevTools: ${String(lastError)}`);
}
