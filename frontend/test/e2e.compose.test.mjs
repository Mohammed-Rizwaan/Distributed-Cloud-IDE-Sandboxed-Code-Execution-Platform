import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const BASE = process.env.COMPOSE_URL || 'http://127.0.0.1:8080';
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

test('Stage B Playwright Compose + Nginx UI Suite', { timeout: 180_000 }, async (t) => {
  if (!fs.existsSync(CHROME_PATH)) {
    t.skip('Chrome binary not found');
    return;
  }

  const health = await fetch(`${BASE}/api/health`).catch(() => null);
  assert.ok(health?.ok, `Compose Nginx must be up at ${BASE}/api/health`);

  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  let createdWsId = null;
  let page = null;

  try {
    const context = await browser.newContext();
    page = await context.newPage();
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });

    const email = `compose-${Date.now()}@example.com`;
    await page.waitForSelector('button:has-text("Need an account? Register")', { timeout: 15000 });
    await page.click('button:has-text("Need an account? Register")');
    await page.fill('input[placeholder="Full name"]', 'Compose Tester');
    await page.fill('input[placeholder="Email address"]', email);
    await page.fill('input[placeholder*="Password"]', 'Password123!');
    await page.click('button[type="submit"]');
    await page.waitForSelector('.monaco-editor .view-lines', { timeout: 20000 });

    // Create temporary workspace so user's existing workspaces/volumes are untouched
    const wsName = `compose-ui-${Date.now()}`;
    await page.click('button:has-text("New")');
    await page.fill('input[placeholder*="Workspace name"]', wsName);
    await page.click('.modal-card button:has-text("Create")');

    await page.waitForFunction(
      (name) => {
        const sel = document.querySelector('select[title="Active workspace"]');
        return sel?.selectedOptions?.[0]?.textContent?.includes(name);
      },
      wsName,
      { timeout: 15000 }
    );
    createdWsId = await page.$eval('select[title="Active workspace"]', (el) => el.value);

    // Run via Nginx -> backend -> runner -> Docker
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes('Hello from Cloud IDE!') && document.body.innerText.includes('exit=0'),
      { timeout: 25000 }
    );

    // Terminal via Nginx
    await page.click('button:has-text("Terminal (xterm.js)")');
    await page.waitForFunction(
      () => document.body.innerText.includes('PTY (/bin/bash): connected'),
      { timeout: 20000 }
    );
    await page.click('.xterm');
    await page.keyboard.type('whoami\r');
    await page.waitForFunction(() => document.body.innerText.includes('sandbox'), { timeout: 15000 });

    // LSP autocomplete via Nginx (switch to JS file since package.json is json/unsupported)
    await page.click('.tree-row:has-text("index.js")');
    await page.waitForFunction(() => document.body.innerText.includes('LSP: connected'), { timeout: 25000 });

    // Two-browser Yjs collab via Nginx
    const context2 = await browser.newContext();
    const page2 = await context2.newPage();
    await page2.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page2.waitForSelector('input[placeholder="Email address"]', { timeout: 15000 });
    await page2.fill('input[placeholder="Email address"]', email);
    await page2.fill('input[placeholder*="Password"]', 'Password123!');
    await page2.click('button[type="submit"]');
    await page2.waitForSelector('.monaco-editor .view-lines', { timeout: 20000 });
    await page2.selectOption('select[title="Active workspace"]', createdWsId);
    await page2.click('.tree-row:has-text("utils.js")');

    await page.click('.tree-row:has-text("utils.js")');
    await page.click('button:has-text("Pair")');
    await page2.click('button:has-text("Pair")');
    await page.waitForFunction(() => document.body.innerText.includes('CRDT: connected'), { timeout: 15000 });
    await page2.waitForFunction(() => document.body.innerText.includes('CRDT: connected'), { timeout: 15000 });

    await page.click('.monaco-editor .view-lines');
    await page.keyboard.press('Control+End');
    await page.keyboard.type('\n// NGINX_COLLAB_OK');
    await page2.waitForFunction(() => document.body.innerText.includes('NGINX_COLLAB_OK'), { timeout: 15000 });
    await context2.close();

    // Offline Run through Nginx-served bundle
    await page.click('.tree-row:has-text("index.js")');
    await page.click('button:has-text("Run in browser (offline)")');
    await page.waitForFunction(
      () =>
        document.body.innerText.includes('Hello from Cloud IDE!') &&
        document.body.innerText.includes('offline (sandboxed iframe)'),
      { timeout: 15000 }
    );
  } finally {
    if (createdWsId && page) {
      await page.request.delete(`${BASE}/api/workspaces/${createdWsId}`, {
        headers: { Origin: BASE },
      }).catch(() => {});
    }
    await browser.close().catch(() => {});
  }
});
