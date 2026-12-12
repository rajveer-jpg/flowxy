const byId = id => document.getElementById(id);
const desk = byId('desk');
const signInScreen = byId('sign-in-screen');
const signInForm = byId('sign-in-form');
const signIn = signInForm.querySelector('[type="submit"]');
const signOut = byId('sign-out');
const password = byId('password');
const passwordToggle = byId('toggle-password');
const refresh = byId('refresh');
const monthInput = byId('returns-month');
const overviewPeriod = byId('overview-period');
const priorityDialog = byId('priority-dialog');
const priorityIssues = new Map();
const priorityOrder = ['connection', 'refresh', 'report', 'first-report', 'missing-sku', 'increase'];
const tabs = [...document.querySelectorAll('[role="tab"]')];
const requests = new Map();
const views = {
  copilot: { route: 'ask', field: 'question', key: 'question', loading: 'Looking up your question…', empty: 'Enter a question.' },
  order: { route: 'order', field: 'order-name', key: 'order', loading: 'Looking up order…', empty: 'Enter an exact order name.' },
  draft: { route: 'draft', field: 'draft-order', key: 'order', loading: 'Preparing draft…', empty: 'Enter an exact order name.' },
  returns: { route: 'returns', field: 'returns-month', key: 'month', loading: 'Loading returns…', empty: 'Choose a report month.' },
};

let sessionEpoch = 0;
let store;
let activeView;
let returnsRequested = false;
let toastTimer;
let overviewFrame;
let liveTrendTimer;
let lastLiveAttempt = 0;
let selectedPriority;
let priorityMonth;
let renderedPriorities;
const liveTrendInterval = 60_000;
const animatedOverviews = new Set();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const pickerSyncs = new Map();
let openPicker;
const overviewMetrics = [
  ['overview-units', report => report.totalUnits],
  ['overview-skus', report => report.items.length],
  ['overview-blank', report => report.blankSkuUnits],
];

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function skuLabel(tag, sku) {
  const formatted = sku.toLowerCase().replace(/\p{L}/u, letter => letter.toUpperCase());
  const node = element(tag, formatted, 'sku');
  node.setAttribute('aria-label', sku);
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#icon-' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

function action(label, className, actionIcon, run) {
  const button = element('button', label, className);
  button.type = 'button';
  if (actionIcon) button.append(icon(actionIcon));
  button.addEventListener('click', run);
  return button;
}

function setPickerValue(input, value) {
  input.value = value;
  pickerSyncs.get(input)?.();
}

function closePicker(restoreFocus = false) {
  if (!openPicker) return;
  const { trigger, popup } = openPicker;
  openPicker = null;
  trigger.setAttribute('aria-expanded', 'false');
  popup.hidden = true;
  if (restoreFocus) trigger.focus();
}

function createPicker(root) {
  const input = root.querySelector('input');
  const label = root.querySelector('label') ?? document.querySelector(`label[for="${input.id}-trigger"]`);
  label.id = input.id + '-label';
  const isMonth = root.dataset.picker === 'month';
  const value = element('span');
  value.id = input.id + '-display';
  const trigger = element('button', null, 'picker-trigger');
  trigger.type = 'button';
  trigger.id = input.id + '-trigger';
  trigger.setAttribute('aria-labelledby', `${label.id} ${value.id}`);
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-haspopup', isMonth ? 'dialog' : 'listbox');
  trigger.append(value, icon(isMonth ? 'calendar' : 'chevron'));
  const popup = element('div', null, 'picker-popover');
  popup.id = input.id + '-popup';
  popup.hidden = true;
  popup.setAttribute('role', isMonth ? 'dialog' : 'listbox');
  popup.setAttribute('aria-labelledby', label.id);
  trigger.setAttribute('aria-controls', popup.id);
  const picker = { root, trigger, popup };

  function choose(next) {
    closePicker(true);
    setPickerValue(input, next);
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  const control = isMonth ? buildMonthPicker(input, popup, choose) : buildTonePicker(input, popup, choose);
  const sync = () => {
    trigger.disabled = input.disabled;
    value.textContent = control.label();
  };
  pickerSyncs.set(input, sync);
  input.addEventListener('change', sync);

  function toggle() {
    if (openPicker === picker) return closePicker(true);
    closePicker();
    openPicker = picker;
    popup.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    control.open();
  }

  trigger.addEventListener('click', toggle);
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (openPicker !== picker) toggle();
  });
  root.addEventListener('focusout', event => {
    if (openPicker === picker && event.relatedTarget && !root.contains(event.relatedTarget) &&
        !byId('app-context-menu').contains(event.relatedTarget)) closePicker();
  });
  root.append(trigger, popup);
  sync();
}

function buildTonePicker(input, popup, choose) {
  const tones = { neutral: 'Neutral', friendly: 'Friendly', formal: 'Formal' };
  function label() { return tones[input.value] ?? tones.neutral; }
  const options = Object.entries(tones).map(([tone, title]) => {
    const option = action(title, 'picker-option', null, () => choose(tone));
    option.setAttribute('role', 'option');
    option.dataset.value = tone;
    option.tabIndex = -1;
    popup.append(option);
    return option;
  });
  popup.addEventListener('keydown', event => {
    const index = options.indexOf(document.activeElement);
    const positions = { ArrowDown: (index + 1) % options.length, ArrowUp: (index - 1 + options.length) % options.length,
      Home: 0, End: options.length - 1 };
    if (!Object.hasOwn(positions, event.key)) return;
    event.preventDefault();
    options[positions[event.key]].focus();
  });
  return { label, open() {
    for (const option of options) option.setAttribute('aria-selected', String(option.dataset.value === input.value));
    (options.find(option => option.dataset.value === input.value) ?? options[0]).focus();
  } };
}

function buildMonthPicker(input, popup, choose) {
  const navigation = element('div', null, 'picker-year');
  const previous = action('', 'icon-button previous-year', 'arrow', () => moveYear(year - 1));
  const next = action('', 'icon-button', 'arrow', () => moveYear(year + 1));
  previous.setAttribute('aria-label', 'Previous year');
  next.setAttribute('aria-label', 'Next year');
  const yearField = element('input');
  yearField.type = 'text';
  yearField.inputMode = 'numeric';
  yearField.maxLength = 4;
  yearField.autocomplete = 'off';
  yearField.setAttribute('aria-label', 'Year');
  const months = element('div', null, 'picker-months');
  months.setAttribute('role', 'group');
  months.setAttribute('aria-label', 'Months');
  navigation.append(previous, yearField, next);
  popup.append(navigation, months);
  const names = new Intl.DateTimeFormat('en', { month: 'short', timeZone: 'UTC' });
  const maximum = () => input.dataset.max || '9999-12';
  const lastYear = () => Number(maximum().slice(0, 4));
  let year;
  const options = Array.from({ length: 12 }, (_, index) => {
    const month = String(index + 1).padStart(2, '0');
    const button = action(names.format(new Date(Date.UTC(2000, index, 1))), 'picker-option', null,
      () => choose(String(year).padStart(4, '0') + '-' + month));
    button.dataset.month = month;
    months.append(button);
    return button;
  });

  function moveYear(nextYear) {
    year = Math.min(lastYear(), Math.max(1, nextYear));
    yearField.value = String(year);
    previous.disabled = year === 1;
    next.disabled = year === lastYear();
    for (const option of options) {
      const key = String(year).padStart(4, '0') + '-' + option.dataset.month;
      option.disabled = key > maximum();
      option.setAttribute('aria-pressed', String(key === input.value));
      option.setAttribute('aria-label', monthLabel(key));
    }
  }

  function enterYear() {
    moveYear(/^\d{1,4}$/.test(yearField.value) && Number(yearField.value) ? Number(yearField.value) : year);
  }
  yearField.addEventListener('change', enterYear);
  yearField.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    enterYear();
    options[0].focus();
  });
  months.addEventListener('keydown', event => {
    const index = options.indexOf(document.activeElement);
    const steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 };
    const limit = options.findLastIndex(option => !option.disabled);
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault();
      moveYear(year + (event.key === 'PageUp' ? -1 : 1));
      options[Math.min(index, options.findLastIndex(option => !option.disabled))].focus();
    } else if (Object.hasOwn(steps, event.key) || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      const candidate = event.key === 'Home' ? 0 : event.key === 'End' ? limit : index + steps[event.key];
      options[Math.max(0, Math.min(limit, candidate))].focus();
    }
  });
  return {
    label() { return input.value ? monthLabel(input.value) : 'Choose month'; },
    open() {
      const current = input.value || overviewPeriod.value || storeMonth(Date.now(), store?.timezone ?? 'UTC');
      moveYear(Number(current.slice(0, 4)));
      const selected = options[Number(current.slice(5)) - 1];
      (selected && !selected.disabled ? selected : options[0]).focus();
    },
  };
}

for (const picker of document.querySelectorAll('[data-picker]')) createPicker(picker);
document.addEventListener('pointerdown', event => {
  if (openPicker && !openPicker.root.contains(event.target) && !byId('app-context-menu').contains(event.target)) closePicker();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !openPicker || !byId('app-context-menu').hidden) return;
  event.preventDefault();
  closePicker(true);
});

const tooltip = byId('app-tooltip');
let tooltipTarget;
function placePopup(popup, x, y, spaceAbove = y) {
  const { width, height } = popup.getBoundingClientRect();
  popup.style.left = Math.max(4, Math.min(x, innerWidth - width - 4)) + 'px';
  popup.style.top = Math.max(4, y + height + 4 > innerHeight ? spaceAbove - height : y) + 'px';
}

function showTooltip(node) {
  tooltipTarget = node;
  (node.closest('dialog[open]') ?? document.body).append(tooltip);
  tooltip.textContent = node.dataset.tooltip;
  tooltip.hidden = false;
  const rect = node.getBoundingClientRect();
  placePopup(tooltip, rect.left + 4, rect.bottom + 6, rect.top - 6);
}

function hideTooltip() {
  tooltipTarget = null;
  tooltip.hidden = true;
}

document.addEventListener('pointerover', event => {
  const target = event.target.closest('[data-tooltip]');
  if (target && target !== tooltipTarget) showTooltip(target);
});
document.addEventListener('pointerout', event => {
  if (tooltipTarget?.contains(event.target) && !tooltipTarget.contains(event.relatedTarget)) hideTooltip();
});
document.addEventListener('focusin', event => {
  const target = event.target.closest('[data-tooltip]');
  if (target && target.matches(':focus-visible')) showTooltip(target);
  else hideTooltip();
});
document.addEventListener('scroll', hideTooltip, true);
window.addEventListener('resize', hideTooltip);
document.addEventListener('keydown', event => { if (event.key === 'Escape') hideTooltip(); });

const contextMenu = byId('app-context-menu');
let contextTarget;
const canSelectText = node => node instanceof HTMLTextAreaElement ||
  (node instanceof HTMLInputElement && ['text', 'password', 'search', 'url', 'tel'].includes(node.type));

function closeContextMenu(restoreFocus = false) {
  if (contextMenu.hidden) return;
  contextMenu.hidden = true;
  if (restoreFocus && contextTarget?.isConnected) contextTarget.focus();
  contextTarget = null;
}

function contextFeedback(message) {
  if (desk.hidden) setStatus(byId('sign-in-status'), message);
  else toast(message);
}

function openContextMenu(target, x, y) {
  (target.closest('dialog[open]') ?? document.body).append(contextMenu);
  contextTarget = target;
  hideTooltip();
  const field = canSelectText(target) && !target.disabled ? target : null;
  const epoch = sessionEpoch;
  const start = field?.selectionStart;
  const end = field?.selectionEnd;
  const secret = field?.type === 'password';
  const selection = field ? (secret ? '' : field.value.slice(start, end)) : String(getSelection() ?? '');
  const link = target.closest('a[href]');
  const editable = field && !field.readOnly;
  const options = [];
  function item(title, run, disabled = false) {
    const button = action(title, 'picker-option', null, () => {
      closeContextMenu();
      run();
    });
    button.setAttribute('role', 'menuitem');
    button.disabled = disabled;
    options.push(button);
  }
  function replaceSelection(text) {
    if (sessionEpoch !== epoch || !field?.isConnected) return;
    field.focus();
    const limit = field.maxLength < 0 ? text.length : Math.max(0, field.maxLength - field.value.length + end - start);
    field.setRangeText(text.slice(0, limit), start, end, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
  async function copy(text, cut = false) {
    try {
      await navigator.clipboard.writeText(text);
      if (sessionEpoch !== epoch) return;
      if (cut) replaceSelection('');
      contextFeedback(cut ? 'Text cut.' : 'Copied.');
    } catch {
      target.focus();
      contextFeedback('Use the keyboard shortcut to copy the selection.');
    }
  }
  if (!secret) item('Copy selected text', () => copy(selection), !selection);
  if (editable && !secret) item('Cut selected text', () => copy(selection, true), !selection);
  if (editable) item('Paste', async () => {
    try { replaceSelection(await navigator.clipboard.readText()); }
    catch { field.focus(); contextFeedback('Use Ctrl+V or Command+V to paste.'); }
  });
  if (field) item('Select all', () => { field.focus(); field.select(); });
  if (link) item('Copy link address', () => copy(link.href));
  item('Close menu', () => target.focus());
  contextMenu.replaceChildren(...options);
  contextMenu.hidden = false;
  placePopup(contextMenu, x, y);
  options.find(option => !option.disabled).focus();
}

function showContextMenu(target, x, y) {
  if (!(target instanceof HTMLElement)) return;
  const bounds = target.getBoundingClientRect();
  if (!openPicker?.root.contains(target)) closePicker();
  openContextMenu(target, x || bounds.left, y || bounds.bottom);
}

document.addEventListener('contextmenu', event => {
  event.preventDefault();
  const target = event.target instanceof HTMLElement ? event.target : event.target.closest('button, a');
  showContextMenu(target, event.clientX, event.clientY);
});

document.addEventListener('pointerdown', event => {
  if (!contextMenu.hidden && !contextMenu.contains(event.target)) closeContextMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    event.preventDefault();
    showContextMenu(event.target);
    return;
  }
  if (contextMenu.hidden) return;
  if (event.key === 'Escape' || event.key === 'Tab') {
    if (event.key === 'Escape') event.preventDefault();
    closeContextMenu(true);
    return;
  }
  const buttons = [...contextMenu.querySelectorAll('button:not(:disabled)')];
  const current = buttons.indexOf(document.activeElement);
  const positions = { ArrowDown: (current + 1) % buttons.length, ArrowUp: (current - 1 + buttons.length) % buttons.length,
    Home: 0, End: buttons.length - 1 };
  if (!Object.hasOwn(positions, event.key)) return;
  event.preventDefault();
  buttons[positions[event.key]].focus();
});

document.addEventListener('invalid', event => {
  const field = event.target;
  if (!field.form) return;
  event.preventDefault();
  const form = field.form;
  let notice = form.querySelector('.validation-message');
  if (!notice) {
    notice = element('p', '', 'validation-message status');
    notice.setAttribute('role', 'alert');
    form.append(notice);
  }
  const name = field.labels?.[0]?.textContent?.trim();
  setStatus(notice, field.validity.valueMissing && name ? `${name} is required.` : 'Check this field and try again.', 'error');
  field.setAttribute('aria-invalid', 'true');
  form.querySelector('[aria-invalid="true"]')?.focus();
}, true);
document.addEventListener('input', event => {
  if (!event.target.matches('[aria-invalid="true"]')) return;
  event.target.removeAttribute('aria-invalid');
  if (!event.target.form.querySelector('[aria-invalid="true"]')) event.target.form.querySelector('.validation-message')?.remove();
});

function setStatus(node, message, state = '') {
  node.textContent = message;
  node.dataset.state = state;
}

function activity(id, message, { state = '', retry, loading = false } = {}) {
  const container = byId(id);
  container.replaceChildren();
  if (!message) return;
  const status = element('p', message, 'status');
  status.dataset.state = state;
  container.append(status);
  if (loading) {
    const skeleton = element('div', null, 'skeleton');
    skeleton.setAttribute('aria-hidden', 'true');
    container.append(skeleton);
  }
  if (retry) {
    const button = element('button', 'Retry', 'secondary');
    button.type = 'button';
    button.addEventListener('click', retry);
    container.append(button);
  }
}

function toast(message) {
  const status = byId('toast');
  clearTimeout(toastTimer);
  status.hidden = !message;
  status.textContent = message;
  if (message) toastTimer = setTimeout(() => toast(''), 4200);
}

function storeBadge(message, { mode = '', status = '' } = {}) {
  const badge = byId('store-mode');
  badge.textContent = message;
  badge.dataset.mode = mode;
  badge.dataset.status = status;
}

class ApiError extends Error {
  constructor(status, body) {
    super(typeof body?.error === 'string' ? body.error : 'The desk could not complete the request.');
    this.status = status;
    this.code = body?.code;
  }
}

async function api(route, { body, method = body === undefined ? 'GET' : 'POST', signal } = {}) {
  const response = await fetch(`/api/${route}`, {
    method,
    signal,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (response.status === 204) return null;
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new ApiError(response.status, result);
  return result;
}

async function deskRequest(channel, route, body, { success, failure, done }) {
  if (desk.hidden) return;
  requests.get(channel)?.abort();
  const controller = new AbortController();
  const epoch = sessionEpoch;
  requests.set(channel, controller);
  const current = () => epoch === sessionEpoch && requests.get(channel) === controller;
  try {
    const result = await api(route, { body, signal: controller.signal });
    if (current()) success(result);
  } catch (error) {
    if (!current()) return;
    if (error.status === 401) showSignIn('Your session ended. Sign in to continue.', 'error');
    else failure(error);
  } finally {
    if (current()) {
      requests.delete(channel);
      done?.();
    }
  }
}

function showSignIn(message = '', state = '') {
  sessionEpoch++;
  clearTimeout(liveTrendTimer);
  lastLiveAttempt = 0;
  closeContextMenu();
  hideTooltip();
  for (const controller of requests.values()) controller.abort();
  requests.clear();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  byId('order-drawer-body').replaceChildren();
  byId('draft-summary').replaceChildren();
  byId('draft-summary-empty').hidden = false;
  byId('draft-empty').hidden = false;
  activity('draft-summary-activity', '');
  desk.hidden = true;
  signInScreen.hidden = false;
  signIn.disabled = false;
  signOut.disabled = false;
  document.title = 'Sign in | Flowxy';
  store = null;
  returnsRequested = false;
  selectedPriority = undefined;
  priorityMonth = undefined;
  priorityIssues.clear();
  resetOverview();
  renderOverviewTrend(null);
  animatedOverviews.clear();
  closePicker();
  overviewPeriod.disabled = true;
  setPickerValue(overviewPeriod, '');
  setPickerValue(monthInput, '');
  setPickerValue(byId('draft-style'), 'neutral');
  byId('saved-reports').replaceChildren();
  byId('saved-reports-empty').hidden = false;
  refresh.disabled = true;
  delete refresh.dataset.loading;
  byId('refresh-label').textContent = 'Refresh returns';
  byId('global-search').reset();
  byId('last-returns-refresh').textContent = '—';
  toast('');
  byId('staff-identity').textContent = '';
  byId('shop-name').textContent = 'Loading store…';
  byId('shop-domain').textContent = '';
  byId('shop-domain').hidden = true;
  byId('store-scope-row').hidden = true;
  byId('store-scopes').replaceChildren();
  storeBadge('Checking store');
  byId('store-order-access').hidden = true;
  byId('store-order-window').textContent = '';
  for (const id of ['store-timezone', 'store-history']) byId(id).textContent = '—';
  activity('store-activity', '');
  setStatus(byId('session-status'), '');
  byId('announcer').textContent = '';
  for (const name of Object.keys(views)) {
    byId(`${name}-form`).reset();
    byId(`${name}-result`).replaceChildren();
    byId(`${name}-result`).hidden = true;
    activity(`${name}-activity`, '');
  }
  for (const notice of document.querySelectorAll('.validation-message')) notice.remove();
  for (const field of document.querySelectorAll('[aria-invalid="true"]')) field.removeAttribute('aria-invalid');
  setStatus(byId('sign-in-status'), message, state);
  if (message) byId('username').focus();
}

function showDesk(username, focus) {
  sessionEpoch++;
  signInScreen.hidden = true;
  desk.hidden = false;
  document.title = 'Staff desk | Flowxy';
  byId('staff-identity').textContent = username;
  selectView('overview');
  if (focus) byId('tab-overview').focus();
  loadStore();
}

function setPasswordVisible(visible) {
  password.type = visible ? 'text' : 'password';
  passwordToggle.textContent = visible ? 'Hide' : 'Show';
  passwordToggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
}

passwordToggle.hidden = false;
passwordToggle.addEventListener('click', () => setPasswordVisible(password.type === 'password'));

signInForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (signIn.disabled) return;
  signIn.disabled = true;
  const status = byId('sign-in-status');
  setStatus(status, 'Signing in…');
  try {
    const { username } = await api('login', { body: { username: byId('username').value.trim(), password: password.value } });
    setStatus(status, '');
    showDesk(username, true);
  } catch (error) {
    setStatus(status, error instanceof ApiError ? error.message : 'Could not sign in. Try again.', 'error');
    password.focus();
  } finally {
    password.value = '';
    setPasswordVisible(false);
    signIn.disabled = false;
  }
});

signOut.addEventListener('click', async () => {
  signOut.disabled = true;
  scheduleLiveTrend();
  const epoch = sessionEpoch;
  const status = byId('session-status');
  setStatus(status, 'Signing out…');
  try {
    await api('logout', { method: 'POST' });
    if (epoch === sessionEpoch) showSignIn('Signed out.');
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    if (error.status === 401) showSignIn('Signed out.');
    else setStatus(status, 'Could not sign out. Use Sign out to try again.', 'error');
  } finally {
    if (epoch === sessionEpoch) {
      signOut.disabled = false;
      scheduleLiveTrend();
    }
  }
});

function selectView(name, month) {
  closePicker();
  closeContextMenu();
  hideTooltip();
  if (activeView !== name) document.querySelector('.tools').scrollTop = 0;
  activeView = name;
  desk.dataset.view = name;
  byId('overview-controls').hidden = name !== 'overview';
  for (const tab of tabs) {
    const selected = tab.dataset.view === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(tab.getAttribute('aria-controls')).hidden = !selected;
    if (selected) byId('workspace-title').textContent = tab.getAttribute('aria-label');
  }
  if (name === 'returns' && (month || !returnsRequested)) {
    if (month) setPickerValue(monthInput, month);
    submitView('returns', monthInput.value || 'this month');
  }
  scheduleLiveTrend();
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectView(tab.dataset.view));
  tab.addEventListener('keydown', (event) => {
    const previous = (index + tabs.length - 1) % tabs.length;
    const nextIndex = (index + 1) % tabs.length;
    const indexes = { ArrowLeft: previous, ArrowUp: previous, ArrowRight: nextIndex, ArrowDown: nextIndex, Home: 0, End: tabs.length - 1 };
    if (!Object.hasOwn(indexes, event.key)) return;
    event.preventDefault();
    const next = tabs[indexes[event.key]];
    selectView(next.dataset.view);
    next.focus();
  });
}

function openView(name, month) {
  selectView(name, month);
  byId(`view-${name}`).focus();
}

for (const button of document.querySelectorAll('[data-open-view]')) {
  button.addEventListener('click', () => openView(button.dataset.openView,
    button.hasAttribute('data-overview-month') ? overviewPeriod.value : undefined));
}

overviewPeriod.addEventListener('change', () => {
  if (overviewPeriod.value) showOverview(overviewPeriod.value);
});

const sidebarToggle = byId('sidebar-toggle');
sidebarToggle.addEventListener('click', () => {
  const collapsed = desk.classList.toggle('is-collapsed');
  const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  sidebarToggle.setAttribute('aria-expanded', String(!collapsed));
  sidebarToggle.setAttribute('aria-label', label);
  sidebarToggle.dataset.tooltip = label;
});

byId('global-search').addEventListener('submit', event => {
  event.preventDefault();
  findOrder(byId('global-order').value.trim());
});

document.addEventListener('keydown', event => {
  if (desk.hidden || document.querySelector('dialog[open]') || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
  event.preventDefault();
  const search = byId('global-order');
  search.focus();
  search.select();
});

function findOrder(name) {
  openView('order');
  byId('order-name').value = name;
  submitView('order', name);
}

function monthLabel(month) {
  return new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${month}-01T00:00:00Z`));
}

function precedingMonth(month) {
  if (month === '0001-01') return null;
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.toISOString().slice(0, 7);
}

function changeLabel(change) {
  return new Intl.NumberFormat('en', { signDisplay: 'exceptZero' }).format(change);
}

function matchesSnapshot(result, prior) {
  return result.data.snapshotAt === prior.data.snapshotAt &&
    result.source.storeKey === prior.source.storeKey && result.source.mode === prior.source.mode &&
    result.source.orderHistory?.readAllOrders === prior.source.orderHistory?.readAllOrders;
}

function storeMonth(timestamp, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: '2-digit', timeZone: timezone })
    .formatToParts(new Date(timestamp));
  return `${parts.find(part => part.type === 'year').value}-${parts.find(part => part.type === 'month').value}`;
}

function dateLabel(timestamp, timezone = 'UTC') {
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return 'Not available';
  return new Intl.DateTimeFormat('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: timezone,
  }).format(new Date(timestamp));
}

function resetOverview(keepPriorities = false) {
  cancelAnimationFrame(overviewFrame);
  for (const key of ['overview', 'overview-comparison']) {
    requests.get(key)?.abort();
    requests.delete(key);
  }
  const month = byId('overview-month');
  month.textContent = 'Store-local reporting month';
  byId('overview-ranking').replaceChildren();
  byId('overview-share-note').hidden = true;
  for (const [id] of overviewMetrics) {
    byId(id).textContent = '—';
    byId(id).removeAttribute('aria-label');
    byId(id + '-change').textContent = '—';
  }
  byId('overview-coverage').hidden = true;
  byId('overview-coverage').textContent = '';
  activity('overview-status', '');
  if (!keepPriorities) {
    for (const id of ['report', 'missing-sku', 'increase']) priorityIssues.delete(id);
    renderPriorityQueries();
  }
}

function setPriority(id, issue) {
  if (issue) priorityIssues.set(id, issue);
  else if (!priorityIssues.delete(id)) return;
  renderPriorityQueries();
}

function renderPriorityQueries() {
  const list = byId('priority-list');
  const ids = priorityOrder.filter(id => priorityIssues.has(id)).slice(0, 2);
  const visible = JSON.stringify(ids.map(id => [id, priorityIssues.get(id)]));
  if (renderedPriorities === visible) return;
  renderedPriorities = visible;
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  const rows = ids.map(id => {
    const issue = priorityIssues.get(id);
    const row = element('li');
    const button = element('button', null, 'priority-row');
    button.type = 'button';
    button.dataset.priority = id;
    button.setAttribute('aria-haspopup', 'dialog');
    const badge = element('span', issue.recovery ? 'Action needed' : 'Review', 'badge');
    badge.dataset.status = issue.recovery ? 'error' : 'warning';
    const copy = element('span', null, 'priority-copy');
    copy.append(element('span', issue.title), element('span', issue.detail, 'muted'));
    button.append(badge, copy, icon('arrow'));
    button.addEventListener('click', () => openPriority(issue));
    row.append(button);
    return row;
  });
  if (rows.length < 2) {
    rows.push(element('li', rows.length ? 'No other priority queries' : 'No priority queries to review', 'priority-empty'));
    if (rows.length === 1) {
      const spare = element('li', null, 'priority-empty');
      spare.setAttribute('aria-hidden', 'true');
      rows.push(spare);
    }
  }
  list.replaceChildren(...rows);
  if (focused) (rows[ids.indexOf(focused.dataset.priority)]?.firstElementChild ?? byId('priority-heading')).focus();
}

function openPriority(issue) {
  selectedPriority = { ...issue, month: issue.month || overviewPeriod.value };
  byId('priority-title').textContent = issue.title;
  byId('priority-description').textContent = issue.detail;
  byId('priority-guidance').textContent = issue.recovery ?
    'Use Settings to check the connection or retry a refresh. The assistant can review the returns data available to Flowxy.' :
    'Open the selected month in Returns analytics or ask the assistant to review its processed units and SKU breakdown.';
  priorityDialog.showModal();
}

byId('priority-manual').addEventListener('click', () => {
  const issue = selectedPriority;
  priorityDialog.close();
  if (issue.recovery) {
    openView('settings');
    byId(issue.recovery).focus();
  } else {
    openView('returns', issue.month);
  }
});

byId('priority-assistant').addEventListener('click', () => {
  const month = selectedPriority.month || 'this month';
  const focus = selectedPriority.focus ? `, with a focus on ${selectedPriority.focus}` : '';
  const question = `Show the returns report for ${month}${focus}.`;
  priorityDialog.close();
  openView('copilot');
  byId('question').value = question;
  submitView('copilot', question);
});

priorityDialog.addEventListener('close', () => {
  if (priorityDialog.open) return;
  selectedPriority = undefined;
  if (!desk.hidden && activeView === 'overview' && document.activeElement === document.body) byId('priority-heading').focus();
});

function renderOverviewTotals(result) {
  const key = JSON.stringify([result.source.mode, result.source.storeKey, result.data.snapshotAt, result.data.filters.month]);
  const animate = !reducedMotion.matches && activeView === 'overview' && !animatedOverviews.has(key);
  const values = overviewMetrics.map(([id, read]) => [byId(id), read(result.data)]);
  animatedOverviews.add(key);
  if (!animate) {
    for (const [node, value] of values) node.textContent = value.toLocaleString('en');
    return;
  }
  const started = performance.now();
  for (const [node, value] of values) node.setAttribute('aria-label', value.toLocaleString('en'));
  function step(time) {
    const progress = reducedMotion.matches ? 1 : Math.min(1, Math.max(0, (time - started) / 200));
    for (const [node, value] of values) node.textContent = Math.round(value * progress).toLocaleString('en');
    if (progress < 1) overviewFrame = requestAnimationFrame(step);
  }
  overviewFrame = requestAnimationFrame(step);
}

function renderOverviewRanking(report) {
  const target = byId('overview-ranking');
  if (!report.items.length) return;
  const { frame, body } = dataTable(['Rank', 'SKU', 'Units', 'Share', 'Change', 'Volume'], 'Top returned SKUs', [0, 2, 3, 4]);
  const share = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 });
  for (const [index, { sku, units }] of report.items.slice(0, 5).entries()) {
    const row = body.insertRow();
    const label = skuLabel('th', sku);
    label.scope = 'row';
    const delta = element('td', '—', 'table-number');
    delta.dataset.skuDelta = sku;
    const volume = element('td');
    const meter = element('meter');
    meter.max = report.items[0].units;
    meter.value = units;
    meter.setAttribute('aria-hidden', 'true');
    volume.append(meter);
    row.append(element('td', index + 1, 'table-number'), label, element('td', units.toLocaleString('en'), 'table-number'),
      element('td', share.format(units / report.totalUnits), 'table-number'), delta, volume);
  }
  target.replaceChildren(frame);
  byId('overview-share-note').hidden = false;
}

function showOverview(month) {
  resetOverview(month === priorityMonth);
  priorityMonth = month;
  byId('overview-month').textContent = monthLabel(month);
  if (!store?.lastSuccessfulRefresh) {
    activity('overview-status', 'Refresh returns to build the first report.');
    return;
  }
  activity('overview-status', 'Loading monthly totals…', { loading: true });
  deskRequest('overview', 'returns', { month }, {
    success(result) {
      const { data } = result;
      renderOverviewTotals(result);
      renderOverviewRanking(data);
      activity('overview-status', data.items.length ? '' : 'No ranked SKUs for this month.');
      const note = coverageLabel(result.source);
      byId('overview-coverage').textContent = note;
      byId('overview-coverage').hidden = !note;
      setPriority('report');
      setPriority('missing-sku', data.blankSkuUnits ? {
        title: 'Returned units without a SKU',
        detail: `${data.blankSkuUnits.toLocaleString('en')} ${data.blankSkuUnits === 1 ? 'unit' : 'units'} in ${monthLabel(month)}.`,
        month, focus: 'units without a SKU',
      } : null);
      loadOverviewComparison(result);
    },
    failure() {
      activity('overview-status', 'Could not load the monthly overview.', { state: 'error', retry: () => showOverview(month) });
      setPriority('report', { title: 'Returns report unavailable', detail: `Could not load ${monthLabel(month)}.`, month });
      setPriority('missing-sku');
      setPriority('increase');
    },
  });
}

function coverageLabel(source) {
  if (source.orderHistory && !source.orderHistory.readAllOrders) {
    return `Coverage includes parent orders created within the last ${source.orderHistory.parentOrderWindowDays} days at refresh time.`;
  }
  return '';
}

function renderOverviewTrend(days) {
  const target = byId('overview-trend');
  if (!days || days.length !== 7) {
    target.replaceChildren();
    activity('overview-trend-status', 'Waiting for the next returns refresh.');
    return;
  }
  let axis = target.querySelector('.trend-axis');
  let bars = target.querySelector('.trend-bars');
  if (!bars) {
    axis = element('div', null, 'trend-axis');
    axis.setAttribute('aria-hidden', 'true');
    bars = element('ol', null, 'trend-bars');
    bars.setAttribute('aria-label', 'Processed units by day');
    target.replaceChildren(axis, bars);
  }
  const format = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const fullDate = new Intl.DateTimeFormat('en', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const step = Math.max(1, Math.ceil(Math.max(...days.map(day => day.totalUnits)) / 4));
  const maximum = 4 * step;
  axis.replaceChildren(...Array.from({ length: 5 }, (_, index) => element('span', ((4 - index) * step).toLocaleString('en'))));
  const previous = new Map([...bars.children].map((column, index) => [column.dataset.day, { column, index }]));
  const visible = new Set(days.map(({ date }) => date));
  for (const [date, { column }] of previous) {
    if (!visible.has(date)) column.remove();
  }

  for (const [index, { date, totalUnits }] of days.entries()) {
    const existing = previous.get(date);
    const column = existing?.column ?? element('li');
    const calendarDate = new Date(`${date}T00:00:00Z`);
    const dateText = fullDate.format(calendarDate);
    column.dataset.day = date;
    column.setAttribute('aria-label', `${dateText}, ${totalUnits.toLocaleString('en')} processed units`);
    if (!existing) {
      const label = element('time', format.format(calendarDate), 'trend-date');
      label.dateTime = date;
      label.dataset.tooltip = dateText;
      column.append(element('div', null, 'trend-plot'), label);
    }
    const plot = column.firstElementChild;
    if (totalUnits > 0) {
      let bar = plot.firstElementChild;
      if (!bar) {
        bar = element('span', null, 'trend-bar');
        bar.setAttribute('aria-hidden', 'true');
        bar.append(element('span', null, 'trend-value'));
        plot.append(bar);
      }
      bar.style.height = (totalUnits / maximum * 100) + '%';
      bar.firstElementChild.textContent = totalUnits.toLocaleString('en');
    } else {
      plot.replaceChildren();
    }
    bars.append(column);
    if (existing && existing.index !== index && !reducedMotion.matches) {
      column.animate([
        { transform: `translateX(${(existing.index - index) * 100}%)` },
        { transform: 'none' },
      ], { duration: 200, easing: 'ease-out' });
    }
  }
  activity('overview-trend-status', '');
}

function scheduleLiveTrend() {
  clearTimeout(liveTrendTimer);
  if (desk.hidden || signOut.disabled || document.hidden || activeView !== 'overview') {
    requests.get('overview-live')?.abort();
    requests.delete('overview-live');
    return;
  }
  if (!store || requests.has('overview-live')) return;
  const savedAt = store.dailyReturns ? Date.parse(store.lastSuccessfulRefresh) || 0 : 0;
  const next = Math.max(savedAt, lastLiveAttempt) + liveTrendInterval;
  const delay = Math.min(liveTrendInterval, Math.max(250, next - Date.now()));
  liveTrendTimer = setTimeout(refreshLiveTrend, delay);
}

function refreshLiveTrend() {
  if (desk.hidden || signOut.disabled || document.hidden || activeView !== 'overview') return;
  if (requests.has('store')) {
    liveTrendTimer = setTimeout(refreshLiveTrend, 1000);
    return;
  }
  lastLiveAttempt = Date.now();
  deskRequest('overview-live', 'refresh', { automatic: true }, {
    success(result) {
      setPriority('connection');
      setPriority('refresh');
      if (!store.lastSuccessfulRefresh || result.data.snapshotAt > store.lastSuccessfulRefresh || !store.dailyReturns) {
        updateFromRefresh(result);
      } else {
        lastLiveAttempt = Date.parse(store.lastSuccessfulRefresh);
        renderOverviewTrend(store.dailyReturns);
      }
    },
    failure() {
      activity('overview-trend-status', 'Could not refresh the chart. Showing the saved daily totals.', { state: 'error' });
      showRefreshPriority();
    },
    done: scheduleLiveTrend,
  });
}

document.addEventListener('visibilitychange', scheduleLiveTrend);

function loadOverviewComparison(result) {
  const previous = precedingMonth(result.data.filters.month);
  if (!previous) {
    setPriority('increase');
    return;
  }
  function comparison(prior) {
    for (const [id, read] of overviewMetrics) {
      const target = byId(id + '-change');
      if (!prior) {
        target.textContent = 'Comparison unavailable';
        continue;
      }
      const delta = read(result.data) - read(prior);
      const arrow = icon('arrow');
      arrow.dataset.direction = delta > 0 ? 'up' : delta < 0 ? 'down' : 'level';
      target.replaceChildren(arrow, `${changeLabel(delta)} vs ${monthLabel(previous)}`);
    }
    if (prior) {
      const priorUnits = new Map(prior.items.map(item => [item.sku, item.units]));
      const deltas = byId('overview-ranking').querySelectorAll('[data-sku-delta]');
      for (const [index, cell] of deltas.entries()) {
        cell.textContent = changeLabel(result.data.items[index].units - (priorUnits.get(cell.dataset.skuDelta) ?? 0));
      }
    }
    setPriority('increase', prior && store.historyMonths.includes(previous) && result.data.totalUnits > prior.totalUnits ? {
      title: 'Processed units increased',
      detail: `${result.data.totalUnits.toLocaleString('en')} in ${monthLabel(result.data.filters.month)} vs ${prior.totalUnits.toLocaleString('en')} in ${monthLabel(previous)}.`,
      month: result.data.filters.month,
    } : null);
  }
  deskRequest('overview-comparison', 'returns', { month: previous }, {
    success(prior) { comparison(matchesSnapshot(result, prior) ? prior.data : null); },
    failure() { comparison(null); },
  });
}

function renderSavedReports(months) {
  const list = byId('saved-reports');
  list.replaceChildren();
  for (const month of months.slice(-3).reverse()) {
    const row = element('li');
    const button = element('button', monthLabel(month));
    button.type = 'button';
    button.append(icon('arrow'));
    button.addEventListener('click', () => openView('returns', month));
    row.append(button);
    list.append(row);
  }
  byId('saved-reports-empty').hidden = Boolean(months.length);
}

function updateStore(data, timestamp) {
  store = data;
  setPriority('connection');
  setPriority('first-report', store.lastSuccessfulRefresh ? null : {
    title: 'First returns refresh needed', detail: 'This store has no saved returns report.', recovery: 'refresh',
  });
  storeBadge('Live Shopify', { mode: store.mode });
  byId('shop-domain').textContent = store.shopDomain ?? '';
  byId('shop-domain').hidden = !store.shopDomain;
  const scopes = store.accessScopes ?? [];
  byId('store-scope-row').hidden = !scopes.length;
  byId('store-scopes').replaceChildren(...scopes.map(scope => element('code', scope, 'scope-name')));
  byId('shop-name').textContent = store.shopName || 'Shop name unavailable';
  byId('store-timezone').textContent = store.timezone;
  const months = store.historyMonths.map(monthLabel);
  byId('store-history').textContent = months.length > 2 ? `${months.length} months from ${months[0]} to ${months.at(-1)}` :
    months.join(', ') || 'No saved returns months';
  byId('store-order-access').hidden = !store.orderHistory;
  if (store.orderHistory) {
    byId('store-order-window').textContent = store.orderHistory.readAllOrders ? 'All order dates' :
      `Orders created in the last ${store.orderHistory.parentOrderWindowDays} days`;
  }
  const refreshTime = store.lastSuccessfulRefresh ? dateLabel(store.lastSuccessfulRefresh, store.timezone) : 'No successful refresh yet';
  byId('last-returns-refresh').textContent = refreshTime;
  const currentMonth = storeMonth(timestamp, store.timezone);
  if (!monthInput.value) setPickerValue(monthInput, currentMonth);
  renderSavedReports(store.historyMonths);
  renderOverviewTrend(store.dailyReturns);
  overviewPeriod.dataset.max = currentMonth;
  overviewPeriod.disabled = false;
  setPickerValue(overviewPeriod, overviewPeriod.value || currentMonth);
  showOverview(overviewPeriod.value);
  scheduleLiveTrend();
}

function loadStore() {
  activity('store-activity', 'Loading store context…', { loading: true });
  refresh.disabled = true;
  byId('check-connection').disabled = true;
  deskRequest('store', 'store', undefined, {
    success(result) {
      updateStore(result.data, result.timestamp);
      activity('store-activity', activeView === 'settings' ? 'Connection checked.' : '');
    },
    failure(error) {
      if (!store) byId('shop-name').textContent = 'Store unavailable';
      storeBadge('Store unavailable', { status: 'error' });
      activity('store-activity', error instanceof ApiError ? error.message : 'Could not load store context.', { state: 'error', retry: loadStore });
      setPriority('connection', { title: 'Store connection unavailable', detail: 'Flowxy could not verify the store connection.', recovery: 'check-connection' });
    },
    done() {
      refresh.disabled = !store;
      byId('check-connection').disabled = false;
    },
  });
}

function updateFromRefresh(result) {
  const { data, source, timestamp } = result;
  updateStore({ ...source, historyMonths: data.months, lastSuccessfulRefresh: data.snapshotAt,
    dailyReturns: data.dailyReturns }, timestamp);
}

function showRefreshPriority() {
  setPriority('refresh', {
    title: 'Returns refresh failed',
    detail: store?.lastSuccessfulRefresh ? 'The last saved report is still available.' : 'A returns snapshot could not be saved.',
    recovery: 'refresh',
  });
}

function refreshStore() {
  refresh.disabled = true;
  refresh.dataset.loading = 'true';
  byId('check-connection').disabled = true;
  byId('refresh-label').textContent = 'Refreshing…';
  activity('store-activity', 'Refreshing returns…', { loading: true });
  deskRequest('store', 'refresh', {}, {
    success(result) {
      updateFromRefresh(result);
      activity('store-activity', 'Returns refreshed.');
      setPriority('refresh');
      toast('Returns snapshot refreshed.');
      if (activeView === 'returns') submitView('returns', monthInput.value);
    },
    failure(error) {
      const message = error instanceof ApiError ? error.message : 'Could not refresh returns. The last saved report is still available.';
      activity('store-activity', message, { state: 'error', retry: refreshStore });
      showRefreshPriority();
      toast('Returns refresh failed. See Settings for details.');
    },
    done() {
      refresh.disabled = false;
      delete refresh.dataset.loading;
      byId('check-connection').disabled = false;
      byId('refresh-label').textContent = 'Refresh returns';
    },
  });
}

refresh.addEventListener('click', refreshStore);
byId('check-connection').addEventListener('click', loadStore);

function submitView(name, value) {
  const view = views[name];
  const statusId = `${name}-activity`;
  requests.get(name)?.abort();
  requests.delete(name);
  if (!value) {
    activity(statusId, view.empty, { state: 'error' });
    (byId(`${view.field}-trigger`) ?? byId(view.field)).focus();
    return;
  }
  if (name === 'returns') {
    returnsRequested = true;
    requests.get('returns-comparison')?.abort();
    requests.delete('returns-comparison');
  }
  const target = byId(`${name}-result`);
  if (name !== 'draft') {
    target.replaceChildren();
    target.hidden = true;
  }
  byId('announcer').textContent = '';
  activity(statusId, view.loading, { loading: true });
  const body = { [view.key]: value };
  if (name === 'draft') {
    body.style = byId('draft-style').value;
    loadDraftSummary(value);
  }
  deskRequest(name, view.route, body, {
    success(result) {
      renderResult(target, result, name === 'copilot' ? value : undefined);
      if (name === 'draft') byId('draft-empty').hidden = true;
      if (name === 'returns' && !monthInput.value) setPickerValue(monthInput, result.data.filters.month);
      if (result.type === 'returns' && store && (!store.lastSuccessfulRefresh || result.data.snapshotAt > store.lastSuccessfulRefresh) && !requests.has('store')) {
        loadStore();
      }
      activity(statusId, '');
      byId('announcer').textContent = 'Result ready.';
    },
    failure(error) {
      const message = error instanceof ApiError ? error.message : 'Could not connect to the desk. Try again.';
      if (error.code === 'order_not_found') activity(statusId, message);
      else activity(statusId, message, { state: 'error', retry: () => submitView(name, value) });
    },
  });
}

for (const [name, view] of Object.entries(views)) {
  byId(`${name}-form`).addEventListener('submit', (event) => {
    event.preventDefault();
    const value = byId(view.field).value.trim();
    if (name === 'draft') confirmDraftReplacement(() => submitView(name, value));
    else submitView(name, value);
  });
}

function confirmDraftReplacement(generate) {
  const editor = byId('draft-result-editor');
  if (!editor || editor.value === editor.defaultValue) return generate();
  const dialog = byId('draft-confirm');
  if (dialog.open) return;
  const epoch = sessionEpoch;
  dialog.returnValue = 'cancel';
  dialog.addEventListener('close', () => {
    if (sessionEpoch === epoch && dialog.returnValue === 'replace') generate();
  }, { once: true });
  dialog.showModal();
}

function renderDraftSummary(result) {
  const { data: order, source } = result;
  const summary = byId('draft-summary');
  const facts = element('dl', null, 'facts');
  facts.append(fact('Financial status', stateLabel(order.financialStatus)), fact('Fulfillment status', stateLabel(order.fulfillmentStatus)),
    fact('Order updated', dateLabel(order.updatedAt, source.timezone)), fact('Shipments', order.shipments?.length ?? 'Not available'));
  summary.replaceChildren(element('p', order.orderName, 'summary-title order-number'), facts, element('p', resultMetadata(result).join(' · '), 'result-meta'));
  byId('draft-summary-empty').hidden = true;
  activity('draft-summary-activity', '');
}

function loadDraftSummary(name) {
  byId('draft-summary').replaceChildren();
  byId('draft-summary-empty').hidden = true;
  activity('draft-summary-activity', 'Loading order summary…', { loading: true });
  deskRequest('draft-summary', 'order', { order: name }, {
    success: renderDraftSummary,
    failure(error) {
      if (error.code === 'order_not_found') activity('draft-summary-activity', 'Order not found.');
      else activity('draft-summary-activity', 'Could not load the order summary.', { state: 'error', retry: () => loadDraftSummary(name) });
    },
  });
}

for (const button of document.querySelectorAll('[data-fill]')) {
  button.addEventListener('click', () => {
    const input = byId(button.dataset.fill);
    input.value = button.dataset.value;
    input.form.requestSubmit();
  });
}

function stateLabel(value) {
  if (!value) return 'Not available';
  const words = value.toLowerCase().replaceAll('_', ' ');
  return words[0].toUpperCase() + words.slice(1);
}

function statusBadge(value) {
  const badge = element('span', stateLabel(value), 'badge');
  if (['paid', 'fulfilled', 'delivered', 'refunded', 'fully_refunded'].includes(value)) badge.dataset.status = 'good';
  if (['pending', 'unfulfilled', 'on_hold', 'partially_paid', 'partially_refunded', 'needs_review'].includes(value)) badge.dataset.status = 'warning';
  if (['failure', 'failed', 'cancelled', 'expired', 'voided'].includes(value)) badge.dataset.status = 'error';
  return badge;
}

function dataTable(columns, label, numericColumns = []) {
  const frame = element('div', null, 'table-scroll');
  frame.tabIndex = 0;
  frame.setAttribute('role', 'region');
  frame.setAttribute('aria-label', label);
  const table = element('table');
  table.setAttribute('aria-label', label);
  const heading = table.createTHead().insertRow();
  for (const [index, title] of columns.entries()) {
    const cell = element('th', title, numericColumns.includes(index) ? 'table-number' : undefined);
    cell.scope = 'col';
    heading.append(cell);
  }
  const body = table.createTBody();
  frame.append(table);
  return { frame, body };
}

function openOrderDrawer(result) {
  const { data: order, source } = result;
  byId('order-drawer-title').replaceChildren('Order ', element('span', order.orderName, 'order-number'));
  const body = byId('order-drawer-body');
  body.replaceChildren();
  renderOrder(body, order, source.timezone, false);
  body.append(element('p', resultMetadata(result).join(' · '), 'result-meta'));
  const actions = element('div', null, 'draft-actions');
  actions.append(action('Draft reply', 'primary', 'arrow', () => {
    byId('order-drawer').close();
    requests.get('draft-summary')?.abort();
    requests.delete('draft-summary');
    byId('draft-order').value = order.orderName;
    renderDraftSummary(result);
    openView('draft');
    byId('draft-order').focus();
  }));
  body.append(actions);
  byId('order-drawer').showModal();
}

function renderOrderRow(container, result) {
  const { data: order, source } = result;
  const { frame, body } = dataTable(['Order', 'Last updated', 'Payment', 'Fulfillment', 'Tracking'], 'Order lookup result');
  const row = body.insertRow();
  row.className = 'order-row';
  const orderCell = element('th');
  orderCell.scope = 'row';
  const open = action(order.orderName, 'text-button small-button order-number', 'arrow', () => openOrderDrawer(result));
  orderCell.append(open);
  row.append(orderCell, element('td', dateLabel(order.updatedAt, source.timezone)));
  row.insertCell().append(statusBadge(order.financialStatus));
  row.insertCell().append(statusBadge(order.fulfillmentStatus));
  const tracking = order.shipments?.some(shipment => shipment.trackingLinks.some(httpsTracking));
  row.insertCell().textContent = tracking ? 'Available' : 'Not available';
  row.addEventListener('click', event => { if (!event.target.closest('button')) open.click(); });
  container.append(element('h2', 'Order found'), frame);
}

function fact(label, value) {
  const row = element('div');
  row.append(element('dt', label), element('dd', value));
  return row;
}

function httpsTracking(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

function renderOrder(container, order, timezone, includeTitle = true) {
  if (includeTitle) {
    const title = element('h2', 'Order ');
    title.append(element('span', order.orderName, 'order-number'));
    container.append(title);
  }
  const facts = element('dl', null, 'facts');
  const cancellation = order.cancellation.cancelled === true ? 'Cancelled' : order.cancellation.cancelled === false ? 'Not cancelled' : 'Not available';
  facts.append(
    fact('Financial status', stateLabel(order.financialStatus)),
    fact('Fulfillment status', stateLabel(order.fulfillmentStatus)),
    fact('Cancellation', cancellation),
    fact('Order updated', dateLabel(order.updatedAt, timezone)),
  );
  if (order.cancellation.cancelled) {
    facts.append(fact('Cancelled at', dateLabel(order.cancellation.cancelledAt, timezone)), fact('Cancellation reason', order.cancellation.reason || 'Not available'));
  }
  container.append(facts, element('h3', 'Shipments'));
  if (!order.shipments?.length) {
    container.append(element('p', order.shipments ? 'No shipments are recorded.' : 'Shipment information is unavailable.', 'muted'));
    return;
  }
  const list = element('ol', null, 'shipments');
  for (const [index, shipment] of order.shipments.entries()) {
    const row = element('li');
    row.append(element('strong', `${shipment.name || `Shipment ${index + 1}`} · ${stateLabel(shipment.status)}`));
    for (const record of shipment.trackingInfo?.length ? shipment.trackingInfo : [shipment]) {
      const details = element('div', null, 'shipment-details');
      details.append(element('span', `Carrier: ${record.carrier || 'Not available'}`), element('span', `Tracking number: ${record.trackingNumber || 'Not available'}`));
      row.append(details);
    }
    const urls = shipment.trackingLinks.map(httpsTracking).filter(Boolean);
    const links = element('div', null, 'tracking-links');
    for (const [linkIndex, href] of urls.entries()) {
      const link = element('a', urls.length > 1 ? `Tracking link ${linkIndex + 1}` : 'Track shipment');
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      links.append(link);
    }
    if (!urls.length) links.append(element('span', 'No tracking link available.', 'muted'));
    row.append(links);
    list.append(row);
  }
  container.append(list);
}

async function copyDraft(editor, button, feedback) {
  if (!editor.value.trim()) {
    setStatus(feedback, 'Enter draft text to copy.', 'error');
    editor.focus();
    return;
  }
  button.disabled = true;
  try {
    await navigator.clipboard.writeText(editor.value);
    if (editor.isConnected) {
      setStatus(feedback, 'Draft copied.');
      toast('Draft copied.');
    }
  } catch {
    if (!editor.isConnected || desk.hidden) return;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    editor.focus();
    editor.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch {}
    if (copied) {
      editor.setSelectionRange(start, end);
      setStatus(feedback, 'Draft copied.');
      toast('Draft copied.');
    } else {
      setStatus(feedback, 'Draft selected. Press Ctrl+C or Command+C to copy.');
      return;
    }
  } finally {
    button.disabled = false;
  }
  button.focus();
}

function renderDraft(container, draft, viewId) {
  const editorId = `${viewId}-editor`;
  const title = element('h2', 'Draft for ');
  title.append(element('span', draft.orderName, 'order-number'));
  container.append(title, statusBadge(draft.state));
  const label = element('label', 'Customer reply', 'draft-label');
  label.htmlFor = editorId;
  const editor = element('textarea');
  editor.id = editorId;
  editor.rows = 6;
  editor.defaultValue = draft.text;
  const actions = element('div', null, 'draft-actions');
  const copy = element('button', 'Copy draft', 'primary');
  copy.type = 'button';
  const feedback = element('span', null, 'status');
  feedback.setAttribute('role', 'status');
  copy.addEventListener('click', () => copyDraft(editor, copy, feedback));
  editor.addEventListener('input', () => setStatus(feedback, ''));
  actions.append(copy, feedback);
  if (viewId === 'draft-result') actions.append(action('Regenerate', 'secondary', 'refresh', () => byId('draft-form').requestSubmit()));
  container.append(label, editor, actions);
}

function renderReturns(container, report, history) {
  container.append(element('h2', `Returns for ${monthLabel(report.filters.month)}`));
  if (!report.totalUnits) container.append(element('p', 'No processed returns in this month.', 'muted'));
  else container.append(element('p', `${report.totalUnits} processed ${report.totalUnits === 1 ? 'unit' : 'units'}.`, 'muted'));
  if (report.items.length) {
    const { frame, body } = dataTable(['SKU', 'Processed units'], 'Monthly processed returns', [1]);
    for (const item of report.items) {
      const row = body.insertRow();
      const sku = skuLabel('th', item.sku);
      sku.scope = 'row';
      row.append(sku, element('td', item.units, 'table-number'));
    }
    container.append(frame);
  }
  const blank = report.blankSkuUnits;
  container.append(element('p', blank === 1 ? '1 processed unit had no SKU.' : `${blank} processed units had no SKU.`, 'missing-sku-note'));
  if (history && !history.readAllOrders) {
    container.append(element('p', `This report covers returns from parent orders created within the last ${history.parentOrderWindowDays} days at refresh time.`, 'missing-sku-note'));
  }
}

function exportReturns(report, previous, month) {
  const priorUnits = new Map(previous?.items.map(item => [item.sku, item.units]));
  const columns = ['SKU', report.filters.month];
  if (previous) columns.push(month, 'Change');
  const rows = report.items.map(({ sku, units }) => {
    const safeSku = /^[\s\u0000-\u001f]*[=+@-]/.test(sku) || /^[\t\r\n]/.test(sku) ? "'" + sku : sku;
    const prior = priorUnits.get(sku) ?? 0;
    return previous ? [safeSku, units, prior, units - prior] : [safeSku, units];
  });
  const blanks = report.blankSkuUnits;
  if (blanks || previous?.blankSkuUnits) {
    rows.push(previous ? ['', blanks, previous.blankSkuUnits, blanks - previous.blankSkuUnits] : ['', blanks]);
  }
  const quote = value => '"' + String(value).replaceAll('"', '""') + '"';
  const csv = [columns, ...rows].map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = element('a');
  link.href = url;
  link.download = `flowxy-returns-${report.filters.month}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast('Returns export prepared.');
}

function fillSkuRanking(ranking, items, maximum) {
  ranking.replaceChildren();
  for (const item of items.slice(0, maximum)) {
    const row = element('li');
    const meter = element('meter');
    meter.max = items[0].units;
    meter.value = item.units;
    meter.setAttribute('aria-hidden', 'true');
    row.append(skuLabel('span', item.sku), element('span', item.units.toLocaleString('en')), meter);
    ranking.append(row);
  }
}

function topSkuChart(items) {
  const chart = element('section', null, 'report-chart');
  const ranking = element('ol', null, 'ranking');
  fillSkuRanking(ranking, items, 10);
  chart.append(element('h3', 'Top returned SKUs'), ranking);
  return chart;
}

function renderReturnsAnalytics(container, result) {
  const { data: report, source } = result;
  const month = precedingMonth(report.filters.month);
  const heading = element('div', null, 'card-heading');
  const title = element('div');
  title.append(element('h2', `Returns for ${monthLabel(report.filters.month)}`),
    element('p', report.totalUnits ? `${report.totalUnits} processed ${report.totalUnits === 1 ? 'unit' : 'units'}.` : 'No processed returns in this month.', 'muted'));
  let previous;
  const exportButton = action('Export CSV', 'secondary', 'download', () => exportReturns(report, previous, month));
  exportButton.disabled = Boolean(month);
  heading.append(title, exportButton);
  const comparison = element('p', '', 'comparison-note muted');
  comparison.setAttribute('aria-live', 'polite');
  const body = element('div', null, 'returns-data');
  if (report.items.length) body.append(topSkuChart(report.items));
  const grid = element('div', null, 'return-rank-table');
  if (report.items.length) body.append(grid);
  container.append(heading, comparison, body);
  const blanks = report.blankSkuUnits;
  container.append(element('p', blanks === 1 ? '1 processed unit had no SKU.' : `${blanks} processed units had no SKU.`, 'missing-sku-note'));
  const coverage = coverageLabel(source);
  if (coverage) container.append(element('p', coverage, 'missing-sku-note'));

  function fillTable() {
    if (!report.items.length) return;
    const columns = ['SKU', 'Processed units'];
    if (month) columns.push(monthLabel(month), 'Change');
    const { frame, body: rows } = dataTable(columns, 'Processed returns by SKU', [1, 2, 3]);
    const prior = new Map(previous?.items.map(item => [item.sku, item.units]));
    for (const { sku, units } of report.items) {
      const row = rows.insertRow();
      const label = skuLabel('th', sku);
      label.scope = 'row';
      row.append(label, element('td', units.toLocaleString('en'), 'table-number'));
      if (month) {
        const baseline = prior.get(sku) ?? 0;
        row.append(element('td', previous ? baseline.toLocaleString('en') : '—', 'table-number'),
          element('td', previous ? changeLabel(units - baseline) : '—', 'table-number'));
      }
    }
    grid.replaceChildren(frame);
  }

  fillTable();
  if (!month) return;
  comparison.textContent = `Loading comparison with ${monthLabel(month)}…`;
  const unavailable = () => { comparison.textContent = 'Prior-month comparison unavailable for this snapshot.'; };
  deskRequest('returns-comparison', 'returns', { month }, {
    success(prior) {
      if (!matchesSnapshot(result, prior)) return unavailable();
      previous = prior.data;
      const span = report.filters.month === storeMonth(result.timestamp, source.timezone) ? 'Month to date vs full prior month' : 'Compared with prior month';
      const delta = changeLabel(report.totalUnits - previous.totalUnits);
      comparison.textContent = `${span} · ${monthLabel(month)} · ${delta} processed units`;
      fillTable();
    },
    failure: unavailable,
    done() { exportButton.disabled = false; },
  });
}

function resultMetadata(result) {
  const date = dateLabel(result.timestamp, result.source.timezone);
  const metadata = ['Live Shopify', `Fetched ${date}`, result.ai?.label];
  if (result.type === 'draft' && result.ai?.status === 'model') metadata.push(stateLabel(result.ai.style));
  return metadata.filter(Boolean);
}

function renderResult(target, result, question) {
  const content = document.createDocumentFragment();
  if (question) {
    const prompt = element('div', null, 'answer-question');
    prompt.append(element('h3', 'You asked'), element('p', question));
    content.append(prompt);
  }
  switch (result.type) {
    case 'order':
      if (target.id === 'order-result') renderOrderRow(content, result);
      else renderOrder(content, result.data, result.source.timezone);
      break;
    case 'draft': renderDraft(content, result.data, target.id); break;
    case 'returns':
      if (target.id === 'returns-result') renderReturnsAnalytics(content, result);
      else renderReturns(content, result.data, result.source.orderHistory);
      break;
    case 'clarification': content.append(element('h2', 'More detail needed'), element('p', result.data.message)); break;
    case 'declined': content.append(element('h2', 'Action declined'), element('p', result.data.message)); break;
    default: throw new Error('Unrecognized result.');
  }
  if (question && result.data.orderName) {
    content.append(action('Open order', 'secondary', 'arrow', () => findOrder(result.data.orderName)));
  }
  content.append(element('p', resultMetadata(result).join(' · '), 'result-meta'));
  target.replaceChildren(content);
  target.hidden = false;
}

setStatus(byId('sign-in-status'), 'Checking your session…');
try {
  const { username } = await api('me');
  showDesk(username, false);
} catch (error) {
  showSignIn(error.status === 401 ? '' : 'Could not check your session. You can try signing in.', error.status === 401 ? '' : 'error');
}
