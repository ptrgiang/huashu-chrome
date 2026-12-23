// 与桥的长连接住在这里，不在 service worker 里。
//
// 为什么要搬：MV3 的 SW 空闲 30 秒就被回收，实测一条连接的存活中位数只有
// 106 秒、一晚上断开 111 次。每断一次，桥那侧看到的是「扩展没了」，
// 接下来最长 30 秒（一个 alarm 周期）所有命令都回 NO_EXTENSION——
// 而真实情况只是「还没轮到重连」。桥侧的排队缓冲能盖住大部分，
// 盖不住的那部分就是用户看到的「经常断联」。
//
// offscreen 文档不受那条 30 秒空闲规则管，socket 一直挂着，桥基本上
// 再也看不到扩展掉线。SW 该被回收还是被回收——收到命令时，
// 这边一条 runtime 消息就能把它叫醒，这是 MV3 明确支持的唤醒路径。
//
// 分工写死：这个文件不认识任何一条命令，只管连接、心跳、转发。
// 页面解析、tab 槽、CDP 全都在 SW 那边，一行都不搬过来。
//
// ⚠️ offscreen 文档拿不到扩展 API —— 只有 chrome.runtime 的消息通道能用。
// chrome.storage、chrome.runtime.getManifest() 在这里全是 undefined，
// 按 service worker 的习惯写会当场 TypeError，而且这个文件一炸就等于
// 整个扩展失联（踩过：`chrome.runtime.getManifest is not a function`）。
// 所以握手要用的身份（扩展 id、版本号）一律问 SW 要，连接状态也回报给 SW 去存。

const PORTS = [8899, 8900, 8901, 8902, 8903];
const PING_MS = 15000;          // 留足余量：30 秒空闲线，20 秒太贴边
const PROBE_MS = 1500;
const IDENTITY_MS = 2000;       // 问 SW 要身份最多等这么久，等不到就用上次的
const MIN_BACKOFF = 250;
// 退避封顶 4 秒，不是以前的 15 秒：CLI 起桥后只等扩展 8 秒，
// 桥晚到时（开机、首装、手动起桥）15 秒的退避意味着 CLI 必然先报「扩展没连上」。
// 失败的本地连接几乎没有代价（端口没人听就当场拒绝），4 秒一轮很便宜。
const MAX_BACKOFF = 4000;
const DEAD_MS = 45000;          // 三个心跳周期一声不吭 = 这条连接已经死了
const GATE_MS = 1000;           // 探门的 HTTP 请求最多等这么久
const UNGATED_EVERY = 60000;    // 探门从没拿到过任何 HTTP 回应时，最多这么久才盲连一轮

let ws = null;
let pingTimer = null;
let retryTimer = null;
let retryDelay = 0;
let attempt = null;             // 正在进行的那一轮连接（单飞）：kick 并入它，而不是当场回「没连上」
let lastRx = 0;                 // 最近一次从桥收到**任何**东西的时刻（含 pong）
let lastTick = 0;               // 心跳定时器上一次跑到的时刻——判「机器睡过一觉」用
let bridgeVersion = '';         // welcome 里桥报的版本，popup 要显示、SW 要比对
let lastError = '';             // 上一轮为什么没连上：'unreachable' 桥够不着 / 'identity' SW 没给身份
let reported = null;            // 上一次报给 SW 的连接状态；只报变化，别每轮失败都把 SW 叫醒
let identityCache = null;       // SW 正忙或刚被回收时，用上一次拿到的身份照样能连
let fetchWorks = false;         // 探门的 fetch 拿到过 HTTP 回应（任何状态码）= 这个环境里探门可信
let lastUngated = Date.now();   // 上一次盲连（不探门直接开 WebSocket）的时刻；从文档加载起算

const post = (m) => chrome.runtime.sendMessage(m).catch(() => { /* SW 正在起来，下一条会到 */ });

// 判活不看 readyState（半开时它照样是 1），看最近有没有收到对面的东西
const fresh = () => ws?.readyState === 1 && Date.now() - lastRx <= DEAD_MS;

// 关一条不要了的 socket：先摘掉处理器再关。不摘的话，它迟到的 onclose
// 会把**新**连接的状态改成「断了」、再排一轮重连——旧连接把新赢家顶掉。
function discard(sock) {
  if (!sock) return;
  sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null;
  try { sock.close(); } catch { /* 已经废了 */ }
}

function clearRetry() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleReconnect() {
  if (retryTimer) return;
  retryDelay = retryDelay ? Math.min(retryDelay * 2, MAX_BACKOFF) : MIN_BACKOFF;
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, retryDelay);
}

// 握手要用的身份只有 SW 拿得到，问它要。要不到就不连——顶着一个假身份连上去，
// 桥会记下一个错的扩展版本，而版本比对正是「改了代码忘记重载」的唯一探针。
// 但要**限时**：SW 正在起来时这条消息可能迟迟不回，整轮连接不能挂在它上面。
// 限时到了就用上一次拿到的身份（同一个文档生命周期里它不会变）。
function askIdentity() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(t); resolve(r?.extId ? r : identityCache); };
    const t = setTimeout(() => finish(null), IDENTITY_MS);
    chrome.runtime.sendMessage({ __hcBridge: 'identity' }).then((r) => {
      if (r?.extId) identityCache = r;
      finish(r);
    }, () => finish(null));
  });
}

// 先探门，再握手。
//
// 真机上踩出来的：Chrome 比桥早起 20 秒、另外四个端口里有一个「接受连接却一声不吭」，
// 每轮五条 WebSocket 握手全失败——Chromium 会对反复失败的 WebSocket 握手限流，
// 于是退避虽然只有 4 秒，桥起来以后 21 秒还没连上，30 秒左右才接上。
//
// 所以先用一条普通的 HTTP GET 问一下：桥用的 ws 库对不带 Upgrade 的请求一律回
// 426 Upgrade Required（老版本的 ws 也是），回 426 的端口才值得开 WebSocket。
// 不带凭据、不走缓存、不跟重定向、限时，只看状态码，body 当场丢掉，什么都不留。
// 端口没人听 / 别的程序占着不回话 / 回了别的状态码，都不开 WebSocket——
// 失败的握手从每轮五条降到零。
//
// 返回 'ws'（可以握手）/ 'other'（有 HTTP 回应但不是桥）/ 'down'（没回应）。
// 没有 fetch 的环境直接放行，退回原来的直连。
function gate(port, aborts) {
  if (typeof fetch !== 'function') return Promise.resolve('ws');
  return new Promise((resolve) => {
    let done = false;
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      aborts.delete(stop);
      resolve(v);
    };
    const stop = () => { try { ctl?.abort(); } catch { /* 已经结束 */ } finish('down'); };
    aborts.add(stop);
    const t = setTimeout(stop, GATE_MS);
    let req;
    try {
      req = fetch(`http://127.0.0.1:${port}/`, {
        method: 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
        referrerPolicy: 'no-referrer', signal: ctl?.signal,
      });
    } catch { return finish('down'); }
    Promise.resolve(req).then((res) => {
      fetchWorks = true;
      try { res.body?.cancel?.()?.catch?.(() => {}); } catch { /* 不要 body */ }
      finish(res.status === 426 ? 'ws' : 'other');
    }, () => finish('down'));
  });
}

// 五个端口**并行**：探门和握手都是。**第一个**握上手的当场收下，不等其余的。
// 以前是 allSettled：桥早在 8899 上回了 welcome，也要等某个被别的程序占着、
// 一声不吭的端口熬满 1.5 秒超时才算完——开机时最常见的就是这种慢。
// 其余的探针当场关掉、没回来的探门当场中止：留着的话桥那边会看到多余的扩展连接，
// 而同一个实例「后来者顶替前一个」，会把刚收下的这条踢掉。
//
// 收下是**同步**的，就在 welcome 的那个回调里：桥在 welcome 之后紧接着就推
// 在线会话名单，而扩展要靠那份名单判断标签页归属。只要处理器在同一拍里换好，
// 后面到的每一条都直接走正式处理器，一条也丢不了（以前要靠缓冲补这段窗口）。
//
// ungated：跳过探门直接握手。只在探门从没拿到过任何 HTTP 回应时、限频地做——
// 那说明 fetch 在这个环境里可能被拦着，不能让它把连接永远挡在门外。
function race(hello, ungated) {
  return new Promise((resolve) => {
    const live = new Set();
    const aborts = new Set();
    let pending = PORTS.length;
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      for (const s of live) discard(s);
      live.clear();
      for (const stop of [...aborts]) stop();
      resolve(ok);
    };
    const settle = () => { if (--pending === 0) finish(false); };
    const dial = (port) => {
      let sock;
      try { sock = new WebSocket(`ws://127.0.0.1:${port}`); } catch { return settle(); }
      live.add(sock);
      let over = false;
      const lose = () => {
        if (over) return;
        over = true;
        clearTimeout(t);
        live.delete(sock);
        discard(sock);
        settle();
      };
      const t = setTimeout(lose, PROBE_MS);
      sock.onopen = () => { try { sock.send(JSON.stringify(hello)); } catch { lose(); } };
      sock.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return lose(); }
        if (done || msg?.type !== 'welcome') return lose();
        over = true;
        clearTimeout(t);
        live.delete(sock);
        adopt(sock, msg);
        finish(true);
      };
      sock.onerror = lose;
      sock.onclose = lose;
    };
    for (const port of PORTS) {
      if (ungated) { dial(port); continue; }
      gate(port, aborts).then((v) => {
        if (done) return;
        if (v === 'ws') dial(port);
        else settle();
      });
    }
  });
}

function adopt(sock, welcome) {
  if (ws && ws !== sock) discard(ws);
  ws = sock;
  retryDelay = 0;
  clearRetry();
  lastError = '';
  lastRx = Date.now();      // 看门狗的起点：刚握完手，算收到过
  bridgeVersion = String(welcome?.bridge || '');
  const deliver = (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'pong') return;              // 心跳回执，收到本身就是目的
    // 桥主动探活（静默 50 秒后它会先问一声再杀）——回一声就行，不必吵醒 SW
    if (msg.type === 'ping') { if (sock.readyState === 1) sock.send(JSON.stringify({ type: 'pong' })); return; }
    post({ __hcBridge: 'in', msg });              // 其余全部丢给 SW，它才认识命令
  };
  // 每个处理器先认一下「我还是不是当前那条」——被替换掉的旧连接一句话都不许再说
  sock.onmessage = (e) => { if (ws !== sock) return; lastRx = Date.now(); deliver(e.data); };
  sock.onclose = () => { if (ws !== sock) return; ws = null; stopPing(); setStatus(false); scheduleReconnect(); };
  sock.onerror = () => { /* onclose 会跟着来，在那儿统一处理 */ };
  startPing();
  setStatus(true);
  post({ __hcBridge: 'up', bridge: welcome?.bridge });
}

// 一轮连接，有界：身份最多 2 秒 + 探门最多 1 秒 + 握手最多 1.5 秒。
// manual：用户点了「重连」——探门不可信时允许立刻盲连一轮，不等限频。
async function attemptOnce(manual) {
  // 手上那条不新鲜了（半开）：别让它挡住重连，摘掉换新的
  if (ws) { discard(ws); ws = null; stopPing(); }
  const who = await askIdentity();
  if (!who) { lastError = 'identity'; setStatus(false); scheduleReconnect(); return false; }
  const hello = {
    type: 'hello',
    role: 'extension',
    extId: who.extId,
    version: who.version,
    // 桥按实例区分连接，靠这两个字段：同 instanceId = 同一个 Chrome 断线重连，
    // 该顶掉旧连接；不同 = 另一个 Chrome，该并存。headless 的那个不抢主。
    instanceId: who.instanceId,
    // 用户起的 profile 名字（侧栏里设）。多 profile 时 agent 靠它分清账号
    profileLabel: who.profileLabel || '',
    loadedAt: who.loadedAt || null,
    headless: !!who.headless,
    chrome: (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1],
    v: 1,
  };
  const ungated = typeof fetch === 'function' && !fetchWorks
    && (manual || Date.now() - lastUngated >= UNGATED_EVERY);
  if (ungated) lastUngated = Date.now();
  if (await race(hello, ungated)) return true;
  lastError = 'unreachable';
  setStatus(false);
  scheduleReconnect();
  return false;
}

// 单飞：同一时刻只有一轮在跑。正在连的时候再来一次（kick、看门狗、重试定时器），
// 拿到的是同一个 promise——等它的结果，而不是当场回「没连上」。
// 新的一轮会取消已经排着的重试：手动/启动/alarm 的 kick 要立刻试，不排队。
function connect(manual = false) {
  if (fresh()) return Promise.resolve(true);
  if (attempt) return attempt;
  clearRetry();
  attempt = attemptOnce(manual).catch(() => {
    lastError = lastError || 'unreachable';
    scheduleReconnect();
    return false;
  }).finally(() => { attempt = null; });
  return attempt;
}

// 心跳必须**验回音**，只发不验等于没发。
//
// 踩出来的：8-31 15:46 桥记下「扩展断开」，直到 17:25 用户手动重载扩展才恢复，
// 中间 99 分钟一次重连都没发生。死法是半开——offscreen 被浏览器冻结、或系统
// 睡醒后本地网络栈换了代，桥那侧的 socket 已经关了，这侧的 readyState 却
// 还停在 1，`ws.send()` 也不报错。于是 onclose 永远不来，scheduleReconnect
// 永远不触发，而 connect() 开头那句 `if (ws?.readyState <= 1) return`
// 把所有重连尝试原地挡掉。扩展看着一切正常，桥那边已经判它死了。
//
// 所以判据不能是 readyState（它只反映本地对 socket 的记忆），只能是
// 「最近还收到过对面的东西吗」。桥收到 ping 一定回 pong，45 秒里三次
// 都没回音，这条连接就当死的处理：主动 close 掉，让重连链跑起来。
//
// 但看门狗认的是**墙钟差**，而墙钟差在机器睡过一觉之后是假的：9-2 上午 bridge.log
// 里 9 次「静默超时」逐条对上了 pmset 的暗唤醒记录——定时器在睡眠里根本没跑，
// 醒来第一拍 Date.now() - lastRx 必然超过 45 秒，于是连接被自己判死、断一次、
// 再重连一次，桥那侧同时也在杀。判据加一条：这一拍离上一拍超过两个周期，说明
// 中间睡过，那就先把 lastRx 当成现在、立刻发一条 ping 去验，别急着杀。
function startPing() {
  stopPing();
  lastTick = Date.now();
  pingTimer = setInterval(() => {
    const now = Date.now();
    const slept = now - lastTick > PING_MS * 2;
    lastTick = now;
    if (ws?.readyState !== 1) return void connect();
    if (slept) {
      lastRx = now;                                  // 睡过：重新起算，下一拍再看回音
      try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* onclose 会来 */ }
      return;
    }
    if (now - lastRx > DEAD_MS) {
      discard(ws);
      ws = null;
      stopPing();
      setStatus(false);
      retryDelay = 0;
      return void connect();
    }
    try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* onclose 会来 */ }
  }, PING_MS);
}
function stopPing() {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
}

// SW 随时会被回收，所以连接状态不能只活在这个文件的内存里——它醒来
// 第一件事就是问「现在连上了吗」，而那时它自己什么都不记得。
// 但 chrome.storage 在 offscreen 里够不着，只能回报给 SW，由它去落盘。
// 只报变化：桥没起的时候每 4 秒失败一轮，每轮都发一条会把 SW 一直吵醒。
function setStatus(connected) {
  if (reported === connected) return;
  reported = connected;
  post({ __hcBridge: 'status', connected });
}

chrome.runtime.onMessage.addListener((m, _s, sendResponse) => {
  if (m?.__hcBridge === 'out') {                    // SW 要往桥上发一条（res / event）
    if (ws?.readyState === 1) ws.send(JSON.stringify(m.msg));
    sendResponse({ sent: ws?.readyState === 1 });
    return true;
  }
  // 同上：readyState 只是本地对 socket 的记忆，半开时它照样是 1。
  // 把新鲜度一起算进去，SW 才不用等看门狗那 45 秒就能识破。
  // kick 的回话**也**得算新鲜度：以前它裸看 readyState，半开时回「连着呢」，
  // SW 的自愈 alarm 信了它就再也不走兜底——那是一条无限期的死路。
  const state = () => ({ connected: fresh(), lastRx, bridge: bridgeVersion, error: fresh() ? '' : lastError });
  if (m?.__hcBridge === 'status') {
    sendResponse(state());
    return true;
  }
  // popup 点了「重连」、SW 启动/安装、alarm 自愈：立刻试，不等退避；
  // 正在连就等这一轮的结果（有界，几秒内必回），SW 据此判断要不要自己顶上。
  if (m?.__hcBridge === 'kick') {
    retryDelay = 0;
    connect(!!m.manual).then(() => sendResponse(state()), () => sendResponse(state()));
    return true;
  }
  return false;
});

connect();
