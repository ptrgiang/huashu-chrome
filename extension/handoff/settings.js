// One on/off control per session grant, shared by the side panel and the
// options page. Never reads cookies.
//
// Turning a grant on asks Chrome for the optional `cookies` permission.
// Turning the last enabled grant off gives that permission back, so a profile
// with no grants enabled is back to holding no cookie access at all.
//
// A row for a saved site passes siteHost (one of the grant's own hosts). The
// switch then also follows the site list (sites.js): once the site is removed,
// in this view or another, the switch locks and a stale click cannot turn the
// grant back on. Turning off a grant that was only listed because it was on
// saves it to the list first, so it stays visible and can be turned on again.
import { GRANTS_KEY, getGrant } from './grants.js';
import {
  HANDOFF_LOCK, SITES_KEY, anyGrantOn, serializeSites, siteListed, sitesFrom,
} from './sites.js';

const LOCK = HANDOFF_LOCK;

const readMap = (stored) => {
  const v = stored?.[GRANTS_KEY];
  return v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : {};
};
const othersOn = (map, id) => Object.entries(map).some(([k, v]) => k !== id && v === true && getGrant(k));

export function mountGrantSettings({
  grantId, siteHost, chromeApi = chrome, lockManager = globalThis.navigator?.locks,
  toggle, enable, disable, status, message,
}) {
  const grant = getGrant(grantId);
  if (!grant) throw new Error(`unknown grant ${grantId}`);
  if (siteHost !== undefined && (typeof siteHost !== 'string' || !grant.hosts.includes(siteHost))) {
    throw new Error(`host ${siteHost} is not part of grant ${grantId}`);
  }
  const forSite = siteHost !== undefined;
  const storageKeys = forSite ? [GRANTS_KEY, SITES_KEY] : GRANTS_KEY;
  const listed = (stored) => !forSite || siteListed(sitesFrom(stored), siteHost, grantId);
  let busy = false;
  let disposed = false;
  let revision = 0;

  function lock() {
    if (toggle) toggle.disabled = true;
    if (enable) enable.disabled = true;
    if (disable) disable.disabled = true;
  }

  async function refresh() {
    if (disposed) return;
    const current = ++revision;
    try {
      const [stored, granted] = await Promise.all([
        chromeApi.storage.local.get(storageKeys),
        chromeApi.permissions.contains({ permissions: ['cookies'] }),
      ]);
      if (disposed || current !== revision) return;
      const map = readMap(stored);
      if (!listed(stored)) {
        // The site was removed: nothing left for this switch to control.
        lock();
        if (toggle) toggle.checked = false;
        status.textContent = message('inactive');
        return;
      }
      const on = map[grantId] === true;
      const active = on && granted;
      if (toggle) { toggle.checked = active; toggle.disabled = busy; }
      if (enable) enable.disabled = busy || active;
      // Something to undo: this grant is on, or a permission is left over with nothing using it.
      if (disable) disable.disabled = busy || !(on || (granted && !othersOn(map, grantId)));
      status.textContent = message(active ? 'active' : 'inactive');
    } catch {
      if (disposed || current !== revision) return;
      lock();
      status.textContent = message('error');
    }
  }

  // Deliberately not async: permissions.request must start inside the user gesture.
  function change(wanted) {
    if (busy || disposed) return;
    busy = true;
    ++revision;
    lock();
    let permissionRequest;
    if (wanted) {
      try {
        // Capture rejection now, even while another view holds the lock.
        permissionRequest = Promise.resolve(chromeApi.permissions.request({ permissions: ['cookies'] }))
          .then((granted) => ({ granted }), () => ({ failed: true }));
      } catch {
        permissionRequest = Promise.resolve({ failed: true });
      }
    }
    const write = async (value) => {
      const stored = await chromeApi.storage.local.get(storageKeys);
      const map = readMap(stored);
      map[grantId] = value;
      const update = { [GRANTS_KEY]: map };
      if (forSite && !value) {
        // A grant switched on before the site list existed is listed only while
        // it is on; save the list in the same write so it stays visible off.
        const sites = sitesFrom(stored);
        const saved = sitesFrom({ [SITES_KEY]: stored?.[SITES_KEY] });
        if (siteListed(sites, siteHost, grantId) && !siteListed(saved, siteHost, grantId)) {
          update[SITES_KEY] = serializeSites(sites);
        }
      }
      await chromeApi.storage.local.set(update);
      return map;
    };
    // Under the lock: a switch for a removed site must not turn the grant on.
    const stillListed = async () => !forSite || listed(await chromeApi.storage.local.get(storageKeys));
    return (async () => {
      let notice;
      let stopped = false;
      try {
        const mutate = async () => {
          try {
            if (wanted) {
              const permission = await permissionRequest;
              if (permission.failed) throw new Error('permission request failed');
              if (!(await stillListed())) {
                notice = 'error';
                // The gesture may have just granted cookies; give them back if nothing uses them.
                const map = readMap(await chromeApi.storage.local.get(GRANTS_KEY));
                if (permission.granted === true && !anyGrantOn(map)) {
                  stopped = true;
                  await chromeApi.permissions.remove({ permissions: ['cookies'] });
                }
                return;
              }
              // Another view may have revoked it while this one waited for the lock.
              const granted = permission.granted === true
                && await chromeApi.permissions.contains({ permissions: ['cookies'] });
              await write(granted);
              if (!granted) notice = 'denied';
            } else {
              const map = await write(false);
              stopped = true;
              if (!othersOn(map, grantId)) {
                const removed = await chromeApi.permissions.remove({ permissions: ['cookies'] });
                if (!removed && await chromeApi.permissions.contains({ permissions: ['cookies'] })) notice = 'revokeError';
              }
            }
          } catch {
            notice = stopped ? 'revokeError' : 'error';
            if (wanted) {
              try { await write(false); } catch { /* refresh reports the real state */ }
            }
          }
        };
        // Web Locks are shared by every extension view in this Chrome profile.
        if (lockManager) await lockManager.request(LOCK, mutate);
        else await mutate();
      } catch {
        notice = 'error';
      } finally {
        busy = false;
        await refresh();
        if (!disposed && notice) status.textContent = message(notice);
      }
    })();
  }

  const onToggle = () => change(toggle.checked);
  const onEnable = () => change(true);
  const onDisable = () => change(false);
  const onStorage = (changes, area) => {
    if (!busy && area === 'local'
        && (Object.hasOwn(changes, GRANTS_KEY) || (forSite && Object.hasOwn(changes, SITES_KEY)))) void refresh();
  };
  const onPermission = (permissions) => {
    if (!busy && permissions.permissions?.includes('cookies')) void refresh();
  };
  toggle?.addEventListener('change', onToggle);
  enable?.addEventListener('click', onEnable);
  disable?.addEventListener('click', onDisable);
  chromeApi.storage.onChanged.addListener(onStorage);
  chromeApi.permissions.onAdded.addListener(onPermission);
  chromeApi.permissions.onRemoved.addListener(onPermission);
  lock();
  status.textContent = message('loading');
  void refresh();
  return {
    refresh,
    dispose() {
      disposed = true;
      ++revision;
      toggle?.removeEventListener('change', onToggle);
      enable?.removeEventListener('click', onEnable);
      disable?.removeEventListener('click', onDisable);
      chromeApi.storage.onChanged.removeListener(onStorage);
      chromeApi.permissions.onAdded.removeListener(onPermission);
      chromeApi.permissions.onRemoved.removeListener(onPermission);
    },
  };
}
