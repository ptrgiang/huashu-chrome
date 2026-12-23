// "Share login with local scripts": the profile's own list of sites, shared by
// the side panel and the options page.
//
// A new profile starts with an empty list. The user adds a site by its HTTPS
// address; only its origin is stored (sites.js). A site that matches a preset
// grant shows that grant's real scope and an on/off switch (settings.js),
// which stays off until Chrome grants cookie permission. Any other site is
// browser-only: it can be opened, renamed and removed, never shared.
//
// Every string that comes from storage (labels, hosts) is written with
// textContent. This file never touches cookies.
import { GRANTS_KEY, getGrant } from './grants.js';
import { mountGrantSettings } from './settings.js';
import {
  SITES_KEY, MAX_SITES, readSites, addSite, renameSite, removeSite, normalizeSiteUrl, normalizeLabel,
} from './sites.js';

const ERROR_CODES = new Set(['invalidName', 'invalidUrl', 'duplicate', 'limit', 'revokeError', 'error']);

const mounted = new WeakMap();
let instances = 0;

const errorKey = (error) => `panel_sites_err_${ERROR_CODES.has(error?.code) ? error.code : 'error'}`;

/** Same rules as sites.js, checked first so the user hears about mistakes at once. */
function precheck(url, label) {
  if (!normalizeSiteUrl(url)) return 'invalidUrl';
  if (!normalizeLabel(label)) return 'invalidName';
  return null;
}

/** The saved origin as a safe https link, or null. */
function safeOrigin(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.hostname && !u.username && !u.password ? u.origin : null;
  } catch {
    return null;
  }
}

function hostOf(site) {
  if (typeof site?.host === 'string' && site.host) return site.host;
  try { return new URL(site?.url).hostname; } catch { return ''; }
}

export function renderGrantRows(container, t, chromeApi = globalThis.chrome) {
  mounted.get(container)?.dispose();
  const doc = container.ownerDocument;
  const id = `hc-sites-${++instances}`;
  let rowIds = 0;
  let disposed = false;
  let generation = 0;
  let count = 0;
  const rows = new Map(); // host -> row controller
  const cleanups = [];

  const el = (tag, cls, text) => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const button = (cls, text) => {
    const b = el('button', `sites-btn${cls ? ` ${cls}` : ''}`, text);
    b.type = 'button';
    return b;
  };
  const on = (target, type, fn, bag = cleanups) => {
    target.addEventListener(type, fn);
    bag.push(() => target.removeEventListener(type, fn));
  };
  const live = (cls) => {
    const p = el('p', cls);
    p.setAttribute('role', 'status');
    p.setAttribute('aria-live', 'polite');
    return p;
  };

  container.replaceChildren();
  const root = el('div', 'sites');

  // ---------- add form ----------
  const form = el('form', 'sites-add');
  form.noValidate = true;
  form.setAttribute('aria-label', t('panel_sites_add_heading'));
  const urlField = el('div', 'sites-field');
  const urlLabel = el('label', 'sites-label', t('panel_sites_url_label'));
  const urlInput = el('input', 'sites-input');
  Object.assign(urlInput, {
    id: `${id}-url`, type: 'url', inputMode: 'url', autocomplete: 'off', spellcheck: false,
    placeholder: t('panel_sites_url_placeholder'), required: true,
  });
  urlLabel.htmlFor = urlInput.id;
  urlField.append(urlLabel, urlInput);

  const nameField = el('div', 'sites-field');
  const nameLabel = el('label', 'sites-label', t('panel_sites_name_label'));
  const nameInput = el('input', 'sites-input');
  Object.assign(nameInput, {
    id: `${id}-name`, type: 'text', autocomplete: 'off', spellcheck: false,
    placeholder: t('panel_sites_name_placeholder'), required: true,
  });
  nameLabel.htmlFor = nameInput.id;
  nameField.append(nameLabel, nameInput);

  const addButton = el('button', 'sites-btn primary', t('panel_sites_add'));
  addButton.type = 'submit';
  const formStatus = live('sites-msg');
  formStatus.id = `${id}-form-status`;
  urlInput.setAttribute('aria-describedby', formStatus.id);
  nameInput.setAttribute('aria-describedby', formStatus.id);
  form.append(urlField, nameField, addButton, formStatus);

  // ---------- list ----------
  const listStatus = live('sites-msg list');
  const empty = el('div', 'sites-empty');
  empty.append(el('p', 'sites-empty-title', t('panel_sites_empty_title')), el('p', 'sites-empty-body', t('panel_sites_empty_body')));
  empty.hidden = true;
  const loadError = el('div', 'sites-empty error');
  const retry = button('', t('panel_sites_retry'));
  loadError.append(el('p', 'sites-empty-title', t('panel_sites_load_error')), retry);
  loadError.hidden = true;
  const list = el('ul', 'sites-list');
  list.setAttribute('aria-label', t('panel_sites_list_label'));
  list.setAttribute('aria-busy', 'true');
  const loading = el('p', 'sites-loading', t('panel_sites_loading'));

  root.append(form, loading, empty, loadError, list, listStatus);
  container.append(root);

  const formMessage = (text, kind) => {
    formStatus.textContent = text || '';
    formStatus.dataset.kind = kind || '';
  };
  const setInvalid = (code) => {
    for (const [input, bad] of [[urlInput, code === 'invalidUrl' || code === 'duplicate'], [nameInput, code === 'invalidName']]) {
      if (bad) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
  };
  const updateLimit = () => {
    const full = count >= MAX_SITES;
    addButton.disabled = full || form.dataset.busy === '1';
    if (full && !formStatus.textContent) formMessage(t('panel_sites_err_limit'), 'error');
  };

  let adding = false;
  let addedHost = null;   // host named by the form's "Added" notice
  let removedHost = null; // host named by the list's "Removed" notice
  // Only the latest success stays on screen: a new change clears older ones.
  // A "duplicate" error on the form is stale once a site leaves the list.
  function clearDuplicate() {
    if (formStatus.dataset.kind === 'error' && formStatus.textContent === t('panel_sites_err_duplicate')) {
      formMessage('', '');
      setInvalid(null);
    }
  }
  function clearNotices() {
    if (formStatus.dataset.kind === 'ok') formMessage('', '');
    if (listStatus.dataset.kind === 'ok') { listStatus.textContent = ''; listStatus.dataset.kind = ''; }
    for (const row of rows.values()) row.clearNotice();
    addedHost = null;
    removedHost = null;
  }
  on(form, 'submit', async (event) => {
    event.preventDefault();
    if (adding || disposed) return;
    const url = urlInput.value;
    const label = nameInput.value;
    const problem = precheck(url, label);
    if (problem) {
      setInvalid(problem);
      formMessage(t(errorKey({ code: problem })), 'error');
      (problem === 'invalidUrl' ? urlInput : nameInput).focus();
      return;
    }
    adding = true;
    clearNotices();
    form.dataset.busy = '1';
    addButton.disabled = true;
    form.setAttribute('aria-busy', 'true');
    formMessage(t('panel_sites_adding'), '');
    const done = () => {
      adding = false;
      delete form.dataset.busy;
      form.removeAttribute('aria-busy');
      updateLimit();
    };
    try {
      const added = await addSite(chromeApi, { label, url });
      if (disposed) return;
      done();
      urlInput.value = '';
      nameInput.value = '';
      setInvalid(null);
      addedHost = added?.host || normalizeSiteUrl(url)?.host || null;
      formMessage(t('panel_sites_added', [added?.label || normalizeLabel(label) || label]), 'ok');
      urlInput.focus();
    } catch (error) {
      if (disposed) return;
      done();
      setInvalid(error?.code);
      formMessage(t(errorKey(error)), 'error');
      (error?.code === 'invalidName' ? nameInput : urlInput).focus();
    } finally {
      if (!disposed) void refresh();
    }
  });
  // Typing clears a stale error, never the user's text.
  for (const input of [urlInput, nameInput]) {
    on(input, 'input', () => {
      if (formStatus.dataset.kind === 'error' && count < MAX_SITES) formMessage('', '');
      input.removeAttribute('aria-invalid');
    });
  }
  on(retry, 'click', () => void refresh());

  // ---------- one row ----------
  function createRow(site) {
    const host = hostOf(site);
    const grant = site.grantId != null ? getGrant(site.grantId) : null;
    const rid = `${id}-row-${++rowIds}`;
    const item = el('li', `site${grant ? ' shareable' : ''}`);
    let current = site;
    let busy = false;
    let settings = null;
    const bag = [];
    const listen = (target, type, fn) => on(target, type, fn, bag);

    const head = el('div', 'site-head');
    const titles = el('div', 'site-titles');
    const name = el('span', 'site-name');
    name.id = `${rid}-name`;
    const hostLine = el('span', 'site-host', host);
    hostLine.id = `${rid}-host`;
    titles.append(name, hostLine);
    const badge = el('span', `site-badge${grant ? ' ok' : ''}`, t(grant ? 'panel_sites_supported' : 'panel_sites_browser_only'));
    head.append(titles, badge);
    item.setAttribute('aria-labelledby', name.id);
    item.append(head);

    const body = el('div', 'site-body');
    item.append(body);
    let toggle = null;
    if (grant) {
      const scope = el('div', 'site-scope');
      const flag = el('code', 'site-grant', `--grant ${grant.id}`);
      scope.append(flag, el('span', 'site-scope-hosts', t('panel_sites_scope', [grant.hosts.join(', ')])));
      const row = el('label', 'site-switch');
      const text = el('span', 'site-switch-text', t('panel_sites_share_toggle'));
      toggle = el('input', 'toggle');
      toggle.type = 'checkbox';
      toggle.disabled = true;
      row.append(text, toggle);
      const status = live('setting-status site-status');
      status.id = `${rid}-share-status`;
      toggle.setAttribute('aria-describedby', `${status.id} ${hostLine.id}`);
      body.append(scope, row, status);
      try {
        settings = mountGrantSettings({
          grantId: grant.id, siteHost: host, chromeApi, toggle, status,
          message: (key) => t(`panel_grant_${key}`),
        });
      } catch {
        status.textContent = t('panel_grant_error');
      }
    } else {
      body.append(el('p', 'site-note', t('panel_sites_browser_only_hint')));
    }

    const actions = el('div', 'site-actions');
    const origin = safeOrigin(site.url) || (host ? safeOrigin(`https://${host}`) : null);
    let openLink = null;
    if (origin) {
      openLink = el('a', 'sites-btn link', t('panel_sites_open'));
      openLink.href = origin;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.referrerPolicy = 'no-referrer';
      actions.append(openLink);
    }
    const renameBtn = button('', t('panel_sites_rename'));
    const removeBtn = button('danger', t('panel_sites_remove'));
    actions.append(renameBtn, removeBtn);
    item.append(actions);

    // Rename editor, built once and kept so a refresh never drops typed text.
    const editor = el('form', 'site-edit');
    editor.noValidate = true;
    const editLabel = el('label', 'sites-label');
    const editInput = el('input', 'sites-input');
    Object.assign(editInput, { id: `${rid}-edit`, type: 'text', autocomplete: 'off', spellcheck: false, required: true });
    editLabel.htmlFor = editInput.id;
    const save = el('button', 'sites-btn primary', t('panel_sites_save'));
    save.type = 'submit';
    const cancelEdit = button('', t('panel_sites_cancel'));
    const editButtons = el('div', 'site-edit-actions');
    editButtons.append(save, cancelEdit);
    editor.append(editLabel, editInput, editButtons);
    editor.hidden = true;

    // Removal confirmation.
    const confirm = el('div', 'site-confirm');
    confirm.setAttribute('role', 'group');
    const question = el('p', 'site-confirm-text');
    question.id = `${rid}-confirm`;
    confirm.setAttribute('aria-labelledby', question.id);
    const yes = button('danger solid', t('panel_sites_remove_yes'));
    const no = button('', t('panel_sites_cancel'));
    const confirmButtons = el('div', 'site-edit-actions');
    confirmButtons.append(yes, no);
    confirm.append(question, confirmButtons);
    confirm.hidden = true;

    const rowStatus = live('sites-msg row');
    rowStatus.id = `${rid}-status`;
    editInput.setAttribute('aria-describedby', rowStatus.id);
    item.append(editor, confirm, rowStatus);

    const rowMessage = (text, kind) => {
      rowStatus.textContent = text || '';
      rowStatus.dataset.kind = kind || '';
    };
    const setBusy = (value) => {
      busy = value;
      item.setAttribute('aria-busy', String(value));
      for (const b of [renameBtn, removeBtn, save, cancelEdit, yes, no]) b.disabled = value;
      editInput.readOnly = value;
    };
    const setMode = (next, focus) => {
      actions.hidden = next !== 'view';
      editor.hidden = next !== 'rename';
      confirm.hidden = next !== 'confirm';
      item.dataset.mode = next;
      focus?.focus();
    };
    const label = () => (typeof current.label === 'string' && current.label) || host;

    function update(site) {
      current = site;
      const text = label();
      name.textContent = text;
      renameBtn.setAttribute('aria-label', t('panel_sites_rename_aria', [text]));
      removeBtn.setAttribute('aria-label', t('panel_sites_remove_aria', [text]));
      openLink?.setAttribute('aria-label', t('panel_sites_open_aria', [text]));
      toggle?.setAttribute('aria-label', t('panel_sites_share_aria', [text]));
      editLabel.textContent = t('panel_sites_rename_label', [text]);
      question.textContent = t(grant ? 'panel_sites_remove_confirm_shared' : 'panel_sites_remove_confirm', [text]);
    }

    listen(renameBtn, 'click', () => {
      if (busy) return;
      editInput.value = label();
      editInput.removeAttribute('aria-invalid');
      rowMessage('', '');
      setMode('rename', editInput);
      editInput.select();
    });
    listen(cancelEdit, 'click', () => { if (!busy) { rowMessage('', ''); setMode('view', renameBtn); } });
    listen(editor, 'keydown', (event) => { if (event.key === 'Escape' && !busy) { event.preventDefault(); rowMessage('', ''); setMode('view', renameBtn); } });
    listen(editInput, 'input', () => { editInput.removeAttribute('aria-invalid'); if (rowStatus.dataset.kind === 'error') rowMessage('', ''); });
    listen(editor, 'submit', async (event) => {
      event.preventDefault();
      if (busy || disposed) return;
      const next = editInput.value;
      if (!normalizeLabel(next)) {
        editInput.setAttribute('aria-invalid', 'true');
        rowMessage(t('panel_sites_err_invalidName'), 'error');
        editInput.focus();
        return;
      }
      if (normalizeLabel(next) === label()) { rowMessage('', ''); setMode('view', renameBtn); return; }
      clearNotices();
      setBusy(true);
      try {
        const renamed = await renameSite(chromeApi, host, next);
        if (disposed) return;
        setBusy(false);
        update({ ...current, label: renamed?.label || normalizeLabel(next) || next });
        setMode('view', renameBtn);
        rowMessage(t('panel_sites_renamed', [label()]), 'ok');
      } catch (error) {
        if (disposed) return;
        setBusy(false);
        editInput.setAttribute('aria-invalid', String(error?.code === 'invalidName'));
        rowMessage(t(errorKey(error)), 'error');
        editInput.focus();
      } finally {
        if (!disposed) void refresh();
      }
    });

    listen(removeBtn, 'click', () => { if (!busy) { rowMessage('', ''); setMode('confirm', no); } });
    listen(no, 'click', () => { if (!busy) setMode('view', removeBtn); });
    listen(confirm, 'keydown', (event) => { if (event.key === 'Escape' && !busy) { event.preventDefault(); setMode('view', removeBtn); } });
    listen(yes, 'click', async () => {
      if (busy || disposed) return;
      const text = label();
      clearNotices();
      setBusy(true);
      try {
        await removeSite(chromeApi, host);
        if (disposed) return;
        removedHost = host;
        clearDuplicate();
        listStatus.dataset.kind = 'ok';
        listStatus.textContent = t('panel_sites_removed', [text]);
        focusAfterRemoval(host);
      } catch (error) {
        if (disposed) return;
        if (error?.code === 'revokeError') {
          // Gone from the list; only giving back the permission failed.
          clearDuplicate();
          listStatus.dataset.kind = 'error';
          listStatus.textContent = t('panel_sites_err_revokeError');
          focusAfterRemoval(host);
        } else {
          setBusy(false);
          setMode('view', removeBtn);
          rowMessage(t(errorKey(error)), 'error');
        }
      } finally {
        if (!disposed) { setBusy(false); void refresh(); }
      }
    });

    update(site);
    setMode('view');
    return {
      item, host, grantId: grant?.id ?? null, update,
      clearNotice() { if (rowStatus.dataset.kind === 'ok') rowMessage('', ''); },
      dispose() {
        settings?.dispose();
        for (const fn of bag.splice(0)) fn();
      },
    };
  }

  // Move focus somewhere sensible before the row disappears.
  function focusAfterRemoval(host) {
    const order = [...rows.keys()];
    const at = order.indexOf(host);
    const neighbour = rows.get(order[at + 1]) || rows.get(order[at - 1]);
    const target = neighbour?.item.querySelector('.site-actions .sites-btn:not(a)') || urlInput;
    target.focus();
  }

  // ---------- reconcile ----------
  function apply(sites) {
    const seen = new Set();
    const ordered = [];
    for (const site of sites) {
      const host = hostOf(site);
      if (!host || seen.has(host)) continue;
      seen.add(host);
      const grantId = site.grantId != null ? (getGrant(site.grantId)?.id ?? null) : null;
      let row = rows.get(host);
      if (row && row.grantId !== grantId) {
        row.dispose();
        row.item.remove();
        rows.delete(host);
        row = null;
      }
      if (row) row.update(site);
      else {
        row = createRow(site);
        rows.set(host, row);
      }
      ordered.push(row);
    }
    for (const [host, row] of rows) {
      if (seen.has(host)) continue;
      row.dispose();
      row.item.remove();
      rows.delete(host);
    }
    // Only move rows that are out of place: moving a node drops its focus.
    ordered.forEach((row, index) => {
      if (list.children[index] !== row.item) list.insertBefore(row.item, list.children[index] || null);
    });
    // Keep the map in display order for focus handling.
    const entries = ordered.map((row) => [row.host, row]);
    rows.clear();
    for (const [host, row] of entries) rows.set(host, row);
    const previousCount = count;
    count = ordered.length;
    // A notice about a site that another view has since removed or re-added is stale.
    if (addedHost && !seen.has(addedHost) && formStatus.dataset.kind === 'ok') { formMessage('', ''); addedHost = null; }
    if (count < previousCount) clearDuplicate();
    if (removedHost && seen.has(removedHost) && listStatus.dataset.kind === 'ok') {
      listStatus.textContent = ''; listStatus.dataset.kind = ''; removedHost = null;
    }
    empty.hidden = count > 0;
    list.hidden = count === 0;
    updateLimit();
    if (count < MAX_SITES && formStatus.dataset.kind === 'error' && formStatus.textContent === t('panel_sites_err_limit')) formMessage('', '');
  }

  async function refresh() {
    if (disposed) return;
    const current = ++generation;
    try {
      const sites = await readSites(chromeApi);
      if (disposed || current !== generation) return;
      loading.hidden = true;
      loadError.hidden = true;
      list.removeAttribute('aria-busy');
      if (listStatus.dataset.kind === 'error' && listStatus.textContent === t('panel_sites_load_error')) {
        listStatus.textContent = ''; listStatus.dataset.kind = '';
      }
      apply(Array.isArray(sites) ? sites : []);
    } catch {
      if (disposed || current !== generation) return;
      loading.hidden = true;
      list.removeAttribute('aria-busy');
      // Keep rows already on screen; only an empty view turns into the error card.
      if (rows.size === 0) {
        empty.hidden = true;
        list.hidden = true;
        loadError.hidden = false;
      } else {
        listStatus.dataset.kind = 'error';
        listStatus.textContent = t('panel_sites_load_error');
      }
    }
  }

  // Another view (side panel, options page, other window) changed the list.
  const onStorage = (changes, area) => {
    if (area === 'local' && changes && (Object.hasOwn(changes, SITES_KEY) || Object.hasOwn(changes, GRANTS_KEY))) void refresh();
  };
  const storageEvents = chromeApi?.storage?.onChanged;
  if (typeof storageEvents?.addListener === 'function') {
    storageEvents.addListener(onStorage);
    cleanups.push(() => storageEvents.removeListener?.(onStorage));
  }

  const controller = {
    refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      ++generation;
      for (const fn of cleanups.splice(0)) fn();
      for (const row of rows.values()) row.dispose();
      rows.clear();
      if (mounted.get(container) === controller) mounted.delete(container);
    },
  };
  mounted.set(container, controller);
  controller.ready = refresh();
  return controller;
}
