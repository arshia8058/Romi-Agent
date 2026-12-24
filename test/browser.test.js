// Browser integration: URL safety, sensitivity, web_read fallback, install
// checksum refusal, gateway /browser, and a real-Lightpanda test gated on
// ROMI_LIGHTPANDA_BIN (skipped cleanly when unset).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const http = require('http');
const { Store } = require('../dist/db');
const { validateBrowserUrl, isPrivateHost, getBrowser } = require('../dist/browser');
const { TOOLS, ROLES, isSensitive, toolsForRole } = require('../dist/tools');
const { Gateway } = require('../dist/gateway');
const { mockTelegram, FAKE_TOKEN, ADMIN, msg } = require('./mock');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'romi-browser-'));
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const withoutEnv = async (keys, fn) => {
  const saved = {}; for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  try { return await fn(); } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
};

test('validateBrowserUrl: scheme + private blocking', () => {
  assert.strictEqual(validateBrowserUrl('https://example.com/x', false).hostname, 'example.com');
  assert.throws(() => validateBrowserUrl('file:///etc/passwd', true), /Only http\/https/);
  assert.throws(() => validateBrowserUrl('ftp://example.com', true), /Only http\/https/);
  assert.throws(() => validateBrowserUrl('not a url', false), /Invalid URL/);
  for (const u of ['http://127.0.0.1:8080/', 'http://10.0.0.5/', 'http://192.168.1.1/admin',
    'http://172.16.0.9/', 'http://169.254.1.1/', 'http://localhost:3000/', 'http://panel.local/',
    'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/'])
    assert.throws(() => validateBrowserUrl(u, false), /Private\/local/, u);
  assert.strictEqual(validateBrowserUrl('http://127.0.0.1:8080/', true).port, '8080');
  assert.strictEqual(isPrivateHost('8.8.8.8'), false);
  assert.strictEqual(isPrivateHost('example.com'), false);
});

test('browser tools registered, roles wired, sensitivity rules', () => {
  const names = TOOLS.map(t => t.name);
  for (const n of ['web_read', 'browser_open', 'browser_snapshot', 'browser_click',
    'browser_type', 'browser_screenshot', 'browser_close'])
    assert.ok(names.includes(n), n);
  const roleTools = r => toolsForRole(r).map(t => t.name);
  for (const n of ['web_read', 'browser_open', 'browser_click', 'browser_type', 'browser_close'])
    assert.ok(roleTools('research').includes(n), 'research ' + n);
  for (const n of ['web_read', 'browser_open', 'browser_snapshot', 'browser_screenshot'])
    assert.ok(roleTools('devops').includes(n), 'devops ' + n);
  assert.ok(roleTools('coding').includes('web_read'));
  assert.ok(roleTools('security').includes('browser_open'));
  assert.ok(roleTools('monitor').includes('web_read'));
  assert.ok(roleTools('main').includes('browser_open'));
  const tool = n => TOOLS.find(t => t.name === n);
  assert.strictEqual(isSensitive(tool('browser_open'), { url: 'http://127.0.0.1:9000/' }).sensitive, true);
  assert.strictEqual(isSensitive(tool('web_read'), { url: 'http://192.168.0.1/' }).sensitive, true);
  assert.strictEqual(isSensitive(tool('browser_open'), { url: 'https://example.com/' }).sensitive, false);
  assert.strictEqual(isSensitive(tool('browser_type'), { selector: '#q', text: 'x', submit: true }).sensitive, true);
  assert.strictEqual(isSensitive(tool('browser_type'), { selector: '#q', text: 'x' }).sensitive, false);
  assert.ok(ROLES.research.tools.includes('browser_screenshot'));
});

test('web_read fallback (no browser): strips script/style, keeps text, honest note', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><head><style>.x{color:red}</style><script>var secret="SCRIPT-TEXT";</script></head>' +
      '<body><h1>Hello &amp; welcome</h1><p>Real page content here.</p></body></html>');
  });
  const port = await listen(server);
  try {
    await withoutEnv(['ROMI_LIGHTPANDA_BIN'], async () => {
      const store = new Store(tmp());
      store.setSetting('browser_allow_private', '1'); // local test server
      const out = await getBrowser(store).webRead(`http://127.0.0.1:${port}/`);
      assert.ok(out.includes('Hello & welcome'), out);
      assert.ok(out.includes('Real page content here.'));
      assert.ok(!out.includes('SCRIPT-TEXT') && !out.includes('color:red'));
      assert.ok(out.includes('no JavaScript') && out.includes('/browser'));
      store.close();
    });
  } finally { server.close(); }
});

test('browser_open without install: honest error, no fake success', async () => {
  await withoutEnv(['ROMI_LIGHTPANDA_BIN'], async () => {
    const store = new Store(tmp());
    await assert.rejects(getBrowser(store).open('https://example.com/'), /not installed.*\/browser/s);
    const st = await getBrowser(store).status();
    assert.strictEqual(st.installed, false);
    store.close();
  });
});

test('install: checksum mismatch refused, no binary left behind', async () => {
  const server = http.createServer((req, res) => {
    const body = Buffer.from('this is not lightpanda');
    res.writeHead(200, { 'Content-Length': body.length }); res.end(body);
  });
  const port = await listen(server);
  const home = tmp();
  try {
    await withoutEnv(['ROMI_LIGHTPANDA_BIN', 'ROMI_LIGHTPANDA_SHA256'], async () => {
      process.env.ROMI_LIGHTPANDA_URL = `http://127.0.0.1:${port}/lightpanda-x86_64-linux`;
      try {
        const store = new Store(home);
        await assert.rejects(getBrowser(store).install(), /Checksum mismatch/);
        assert.ok(!fs.existsSync(path.join(home, 'browser', 'lightpanda')));
        assert.deepStrictEqual(fs.readdirSync(path.join(home, 'browser')), []);
        store.close();
      } finally { delete process.env.ROMI_LIGHTPANDA_URL; }
    });
  } finally { server.close(); }
});

test('gateway /browser: not-installed status + install button, /help lists it', async () => {
  const tg = await mockTelegram();
  const prevBase = process.env.ROMI_TELEGRAM_API_BASE;
  process.env.ROMI_TELEGRAM_API_BASE = tg.base;
  try {
    await withoutEnv(['ROMI_LIGHTPANDA_BIN'], async () => {
      const store = new Store(tmp());
      store.kvSet('bot_token_enc', store.box.encrypt(FAKE_TOKEN));
      store.kvSet('admin_user_id', String(ADMIN));
      const gw = new Gateway(store);
      await gw.handle(msg('/browser'));
      assert.ok(tg.lastText().includes('not installed'), tg.lastText());
      assert.ok(JSON.stringify(tg.sent[tg.sent.length - 1].reply_markup).includes('browser:install'));
      await gw.handle(msg('/help'));
      assert.ok(tg.lastText().includes('/browser'));
      await gw.handle(msg('/settings browser_allow_private 2'));
      assert.ok(tg.lastText().includes('must be 0 or 1'));
      await gw.handle(msg('/settings browser_allow_private 1'));
      assert.ok(tg.lastText().includes('browser_allow_private = 1'));
      store.close();
    });
  } finally {
    if (prevBase === undefined) delete process.env.ROMI_TELEGRAM_API_BASE;
    else process.env.ROMI_TELEGRAM_API_BASE = prevBase;
    tg.server.close();
  }
});

test('real Lightpanda: open JS page, type, click, screenshot, close',
  { skip: process.env.ROMI_LIGHTPANDA_BIN ? false : 'ROMI_LIGHTPANDA_BIN not set' }, async () => {
  const page = '<!doctype html><html><head><title>LP Test</title></head><body>' +
    '<h1>Hello</h1><p id="js">not-run</p>' +
    '<input id="name" placeholder="your name"><button id="btn">Greet</button><p id="out"></p>' +
    '<script>document.getElementById("js").textContent="js-ran-"+(40+2);' +
    'document.getElementById("btn").addEventListener("click",()=>{' +
    'document.getElementById("out").textContent="Hi "+document.getElementById("name").value;});</script>' +
    '</body></html>';
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page);
  });
  const port = await listen(server);
  const store = new Store(tmp());
  store.setSetting('browser_allow_private', '1'); // local test page
  const b = getBrowser(store);
  try {
    const st = await b.status();
    assert.strictEqual(st.installed, true);
    assert.ok(st.version, 'version reported');
    const snap = await b.open(`http://127.0.0.1:${port}/page.html`);
    assert.strictEqual(snap.title, 'LP Test');
    assert.ok(snap.text.includes('js-ran-42'), snap.text);
    assert.ok(snap.elements.some(e => e.selector === '#name'), JSON.stringify(snap.elements));
    await b.type('#name', 'Arshia');
    const after = await b.click('Greet');
    assert.ok(after.text.includes('Hi Arshia'), after.text);
    const shot = await b.screenshot();
    const magic = fs.readFileSync(shot.path).subarray(0, 8);
    assert.deepStrictEqual([...magic], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.ok(shot.bytes > 1000);
    const read = await b.webRead(`http://127.0.0.1:${port}/page.html`);
    assert.ok(read.includes('Hello'), read.slice(0, 300));
    console.log('LP-EVIDENCE version=' + st.version + ' title=' + snap.title +
      ' js=js-ran-42 click="Hi Arshia" screenshotBytes=' + shot.bytes);
  } finally {
    await b.close();
    assert.strictEqual((await b.status()).running, false);
    store.close(); server.close();
  }
});
