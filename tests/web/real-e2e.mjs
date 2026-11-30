import { chromium } from '../../web/node_modules/playwright-core/index.mjs';
import assert from 'node:assert/strict';
import { test, beforeEach, afterEach } from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const root = new URL('../../', import.meta.url);
const shots = process.env.PAWPAID_SHOTS_DIR || '/tmp/pp-uifix-shots';
let host, browser, server, base, heldId;
const diagnostics = [];
function check(actual, expected, message) {
  try { assert.deepEqual(actual, expected, message); }
  catch (error) { diagnostics.push(error.message); }
}
beforeEach(async ({ name }) => {
  assert.match(process.env.TEST_DATABASE_URL || '', /^postgres(?:ql)?:\/\/[^/]*127\.0\.0\.1:/, 'throwaway loopback Postgres required');
  heldId = undefined;
  const hold = name.startsWith("real Postgres UI: hold");
  const env = {
    ...process.env,
    JUDGE_CLAIMANT_USERNAME: 'judge-claimant',
    JUDGE_FINANCE_USERNAME: 'judge-finance',
    ...(hold ? { UI_E2E_SEED_HOLD: '1' } : {}),
  };
  host = spawn(process.env.UI_E2E_HOST || new URL('target/debug/examples/ui_e2e', root).pathname, [], {
    env, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Rust host startup timed out')), 20000);
    host.once('exit', code => { clearTimeout(timer); reject(new Error(`Rust host exited ${code}`)); });
    let output = '';
    host.stdout.on('data', data => {
      output += String(data);
      heldId = output.match(/UI_E2E_HOLD=([0-9a-f-]+)\n/)?.[1];
      const match = output.match(/UI_E2E_ADDR=(127\.0\.0\.1:\d+)\n/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
  });
  // Serve only the production build. All API traffic goes unchanged to the real Rust host.
  server = createServer(async (req, res) => {
    try {
      const nginx = await readFile(new URL('docker/nginx.conf', root), 'utf8');
      res.setHeader('Content-Security-Policy', nginx.match(/add_header Content-Security-Policy "([^"]+)"/)[1]);
      if (req.url.startsWith('/api/')) {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const response = await fetch(`http://${address}${req.url}`, { method: req.method, headers: req.headers, body: ['GET','HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer())); return;
      }
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const file = /^\/(assets|fonts)\/[a-zA-Z0-9._,/-]+$/.test(pathname) && !pathname.includes('..') ? pathname.slice(1) : 'index.html';
      const content = await readFile(new URL(`${process.env.UI_E2E_DIST || 'web/dist'}/${file}`, root));
      res.setHeader('Content-Type', file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.woff2') ? 'font/woff2' : file.endsWith('.ttf') ? 'font/ttf' : 'text/html');
      res.end(content);
    } catch (error) { res.writeHead(500); res.end(String(error)); }
  });
  await new Promise(resolve => server.listen(Number(process.env.UI_E2E_WEB_PORT || 0), '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/opt/google/chrome/chrome', args: ['--no-sandbox'] });
  await mkdir(shots, { recursive: true });
});
afterEach(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise(resolve => server ? server.close(resolve) : resolve());
  if (host && host.exitCode === null && host.signalCode === null) {
    await new Promise(resolve => { host.once('exit', resolve); host.kill(); });
  }
});

for (const locale of ['en', 'zh-Hant']) test(`real Postgres UI: ${locale} manual invoice through Paid`, async () => {
  const context = await browser.newContext({ locale: locale === 'en' ? 'en-US' : 'zh-TW', viewport: {width:1280,height:960} });
  const page = await context.newPage(); page.setDefaultTimeout(7000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const start = diagnostics.length;
  const clinic = `Synthetic UI Clinic ${locale} ${randomUUID()}`;
  const capture = async name => { await page.evaluate(()=>document.fonts.ready); await page.evaluate(()=>window.scrollTo(0,0)); await page.screenshot({path:path.join(shots, `${locale}-${name}.png`),fullPage:true}); };
  const switchPresent = async screen => {
    await page.waitForLoadState('networkidle');
    check(await page.getByRole('button',{name:'EN',exact:true}).isVisible(),true,`${screen}: EN on first load`);
    check(await page.getByRole('button',{name:'繁中',exact:true}).isVisible(),true,`${screen}: 繁中 on first load`);
    check(await page.locator('html').getAttribute('lang'),locale,`${screen}: locale persisted`);
    if(locale === 'zh-Hant' && await page.locator('.banner-inner').count()) {
      const banner = await page.locator('.banner-inner').innerText();
      check(banner.startsWith('PayPal：'),true,`${screen}: full-width banner colon`);
      check(/[\u3400-\u9fff][.:,;!?]/.test(banner),false,`${screen}: full-width prose punctuation`);
    }
  };
  const paid = locale === 'en' ? 'Payment is confirmed paid.' : '已確認付款完成。';
  async function login(role) {
    await page.locator('#account').fill(`judge-${role}`);
    await page.locator('input[type=password]').click(); await page.locator('input[type=password]').pressSequentially(`ui-e2e-${role}`);
    await page.locator('input[type=password]').press('Tab');
    await page.locator('button[type=submit]').click();
    await page.locator('button[data-budget]').first().waitFor();
    await switchPresent(`${role} start`);
  }
  try {
    await page.goto(base); await switchPresent('sign-in'); await capture('signin');
    await login('claimant');
    check(await page.locator('main [role=alert], [data-api-error]').filter({visible:true}).count(),0,'no error banner after start settles');
    check(/Missing clinic estimate|Clinic payee unavailable|缺少診所估價|不允許使用此動物醫院/.test(await page.locator('main').innerText()),false,'no fixture configuration errors on start');
    await capture('start');
    await page.locator('button[data-budget]').first().click(); await page.waitForURL('**/02-new-claim.html*'); await switchPresent('new invoice');
    check(await page.locator('main [role=alert], [data-api-error]').filter({visible:true}).count(),0,'no error banner after new invoice loads');
    check(await page.locator('main .inset').count(),0,'no illustrative alternate errors in runtime templates');
    await page.locator('textarea').click(); await page.locator('textarea').pressSequentially(`Synthetic UI invoice ${locale} ${Date.now()}`); await page.locator('textarea').press('Tab');
    // Stable original action labels are independent of translated copy.
    await page.locator('button[data-original-label="Create claim for manual entry"]').click();
    await page.waitForURL('**/03-review.html?claim=*'); await page.locator('input[type=date]').waitFor(); await switchPresent('manual review');
    const fields = page.locator('main input:not([type=checkbox])');
    check(await fields.nth(3).inputValue(),'USD','currency must display USD for a manual draft');
    check(await fields.nth(3).getAttribute('readonly'),'','currency remains read-only');
    for (const [i,value] of [[0,clinic],[1,'2026-11-12'],[2,'7.50'],[5,'7.50']]) {
      const field = fields.nth(i); await field.click();
      if (i === 1) { await field.press('ArrowLeft'); await field.press('1'); await field.fill(value); }
      else { await field.press('ControlOrMeta+A'); await field.pressSequentially(value); }
      await field.press('Tab');
    }
    check(await fields.nth(4).inputValue(),'1','one confirmed total item');
    const entered = await fields.evaluateAll(es=>es.map(e=>e.value));
    if (await page.locator('[data-locale-switch]').count()) {
      await page.getByRole('button',{name:locale === 'en' ? '繁中' : 'EN',exact:true}).click();
      await page.getByRole('button',{name:locale === 'en' ? 'EN' : '繁中',exact:true}).click();
    }
    check(await fields.evaluateAll(es=>es.map(e=>e.value)),entered,'manual values survive both locale switches');
    await page.getByRole('checkbox').check(); await capture('filled');
    const sent = [];
    page.on('request', req => {if(req.url().endsWith('/submit')) sent.push(req.postDataJSON());});
    await page.locator('button[data-original-label="Submit claim"]').click();
    try { await page.waitForURL('**/04-claim-status.html?claim=*',{timeout:4000}); }
    catch {
      await capture('submit-failed');
      const draft = await page.evaluate(async () => {const id = new URL(location.href).searchParams.get('claim'); const r = await fetch(`/api/claims/${id}`,{headers:{Authorization:`Bearer ${sessionStorage.getItem('claimant')}`}}); return r.json();});
      console.log(JSON.stringify({locale,submittedRequests:sent,storedDraft:draft,visibleError:await page.locator('main').innerText(),inputs:await fields.evaluateAll(es=>es.map(e=>({value:e.value,type:e.type}))) }));
      throw new Error(`manual UI submit blocked; ${diagnostics.slice(start).join('; ')}`);
    }
    check(sent.length,1,'one real submit request');
    check(sent[0],{fields:{merchant:clinic,date:'2026-11-12',total_cents:750,currency:'USD',uncertain:[]},items:[{quantity:1,unit_cents:750}]},'UI maps exact API contract');
    await switchPresent('claim status'); await capture('submitted');
    const claimId = new URL(page.url()).searchParams.get('claim');
    check(await page.locator('.ticket-head .date').innerText(),'2026-11-12','status shows the saved date');
    // Clear claimant authentication and sign in through the actual finance form.
    // A distinct test client IP keeps both roles inside the unchanged 30/minute policy.
    await context.setExtraHTTPHeaders({'X-Real-IP':'127.0.0.2'});
    await context.clearCookies(); await page.evaluate(()=>sessionStorage.clear());
    await page.goto(base); await switchPresent('finance sign-in'); await login('finance');
    await page.goto(`${base}/05-finance-queue.html`); await page.locator(`a[href*="${claimId}"]`).first().waitFor(); await switchPresent('finance queue');
    await page.locator(`a[href*="${claimId}"]`).first().click(); await page.waitForURL('**/06-finance-review.html?claim=*'); await switchPresent('finance review');
    check(await page.locator('dt[data-original-label="Clinic invoice date"] + dd').innerText(),'2026-11-12','finance sees the saved date');
    await page.getByRole('checkbox').check(); await capture('finance-review');
    await page.locator('button[data-original-label="Approve claim"]').click();
    await page.locator('button[data-original-label="Send mock payout"]').waitFor(); await capture('approved');
    await page.locator('button[data-original-label="Send mock payout"]').click(); await page.waitForURL('**/07-payout-status.html?claim=*'); await switchPresent('payout status');
    await page.locator('button[data-original-label="Check payment status"]').click();
    await page.locator('.outcome h2').filter({hasText:paid}).waitFor(); await capture('paid');
    const saved = await page.evaluate(async id => { const r = await fetch(`/api/claims/${id}`,{headers:{Authorization:`Bearer ${sessionStorage.getItem('finance')}`}}); if(!r.ok) throw new Error(`saved claim HTTP ${r.status}`); return r.json(); },claimId);
    check(saved.claim.state,'Paid','real stored state Paid'); check(saved.claim.fields.merchant,clinic,'real stored clinic'); check(saved.claim.amount_cents,750,'real stored amount');
    const title = locale === 'en' ? 'Claim timeline' : '理賠時間軸';
    const confirmed = locale === 'en' ? 'Provider confirmed the payout' : '撥款服務商確認撥款成功';
    const timeline = page.getByRole('region', { name: title });
    await timeline.getByRole('heading', { name: confirmed }).waitFor();
    assert.equal(await timeline.locator('time').count(), 9, 'payout result refreshes the visible timeline');
    if (locale === 'en') {
      // A fresh browser session and client IP leave room in the existing per-IP request limit.
      const finance = await signIn('finance', '127.0.0.4');
      try {
        await finance.page.goto(`${base}/06-finance-review.html?claim=${claimId}`);
        await captureTimeline(finance.page, 'finance');
      } finally { await finance.page.context().close(); }
      const claimant = await signIn('claimant', '127.0.0.3');
      try {
        await claimant.page.goto(`${base}/04-claim-status.html?claim=${claimId}`);
        await captureTimeline(claimant.page, 'claimant');
      } finally { await claimant.page.context().close(); }
    }
    check(errors,[],'no browser errors');
    assert.deepEqual(diagnostics.slice(start),[]);
  } finally { await context.close(); }
});

async function captureTimeline(page, role) {
  const timeline = page.getByRole('region', { name: 'Claim timeline' });
  await timeline.getByRole('heading', { name: 'Provider confirmed the payout' }).waitFor();
  const headings = timeline.locator('ol h3');
  assert.deepEqual(await headings.allTextContents(), [
    'Claim created', 'Claim submitted', 'Funds reserved', 'Claim approved',
    'Payout initiated', 'Provider reported a pending payout', 'Provider confirmed the payout',
    'Payout recorded as paid', 'Reserved funds applied to payout',
  ]);
  await page.evaluate(() => document.fonts.ready);
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      const dark = colorScheme === 'dark';
      assert.equal(await page.locator('html').evaluate(html => getComputedStyle(html).backgroundColor),
        dark ? 'rgb(37, 28, 26)' : 'rgb(238, 232, 225)');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      const bounds = await timeline.evaluate(element => {
        const banner = document.querySelector('.sandbox-banner');
        const bannerHeight = banner?.getBoundingClientRect().height ?? 0;
        const top = element.getBoundingClientRect().top + window.scrollY;
        window.scrollTo(0, top - bannerHeight - 8);
        const panel = element.getBoundingClientRect();
        return { top: panel.top, bottom: panel.bottom, bannerBottom: banner?.getBoundingClientRect().bottom ?? 0 };
      });
      assert.ok(bounds.top >= bounds.bannerBottom - 1, 'the sticky banner leaves the timeline heading visible');
      assert.ok(bounds.bottom <= height + 1, 'the entire timeline fits in the screenshot');
      await page.screenshot({
        path: path.join(shots, `timeline-${role}-${colorScheme}-${width}x${height}.png`),
        animations: 'disabled',
      });
    }
  }
}

async function signIn(role, ip) {
  const context = await browser.newContext({
    locale: 'en-US',
    extraHTTPHeaders: { 'X-Real-IP': ip },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(4500);
  await page.goto(base);
  await page.locator('#account').fill(`judge-${role}`);
  await page.getByLabel('Password').fill(`ui-e2e-${role}`);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('button[data-budget]').first().waitFor();
  const token = await page.evaluate(role => sessionStorage.getItem(role), role);
  assert.ok(token);
  return { page, token };
}

async function api(token, url, body) {
  const response = await fetch(`${base}/api${url}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(response.ok, `${url} returned HTTP ${response.status}`);
  return response.json();
}

async function submitInvoice(token) {
  const { claimant_id, event_id } = await api(token, '/config');
  const { budget_lines: [budget] } = await api(token, `/events/${event_id}/budget-lines`);
  const merchant = `Synthetic clinic ${randomUUID()}`;
  const { claim: { id } } = await api(token, '/claims', {
    claimant_id, event_id, budget_line_id: budget.id, receipt_text: merchant,
  });
  await api(token, `/claims/${id}/submit`, {
    fields: { merchant, total_cents: 750, date: '2026-11-12', currency: 'USD', uncertain: [] },
    items: [{ quantity: 1, unit_cents: 750 }],
  });
  return id;
}

test('real Postgres UI: applicant checks pending payout using an actual claimant session', async () => {
  const claimant = await signIn('claimant', '127.0.0.2');
  const finance = await signIn('finance', '127.0.0.3');
  const id = await submitInvoice(claimant.token);
  const { payees: [payee] } = await api(finance.token, '/payees');
  await api(finance.token, `/claims/${id}/approve`, { payee_id: payee.id });
  const payout = await api(finance.token, `/claims/${id}/payout`, {});
  assert.equal(payout.claim.state, 'PayoutPending');

  const page = claimant.page;
  await page.goto(`${base}/04-claim-status.html?claim=${id}`);
  const checkPayment = page.locator('button[data-original-label="Check payment status"]');
  await checkPayment.waitFor();
  const response = page.waitForResponse(response => response.url().includes(`/api/claims/${id}`));
  await checkPayment.click();
  const result = await response;
  assert.deepEqual([result.request().method(), new URL(result.url()).pathname, result.status()],
    ['GET', `/api/claims/${id}`, 200]);
  assert.equal((await result.json()).payout, null);
  await page.getByRole('heading', { name: /Payment is pending/ }).waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('claimant')), claimant.token);
});

test('real Postgres UI: finance rejects an invoice and the applicant sees the reason', async () => {
  const claimant = await signIn('claimant', '127.0.0.2');
  const finance = await signIn('finance', '127.0.0.3');
  const id = await submitInvoice(claimant.token);
  const page = finance.page;
  await page.goto(`${base}/06-finance-review.html?claim=${id}`);
  const reason = page.getByLabel('Rejection reason');
  await reason.waitFor();
  await page.getByRole('button', { name: '繁中', exact: true }).click();
  await page.getByLabel('拒絕理由').fill('Missing clinic signature');
  await page.getByRole('button', { name: '拒絕申請', exact: true }).click();
  await page.getByRole('heading', { name: '申請已拒絕' }).waitFor();
  assert.equal(await page.locator('button[data-original-label="Approve claim"]').count(), 0);
  await claimant.page.goto(`${base}/04-claim-status.html?claim=${id}`);
  await claimant.page.getByRole('heading', { name: 'Claim rejected' }).waitFor();
  await claimant.page.getByText('Missing clinic signature', { exact: true }).waitFor();
});

async function saveDisposition(page, claimId, action) {
  await page.getByLabel('Disposition reason').fill('Finance verified the provider evidence');
  await page.getByLabel('Disposition action').selectOption(action);
  const [response] = await Promise.all([
    page.waitForResponse(response =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === `/api/claims/${claimId}/disposition`),
    page.getByRole('button', { name: 'Save disposition', exact: true }).click(),
  ]);
  assert.equal(response.status(), 200, 'disposition save succeeded');
  await page.getByRole('table', { name: 'Disposition amounts', exact: true }).waitFor();
}

for (const [action, reservedChange, paidChange, status] of [
  ['clear', 0, 0, 'PayoutPending'],
  ['paid', -750, 750, 'Paid'],
  ['release', -750, 0, 'PayoutFailed'],
]) test(`real Postgres UI: hold disposition ${action} shows before and after amounts`, async () => {
  assert.ok(heldId);
  const finance = await signIn('finance', '127.0.0.2');
  const { event_id } = await api(finance.token, '/config');
  const { budget_lines: [before] } = await api(finance.token, `/events/${event_id}/budget-lines`);
  const page = finance.page;
  await page.goto(`${base}/07-payout-status.html?claim=${heldId}`);
  await page.locator('[data-reconciliation]').waitFor();
  const checkPayment = page.locator('button[data-original-label="Check payment status"]');
  assert.equal(await checkPayment.isDisabled(), true);
  await saveDisposition(page, heldId, action);

  const timeline = page.getByRole('region', { name: 'Claim timeline' });
  const event = {
    clear: 'Finance cleared the payout hold',
    paid: 'Finance manually recorded the payout as paid',
    release: 'Finance manually recorded the payout as failed',
  }[action];
  await timeline.getByRole('heading', { name: event }).waitFor();
  await timeline.getByText('Finance verified the provider evidence', { exact: true }).waitFor();
  assert.equal(await timeline.getByRole('heading', { name: 'Provider confirmed the payout' }).count(), 0);
  const claimant = await signIn('claimant', '127.0.0.3');
  try {
    await claimant.page.goto(`${base}/04-claim-status.html?claim=${heldId}`);
    const claimantTimeline = claimant.page.getByRole('region', { name: /Claim timeline|理賠時間軸/ });
    await claimantTimeline.getByRole('heading', { name: 'Payout in progress — finance is reviewing', exact: true }).waitFor();
    assert.equal(await claimantTimeline.getByRole('heading', { name: 'Payout in progress — finance is reviewing', exact: true }).count(), 1);
    assert.equal(await claimantTimeline.getByRole('heading', { name: event, exact: true }).count(), 0);
    const outcome = { paid: 'Payout recorded as paid', release: 'Payout recorded as failed' }[action];
    if (outcome) await claimantTimeline.getByRole('heading', { name: outcome, exact: true }).waitFor();
    await claimant.page.getByRole('button', { name: '繁中', exact: true }).click();
    await claimantTimeline.getByRole('heading', { name: '撥款處理中，財務確認中', exact: true }).waitFor();
    assert.equal(await claimantTimeline.getByText('Finance verified the provider evidence', { exact: true }).count(), 0);
  } finally { await claimant.page.context().close(); }

  const amounts = page.getByRole('table', { name: 'Disposition amounts', exact: true });
  const usd = cents => `USD ${(cents / 100).toFixed(2)}`;
  const available = before.approved_cents - before.reserved_cents - before.paid_cents;
  assert.deepEqual(await amounts.locator('tr').nth(1).locator('td').allTextContents(),
    [usd(before.reserved_cents), usd(before.reserved_cents + reservedChange)]);
  assert.deepEqual(await amounts.locator('tr').nth(2).locator('td').allTextContents(),
    [usd(before.paid_cents), usd(before.paid_cents + paidChange)]);
  assert.deepEqual(await amounts.locator('tr').nth(3).locator('td').allTextContents(),
    [usd(available), usd(available - reservedChange - paidChange)]);
  const saved = await api(finance.token, `/claims/${heldId}`);
  assert.equal(saved.claim.state, status);
  assert.equal(saved.payout.reconciliation.length, 1);
  assert.equal(await page.locator('[data-reconciliation]').count(), 0);
  await checkPayment.and(page.locator(':enabled')).waitFor();
});

test('real Postgres UI: hold warning and disabled payout check clear after a recorded disposition', async () => {
  assert.ok(heldId);
  const finance = await signIn('finance', '127.0.0.2');
  const page = finance.page;
  await page.goto(`${base}/07-payout-status.html?claim=${heldId}`);
  await page.locator('[data-reconciliation]').waitFor();
  const checkPayment = page.locator('button[data-original-label="Check payment status"]');
  assert.equal(await checkPayment.isDisabled(), true);
  await saveDisposition(page, heldId, 'clear');
  const [response] = await Promise.all([
    page.waitForResponse(response =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === `/api/claims/${heldId}`),
    page.reload(),
  ]);
  assert.equal(response.status(), 200, 'claim reloaded after saving the disposition');
  const reloaded = await response.json();
  assert.equal(reloaded.payout.reconciliation.length, 1);
  assert.equal(reloaded.reconciliation_required, false);
  await checkPayment.and(page.locator(':enabled')).waitFor();
  assert.equal(await page.locator('[data-reconciliation]').count(), 0);
});
