// Side panel / options switch for one session grant. Ported from the
// Amazon-only switch; the storage is now one map of grant id → on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mountGrantSettings } from '../extension/handoff/settings.js';
import { GRANTS_KEY } from '../extension/handoff/grants.js';
import * as sites from '../extension/handoff/sites.js';

const GRANT = 'amazon-sc';
const flush = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function eventSource() {
  const listeners = new Set();
  return {
    addListener(listener) { listeners.add(listener); },
    removeListener(listener) { listeners.delete(listener); },
    fire(...args) { for (const listener of [...listeners]) listener(...args); },
    get listenerCount() { return listeners.size; },
  };
}

function sharedLockManager() {
  const tails = new Map();
  const requests = [];
  return {
    requests,
    request(name, callback) {
      requests.push(name);
      const previous = tails.get(name) ?? Promise.resolve();
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      tails.set(name, previous.then(() => held));
      return previous.then(async () => {
        try { return await callback({ name }); }
        finally { release(); }
      });
    },
  };
}

function element() {
  return {
    disabled: false,
    checked: false,
    textContent: '',
    handlers: new Map(),
    addEventListener(type, handler) { this.handlers.set(type, handler); },
    removeEventListener(type, handler) {
      if (this.handlers.get(type) === handler) this.handlers.delete(type);
    },
    fire(type, event = {}) {
      return this.handlers.get(type)?.({ target: this, ...event });
    },
  };
}

function harness({
  enabled = false,
  granted = false,
  ui = 'buttons',
  requestResult = true,
  requestError,
  requestGate,
  removeError,
  removeGate,
  lockManager,
  extraGrants = {},
} = {}) {
  const events = [];
  const state = { [GRANTS_KEY]: { ...extraGrants, [GRANT]: enabled } };
  const messageKeys = [];
  const chromeApi = {
    storage: {
      local: {
        async get(key) {
          events.push(['get', key]);
          return { [GRANTS_KEY]: { ...state[GRANTS_KEY] } };
        },
        async set(update) {
          events.push(['set', update[GRANTS_KEY]?.[GRANT]]);
          Object.assign(state, update);
        },
      },
      onChanged: eventSource(),
    },
    permissions: {
      onAdded: eventSource(),
      onRemoved: eventSource(),
      async contains(details) {
        events.push(['contains', details]);
        return granted;
      },
      request(details) {
        events.push(['request', details]);
        if (requestError) return Promise.reject(requestError);
        const result = requestGate ? requestGate.promise : Promise.resolve(requestResult);
        return result.then((approved) => {
          if (approved) granted = true;
          return approved;
        });
      },
      remove(details) {
        events.push(['remove', details]);
        if (removeError) return Promise.reject(removeError);
        const result = removeGate ? removeGate.promise : Promise.resolve(true);
        return result.then((removed) => {
          if (removed) granted = false;
          return removed;
        });
      },
    },
  };
  const elements = {
    toggle: ui === 'toggle' ? element() : undefined,
    enable: ui === 'buttons' ? element() : undefined,
    disable: ui === 'buttons' ? element() : undefined,
    status: element(),
  };
  const controller = mountGrantSettings({
    grantId: GRANT,
    chromeApi,
    lockManager,
    ...elements,
    message(key) {
      messageKeys.push(key);
      return `message:${key}`;
    },
  });

  return {
    controller,
    chromeApi,
    elements,
    events,
    messageKeys,
    state,
    get granted() { return granted; },
    set granted(value) { granted = value; },
  };
}

async function initialize(h) {
  await flush();
  return h;
}

function mutationEvents(h) {
  return h.events.filter(([type]) => ['request', 'set', 'remove'].includes(type));
}

test('initialization shows active only when opt-in and cookie permission are both present', async () => {
  const cases = [
    { enabled: false, granted: false, active: false },
    { enabled: true, granted: false, active: false },
    { enabled: false, granted: true, active: false },
    { enabled: true, granted: true, active: true },
  ];

  for (const state of cases) {
    const h = await initialize(harness({ ...state, ui: 'buttons' }));
    assert.equal(h.elements.status.textContent, `message:${state.active ? 'active' : 'inactive'}`);
    assert.equal(h.elements.enable.disabled, state.active);
    assert.equal(h.elements.disable.disabled, !state.enabled && !state.granted);
    assert.deepEqual(mutationEvents(h), []);
    assert.equal(h.events.filter(([type]) => type === 'contains').length, 1);
  }

  const toggle = await initialize(harness({ enabled: true, granted: false, ui: 'toggle' }));
  assert.equal(toggle.elements.toggle.checked, false);
  assert.equal(toggle.elements.status.textContent, 'message:inactive');
  assert.deepEqual(mutationEvents(toggle), []);
});

test('button enable requests permission synchronously before saving opt-in', async () => {
  const requestGate = deferred();
  const h = await initialize(harness({ ui: 'buttons', requestGate }));

  const activation = h.elements.enable.fire('click');
  assert.deepEqual(mutationEvents(h).map(([type]) => type), ['request']);
  assert.equal(h.state[GRANTS_KEY][GRANT], false);
  assert.equal(h.elements.enable.disabled, true);

  requestGate.resolve(true);
  await activation;
  await flush();
  assert.deepEqual(mutationEvents(h).map(([type, value]) => [type, type === 'set' ? value : undefined]), [
    ['request', undefined], ['set', true],
  ]);
  assert.equal(h.state[GRANTS_KEY][GRANT], true);
  assert.equal(h.elements.status.textContent, 'message:active');
});

test('checkbox enable requests permission in the change gesture before saving opt-in', async () => {
  const requestGate = deferred();
  const h = await initialize(harness({ ui: 'toggle', requestGate }));

  h.elements.toggle.checked = true;
  const activation = h.elements.toggle.fire('change');
  assert.deepEqual(mutationEvents(h).map(([type]) => type), ['request']);
  assert.equal(h.state[GRANTS_KEY][GRANT], false);
  assert.equal(h.elements.toggle.disabled, true);

  requestGate.resolve(true);
  await activation;
  await flush();
  assert.deepEqual(mutationEvents(h).map(([type]) => type), ['request', 'set']);
  assert.equal(h.state[GRANTS_KEY][GRANT], true);
  assert.equal(h.elements.toggle.checked, true);
  assert.equal(h.elements.status.textContent, 'message:active');
});

test('denied and rejected permission requests leave opt-in off and restore the controls', async (t) => {
  const denied = await initialize(harness({ ui: 'buttons', requestResult: false }));
  await denied.elements.enable.fire('click');
  await flush();
  assert.equal(denied.state[GRANTS_KEY][GRANT], false);
  assert.equal(denied.events.some(([type, value]) => type === 'set' && value === true), false);
  assert.equal(denied.elements.enable.disabled, false);
  assert.equal(denied.elements.status.textContent, 'message:denied');

  await t.test('rejected button request', async () => {
    const rejected = await initialize(harness({ ui: 'buttons', requestError: new Error('permission API failed') }));
    await rejected.elements.enable.fire('click');
    await flush();
    assert.equal(rejected.state[GRANTS_KEY][GRANT], false);
    assert.equal(rejected.events.some(([type, value]) => type === 'set' && value === true), false);
    assert.equal(rejected.elements.enable.disabled, false);
    assert.equal(rejected.elements.status.textContent, 'message:error');
  });

  await t.test('rejected checkbox request', async () => {
    const rejected = await initialize(harness({ ui: 'toggle', requestError: new Error('permission API failed') }));
    rejected.elements.toggle.checked = true;
    await rejected.elements.toggle.fire('change');
    await flush();
    assert.equal(rejected.state[GRANTS_KEY][GRANT], false);
    assert.equal(rejected.events.some(([type, value]) => type === 'set' && value === true), false);
    assert.equal(rejected.elements.toggle.checked, false);
    assert.equal(rejected.elements.toggle.disabled, false);
    assert.equal(rejected.elements.status.textContent, 'message:error');
  });
});

test('disable persists opt-out before removing the permission for both UI shapes', async () => {
  const button = await initialize(harness({ ui: 'buttons', enabled: true, granted: true }));
  const buttonDisable = button.elements.disable.fire('click');
  await buttonDisable;
  await flush();
  assert.deepEqual(mutationEvents(button).map(([type, value]) => [type, type === 'set' ? value : undefined]), [
    ['set', false], ['remove', undefined],
  ]);
  assert.equal(button.state[GRANTS_KEY][GRANT], false);
  assert.equal(button.elements.status.textContent, 'message:inactive');

  const toggle = await initialize(harness({ ui: 'toggle', enabled: true, granted: true }));
  toggle.elements.toggle.checked = false;
  const toggleDisable = toggle.elements.toggle.fire('change');
  await toggleDisable;
  await flush();
  assert.deepEqual(mutationEvents(toggle).map(([type]) => type), ['set', 'remove']);
  assert.equal(toggle.state[GRANTS_KEY][GRANT], false);
  assert.equal(toggle.elements.status.textContent, 'message:inactive');
});

test('permission revoke failure keeps handoff off and presents a usable recovery state', async () => {
  const h = await initialize(harness({
    ui: 'buttons', enabled: true, granted: true, removeError: new Error('remove failed'),
  }));
  await h.elements.disable.fire('click');
  await flush();

  assert.equal(h.state[GRANTS_KEY][GRANT], false);
  assert.deepEqual(mutationEvents(h).map(([type, value]) => [type, type === 'set' ? value : undefined]), [
    ['set', false], ['remove', undefined],
  ]);
  assert.equal(h.elements.status.textContent, 'message:revokeError');
  assert.equal(h.elements.enable.disabled, false);
  assert.equal(h.elements.disable.disabled, false);
});

test('external opt-in changes and permission revocation refresh the UI; dispose removes observers', async () => {
  const h = await initialize(harness({ ui: 'buttons', enabled: true, granted: true }));
  const beforeUnrelated = h.events.filter(([type]) => type === 'get').length;
  h.chromeApi.storage.onChanged.fire({ unrelated: { oldValue: 1, newValue: 2 } }, 'local');
  h.chromeApi.storage.onChanged.fire({ [GRANTS_KEY]: { oldValue: true, newValue: false } }, 'sync');
  await flush();
  assert.equal(h.events.filter(([type]) => type === 'get').length, beforeUnrelated);

  h.state[GRANTS_KEY][GRANT] = false;
  h.chromeApi.storage.onChanged.fire({ [GRANTS_KEY]: { oldValue: true, newValue: false } }, 'local');
  await flush();
  assert.equal(h.elements.status.textContent, 'message:inactive');
  assert.equal(h.state[GRANTS_KEY][GRANT], false, 'external storage event reflects the new persisted opt-in');

  h.granted = false;
  h.chromeApi.permissions.onRemoved.fire({ permissions: ['cookies'], origins: [] });
  await flush();
  assert.equal(h.elements.status.textContent, 'message:inactive');
  assert.equal(h.elements.enable.disabled, false);
  assert.equal(h.elements.disable.disabled, true);

  const getCount = h.events.filter(([type]) => type === 'get').length;
  h.controller.dispose();
  assert.equal(h.chromeApi.storage.onChanged.listenerCount, 0);
  assert.equal(h.chromeApi.permissions.onAdded.listenerCount, 0);
  assert.equal(h.chromeApi.permissions.onRemoved.listenerCount, 0);
  h.chromeApi.storage.onChanged.fire({ [GRANTS_KEY]: { oldValue: true, newValue: false } }, 'local');
  h.chromeApi.permissions.onAdded.fire({ permissions: ['cookies'], origins: [] });
  await flush();
  assert.equal(h.events.filter(([type]) => type === 'get').length, getCount);
});

test('rapid repeated enable inputs share one permission request while busy', async (t) => {
  for (const ui of ['buttons', 'toggle']) {
    await t.test(ui, async () => {
      const requestGate = deferred();
      const h = await initialize(harness({ ui, requestGate }));
      if (ui === 'buttons') {
        const first = h.elements.enable.fire('click');
        const second = h.elements.enable.fire('click');
        assert.equal(h.elements.enable.disabled, true);
        requestGate.resolve(true);
        await Promise.all([first, second]);
      } else {
        h.elements.toggle.checked = true;
        const first = h.elements.toggle.fire('change');
        const second = h.elements.toggle.fire('change');
        assert.equal(h.elements.toggle.disabled, true);
        requestGate.resolve(true);
        await Promise.all([first, second]);
      }
      await flush();
      assert.equal(mutationEvents(h).filter(([type]) => type === 'request').length, 1);
      assert.equal(mutationEvents(h).filter(([type, value]) => type === 'set' && value === true).length, 1);
      assert.equal(h.state[GRANTS_KEY][GRANT], true);
    });
  }
});

test('two views serialize enable against revoke and recheck the permission before saving opt-in', async () => {
  const removeGate = deferred();
  const lockManager = sharedLockManager();
  const first = await initialize(harness({
    ui: 'buttons', enabled: true, granted: true, removeGate, lockManager,
  }));
  const secondElements = { enable: element(), disable: element(), status: element() };
  const secondController = mountGrantSettings({
    grantId: GRANT,
    chromeApi: first.chromeApi,
    lockManager,
    ...secondElements,
    message: (key) => `second:${key}`,
  });
  const second = {
    ...secondElements,
    controller: secondController,
  };
  await flush();

  const disabling = first.elements.disable.fire('click');
  for (let i = 0; i < 10 && !first.events.some(([type]) => type === 'remove'); i++) await flush();
  assert.equal(first.events.some(([type]) => type === 'remove'), true, 'revoke holds the shared lock while remove is pending');

  const enabling = second.enable.fire('click');
  assert.equal(first.events.filter(([type]) => type === 'request').length, 1,
    'permission request starts synchronously in the enable gesture');
  await flush();
  assert.deepEqual(lockManager.requests, [
    'hc-handoff-grants', 'hc-handoff-grants',
  ]);
  assert.equal(first.events.some(([type, value]) => type === 'set' && value === true), false,
    'enable waits for revoke instead of committing opt-in during removal');

  removeGate.resolve(true);
  await Promise.all([disabling, enabling]);
  await flush();

  assert.equal(first.granted, false);
  assert.equal(first.state[GRANTS_KEY][GRANT], false);
  assert.equal(first.elements.status.textContent, 'message:inactive');
  assert.equal(second.status.textContent, 'second:denied');
  assert.equal(second.enable.disabled, false);
  assert.equal(second.disable.disabled, true);
  assert.equal(first.events.filter(([type]) => type === 'request').length, 1);
  assert.equal(first.events.filter(([type]) => type === 'remove').length, 1);
  assert.equal(first.events.filter(([type, value]) => type === 'set' && value === true).length, 0,
    'the permission recheck prevents storing opt-in after revoke wins');
  assert.deepEqual(first.events.filter(([type]) => type === 'set').map(([, value]) => value), [false, false]);

  first.controller.dispose();
  second.controller.dispose();
});

test('a queued disable runs after an earlier pending enable and leaves both views off', async () => {
  const requestGate = deferred();
  const lockManager = sharedLockManager();
  const first = await initialize(harness({
    ui: 'buttons', enabled: false, granted: true, requestGate, lockManager,
  }));
  const secondElements = { enable: element(), disable: element(), status: element() };
  const secondController = mountGrantSettings({
    grantId: GRANT,
    chromeApi: first.chromeApi,
    lockManager,
    ...secondElements,
    message: (key) => `second:${key}`,
  });
  await flush();

  const enabling = first.elements.enable.fire('click');
  assert.equal(first.events.filter(([type]) => type === 'request').length, 1,
    'the permission request begins in the first view gesture');
  await flush();
  assert.deepEqual(lockManager.requests, ['hc-handoff-grants']);
  assert.deepEqual(first.events.filter(([type]) => type === 'set'), [],
    'enable waits for the permission result while holding the shared lock');

  const disabling = secondElements.disable.fire('click');
  await flush();
  assert.deepEqual(lockManager.requests, [
    'hc-handoff-grants', 'hc-handoff-grants',
  ]);
  assert.deepEqual(first.events.filter(([type]) => type === 'set'), [],
    'the later off action waits behind the pending enable transaction');

  requestGate.resolve(true);
  await Promise.all([enabling, disabling]);
  await Promise.all([first.controller.refresh(), secondController.refresh()]);

  assert.deepEqual(first.events.filter(([type]) => type === 'set').map(([, value]) => value), [true, false]);
  assert.equal(first.events.filter(([type]) => type === 'request').length, 1);
  assert.equal(first.events.filter(([type]) => type === 'remove').length, 1);
  assert.equal(first.state[GRANTS_KEY][GRANT], false);
  assert.equal(first.granted, false);
  assert.equal(first.elements.status.textContent, 'message:inactive');
  assert.equal(first.elements.enable.disabled, false);
  assert.equal(first.elements.disable.disabled, true);
  assert.equal(secondElements.status.textContent, 'second:inactive');
  assert.equal(secondElements.enable.disabled, false);
  assert.equal(secondElements.disable.disabled, true);

  first.controller.dispose();
  secondController.dispose();
});

test('turning a grant off keeps other keys in the map, and unknown ids do not keep cookie permission alive', async () => {
  const h = await initialize(harness({ ui: 'buttons', enabled: true, granted: true, extraGrants: { 'retired-grant': true } }));
  await h.elements.disable.fire('click');
  await flush();
  assert.deepEqual(h.state[GRANTS_KEY], { 'retired-grant': true, [GRANT]: false });
  assert.deepEqual(mutationEvents(h).map(([type]) => type), ['set', 'remove']);
  assert.equal(h.granted, false);
});

test('mounting a switch for an unknown grant fails loudly', () => {
  assert.throws(() => mountGrantSettings({ grantId: 'nope', chromeApi: {}, status: element(), message: String }), /unknown grant/);
});

const SITE_ERROR_CODES = new Set(['invalidName', 'invalidUrl', 'duplicate', 'limit', 'revokeError', 'error']);

function fakeChrome({ stored = {}, granted = false, requestResult = true, removeResult = true, removeError } = {}) {
  const state = structuredClone(stored);
  const calls = [];
  let hasCookies = granted;
  const onChanged = eventSource();
  const pick = (keys) => {
    if (keys == null) return structuredClone(state);
    const defaults = keys && typeof keys === 'object' && !Array.isArray(keys) ? keys : {};
    const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
    const out = {};
    for (const key of list) {
      if (Object.hasOwn(state, key)) out[key] = structuredClone(state[key]);
      else if (Object.hasOwn(defaults, key)) out[key] = structuredClone(defaults[key]);
    }
    return out;
  };
  const chromeApi = {
    storage: {
      local: {
        async get(keys) {
          calls.push(['get', keys]);
          return pick(keys);
        },
        async set(update) {
          calls.push(['set', structuredClone(update)]);
          const changes = {};
          for (const [key, value] of Object.entries(update)) {
            changes[key] = { oldValue: structuredClone(state[key]), newValue: structuredClone(value) };
            state[key] = structuredClone(value);
          }
          onChanged.fire(changes, 'local');
        },
        async remove(keys) {
          calls.push(['storageRemove', keys]);
          for (const key of [].concat(keys)) delete state[key];
        },
      },
      onChanged,
    },
    permissions: {
      onAdded: eventSource(),
      onRemoved: eventSource(),
      async contains(details) {
        calls.push(['contains', details]);
        return hasCookies;
      },
      async request(details) {
        calls.push(['request', details]);
        if (requestResult) hasCookies = true;
        return requestResult;
      },
      async remove(details) {
        calls.push(['remove', details]);
        if (removeError) throw removeError;
        if (removeResult) hasCookies = false;
        return removeResult;
      },
    },
  };
  return {
    chromeApi,
    calls,
    state,
    get granted() { return hasCookies; },
    count(type) { return calls.filter(([t]) => t === type).length; },
  };
}

const byHost = (list) => [...list].sort((a, b) => a.host.localeCompare(b.host));

async function siteError(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(SITE_ERROR_CODES.has(error?.code), `unexpected error code ${error?.code}: ${error?.message}`);
    return error.code;
  }
  assert.fail('expected the site operation to reject');
}

function grantsOn(fake) {
  const map = fake.state[GRANTS_KEY];
  return map && typeof map === 'object' ? Object.keys(map).filter((id) => map[id] === true) : [];
}

test('site list key is the documented storage key', () => {
  assert.equal(sites.SITES_KEY, 'hcHandoffSites');
});

test('an empty profile has no sites, and false grant defaults never appear as sites', async () => {
  assert.deepEqual(await sites.readSites(fakeChrome().chromeApi), []);
  const allOff = fakeChrome({ stored: { [GRANTS_KEY]: { 'amazon-sc': false, instagram: false, x: false } } });
  assert.deepEqual(await sites.readSites(allOff.chromeApi), []);
  assert.equal(allOff.count('set'), 0, 'reading never writes');
  assert.equal(allOff.count('request') + allOff.count('remove'), 0, 'reading never touches permissions');
});

test('legacy enabled grants stay listed with their preset label and first host', async () => {
  const fake = fakeChrome({
    stored: { [GRANTS_KEY]: { 'amazon-sc': true, facebook: true, x: false, 'retired-grant': true } },
    granted: true,
  });
  assert.deepEqual(byHost(await sites.readSites(fake.chromeApi)), [
    { host: 'sellercentral.amazon.com', label: 'Amazon Seller Central', url: 'https://sellercentral.amazon.com/', grantId: 'amazon-sc' },
    { host: 'www.facebook.com', label: 'Facebook and Meta Business Suite', url: 'https://www.facebook.com/', grantId: 'facebook' },
  ]);
  assert.deepEqual(fake.state[GRANTS_KEY], { 'amazon-sc': true, facebook: true, x: false, 'retired-grant': true },
    'legacy opt-ins are preserved untouched');
  assert.equal(fake.granted, true);
});

test('adding a site persists only its HTTPS origin, trimmed label, and stays disabled', async () => {
  const fake = fakeChrome();
  await sites.addSite(fake.chromeApi, {
    label: '  My Shop  ',
    url: 'https://Shop.Example.com/orders/123?token=s3cr3t-value#frag-part',
  });
  const list = await sites.readSites(fake.chromeApi);
  assert.deepEqual(list, [
    { host: 'shop.example.com', label: 'My Shop', url: 'https://shop.example.com/', grantId: null },
  ]);

  const raw = JSON.stringify(fake.state);
  for (const leaked of ['orders', '123', 'token', 's3cr3t-value', 'frag-part', 'Shop.Example']) {
    assert.equal(raw.includes(leaked), false, `stored state must not contain "${leaked}"`);
  }
  assert.ok(Object.hasOwn(fake.state, sites.SITES_KEY), 'the list is stored under SITES_KEY');

  // A fresh reader of the same profile storage sees the same list: it is persisted, not cached in memory.
  const reopened = fakeChrome({ stored: fake.state });
  assert.deepEqual(await sites.readSites(reopened.chromeApi), list);

  assert.equal(fake.count('request'), 0, 'adding never asks for cookie permission');
  assert.deepEqual(grantsOn(fake), [], 'adding never enables a grant');
});

test('supported sites map to the exact preset grant; other websites are browser-only', async () => {
  const fake = fakeChrome();
  await sites.addSite(fake.chromeApi, { label: 'Insta', url: 'https://www.instagram.com/someone/?hl=en' });
  await sites.addSite(fake.chromeApi, { label: 'Business', url: 'https://business.facebook.com/latest/home' });
  await sites.addSite(fake.chromeApi, { label: 'Blog', url: 'https://example.org/' });
  await sites.addSite(fake.chromeApi, { label: 'Look-alike', url: 'https://evil.x.com/home' });
  await sites.addSite(fake.chromeApi, { label: 'Suffix trick', url: 'https://x.com.evil.test/' });

  assert.deepEqual(byHost(await sites.readSites(fake.chromeApi)), byHost([
    { host: 'www.instagram.com', label: 'Insta', url: 'https://www.instagram.com/', grantId: 'instagram' },
    { host: 'business.facebook.com', label: 'Business', url: 'https://business.facebook.com/', grantId: 'facebook' },
    { host: 'example.org', label: 'Blog', url: 'https://example.org/', grantId: null },
    { host: 'evil.x.com', label: 'Look-alike', url: 'https://evil.x.com/', grantId: null },
    { host: 'x.com.evil.test', label: 'Suffix trick', url: 'https://x.com.evil.test/', grantId: null },
  ]));
  assert.equal(fake.count('request'), 0);
  assert.deepEqual(grantsOn(fake), [], 'new sites, supported or not, start disabled');

  // Removing a browser-only site never asks for a permission or enables a grant either.
  await sites.removeSite(fake.chromeApi, 'example.org');
  assert.equal(fake.count('request'), 0);
  assert.deepEqual(grantsOn(fake), []);
  assert.equal((await sites.readSites(fake.chromeApi)).some((s) => s.host === 'example.org'), false);
});

test('display names are trimmed, 1..80 Unicode characters, and free of controls and bidi marks', async (t) => {
  await t.test('accepts boundary lengths and non-ASCII', async () => {
    const fake = fakeChrome();
    await sites.addSite(fake.chromeApi, { label: 'A', url: 'https://one.example.com/' });
    await sites.addSite(fake.chromeApi, { label: '界'.repeat(80), url: 'https://two.example.com/' });
    await sites.addSite(fake.chromeApi, { label: '😀'.repeat(80), url: 'https://three.example.com/' });
    await sites.addSite(fake.chromeApi, { label: `  ${'b'.repeat(80)}  `, url: 'https://four.example.com/' });
    const labels = Object.fromEntries((await sites.readSites(fake.chromeApi)).map((s) => [s.host, s.label]));
    assert.deepEqual(labels, {
      'one.example.com': 'A',
      'two.example.com': '界'.repeat(80),
      'three.example.com': '😀'.repeat(80),
      'four.example.com': 'b'.repeat(80),
    });
  });

  await t.test('rejects empty, too long, controls and bidi overrides without writing', async () => {
    const bad = [
      '', '   ', '\t\n', 'x'.repeat(81), '界'.repeat(81),
      'a\u0000b', 'line\nbreak', 'tab\there', 'del\u007f', 'c1\u0085x',
      '\u202Eevil', 'iso\u2066late\u2069', 'mark\u200Fx', 'lre\u202Ax',
      undefined, null, 42, ['x'],
    ];
    for (const label of bad) {
      const fake = fakeChrome();
      assert.equal(await siteError(sites.addSite(fake.chromeApi, { label, url: 'https://ok.example.com/' })), 'invalidName',
        `label ${JSON.stringify(label)}`);
      assert.equal(fake.count('set'), 0, `nothing written for ${JSON.stringify(label)}`);
      assert.deepEqual(await sites.readSites(fake.chromeApi), []);
    }
  });
});

test('only valid HTTPS website URLs are accepted', async () => {
  const bad = [
    '', 'not a url', 'http://example.com/', 'ftp://example.com/', 'javascript:alert(1)',
    'data:text/html,hi', 'file:///etc/passwd', 'chrome://settings', 'https://', 'https://user:pass@example.com/',
    'https://example.com:8443/', 'https://127.0.0.1/', 'https://*.example.com/', 'https://localhost/',
    undefined, null, 7,
  ];
  for (const url of bad) {
    const fake = fakeChrome();
    assert.equal(await siteError(sites.addSite(fake.chromeApi, { label: 'Site', url })), 'invalidUrl', `url ${JSON.stringify(url)}`);
    assert.equal(fake.count('set'), 0);
    assert.deepEqual(await sites.readSites(fake.chromeApi), []);
  }
});

test('duplicates by hostname or by grant are rejected', async () => {
  const fake = fakeChrome();
  await sites.addSite(fake.chromeApi, { label: 'Shop', url: 'https://shop.example.com/a' });
  await sites.addSite(fake.chromeApi, { label: 'Facebook', url: 'https://www.facebook.com/' });
  const before = await sites.readSites(fake.chromeApi);

  assert.equal(await siteError(sites.addSite(fake.chromeApi, { label: 'Again', url: 'https://SHOP.example.com/other?q=1' })), 'duplicate');
  assert.equal(await siteError(sites.addSite(fake.chromeApi, { label: 'Suite', url: 'https://business.facebook.com/' })), 'duplicate',
    'a second host of the same preset is the same grant');
  assert.deepEqual(await sites.readSites(fake.chromeApi), before);

  // A legacy enabled grant already occupies its grant.
  const legacy = fakeChrome({ stored: { [GRANTS_KEY]: { instagram: true } }, granted: true });
  assert.equal(await siteError(sites.addSite(legacy.chromeApi, { label: 'IG', url: 'https://www.instagram.com/' })), 'duplicate');
  assert.deepEqual(legacy.state[GRANTS_KEY], { instagram: true });
});

test('the list has a size limit, and removing a site frees a slot', async () => {
  const fake = fakeChrome();
  let added = 0;
  let code;
  for (; added < 1000; added++) {
    try {
      await sites.addSite(fake.chromeApi, { label: `Site ${added}`, url: `https://site${added}.example.com/` });
    } catch (error) {
      code = error?.code;
      break;
    }
  }
  assert.equal(code, 'limit', `expected a limit error before 1000 sites (added ${added})`);
  assert.ok(added >= 1);
  assert.equal((await sites.readSites(fake.chromeApi)).length, added);
  await sites.removeSite(fake.chromeApi, 'site0.example.com');
  await sites.addSite(fake.chromeApi, { label: 'Replacement', url: 'https://replacement.example.com/' });
  assert.equal((await sites.readSites(fake.chromeApi)).length, added);
});

test('rename changes only the label and validates it', async () => {
  const fake = fakeChrome();
  await sites.addSite(fake.chromeApi, { label: 'Old', url: 'https://x.com/home' });
  await sites.renameSite(fake.chromeApi, 'x.com', '  New name  ');
  assert.deepEqual(await sites.readSites(fake.chromeApi), [
    { host: 'x.com', label: 'New name', url: 'https://x.com/', grantId: 'x' },
  ]);
  const writes = fake.count('set');
  assert.equal(await siteError(sites.renameSite(fake.chromeApi, 'x.com', '\u202Eeman')), 'invalidName');
  assert.equal(await siteError(sites.renameSite(fake.chromeApi, 'x.com', '')), 'invalidName');
  assert.equal(fake.count('set'), writes, 'a rejected rename writes nothing');
  assert.equal((await sites.readSites(fake.chromeApi))[0].label, 'New name');
  assert.equal(fake.count('request'), 0);
  assert.deepEqual(grantsOn(fake), []);
});

test('each Chrome profile keeps its own list', async () => {
  const work = fakeChrome();
  const personal = fakeChrome({ stored: { [GRANTS_KEY]: { x: true } }, granted: true });
  await sites.addSite(work.chromeApi, { label: 'Work shop', url: 'https://shop.example.com/' });
  await sites.addSite(personal.chromeApi, { label: 'Shop too', url: 'https://shop.example.com/' });

  assert.deepEqual(await sites.readSites(work.chromeApi), [
    { host: 'shop.example.com', label: 'Work shop', url: 'https://shop.example.com/', grantId: null },
  ]);
  assert.deepEqual(byHost(await sites.readSites(personal.chromeApi)), [
    { host: 'shop.example.com', label: 'Shop too', url: 'https://shop.example.com/', grantId: null },
    { host: 'x.com', label: 'X', url: 'https://x.com/', grantId: 'x' },
  ]);
  await sites.removeSite(work.chromeApi, 'shop.example.com');
  assert.deepEqual(await sites.readSites(work.chromeApi), []);
  assert.equal((await sites.readSites(personal.chromeApi)).length, 2);
  assert.deepEqual(personal.state[GRANTS_KEY], { x: true });
  assert.equal(work.state[GRANTS_KEY]?.x, undefined, 'one profile never inherits another profile grant');
});

test('removing sites disables their grant and releases cookie permission with the last one', async () => {
  const fake = fakeChrome({ stored: { [GRANTS_KEY]: { instagram: true, x: true, musescore: false } }, granted: true });
  await sites.addSite(fake.chromeApi, { label: 'Shop', url: 'https://shop.example.com/' });

  await sites.removeSite(fake.chromeApi, 'www.instagram.com');
  assert.equal(fake.state[GRANTS_KEY].instagram, false);
  assert.equal(fake.state[GRANTS_KEY].x, true);
  assert.equal(fake.count('remove'), 0, 'another enabled grant still needs the permission');
  assert.equal(fake.granted, true);

  await sites.removeSite(fake.chromeApi, 'x.com');
  assert.equal(fake.state[GRANTS_KEY].x, false);
  assert.deepEqual(fake.calls.filter(([type]) => type === 'remove').map(([, details]) => details), [{ permissions: ['cookies'] }]);
  assert.equal(fake.granted, false);
  assert.deepEqual(grantsOn(fake), []);
  assert.deepEqual(await sites.readSites(fake.chromeApi), [
    { host: 'shop.example.com', label: 'Shop', url: 'https://shop.example.com/', grantId: null },
  ]);
  assert.equal(fake.count('request'), 0);
});

test('a failed permission release reports revokeError but keeps the grant off', async () => {
  for (const options of [{ removeError: new Error('boom') }, { removeResult: false }]) {
    const fake = fakeChrome({ stored: { [GRANTS_KEY]: { instagram: true } }, granted: true, ...options });
    assert.equal(await siteError(sites.removeSite(fake.chromeApi, 'www.instagram.com')), 'revokeError', JSON.stringify(Object.keys(options)));
    assert.equal(fake.state[GRANTS_KEY].instagram, false, 'opt-out is persisted before the permission is released');
    assert.deepEqual(grantsOn(fake), []);
  }
});

test('a switch bound to a site host cannot enable after that site is removed', async () => {
  const fake = fakeChrome({ requestResult: true });
  await sites.addSite(fake.chromeApi, { label: 'IG', url: 'https://www.instagram.com/' });
  const ui = { enable: element(), disable: element(), status: element() };
  const controller = mountGrantSettings({
    grantId: 'instagram',
    siteHost: 'www.instagram.com',
    chromeApi: fake.chromeApi,
    lockManager: null,
    ...ui,
    message: (key) => `message:${key}`,
  });
  await flush();

  await ui.enable.fire('click');
  await flush();
  assert.equal(fake.state[GRANTS_KEY]?.instagram, true, 'enable works while the site is listed');

  await sites.removeSite(fake.chromeApi, 'www.instagram.com');
  assert.equal(fake.state[GRANTS_KEY].instagram, false);

  // The view still shows the old row; a click on it must not bring the grant back.
  await ui.enable.fire('click');
  await flush();
  assert.notEqual(fake.state[GRANTS_KEY]?.instagram, true, 'a stale switch never re-enables a removed site');
  assert.deepEqual(grantsOn(fake), []);
  controller.dispose();
});

test('a legacy active site stays listed after its switch is turned off', async () => {
  const fake = fakeChrome({ stored: { [GRANTS_KEY]: { instagram: true } }, granted: true });
  const legacy = { host: 'www.instagram.com', label: 'Instagram', url: 'https://www.instagram.com/', grantId: 'instagram' };
  assert.deepEqual(await sites.readSites(fake.chromeApi), [legacy]);
  assert.equal(Object.hasOwn(fake.state, sites.SITES_KEY), false, 'listed only because the grant is on');

  const ui = { toggle: element(), status: element() };
  const controller = mountGrantSettings({
    grantId: 'instagram',
    siteHost: 'www.instagram.com',
    chromeApi: fake.chromeApi,
    lockManager: null,
    ...ui,
    message: (key) => `message:${key}`,
  });
  await flush();
  assert.equal(ui.toggle.checked, true);

  ui.toggle.checked = false;
  await ui.toggle.fire('change');
  await flush();

  assert.equal(fake.state[GRANTS_KEY].instagram, false);
  assert.equal(fake.granted, false, 'the last grant off releases the cookie permission');
  assert.deepEqual(await sites.readSites(fake.chromeApi), [legacy], 'the site is saved, not dropped, when turned off');
  assert.ok(Object.hasOwn(fake.state, sites.SITES_KEY));
  assert.equal(ui.toggle.checked, false);
  assert.equal(ui.toggle.disabled, false, 'the switch stays usable so it can be turned back on');
  assert.equal(ui.status.textContent, 'message:inactive');

  ui.toggle.checked = true;
  await ui.toggle.fire('change');
  await flush();
  assert.equal(fake.state[GRANTS_KEY].instagram, true);
  assert.deepEqual(await sites.readSites(fake.chromeApi), [legacy]);
  controller.dispose();
});
