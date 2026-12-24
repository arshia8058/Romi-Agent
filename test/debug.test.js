// Regression tests from the 0.2.1 debug/audit pass. Each test names the bug
// it guards; all were reproduced before fixing.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const http = require('http');
const { Store } = require('../dist/db');
const { Gateway } = require('../dist/gateway');
const { Telegram } = require('../dist/telegram');
const { classifyCommand } = require('../dist/system');
const { toAnthropic, toGemini, fromOpenAI, normalizeEndpoint } = require('../dist/providers');
const { pickRelease, cmpVersion } = require('../dist/backup');
const { fetchGuarded, getBrowser } = require('../dist/browser');
const { TOOLS, isSensitive } = require('../dist/tools');
const { systemdUnit } = require('../dist/installer');
const { runAgentTask, cancelTask } = require('../dist/agent');
const { mockTelegram, mockOpenAI, FAKE_TOKEN, ADMIN, msg, callback } = require('./mock');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'romi-debug-'));
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));

async function gatewayWithMocks() {
  const tg = await mockTelegram(); const ai = await mockOpenAI();
  process.env.ROMI_TELEGRAM_API_BASE = tg.base;
  const store = new Store(tmp());
  store.kvSet('bot_token_enc', store.box.encrypt(FAKE_TOKEN));
  store.kvSet('admin_user_id', String(ADMIN));
  const gw = new Gateway(store);
  return { tg, ai, store, gw, cleanup: () => { tg.server.close(); ai.server.close(); store.close(); } };
}

test('update: prereleases are found (releases/latest excludes them) + semver compare', () => {
  const rel = (tag) => ({ tag_name: tag, assets: [
    { name: 'romi-agent-linux-x64', browser_download_url: 'https://x/' + tag + '/romi-agent-linux-x64' },
    { name: 'romi-agent-linux-x64.tar.xz', browser_download_url: 'https://x/' + tag + '/romi-agent-linux-x64.tar.xz' },
    { name: 'SHA256SUMS', browser_download_url: 'https://x/' + tag + '/SHA256SUMS' }] });
  const info = pickRelease([rel('v0.1.0-preview'), rel('v0.2.0-preview'), rel('v0.10.0-preview')], 'x64');
  assert.strictEqual(info.latest, '0.10.0-preview'); // numeric, not lexical
  assert.ok(info.url.endsWith('/romi-agent-linux-x64'));
  assert.ok(cmpVersion('0.2.1-preview', '0.2.0-preview') > 0);
  assert.ok(cmpVersion('0.2.0', '0.2.0-preview') > 0);
  assert.strictEqual(pickRelease([{ tag_name: 'v9.9.9', draft: true, assets: [] }], 'x64'), null);
});

test('approval: fast tap during send is not lost (race)', async () => {
  const { store, gw, cleanup } = await gatewayWithMocks();
  try {
    gw.tg = { send: async (chat, text, kb) => {
        if (!kb) return 1;
        const aid = kb[0][0].callback_data.slice(5);
        gw.handle(callback('appr:' + aid)); // tap before requestApproval returns
        return 1;
      }, answerCallback: async () => {} };
    const res = await Promise.race([gw.requestApproval('task_x', 'shell_run', '{}'),
      new Promise(r => setTimeout(() => r('timeout'), 2000))]);
    assert.strictEqual(res, true);
  } finally { cleanup(); }
});

test('telegram send: empty text and surrogate-pair chunk boundary', async () => {
  const tg = await mockTelegram();
  try {
    const t = new Telegram(FAKE_TOKEN, tg.base);
    await t.send(ADMIN, '');
    assert.strictEqual(tg.lastText(), '(empty)');
    await t.send(ADMIN, 'x'.repeat(3999) + '😀'.repeat(10));
    const chunks = tg.sent.slice(-2).map(s => s.text);
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunks[0]), 'chunk must not end with lone surrogate');
    assert.strictEqual(chunks.join(''), 'x'.repeat(3999) + '😀'.repeat(10));
  } finally { tg.server.close(); }
});

test('providers: anthropic/gemini merge tool results; openai array content + object args', () => {
  const msgs = [{ role: 'user', content: 'hi' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'x', args: {} }, { id: 'b', name: 'y', args: {} }] },
    { role: 'tool', content: 'r1', toolCallId: 'a', name: 'x' },
    { role: 'tool', content: 'r2', toolCallId: 'b', name: 'y' }];
  const a = toAnthropic({ model: 'm' }, msgs, []).messages;
  assert.strictEqual(a.length, 3);
  assert.strictEqual(a[2].content.length, 2); // both tool_results in ONE user message
  const g = toGemini({ model: 'm' }, msgs, []).contents;
  assert.strictEqual(g.length, 3);
  assert.strictEqual(g[2].parts.length, 2);
  const o = fromOpenAI({ choices: [{ message: { content: [{ type: 'text', text: 'he' }, { type: 'text', text: 'llo' }],
    tool_calls: [{ function: { name: 'f', arguments: { k: 1 } } }] } }] });
  assert.strictEqual(o.content, 'hello');
  assert.deepStrictEqual(o.toolCalls[0].args, { k: 1 });
  assert.ok(o.toolCalls[0].id);
});

test('classifyCommand: secret files and rm need approval', () => {
  for (const argv of [['cat', '/opt/romi-agent/master.key'], ['cat', '/home/u/.ssh/id_ed25519'],
    ['cat', '.env'], ['sqlite3', 'romi.db', '.tables'], ['rm', 'important.txt'],
    ['cp', '/root/.ssh/config', '/tmp/x']])
    assert.strictEqual(classifyCommand(argv).dangerous, true, argv.join(' '));
  assert.strictEqual(classifyCommand(['cat', 'README.md']).dangerous, false);
});

test('normalizeEndpoint: scheme + suffix paste mistakes', () => {
  assert.strictEqual(normalizeEndpoint('api.example.com/v1'), 'https://api.example.com/v1');
  assert.strictEqual(normalizeEndpoint('127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');
  assert.strictEqual(normalizeEndpoint('localhost:1234/v1/'), 'http://localhost:1234/v1');
  assert.strictEqual(normalizeEndpoint('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1');
  assert.strictEqual(normalizeEndpoint('https://api.example.com/v1/models'), 'https://api.example.com/v1');
});

test('addprovider: endpoint without scheme works; api-key message deleted', async () => {
  const { tg, ai, store, gw, cleanup } = await gatewayWithMocks();
  try {
    await gw.handle(msg('/addprovider'));
    await gw.handle(callback('prov:custom'));
    const host = ai.base.replace('http://', ''); // 127.0.0.1:port/v1, no scheme
    await gw.handle(msg(host + '/chat/completions'));
    await gw.handle(msg('sk-test-key'));
    assert.ok(tg.methods.includes('deleteMessage'), 'key message deleted: ' + tg.methods.join(','));
    assert.ok(tg.allText().includes('Pick default model'), tg.allText());
    await gw.handle(callback('model:0'));
    assert.ok(tg.lastText().includes('Provider saved'), tg.lastText());
    assert.strictEqual(store.listProviders()[0].base_url, ai.base);
  } finally { cleanup(); }
});

test('settings bounds + monitor_enabled validation; unauthorized ID hint throttled', async () => {
  const { tg, gw, cleanup } = await gatewayWithMocks();
  try {
    await gw.handle(msg('/settings max_steps 999999'));
    assert.ok(tg.lastText().includes('max is 200'), tg.lastText());
    await gw.handle(msg('/settings monitor_enabled yes'));
    assert.ok(tg.lastText().includes('must be 0 or 1'), tg.lastText());
    await gw.handle(msg('/settings workspace_roots [1,2]'));
    assert.ok(tg.lastText().includes('array of strings'), tg.lastText());
    const before = tg.sent.length;
    await gw.handle(msg('hello', 555000111));
    await gw.handle(msg('hello again', 555000111));
    const replies = tg.sent.slice(before);
    assert.strictEqual(replies.length, 1, 'unauthorized replies throttled');
    assert.ok(replies[0].text.includes('555000111'), replies[0].text);
  } finally { cleanup(); }
});

test('removeprovider asks for confirmation first', async () => {
  const { tg, store, gw, cleanup } = await gatewayWithMocks();
  try {
    const pid = store.addProvider('openai', 'OpenAI', 'https://api.openai.com/v1', 'sk-test', 'm', ['m'], 'connected');
    await gw.handle(callback('rmprov:' + pid));
    assert.ok(store.getProvider(pid), 'not deleted before confirm');
    assert.ok(tg.lastText().includes('Remove provider'));
    await gw.handle(callback('rmprovok:' + pid));
    assert.ok(!store.getProvider(pid), 'deleted after confirm');
  } finally { cleanup(); }
});

test('file_read: capped read of a large file', async () => {
  const store = new Store(tmp());
  try {
    const big = path.join(store.p.workspace, 'big.log');
    fs.writeFileSync(big, 'y'.repeat(3 * 1048576));
    const tool = TOOLS.find(t => t.name === 'file_read');
    const out = await tool.run({ path: big, max_bytes: 1000 }, { store, taskId: 't', userId: '1',
      requestApproval: async () => true, onProgress: () => {} });
    assert.ok(out.length < 2000, 'output capped: ' + out.length);
    assert.ok(out.includes('showing first 1000'), out.slice(-120));
  } finally { store.close(); }
});

test('web_read fallback: redirect into private address is refused', async () => {
  const target = http.createServer((req, res) => { res.end('secret internal'); });
  const tPort = await listen(target);
  const redir = http.createServer((req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${tPort}/admin` }); res.end();
  });
  const rPort = await listen(redir);
  try {
    // fetchGuarded receives an already-validated start URL in production;
    // here the local start stands in for a public URL that redirects inward.
    await assert.rejects(fetchGuarded(new URL(`http://127.0.0.1:${rPort}/`), false), /Private\/local/);
    const ok = await fetchGuarded(new URL(`http://127.0.0.1:${rPort}/`), true);
    assert.strictEqual(await ok.text(), 'secret internal'); // allowed only when admin opted in
  } finally { target.close(); redir.close(); }
});

test('browser spawn failure rejects cleanly instead of crashing the process', async () => {
  const dir = tmp();
  const fake = path.join(dir, 'not-a-browser');
  fs.writeFileSync(fake, 'not a binary'); fs.chmodSync(fake, 0o644); // not executable
  const saved = process.env.ROMI_LIGHTPANDA_BIN;
  process.env.ROMI_LIGHTPANDA_BIN = fake;
  const store = new Store(tmp());
  try {
    await assert.rejects(getBrowser(store).open('https://example.com'),
      /failed to start|exited|did not come up|EACCES/i);
  } finally {
    if (saved === undefined) delete process.env.ROMI_LIGHTPANDA_BIN;
    else process.env.ROMI_LIGHTPANDA_BIN = saved;
    store.close();
  }
});

test('queued task cancel takes effect promptly (not after running task)', async () => {
  const ai = await mockOpenAI();
  const store = new Store(tmp());
  try {
    store.setSetting('max_concurrent_tasks', '1');
    store.addProvider('custom', 'Custom', ai.base, 'sk-test', 'mock-model:1', ['mock-model:1'], 'connected');
    ai.setScript([
      { toolCalls: [{ name: 'shell_run', args: { argv: ['sleep', '3'] } }] },
      { content: 'first done' },
    ]);
    const hooks = { onProgress: () => {}, requestApproval: async () => true };
    const t1 = store.createTask('1', '1', 'main', 'long task');
    const p1 = runAgentTask(store, t1, hooks);
    await new Promise(r => setTimeout(r, 400)); // t1 running, holding the slot
    const t2 = store.createTask('1', '1', 'main', 'queued task');
    const started = Date.now();
    const p2 = runAgentTask(store, t2, hooks);
    await new Promise(r => setTimeout(r, 200));
    cancelTask(t2);
    const res2 = await p2;
    assert.ok(Date.now() - started < 2000, 'cancelled promptly: ' + (Date.now() - started) + 'ms');
    assert.ok(res2.includes('cancelled'), res2);
    assert.strictEqual(store.getTask(t2).status, 'cancelled');
    assert.ok((await p1).includes('first done'));
  } finally { ai.server.close(); store.close(); }
});

test('sensitivity: http_check private + destructive browser click', () => {
  const tool = n => TOOLS.find(t => t.name === n);
  assert.strictEqual(isSensitive(tool('http_check'), { url: 'http://169.254.169.254/latest/meta-data/' }).sensitive, true);
  assert.strictEqual(isSensitive(tool('http_check'), { url: 'https://example.com/' }).sensitive, false);
  assert.strictEqual(isSensitive(tool('browser_click'), { target: 'Delete account' }).sensitive, true);
  assert.strictEqual(isSensitive(tool('browser_click'), { target: 'Next page' }).sensitive, false);
});

test('systemd unit: no filesystem sandbox breaking project/service writes', () => {
  const unit = systemdUnit('/opt/romi-agent', '/usr/local/bin/romi-agent');
  assert.ok(unit.includes('ExecStart=/usr/local/bin/romi-agent run'));
  assert.ok(unit.includes('Environment=ROMI_HOME=/opt/romi-agent'));
  assert.ok(!unit.includes('ProtectSystem'));
  assert.ok(!unit.includes('NoNewPrivileges'));
});

test('real Lightpanda: snapshot selectors resolve, concurrent opens serialize, cookies persist',
  { skip: process.env.ROMI_LIGHTPANDA_BIN ? false : 'ROMI_LIGHTPANDA_BIN not set' }, async () => {
  const page = '<!doctype html><title>Probe</title><body>' +
    '<div><button>Alpha</button></div>' +
    '<div><button>Beta</button><input name="q" placeholder="search"></div>' +
    '<script>document.querySelectorAll("button").forEach(b=>b.onclick=()=>document.title="clicked-"+b.textContent)</script></body>';
  const server = http.createServer((req, res) => {
    if (req.url === '/set') {
      res.writeHead(200, { 'Set-Cookie': 'sess=abc123; Path=/', 'Content-Type': 'text/html' });
      return res.end(page);
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(page + '<p>cookie:' + (req.headers.cookie || 'none') + '</p>');
  });
  const port = await listen(server);
  const store = new Store(tmp());
  store.setSetting('browser_allow_private', '1');
  const b = getBrowser(store);
  try {
    const snap = await b.open(`http://127.0.0.1:${port}/set`);
    const beta = snap.elements.find(e => e.label.includes('Beta'));
    assert.ok(beta, JSON.stringify(snap.elements));
    const after = await b.click(beta.selector); // selector must resolve to Beta, not Alpha/nothing
    assert.strictEqual(after.title, 'clicked-Beta');
    await b.close();
    const snap2 = await b.open(`http://127.0.0.1:${port}/`);
    assert.ok(snap2.text.includes('cookie:sess=abc123'), snap2.text);
    const [s1, s2] = await Promise.all([
      b.open(`http://127.0.0.1:${port}/?a=1`), b.open(`http://127.0.0.1:${port}/?b=2`)]);
    assert.ok(s1.url.endsWith('?a=1'), s1.url);
    assert.ok(s2.url.endsWith('?b=2'), s2.url);
    console.log('LP-DEBUG-EVIDENCE selector=' + beta.selector + ' cookies=persist concurrent=serialized');
  } finally { await b.close(); store.close(); server.close(); }
});
