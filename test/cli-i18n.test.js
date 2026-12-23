import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseLanguageArgs } from '../src/lib/i18n.js';
import { runCli as runHandoff } from '../src/handoff/cli.js';
import { cliMessages } from '../src/locales/cli.js';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const runCli = (args) => spawnSync(process.execPath, [cliPath, ...args], {
  encoding: 'utf8',
  timeout: 10_000,
  env: { ...process.env, HUASHU_CHROME_LANG: 'en' },
});

test('help accepts --lang before the command and displays both locales', () => {
  const en = runCli(['--lang', 'en']);
  assert.equal(en.status, 0, en.stderr);
  assert.match(en.stdout, /One-step setup/);
  assert.match(en.stdout, /Configuration directory/);
  assert.doesNotMatch(en.stdout, /配置目录/);

  const zh = runCli(['--lang=zh-CN']);
  assert.equal(zh.status, 0, zh.stderr);
  assert.match(zh.stdout, /一键安装/);
  assert.match(zh.stdout, /配置目录/);
  assert.doesNotMatch(zh.stdout, /One-step setup/);
});

test('extension instructions accept --lang after the command in both locales', () => {
  const en = runCli(['extension', '--lang', 'en']);
  assert.equal(en.status, 0, en.stderr);
  assert.match(en.stdout, /One-click from the Chrome Web Store/);
  assert.match(en.stdout, /chrome:\/\/extensions/);
  assert.match(en.stdout, /Finder \/ File Explorer/);
  assert.doesNotMatch(en.stdout, /商店一键装/);

  const zh = runCli(['extension', '--lang=zh-CN']);
  assert.equal(zh.status, 0, zh.stderr);
  assert.match(zh.stdout, /商店一键装/);
  assert.match(zh.stdout, /chrome:\/\/extensions/);
  assert.match(zh.stdout, /访达 \/ 资源管理器/);
  assert.doesNotMatch(zh.stdout, /One-click from the Chrome Web Store/);
});

test('invalid --lang exits cleanly on stderr without running a command', () => {
  for (const args of [['--lang', 'fr', 'doctor'], ['doctor', '--lang']]) {
    const result = runCli(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Invalid --lang value/);
  }
});

test('language parsing leaves JSON command arguments unchanged', () => {
  const payload = '{"domain":"example.com","save":"note"}';
  for (const argv of [
    ['call', '--lang', 'zh-CN', 'learnings', payload],
    ['call', 'learnings', payload, '--lang', 'zh-CN'],
  ]) {
    const parsed = parseLanguageArgs(argv);
    assert.deepEqual(parsed.args, ['call', 'learnings', payload]);
    assert.equal(parsed.locale, 'zh-CN');
  }
});

// The real CLI hands run/grants a bridge-readiness hook. Everything is injected
// here: no bridge, socket or process is started.
test('run and grants make the bridge ready only after their arguments are valid', async () => {
  const sink = () => { let text = ''; return { stream: { write: (s) => { text += s; return true; } }, get text() { return text; } }; };
  const order = [];
  const deps = (extra = {}) => ({
    ensureBridge: async () => { order.push('ready'); },
    getStatus: async () => { order.push('status'); return { profiles: [] }; },
    getSession: async () => { order.push('session'); return { cookies: [], origins: [], profile: { instanceId: 'abcdef123456', name: 'p' }, grant: 'g' }; },
    stdout: sink().stream, stderr: sink().stream, ...extra,
  });

  for (const [cmd, argv] of [['grants', ['--bogus']], ['grants', ['--profile']], ['run', []], ['run', ['--grant']], ['run', ['--grant', 'g', '--format', 'nope']], ['run', ['--grant', 'g', '--']]]) {
    order.length = 0;
    assert.equal(await runHandoff(cmd, argv, deps()), 1, `${cmd} ${argv.join(' ')}`);
    assert.deepEqual(order, [], `${cmd} ${argv.join(' ')} must not start the bridge`);
  }

  order.length = 0;
  assert.equal(await runHandoff('grants', ['--json'], deps()), 0);
  assert.deepEqual(order, ['ready', 'status']);

  // A readiness failure is left to the connect that follows to report.
  order.length = 0;
  const err = sink();
  assert.equal(await runHandoff('grants', [], deps({ ensureBridge: async () => { order.push('ready'); throw new Error('raw detail'); }, stderr: err.stream })), 0);
  assert.deepEqual(order, ['ready', 'status']);
  assert.doesNotMatch(err.text, /raw detail/);

  // Injected callers that pass no hook (the existing handoff tests) start nothing.
  order.length = 0;
  const { ensureBridge, ...noHook } = deps();
  assert.equal(await runHandoff('grants', [], noHook), 0);
  assert.deepEqual(order, ['status']);
});

test('doctor bridge guidance exists in both locales with the same placeholders', () => {
  for (const key of ['bridgeChecking', 'bridgeCouldNotStart', 'bridgeStartDetails', 'waitingForExtension', 'probeClosed', 'probeBadReply', 'probeRejected', 'probeRejectedCode']) {
    const en = cliMessages.en[key];
    const zh = cliMessages['zh-CN'][key];
    assert.equal(typeof en, 'string', `English missing: ${key}`);
    assert.equal(typeof zh, 'string', `Chinese missing: ${key}`);
    const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    assert.deepEqual(vars(zh), vars(en), key);
  }
  assert.match(cliMessages.en.bridgeStartDetails, /\{portCommand\}/);
  for (const gone of ['bridgeStarting', 'bridgeStalePid']) assert.equal(cliMessages.en[gone], undefined);
});
