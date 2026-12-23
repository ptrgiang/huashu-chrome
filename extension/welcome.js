// 首装欢迎页：实时探测本地端，连上就变绿。
// 从商店装好扩展的人，以前落地后什么引导都看不到——终端那条路的引导页他根本没见过。
//
// 商店版（manifest 带 update_url）指向 npm 上的正式包；手动加载的本 fork 构建
// 要装本 fork 的本地端（npx @latest 是上游，不含这里的修复）。打开时若断着，
// 先请求一次立即重连；仍断着就告诉用户怎么在终端拉起本地端。

import { localizeDocument, t } from './i18n.js';

localizeDocument();

const $ = (id) => document.getElementById(id);
const STORE_BUILD = 'update_url' in chrome.runtime.getManifest();
const CMD = STORE_BUILD
  ? { install: 'npx -y huashu-chrome@latest install', doctor: 'npx huashu-chrome doctor' }
  : { install: 'node src/cli.js install', doctor: 'node src/cli.js doctor', doctorCli: 'huashu-chrome doctor' };

$('cmd').textContent = CMD.install;
$('doctorCmd').textContent = CMD.doctor;
if (!STORE_BUILD) $('step2Before').textContent = t('welcome_step2_fork_before_node');

function wireCopy(btn, text) {
  btn.setAttribute('aria-label', t('panel_copy_command', [text()]));
  btn.onclick = async () => {
    try { await navigator.clipboard.writeText(text()); btn.textContent = t('welcome_copied'); } catch { btn.textContent = t('welcome_copy_manual'); }
    setTimeout(() => { btn.textContent = t('welcome_copy'); }, 1600);
  };
}
wireCopy($('copy'), () => $('cmd').textContent);
wireCopy($('copy2'), () => $('say').textContent);
$('copy2').removeAttribute('aria-label');

// 断开时怎么拉起本地端：打开已配置的 MCP 客户端会启动它，doctor 是另一条路。
const restart = STORE_BUILD
  ? [{ cmd: CMD.doctor }]
  : [{ label: t('panel_cmd_if_cli'), cmd: CMD.doctorCli }, { label: t('panel_cmd_in_fork'), cmd: CMD.doctor }];
for (const { label, cmd } of restart) {
  if (label) {
    const l = document.createElement('div');
    l.className = 'cmd-label';
    l.textContent = label;
    $('offlineCmds').append(l);
  }
  const row = document.createElement('div');
  row.className = 'cmd';
  const code = document.createElement('code');
  code.textContent = cmd;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = t('welcome_copy');
  wireCopy(btn, () => cmd);
  row.append(code, btn);
  $('offlineCmds').append(row);
}

const ask = (msg) => chrome.runtime.sendMessage(msg).catch(() => null);
let connecting = null;
// 同一时刻只发一个 connect。
const connectNow = () => (connecting ||= ask({ __hcPopup: 'connect' }).finally(() => { connecting = null; }));

let autoTried = false;
let done = false;
let running = false;
let timer = null;

function showConnected(r) {
  done = true;
  clearTimeout(timer);
  $('offline').hidden = true;
  $('step2').classList.add('done');
  document.querySelector('#step2 .n').textContent = '✓';
  $('live').classList.add('ok');
  $('livetxt').textContent = t('welcome_connected', [`v${r.bridge || '?'}`]);
}

async function poll() {
  if (done || running) return;
  running = true;
  clearTimeout(timer);
  try {
    let r = await ask({ __hcPopup: 'status' });
    if (!r?.connected && !autoTried) {
      autoTried = true;
      $('livetxt').textContent = t('welcome_connecting');
      r = (await connectNow()) || r;
    }
    if (r?.connected) { showConnected(r); return; }
    $('livetxt').textContent = t('welcome_waiting_for_connection');
    $('offline').hidden = false;
  } finally {
    running = false;
    if (!done) timer = setTimeout(poll, 2000);
  }
}

// 本地端一连上 background 就写 bridgeConnected：不等下一拍，马上复查。
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.bridgeConnected?.newValue === true) void poll();
});

poll();
