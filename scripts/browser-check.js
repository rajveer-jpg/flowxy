import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openDeskDatabase } from '../src/db.js';
import { createFixtureSource } from '../tests/fixtures/shop.js';
import { createOperations } from '../src/operations.js';
import { createFlowxyServer } from '../src/server.js';
import { manageStaff } from '../src/staff.js';

function findBrowser() {
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const candidates = roots.flatMap(root => [
    join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]);
  const path = candidates.find(existsSync);
  if (!path) throw new Error('Install Microsoft Edge or Google Chrome on this Windows host.');
  return path;
}

async function pageTarget(profile, child) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null || child.signalCode) throw new Error('Browser exited before creating a tab.');
    try {
      const port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
      if (/^\d+$/.test(port)) {
        const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) });
        const page = (await response.json()).find(target => target.type === 'page' && target.url === 'about:blank');
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {}
    await delay(150);
  }
  throw new Error('Timed out waiting for the disposable browser tab.');
}

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener('message', ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const call = pending.get(id);
    if (call) error ? call.reject(new Error(error.message)) : call.resolve(result);
  });
  socket.addEventListener('close', () => {
    for (const call of pending.values()) call.reject(new Error('Browser connection closed.'));
  });
  async function send(method, params = {}, timeoutMs = 24000) {
    const id = ++nextId;
    const call = Promise.withResolvers();
    pending.set(id, call);
    const timeout = setTimeout(() => call.reject(new Error('Browser timed out on ' + method)), timeoutMs);
    try {
      socket.send(JSON.stringify({ id, method, params }));
      return await call.promise;
    } finally {
      clearTimeout(timeout);
      pending.delete(id);
    }
  }
  return { socket, send };
}

async function staffFlow(username, password, width, height, capture, verifyLive) {
  const byId = id => document.getElementById(id);
  const requireValue = (condition, message) => { if (!condition) throw new Error(message); };
  async function until(check, name, timeout = 4000) {
    const deadline = performance.now() + timeout;
    while (!check()) {
      if (performance.now() > deadline) throw new Error('Timed out waiting for ' + name);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }
  function layout() {
    requireValue(innerWidth === width && document.documentElement.scrollWidth <= width, 'Viewport overflow');
    requireValue(!document.querySelector('select,input[type=month],input[type=date],datalist,input[list],[title]'), 'Browser-native popup control remains');
    for (const node of document.querySelectorAll('.dashboard-card, button, input, textarea, .badge, dialog, [role=option], [role=menu], .app-tooltip, meter')) {
      if (node.getClientRects().length) requireValue(getComputedStyle(node).borderRadius === '0px', 'Rounded surface: ' + (node.id || node.className));
    }
    if (width >= 1088) {
      requireValue(document.documentElement.scrollHeight <= height, 'Desktop page requires vertical scrolling');
      for (const panel of document.querySelectorAll('#desk:not([hidden]) #view-overview:not([hidden])')) {
        requireValue(panel.getBoundingClientRect().bottom <= height, 'Overview extends below the viewport');
      }
      for (const panel of document.querySelectorAll('#desk:not([hidden]) .tools')) {
        requireValue(panel.scrollHeight <= panel.clientHeight, 'Desktop panel requires vertical scrolling');
      }
    }
  }
  function key(target, name, props = {}) {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...props }));
  }
  function checkPopup(popup) {
    const rect = popup.getBoundingClientRect();
    requireValue(!popup.hidden && getComputedStyle(popup).borderRadius === '0px' && rect.width > 0 &&
      rect.top >= 0 && rect.left >= 0 && rect.right <= width && rect.bottom <= height, 'Popup rounded or clipped: ' + popup.id);
  }
  function openPicker(id) {
    const trigger = byId(id + '-trigger');
    trigger.focus();
    key(trigger, 'ArrowDown');
    const popup = byId(id + '-popup');
    checkPopup(popup);
    requireValue(popup.contains(document.activeElement), 'Picker focus did not move into the popup');
    return { popup, trigger };
  }
  function pickMonth(id, month) {
    const { popup, trigger } = openPicker(id);
    const [year, slot] = month.split('-');
    const yearInput = popup.querySelector('.picker-year input');
    yearInput.value = String(Number(year));
    key(yearInput, 'Enter');
    const first = document.activeElement;
    key(first, 'End');
    requireValue(first !== document.activeElement || popup.querySelectorAll('[data-month]:not(:disabled)').length === 1,
      'Keyboard navigation did not reach the last selectable month');
    popup.querySelector(`[data-month="${slot}"]`).click();
    requireValue(byId(id).value === month && popup.hidden && document.activeElement === trigger, 'Month selection did not commit or return focus');
  }
  async function screenshot(name) {
    if (!capture) return;
    await new Promise((resolve, reject) => {
      window.addEventListener('flowxy-captured', event => {
        if (event.detail) reject(new Error(event.detail));
        else resolve();
      }, { once: true });
      window.flowxyCapture(name);
    });
  }
  function checkLongTable(frame) {
    const body = frame.querySelector('tbody');
    const extraRows = Array.from({ length: 16 }, () => body.rows[0].cloneNode(true));
    body.append(...extraRows);
    try {
      requireValue(frame.scrollHeight > frame.clientHeight, 'Long table did not scroll inside its panel');
      frame.scrollTop = 40;
      requireValue(frame.scrollTop > 0, 'Long table scroll was inaccessible');
    } finally {
      extraRows.forEach(row => row.remove());
      frame.scrollTop = 0;
    }
  }
  await until(() => byId('sign-in-form') && !byId('sign-in-form').querySelector('[type=submit]').disabled, 'sign-in');
  layout();
  await screenshot('01-sign-in');
  const usernameField = byId('username');
  usernameField.focus();
  key(usernameField, 'F10', { shiftKey: true });
  checkPopup(byId('app-context-menu'));
  key(document.activeElement, 'Escape');
  requireValue(byId('app-context-menu').hidden && document.activeElement === usernameField, 'Context menu did not return focus');
  byId('username').value = username;
  byId('password').value = password;
  byId('sign-in-form').querySelector('[type=submit]').click();
  await until(() => byId('store-mode').textContent === 'Live Shopify', 'authenticated store');
  requireValue(byId('staff-identity').textContent === username, 'Staff identity mismatch');
  for (const [id, label] of [['tab-copilot', 'Ask assistant'], ['tab-draft', 'Refunds & replies'], ['tab-returns', 'Returns analytics']]) {
    requireValue(byId(id).textContent.trim() === label && byId(id).getAttribute('aria-label') === label, 'Navigation should use sentence case');
  }
  const topbar = document.querySelector('.topbar');
  requireValue(topbar.querySelector('.staff-mark use')?.getAttribute('href') === '#icon-profile' &&
    !topbar.querySelector('#store-mode, #last-returns-refresh, #refresh'), 'Unexpected top bar controls');
  const workspaceStyle = getComputedStyle(document.querySelector('.workspace'));
  requireValue(workspaceStyle.display === 'grid', 'Unexpected workspace layout');
  if (width > 640) requireValue(workspaceStyle.gridTemplateColumns.split(' ').length === 2, 'Sidebar columns missing');
  if (width >= 1088) requireValue(workspaceStyle.gridTemplateColumns.startsWith('220px ') &&
    document.querySelector('.topbar').getBoundingClientRect().height === 56, 'Desktop shell sizing mismatch');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
  requireValue(document.activeElement === byId('global-order'), 'Search shortcut did not focus the field');
  byId('sidebar-toggle').click();
  requireValue(byId('sidebar-toggle').getAttribute('aria-expanded') === 'false', 'Sidebar did not collapse');
  byId('sidebar-toggle').click();
  await until(() => byId('overview-units').textContent === '13', 'monthly dashboard totals');
  await until(() => byId('overview-units-change').textContent.startsWith('+5 vs '), 'prior-month comparison');
  requireValue(byId('overview-skus').textContent === '3' && byId('overview-blank').textContent === '1', 'Dashboard metric mismatch');
  const row = byId('overview-ranking').querySelector('tbody tr');
  requireValue(getComputedStyle(document.querySelector('.metrics dt')).textTransform === 'none' &&
    getComputedStyle(byId('overview-ranking').querySelector('thead th')).textTransform === 'none', 'KPI or table labels are forced to uppercase');
  requireValue(row.cells[1].textContent === 'Linen-indigo-m' && row.cells[1].getAttribute('aria-label') === 'LINEN-INDIGO-M' &&
    row.cells[3].textContent === '53.8%' &&
    row.cells[4].textContent === '+7', 'Overview rank, share, or change mismatch');
  await until(() => byId('overview-trend').querySelectorAll('.trend-bars li').length === 7, 'seven daily markers');
  const dailyReturns = (await (await fetch('/api/store')).json()).data.dailyReturns;
  const chartDays = () => [...byId('overview-trend').querySelectorAll('.trend-bars li')].map(row => ({
    date: row.querySelector('time').dateTime, totalUnits: Number(row.querySelector('.trend-value')?.textContent.replaceAll(',', '') ?? 0),
  }));
  requireValue(JSON.stringify(chartDays()) === JSON.stringify(dailyReturns), 'Daily bar values mismatch');
  requireValue(byId('overview-trend-status').textContent === '', 'Successful chart should have no status footer');
  const trendCard = document.querySelector('.overview-trend-card');
  const actions = document.querySelector('.overview-actions');
  const railGap = actions.getBoundingClientRect().top - trendCard.getBoundingClientRect().bottom;
  requireValue(actions.previousElementSibling === trendCard && railGap >= 0 && railGap < 24, 'Quick actions should sit directly below the chart');
  const pageTitleStyle = getComputedStyle(byId('workspace-title'));
  requireValue(pageTitleStyle.fontSize === '20px' && pageTitleStyle.fontWeight === '500' &&
    getComputedStyle(document.body).fontSize === '12px', 'Typography should be smaller and lighter');
  const plotted = [...byId('overview-trend').querySelectorAll('.trend-bar')];
  requireValue(plotted.length === dailyReturns.filter(day => day.totalUnits > 0).length, 'Inactive days should have no bar');
  for (const bar of plotted) {
    const valueStyle = getComputedStyle(bar.querySelector('.trend-value'));
    requireValue(valueStyle.fontWeight === '400' && valueStyle.fontSize === '11px', 'Trend labels are not small and light');
    requireValue(bar.getBoundingClientRect().width === 6, 'Trend bar is too wide');
  }
  if (verifyLive) requireValue(plotted.length > 0 && plotted.length < 7, 'Test needs both active and blank days');
  const sharpElements = ['.overview .dashboard-card', '.hero-button', '#overview-period', '.sidebar .tabs [aria-selected=true]', '#store-mode'];
  requireValue(sharpElements.every(selector => getComputedStyle(document.querySelector(selector)).borderTopLeftRadius === '0px'), 'Rounded Overview control');
  for (const font of ['600 22px "Space Grotesk"', '400 13px "IBM Plex Sans"', '500 13px "IBM Plex Sans"',
    '600 13px "IBM Plex Sans"', '400 13px "IBM Plex Mono"']) {
    requireValue((await document.fonts.load(font)).some(face => face.status === 'loaded'), 'Local Fontsource asset failed to load');
  }
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduce) requireValue(getComputedStyle(document.querySelector('.overview .dashboard-card')).animationName === 'none', 'Reduced motion was ignored');
  const priorities = byId('priority-list');
  const priorityDialog = byId('priority-dialog');
  const missingPriority = priorities.querySelector('[data-priority="missing-sku"]');
  const increasePriority = priorities.querySelector('[data-priority="increase"]');
  requireValue(priorities.children.length === 2 && missingPriority?.textContent.includes('1 unit in') &&
    increasePriority?.textContent.includes('13 in') && increasePriority.textContent.includes('vs 8 in'), 'Notifications must reflect the saved reports');
  layout();
  if (width >= 1088) {
    const additional = [row.cloneNode(true), row.cloneNode(true)];
    row.parentElement.append(...additional);
    layout();
    additional.forEach(node => node.remove());
  }
  await screenshot('02-overview');
  missingPriority.focus();
  missingPriority.click();
  checkPopup(priorityDialog);
  requireValue(priorityDialog.open && document.activeElement === byId('priority-manual'), 'Priority dialog did not take focus');
  priorityDialog.querySelector('[aria-label="Close priority query"]').click();
  requireValue(!priorityDialog.open && document.activeElement === missingPriority, 'Priority dialog did not return focus');
  const period = byId('overview-period');
  const currentMonth = period.value;
  missingPriority.click();
  byId('priority-manual').click();
  await until(() => byId('returns-result').querySelector('.missing-sku-note'), 'manual priority review');
  requireValue(!priorityDialog.open && !byId('view-returns').hidden && byId('returns-month').value === currentMonth,
    'Manual review did not open the notification month');
  byId('tab-overview').click();
  increasePriority.click();
  byId('priority-assistant').click();
  await until(() => byId('copilot-result').querySelector('.missing-sku-note'), 'assistant priority review');
  requireValue(!priorityDialog.open && !byId('view-copilot').hidden && byId('question').value.includes(currentMonth) &&
    byId('copilot-result').textContent.includes('13 processed units.'), 'Priority assistant did not use the report month');
  byId('tab-overview').click();
  const previous = new Date(currentMonth + '-01T00:00:00Z');
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  pickMonth('overview-period', previous.toISOString().slice(0, 7));
  await until(() => byId('overview-units').textContent === '8', 'Overview month selector');
  requireValue(priorities.children.length === 2 && !priorities.querySelector('[data-priority]'), 'Issues from another month remained visible');
  requireValue(JSON.stringify(chartDays()) === JSON.stringify(dailyReturns), 'Month selector changed the daily trend');
  pickMonth('overview-period', currentMonth);
  await until(() => byId('overview-units').textContent === '13', 'restored Overview month');
  if (verifyLive) {
    const before = byId('last-returns-refresh').textContent;
    await until(() => byId('last-returns-refresh').textContent !== before, 'automatic chart refresh', 70_000);
    const refreshedDays = (await (await fetch('/api/store')).json()).data.dailyReturns;
    requireValue(JSON.stringify(chartDays()) === JSON.stringify(refreshedDays), 'Chart did not keep daily data after refreshing');
    requireValue(byId('overview-trend-status').textContent === '', 'Chart footer reappeared after refreshing');
  }
  byId('tab-copilot').click();
  byId('question').value = 'Where is order #1042?';
  byId('copilot-form').requestSubmit();
  await until(() => byId('copilot-result').querySelector('button')?.textContent === 'Open order', 'structured assistant answer');
  requireValue(byId('copilot-result').innerText.includes('Live Shopify') && byId('copilot-result').innerText.includes('Fetched'), 'Assistant source or time missing');
  layout();
  await screenshot('03-ask-assistant');
  document.querySelector('#copilot-form [data-value="Most returned SKUs this month"]').click();
  await until(() => byId('copilot-result').querySelector('.table-scroll'), 'Assistant returns table');
  checkLongTable(byId('copilot-result').querySelector('.table-scroll'));
  byId('tab-overview').click();
  document.querySelector('.hero-button').click();
  requireValue(!byId('view-order').hidden, 'Overview order shortcut did not switch pages');
  byId('global-order').value = '#1042';
  const orderStart = performance.now();
  byId('global-search').requestSubmit();
  await until(() => byId('order-result').querySelector('tbody button'), 'order result row');
  layout();
  await screenshot('04-orders');
  byId('order-result').querySelector('tbody button').click();
  await until(() => byId('order-drawer-body').querySelector('a'), 'tracking');
  const orderMs = Math.round(performance.now() - orderStart);
  const order = byId('order-drawer-body');
  requireValue(byId('order-drawer-title').textContent === 'Order #1042', 'Wrong order');
  requireValue(order.innerText.includes('In transit') && order.innerText.includes('Demo Parcel'), 'Shipment mismatch');
  requireValue(order.querySelector('a').href === 'https://tracking.example.invalid/DEMO1042-1', 'Tracking link mismatch');
  const facts = Object.fromEntries([...order.querySelectorAll('dt')].map(dt => [dt.textContent, dt.nextElementSibling.textContent]));
  requireValue(facts['Financial status'] === 'Paid' && facts['Fulfillment status'] === 'Fulfilled', 'Order status mismatch');
  const closeDrawer = order.closest('dialog').querySelector('.drawer-header button');
  closeDrawer.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  checkPopup(byId('app-tooltip'));
  key(closeDrawer, 'Escape');
  layout();
  [...order.querySelectorAll('button')].find(button => button.textContent === 'Draft reply').click();
  requireValue(byId('draft-order').value === '#1042' && !byId('order-drawer').open, 'Draft handoff missing');
  byId('draft-order').value = '#1043';
  const tone = openPicker('draft-style');
  key(document.activeElement, 'ArrowDown');
  requireValue(document.activeElement.textContent === 'Friendly', 'Tone keyboard selection did not move');
  document.activeElement.click();
  requireValue(byId('draft-style').value === 'friendly' && tone.popup.hidden && document.activeElement === tone.trigger,
    'Tone selection did not commit or return focus');
  const draftStart = performance.now();
  byId('draft-form').querySelector('[type=submit]').click();
  await until(() => byId('draft-result-editor'), 'refund draft');
  const draftMs = Math.round(performance.now() - draftStart);
  const editor = byId('draft-result-editor');
  requireValue(editor.value.includes('a partial refund was recorded for order #1043'), 'Partial refund wording mismatch');
  requireValue(!editor.readOnly && !editor.disabled, 'Draft editor disabled');
  editor.value += ' Reviewed.';
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => byId('draft-summary').textContent.includes('Partially refunded'), 'draft order summary');
  [...byId('draft-result').querySelectorAll('button')].find(button => button.textContent === 'Regenerate').click();
  requireValue(byId('draft-confirm').open, 'Discard confirmation missing');
  byId('draft-confirm').querySelector('[value=cancel]').click();
  await until(() => !byId('draft-confirm').open, 'draft edit confirmation closed');
  requireValue(editor.value.endsWith('Reviewed.'), 'Draft edits were lost');
  layout();
  await screenshot('05-refunds-and-replies');
  let copied;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { async writeText(text) { copied = text; } } });
  const copyButton = [...byId('draft-result').querySelectorAll('button')].find(button => button.textContent === 'Copy draft');
  try {
    copyButton.click();
    await until(() => copied === editor.value && byId('toast').textContent === 'Draft copied.', 'copy draft feedback');
  } finally {
    delete navigator.clipboard;
  }
  layout();
  const returnsStart = performance.now();
  byId('tab-returns').click();
  await until(() => byId('returns-result').querySelector('tbody'), 'return ranking');
  const returnsMs = Math.round(performance.now() - returnsStart);
  const report = byId('returns-result');
  await until(() => report.querySelector('.comparison-note').textContent.includes('+5 processed units'), 'returns comparison');
  const rows = [...report.querySelectorAll('tbody tr')].map(row => [...row.cells].slice(0, 2).map(cell => cell.textContent));
  requireValue(JSON.stringify(rows) === JSON.stringify([['Linen-indigo-m', '7'], ['Cup-ash', '3'], ['Tray-oak', '2']]), 'SKU ranking mismatch');
  requireValue(report.querySelectorAll('meter').length === 3 && report.querySelector('.card-heading button').textContent === 'Export CSV', 'Returns chart or export missing');
  let csv;
  let filename;
  const objectUrl = URL.createObjectURL;
  const clickLink = HTMLAnchorElement.prototype.click;
  try {
    URL.createObjectURL = function (blob) {
      csv = blob.text();
      return objectUrl.call(this, blob);
    };
    HTMLAnchorElement.prototype.click = function () {
      if (this.download && this.href.startsWith('blob:')) filename = this.download;
      else clickLink.call(this);
    };
    report.querySelector('.card-heading button').click();
    requireValue(filename?.startsWith('flowxy-returns-') &&
      (await csv)?.includes('"LINEN-INDIGO-M","7","0","7"'), 'CSV data or download filename is incorrect');
  } finally {
    URL.createObjectURL = objectUrl;
    HTMLAnchorElement.prototype.click = clickLink;
  }
  requireValue(report.innerText.includes('13 processed units.') && report.innerText.includes('1 processed unit had no SKU.'), 'Totals mismatch');
  layout();
  await screenshot('06-returns-analytics');
  checkLongTable(report.querySelector('.table-scroll'));
  const returnsPicker = openPicker('returns-month');
  key(document.activeElement, 'Escape');
  requireValue(returnsPicker.popup.hidden && document.activeElement === returnsPicker.trigger, 'Returns month picker Escape did not return focus');
  byId('tab-settings').click();
  requireValue(byId('settings-source').textContent === 'Live Shopify' && byId('store-timezone').textContent === 'Asia/Tokyo', 'Settings data mismatch');
  requireValue(byId('store-scope-row').hidden, 'Fixture should not show installed scopes');
  byId('check-connection').click();
  await until(() => byId('store-activity').textContent === 'Connection checked.', 'settings connection check');
  layout();
  await screenshot('07-settings');
  if (width === 1366 && !verifyLive) {
    const originalFetch = window.fetch;
    try {
      window.fetch = (url, options) => url === '/api/refresh' ? Promise.resolve(Response.json({
        type: 'error', code: 'refresh_failed', error: 'Could not refresh returns.',
      }, { status: 502 })) : originalFetch(url, options);
      byId('refresh').click();
      await until(() => priorities.firstElementChild.querySelector('[data-priority="refresh"]') && !byId('refresh').disabled, 'failed refresh priority');
    } finally {
      window.fetch = originalFetch;
    }
    byId('tab-overview').click();
    layout();
    priorities.querySelector('[data-priority="refresh"]').click();
    byId('priority-manual').click();
    requireValue(!byId('view-settings').hidden && document.activeElement === byId('refresh'), 'Failed refresh did not open the recovery control');
  }
  byId('refresh').click();
  await until(() => byId('store-activity').textContent === 'Returns refreshed.', 'manual returns refresh');
  requireValue(!priorities.querySelector('[data-priority="refresh"]'), 'Successful refresh did not clear the notification');
  byId('saved-reports').lastElementChild.querySelector('button').click();
  await until(() => report.innerText.includes('8 processed units.'), 'previous saved report');
  layout();
  byId('sign-out').click();
  await until(() => !byId('sign-in-screen').hidden && byId('desk').hidden, 'logout');
  requireValue((await fetch('/api/me')).status === 401, 'Session still authorized');
  layout();
  return { orderMs, draftMs, returnsMs };
}

async function run() {
  const executable = findBrowser();
  const liveTrend = process.argv.includes('--live-trend');
  const temp = await mkdtemp(join(tmpdir(), 'sumi-browser-'));
  const profile = join(temp, 'profile');
  let db, server, child, exited, cdp;
  try {
    db = openDeskDatabase(join(temp, 'desk.sqlite'));
    const staff = await manageStaff(db, 'create', 'browser-check');
    const demo = createFixtureSource();
    const activityTime = Date.now() - 2 * 86_400_000;
    const source = liveTrend ? { ...demo, snapshot() {
      const snapshot = demo.snapshot();
      const current = snapshot.returns[0];
      current.createdAt = new Date(Math.max(Date.parse(current.createdAt), activityTime)).toISOString();
      return snapshot;
    } } : demo;
    const operations = createOperations({ database: db, source });
    await operations.execute('refresh');
    server = createFlowxyServer({ database: db, operations });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    child = spawn(executable, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
      '--disable-extensions', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
    await once(child, 'spawn');
    exited = once(child, 'exit');
    cdp = await connect(await pageTarget(profile, child));
    console.log('Browser:', (await cdp.send('Browser.getVersion')).product);
    const screenshots = process.argv.includes('--screenshots');
    if (screenshots) {
      const output = new URL('../data/flowxy-ui-review/', import.meta.url);
      await mkdir(output, { recursive: true });
      await cdp.send('Runtime.enable');
      await cdp.send('Runtime.addBinding', { name: 'flowxyCapture' });
      cdp.socket.addEventListener('message', async ({ data }) => {
        const { method, params } = JSON.parse(data);
        if (method !== 'Runtime.bindingCalled' || params.name !== 'flowxyCapture') return;
        let error = '';
        try {
          if (!/^0[1-7]-[a-z-]+$/.test(params.payload)) throw new Error('Invalid screenshot name');
          await delay(210);
          const { data: png } = await cdp.send('Page.captureScreenshot', { format: 'png' });
          await writeFile(new URL(params.payload + '.png', output), Buffer.from(png, 'base64'));
          console.log('CAPTURE 1366x768', params.payload + '.png');
        } catch (failure) {
          error = failure.message;
        }
        await cdp.send('Runtime.evaluate', {
          expression: `window.dispatchEvent(new CustomEvent('flowxy-captured', { detail: ${JSON.stringify(error)} }))`,
          contextId: params.executionContextId,
        });
      });
    }
    const viewports = liveTrend ? [[1366, 768]] : [[1366, 768], [1920, 1080], [820, 1180], [360, 800]];
    for (const [width, height] of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: width === 360 ? 'reduce' : 'no-preference' }] });
      await cdp.send('Page.navigate', { url: origin });
      const args = [staff.username, staff.password, width, height, screenshots && width === 1366, liveTrend];
      const expression = '(' + staffFlow.toString() + ')(' + args.map(v => JSON.stringify(v)).join(',') + ')';
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true },
        liveTrend ? 85_000 : 24000);
      assert.ok(!exceptionDetails, exceptionDetails?.exception?.description?.split('\n')[0] || 'Browser assertion failed');
      console.log('PASS', width + 'x' + height, 'login, overview, priority queries, Assistant, order drawer, draft confirmation, returns comparison and CSV, settings and logout', result.value);
      if (liveTrend) console.log('PASS automatic refresh, daily activity bars and blank idle days');
    }
  } finally {
    try {
      if (child?.pid && child.exitCode === null && !child.signalCode) {
        if (cdp) {
          await cdp.send('Browser.close').catch(() => {});
          await Promise.race([exited, delay(1500, undefined, { ref: false })]);
        }
        if (child.exitCode === null && !child.signalCode) child.kill();
        await exited;
      }
    } finally {
      cdp?.socket.close();
      if (server?.listening) await server[Symbol.asyncDispose]();
      db?.close();
      await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
    }
  }
}

try { await run(); } catch (error) {
  console.error('FAIL browser check:', error.message);
  process.exitCode = 1;
}
