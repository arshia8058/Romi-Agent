// Integration: mock Telegram + mock OpenAI-compatible provider driving the real gateway/agent.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { mockTelegram, mockOpenAI, FAKE_TOKEN, ADMIN, msg, callback } = require('./mock');
const { Store } = require('../dist/db');
const { Gateway } = require('../dist/gateway');
const { runInstaller } = require('../dist/installer');

let tg, ai, store, gw, home, projDir;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'romi-int-'));

before(async () => {
  tg = await mockTelegram(); ai = await mockOpenAI();
  process.env.ROMI_TELEGRAM_API_BASE = tg.base;
  process.env.ROMI_NO_SYSTEMD = '1';
  home = tmp(); store = new Store(home);
});
after(() => { try { store.close(); } catch {} tg.server.close(); ai.server.close(); });

test('installer: validates token via getMe, stores encrypted, sends test message', async () => {
  const r = await runInstaller(store, { token: FAKE_TOKEN, userId: String(ADMIN) });
  assert.strictEqual(r.botName, '@romi_test_bot');
  assert.ok(tg.allText().includes('installed and connected'));
  // token nowhere in plaintext in data dir
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(home)) assert.ok(!fs.readFileSync(f).includes(FAKE_TOKEN), 'plaintext token in ' + f);
  gw = new Gateway(store);
});

test('allowlist: unauthorized user rejected, admin /start works', async () => {
  await gw.handle(msg('/start', 555000111));
  assert.ok(tg.lastText().includes('Unauthorized'));
  await gw.handle(msg('/start'));
  assert.ok(tg.lastText().includes('/addprovider'));
});

test('addprovider flow: endpoint -> key -> real validation -> model pick -> probe -> saved connected', async () => {
  ai.setScript([{ content: 'pong' }]); // model probe
  await gw.handle(msg('/addprovider'));
  assert.ok(JSON.stringify(tg.sent[tg.sent.length - 1].reply_markup).includes('prov:custom'));
  await gw.handle(callback('prov:custom'));
  assert.ok(tg.lastText().includes('Endpoint URL'));
  await gw.handle(msg(ai.base));
  assert.ok(tg.lastText().includes('API key'));
  await gw.handle(msg('sk-testkey1234567890'));
  assert.ok(tg.lastText().includes('Connected'), tg.lastText());
  assert.ok(JSON.stringify(tg.sent[tg.sent.length - 1].reply_markup).includes('model:0'));
  await gw.handle(callback('model:0')); // mock-model:1 (colon in name must survive)
  assert.ok(tg.lastText().includes('Provider saved & active'), tg.lastText());
  const p = store.listProviders()[0];
  assert.strictEqual(p.default_model, 'mock-model:1');
  assert.strictEqual(p.status, 'connected');
  assert.ok(!p.api_key_enc.includes('sk-testkey'));
  assert.strictEqual(store.getSetting('active_provider_id'), p.id);
});

test('addprovider with bad key: validation fails, nothing saved', async () => {
  const before = store.listProviders().length;
  await gw.handle(msg('/addprovider'));
  await gw.handle(callback('prov:custom'));
  await gw.handle(msg(ai.base));
  await gw.handle(msg('bad-key'));
  assert.ok(tg.lastText().includes('validation FAILED'), tg.lastText());
  assert.strictEqual(store.listProviders().length, before);
});

test('projects add + agent task really reads/edits file and verifies', async () => {
  projDir = tmp();
  fs.writeFileSync(path.join(projDir, 'package.json'),
    JSON.stringify({ name: 'demo-app', dependencies: { express: '^4' } }));
  fs.writeFileSync(path.join(projDir, 'hello.txt'), 'hello world\n');
  await gw.handle(msg('/projects add ' + projDir));
  assert.ok(tg.lastText().includes('Express'), tg.lastText());

  ai.setScript([
    { toolCalls: [{ name: 'plan', args: { steps: ['read hello.txt', 'edit it', 'verify'] } },
                  { name: 'file_read', args: { path: 'hello.txt' } }] },
    { toolCalls: [{ name: 'file_edit', args: { path: 'hello.txt', old_text: 'hello', new_text: 'goodbye' } }] },
    { toolCalls: [{ name: 'file_read', args: { path: 'hello.txt' } }] },
    { content: 'Done: changed hello to goodbye in hello.txt and verified by re-reading.' },
  ]);
  await gw.handle(msg('Change hello to goodbye in hello.txt'));
  assert.strictEqual(fs.readFileSync(path.join(projDir, 'hello.txt'), 'utf8'), 'goodbye world\n');
  assert.ok(tg.allText().includes('Done: changed hello to goodbye'), tg.allText().slice(-500));
  const task = store.listTasks(1)[0];
  assert.strictEqual(task.status, 'done');
  assert.ok(task.plan.includes('read hello.txt'));
  // tool results were fed back to the model
  const lastReq = ai.requests[ai.requests.length - 1].body;
  assert.ok(JSON.stringify(lastReq.messages).includes('goodbye world'));
});

test('approval flow: dangerous terminal command needs admin approval (reject then approve)', async () => {
  const victim = path.join(tmp(), 'victim.txt');
  fs.writeFileSync(victim, 'data');
  const approvalId = () => {
    const withKb = [...tg.sent].reverse().find(s => JSON.stringify(s.reply_markup || '').includes('appr:'));
    return JSON.stringify(withKb.reply_markup).match(/appr:([\w-]+)/)[1];
  };
  const p1 = gw.handle(msg('/terminal rm -rf ' + victim)); // waits for approval
  await new Promise(r => setTimeout(r, 100));
  assert.ok(tg.allText().includes('Approval needed'));
  await gw.handle(callback('rej:' + approvalId()));
  await p1;
  assert.ok(fs.existsSync(victim), 'rejected command must not run');
  assert.ok(tg.allText().includes('Rejected'));

  const p2 = gw.handle(msg('/terminal rm -rf ' + victim));
  await new Promise(r => setTimeout(r, 100));
  // wrong user cannot approve
  await gw.handle(callback('appr:' + approvalId(), 555000111));
  assert.ok(fs.existsSync(victim), 'non-admin approval must not work');
  await gw.handle(callback('appr:' + approvalId()));
  await p2;
  assert.ok(!fs.existsSync(victim), 'approved command runs');
});

test('commands: status/settings validation/memory/tasks/providers test/document', async () => {
  await gw.handle(msg('/status')); assert.ok(tg.lastText().includes('mock-model:1'));
  await gw.handle(msg('/settings max_steps abc')); assert.ok(tg.lastText().includes('positive number'));
  await gw.handle(msg('/settings evil_key 1')); assert.ok(tg.lastText().includes('not editable'));
  await gw.handle(msg('/settings max_steps 30')); assert.ok(tg.lastText().includes('max_steps = 30'));
  await gw.handle(msg('/memory add the staging server is slow'));
  assert.ok(tg.lastText().startsWith('Saved'));
  await gw.handle(msg('/memory')); assert.ok(tg.lastText().includes('staging server'));
  await gw.handle(msg('/tasks')); assert.ok(tg.lastText().includes('[done]'));
  await gw.handle(msg('/providers'));
  const pid = store.listProviders()[0].id;
  await gw.handle(callback('testprov:' + pid));
  assert.ok(tg.lastText().includes('connected'), tg.lastText());
  // document receive
  await gw.handle({ update_id: 9999, message: { message_id: 1, from: { id: ADMIN }, chat: { id: ADMIN },
    document: { file_id: 'f1', file_name: 'note.txt', file_size: 17 } } });
  assert.ok(tg.lastText().includes('Saved to inbox'), tg.lastText());
  const inbox = fs.readdirSync(store.p.inbox);
  assert.strictEqual(inbox.length, 1);
  assert.strictEqual(fs.readFileSync(path.join(store.p.inbox, inbox[0]), 'utf8'), 'mock file content');
  // backup command creates + sends
  await gw.handle(msg('/backup'));
  assert.ok(tg.allText().includes('Backup created'));
});
