import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderGuide, warmUpBridge, bridgeWarmupDisabled } from '../src/install.js';
import { createTranslator } from '../src/lib/i18n.js';
import installMessages from '../src/locales/install.js';

const template = fs.readFileSync(fileURLToPath(new URL('../src/guide.html', import.meta.url)), 'utf8');

test('installation guide translates every template placeholder in both locales', () => {
  const keys = [...template.matchAll(/\{\{t:([^}]+)\}\}/g)].map((match) => match[1]);
  assert.ok(keys.length > 50);
  for (const key of new Set(keys)) {
    assert.equal(typeof installMessages.en[key], 'string', `English translation missing: ${key}`);
    assert.equal(typeof installMessages['zh-CN'][key], 'string', `Chinese translation missing: ${key}`);
  }

  const english = renderGuide(template, { locale: 'en-US', version: '1.3.0', extensionId: 'abc123', siteCount: 8 });
  assert.match(english, /<html lang="en">/);
  assert.match(english, /The terminal setup is done/);
  assert.match(english, /8 tested site guides/);
  assert.match(english, /s\.textContent = "Copied"/);
  assert.doesNotMatch(english, /\{\{(?:t:|[A-Z_]+\}\})/);

  const chinese = renderGuide(template, { locale: 'zh-CN', version: '1.3.0', extensionId: 'abc123' });
  assert.match(chinese, /<html lang="zh-CN">/);
  assert.match(chinese, /终端那边已经配好了/);
  assert.match(chinese, /已复制/);
  assert.doesNotMatch(chinese, /\{\{(?:t:|[A-Z_]+\}\})/);
});

test('guide escapes agent-provided names and statuses in generated HTML', () => {
  const replacementTokens = ['$&', "$'", '$`'].join(' ');
  const escapedTokens = replacementTokens.replaceAll('&', () => '&amp;').replaceAll("'", () => '&#39;');
  const attack = `${replacementTokens} <img src=x onerror="alert(1)">&`;
  const status = `${replacementTokens} "><script>alert(2)</script>`;
  const html = renderGuide(template, {
    locale: 'en',
    rows: [{ name: attack, status, ok: false, written: false }],
  });

  assert.ok(html.includes(`${escapedTokens} &lt;img src=x onerror=&quot;alert(1)&quot;&gt;&amp;`));
  assert.ok(html.includes(`${escapedTokens} &quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;`));
  assert.ok(!html.includes(attack));
  assert.ok(!html.includes('<img src=x onerror="alert(1)">'));
  assert.ok(html.includes(`<span class="st">${escapedTokens} &quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;</span>`));
});

test('source values resembling guide placeholders remain literal', () => {
  const html = renderGuide(template, { locale: 'en', version: '{{AGENT_ROWS}}', rows: [
    { name: '{{AGENT_FOOT}} {{t:guideTitle}}', status: '{{VERSION}}', ok: true },
  ] });
  assert.ok(html.includes('<span class="nm">{{AGENT_FOOT}} {{t:guideTitle}}</span>'));
  assert.ok(html.includes('<span class="st">{{VERSION}}</span>'));
});

test('bridge warm-up reports readiness and hides untrusted failure detail in both locales', async () => {
  for (const locale of ['en', 'zh-CN']) {
    const tr = createTranslator(installMessages, locale);
    const lines = [];
    const log = (line) => lines.push(line);

    const info = await warmUpBridge({ tr, log, env: {}, ensure: async () => ({ pid: 7, port: 8899, token: 'secret-token' }) });
    assert.equal(info.port, 8899);
    assert.match(lines.join('\n'), /127\.0\.0\.1:8899/);
    assert.doesNotMatch(lines.join('\n'), /secret-token/);

    lines.length = 0;
    const failure = Object.assign(new Error('C:\\Users\\someone\\.huashu-chrome\\bridge.json token=abc'), { code: 'EADDRINUSE' });
    assert.equal(await warmUpBridge({ tr, log, env: {}, ensure: async () => { throw failure; } }), null);
    const text = lines.join('\n');
    assert.match(text, /EADDRINUSE/);
    assert.match(text, /huashu-chrome doctor/);
    assert.doesNotMatch(text, /token=abc|bridge\.json|someone/);

    lines.length = 0;
    await warmUpBridge({ tr, log, env: {}, ensure: async () => { throw Object.assign(new Error('x'), { code: 'not a <code>' }); } });
    assert.doesNotMatch(lines.join('\n'), /<code>/);
  }
  assert.equal(installMessages['zh-CN'].bridgeUnavailableHint.includes('doctor'), true);

  let called = 0;
  const tr = createTranslator(installMessages, 'en');
  assert.equal(await warmUpBridge({ tr, log: () => {}, env: { HUASHU_CHROME_BRIDGE_WARMUP: 'off' }, ensure: async () => { called++; } }), null);
  assert.equal(called, 0);
  assert.equal(bridgeWarmupDisabled({ HUASHU_CHROME_BRIDGE_WARMUP: ' Off ' }), true);
  assert.equal(bridgeWarmupDisabled({}), false);
  assert.equal(bridgeWarmupDisabled({ HUASHU_CHROME_BRIDGE_WARMUP: 'on' }), false);
});

// install() runs in a child whose home, AppData and temp directory are throwaway
// folders, with the bridge and browser replaced by recorders. Nothing here can
// touch the user's agent configuration, start a real bridge or open a browser.
const INSTALL_URL = pathToFileURL(fileURLToPath(new URL('../src/install.js', import.meta.url))).href;

function runInstall({ yes, agents = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huashu-install-test-'));
  try {
    const home = path.join(root, 'home');
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const [rel, body] of Object.entries(agents)) {
      const file = path.join(home, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }
    const script = `
      const { install } = await import(${JSON.stringify(INSTALL_URL)});
      const events = [];
      await install({
        yes: ${yes ? 'true' : 'false'}, locale: 'en',
        ensureBridge: async () => { events.push('bridge'); return { pid: 1, port: 8899, token: 't' }; },
        openGuide: (file) => { events.push('open'); },
      });
      process.stdout.write('\\nEVENTS ' + JSON.stringify(events) + '\\n');
    `;
    const env = {
      ...process.env,
      HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), XDG_CONFIG_HOME: path.join(home, '.config'),
      TMPDIR: tmp, TEMP: tmp, TMP: tmp, HUASHU_CHROME_HOME: path.join(root, 'huashu-home'),
    };
    delete env.HUASHU_CHROME_BRIDGE_WARMUP;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000, env });
    assert.equal(r.status, 0, r.stderr);
    const events = JSON.parse(/EVENTS (.*)$/m.exec(r.stdout)[1]);
    const files = Object.fromEntries(Object.keys(agents).map((rel) => [rel, fs.readFileSync(path.join(home, rel), 'utf8')]));
    return { stdout: r.stdout, events, files, guide: fs.existsSync(path.join(tmp, 'huashu-chrome', 'install.html')) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('install --dry-run never starts the bridge, writes a guide or opens a browser', () => {
  const cursor = JSON.stringify({ mcpServers: {} });
  const configured = JSON.stringify({ mcpServers: { 'huashu-chrome': { command: 'npx' } } });
  for (const agents of [{}, { '.cursor/mcp.json': cursor }, { '.cursor/mcp.json': configured }]) {
    const r = runInstall({ yes: false, agents });
    assert.deepEqual(r.events, [], JSON.stringify(agents));
    assert.equal(r.guide, false);
    assert.match(r.stdout, /--dry-run: preview only/);
    assert.doesNotMatch(r.stdout, /Local bridge/);
    assert.deepEqual(r.files, agents, 'dry-run must not change configuration files');
  }
});

test('a real install warms the bridge before opening the guide, including when nothing needs writing', () => {
  const configured = JSON.stringify({ mcpServers: { 'huashu-chrome': { command: 'npx' } } });
  for (const agents of [{}, { '.cursor/mcp.json': JSON.stringify({ mcpServers: {} }) }, { '.cursor/mcp.json': configured }]) {
    const r = runInstall({ yes: true, agents });
    assert.deepEqual(r.events, ['bridge', 'open'], JSON.stringify(agents));
    assert.equal(r.guide, true);
    assert.match(r.stdout, /Running on 127\.0\.0\.1:8899/);
    assert.ok(r.stdout.indexOf('Local bridge') < r.stdout.search(/Guide(:| generated)/), 'bridge status comes before the guide line');
  }
});
