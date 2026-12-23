// The profile's own list of saved sites, shown in the side panel and the
// options page. A clean install has none; the user adds any HTTPS site with a
// display name of their choosing.
//
// A saved site is only a link. It grants nothing: the one thing that can lend
// this profile's login to a local script is a session grant (grants.js), and
// only a site whose exact host belongs to one of those fixed presets gets the
// on/off switch. Every other site stays a browser-only bookmark. The grant a
// site maps to is always derived from its host here, never read from storage.
//
// Storage: SITES_KEY in chrome.storage.local holds [{ host, label }]. Grants
// switched on before this list existed (GRANTS_KEY entries that are exactly
// true) are shown as sites with the preset's name and first host until the
// list is next written, which saves them. Reading never writes.
//
// Every mutation runs under the same Web Lock as the grant switches
// (settings.js), so views in this profile cannot interleave a removal with a
// switch being turned on.
import { GRANTS_KEY, getGrant, listGrants } from './grants.js';

export const SITES_KEY = 'hcHandoffSites';
export const MAX_SITES = 64;
export const MAX_LABEL = 80;
export const HANDOFF_LOCK = 'hc-handoff-grants';

const MAX_URL = 2048;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Controls, separators, surrogates, private use, bidi overrides/isolates/marks
// and invisible characters that could disguise one name as another.
const BAD_LABEL = /[\p{Cc}\p{Cs}\p{Co}\u00AD\u061C\u115F\u1160\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF9-\uFFFB]/u;
const CODES = new Set(['invalidName', 'invalidUrl', 'duplicate', 'limit', 'revokeError', 'error']);

export function siteError(code, message = code) {
  return Object.assign(new Error(message), { code: CODES.has(code) ? code : 'error' });
}

const asSiteError = (e) => (e && CODES.has(e.code) ? e : siteError('error', e?.message || 'error'));

/** Trimmed, NFC display name of 1..80 characters, or null. */
export function normalizeLabel(value) {
  if (typeof value !== 'string') return null;
  let label;
  try { label = value.normalize('NFC').trim(); } catch { return null; }
  const length = [...label].length;
  if (length < 1 || length > MAX_LABEL || BAD_LABEL.test(label)) return null;
  return label;
}

/** A plain DNS host name: lowercase, dotted, no wildcard, no IP literal, no trailing dot. */
export function validHost(host) {
  if (typeof host !== 'string' || !host || host.length > 253) return false;
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((l) => HOST_LABEL.test(l))) return false;
  // A numeric last label is an IPv4 address (or would be parsed as one).
  return !/^[0-9]+$/.test(labels[labels.length - 1]);
}

/**
 * Parse what the user typed into { host, url }, url being the HTTPS origin
 * with a trailing slash. A missing scheme means https. Path, query and hash
 * are dropped. Returns null for anything else: another scheme, credentials,
 * a port other than the default, an IP address, a wildcard, a bad host.
 */
export function normalizeSiteUrl(value) {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  if (!input || input.length > MAX_URL || /[\s\p{Cc}]/u.test(input)) return null;
  const raw = /^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  let url;
  try { url = new URL(raw); } catch { return null; }
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i.exec(raw)?.[1] || '';
  if (url.protocol !== 'https:' || url.port || url.username || url.password
      || authority.includes('@') || authority.includes('\\')) return null;
  const host = url.hostname.toLowerCase();
  if (!validHost(host)) return null;
  return { host, url: `https://${host}/` };
}

/** The preset whose hosts include exactly this host, or null. */
export function siteGrantId(host) {
  if (typeof host !== 'string') return null;
  return listGrants().find((g) => g.hosts.includes(host))?.id || null;
}

const site = (host, label) => ({ host, label, url: `https://${host}/`, grantId: siteGrantId(host) });

const grantMap = (stored) => {
  const v = stored?.[GRANTS_KEY];
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
};

/**
 * Build the visible list from one storage read of SITES_KEY and GRANTS_KEY.
 * Saved entries come first, in their order; invalid ones and repeats of a
 * host or of a grant are skipped. Then every grant that is on but has no
 * saved site, with its preset name and first host.
 */
export function sitesFrom(stored) {
  const saved = stored?.[SITES_KEY];
  const out = [];
  const hosts = new Set();
  const grants = new Set();
  if (Array.isArray(saved)) {
    for (const entry of saved) {
      if (out.length >= MAX_SITES) break;
      if (!entry || typeof entry !== 'object') continue;
      const host = typeof entry.host === 'string' ? entry.host : '';
      if (!validHost(host) || hosts.has(host)) continue;
      const s = site(host, normalizeLabel(entry.label) || host);
      if (s.grantId && grants.has(s.grantId)) continue;
      hosts.add(host);
      if (s.grantId) grants.add(s.grantId);
      out.push(s);
    }
  }
  const map = grantMap(stored);
  for (const grant of listGrants()) {
    if (map[grant.id] !== true || grants.has(grant.id)) continue;
    const host = grant.hosts[0];
    if (hosts.has(host)) continue;
    hosts.add(host);
    grants.add(grant.id);
    out.push(site(host, grant.label));
  }
  return out;
}

const storageOf = (chromeApi) => {
  const local = chromeApi?.storage?.local;
  if (typeof local?.get !== 'function' || typeof local?.set !== 'function') {
    throw siteError('error', 'storage unavailable');
  }
  return local;
};

const readStored = async (chromeApi) => {
  const stored = await storageOf(chromeApi).get([SITES_KEY, GRANTS_KEY]);
  return stored && typeof stored === 'object' ? stored : {};
};

/** The sites saved in this profile, plus grants left on from before the list existed. */
export async function readSites(chromeApi) {
  return sitesFrom(await readStored(chromeApi));
}

/** Whether a grant switch for this host and grant still has a site behind it. */
export function siteListed(sites, host, grantId) {
  return sites.some((s) => s.host === host && s.grantId === grantId);
}

export const serializeSites = (sites) => sites.map(({ host, label }) => ({ host, label }));

export const anyGrantOn = (map) => Object.entries(map).some(([id, v]) => v === true && getGrant(id));

export function withHandoffLock(lockManager, fn) {
  return lockManager ? lockManager.request(HANDOFF_LOCK, () => fn()) : fn();
}

async function mutate(chromeApi, options, fn) {
  const lockManager = options && Object.hasOwn(options, 'lockManager') ? options.lockManager : globalThis.navigator?.locks;
  try {
    return await withHandoffLock(lockManager, async () => {
      const stored = await readStored(chromeApi);
      return fn(stored, sitesFrom(stored));
    });
  } catch (e) {
    throw asSiteError(e);
  }
}

const findHost = (sites, host) => (typeof host === 'string' ? sites.find((s) => s.host === host.toLowerCase()) : undefined);

/** Save a new site, off. Resolves to the saved site. */
export async function addSite(chromeApi, { label, url } = {}, options) {
  const name = normalizeLabel(label);
  if (!name) throw siteError('invalidName');
  const parsed = normalizeSiteUrl(url);
  if (!parsed) throw siteError('invalidUrl');
  return mutate(chromeApi, options, async (stored, sites) => {
    const added = site(parsed.host, name);
    if (sites.some((s) => s.host === added.host || (added.grantId && s.grantId === added.grantId))) {
      throw siteError('duplicate');
    }
    if (sites.length >= MAX_SITES) throw siteError('limit');
    // Never switches a grant on; a leftover `false` stays false.
    await storageOf(chromeApi).set({ [SITES_KEY]: serializeSites([...sites, added]) });
    return added;
  });
}

/** Change a site's display name. Resolves to the updated site. */
export async function renameSite(chromeApi, host, label, options) {
  const name = normalizeLabel(label);
  if (!name) throw siteError('invalidName');
  return mutate(chromeApi, options, async (stored, sites) => {
    const target = findHost(sites, host);
    if (!target) throw siteError('error', 'site not found');
    const next = sites.map((s) => (s === target ? { ...s, label: name } : s));
    await storageOf(chromeApi).set({ [SITES_KEY]: serializeSites(next) });
    return { ...target, label: name };
  });
}

/**
 * Forget a site. A grant it carried is switched off in the same write, and
 * if no grant is left on, the cookie permission is given back. Resolves to
 * true when a site was removed, false when it was already gone.
 */
export async function removeSite(chromeApi, host, options) {
  return mutate(chromeApi, options, async (stored, sites) => {
    const target = findHost(sites, host);
    if (!target) return false;
    const update = { [SITES_KEY]: serializeSites(sites.filter((s) => s !== target)) };
    const map = { ...grantMap(stored) };
    if (target.grantId && Object.hasOwn(map, target.grantId)) {
      map[target.grantId] = false;
      update[GRANTS_KEY] = map;
    }
    await storageOf(chromeApi).set(update);
    if (target.grantId && !anyGrantOn(map)) {
      const permissions = chromeApi.permissions;
      try {
        if (typeof permissions?.remove === 'function') {
          const removed = await permissions.remove({ permissions: ['cookies'] });
          if (!removed && typeof permissions.contains === 'function'
              && await permissions.contains({ permissions: ['cookies'] })) throw new Error('still granted');
        }
      } catch {
        throw siteError('revokeError');
      }
    }
    return true;
  });
}
