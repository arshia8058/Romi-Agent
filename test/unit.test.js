const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const http = require('http'); const crypto = require('crypto');
const { SecretBox } = require('../dist/crypto');
const { redact } = require('../dist/util');
const { classifyCommand, detectFramework } = require('../dist/system');
const { toOpenAI, fromOpenAI, toAnthropic, fromAnthropic, toGemini, fromGemini, validateProvider } = require('../dist/providers');
const { Store } = require('../dist/db');
const { resolveAllowed, rollbackCheckpoints, TOOLS } = require('../dist/tools');
const { createBackup, verifyBackup, restoreBackup, applyUpdate } = require('../dist/backup');
const { recoverTasks } = require('../dist/agent');
const { mockOpenAI } = require('./mock');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'romi-test-'));

test('crypto: roundtrip, tamper detected, key file 0600', () => {
  const home = tmp(); const box = new SecretBox(home);
  const enc = box.encrypt('super-secret-value');
  assert.ok(!enc.includes('super-secret'));
  assert.strictEqual(box.decrypt(enc), 'super-secret-value');
  const parts = enc.split('.'); parts[3] = Buffer.from('tampered!!').toString('base64');
  assert.throws(() => box.decrypt(parts.join('.')));
  assert.strictEqual(fs.statSync(path.join(home, 'master.key')).mode & 0o777, 0o600);
});

test('redact: bot tokens, api keys, bearer, key=value', () => {
  const s = redact('token 123456789:' + 'A'.repeat(35) + ' key sk-abcdefghijklmnop1234 Authorization: Bearer xyz123 api_key=zzz');
  assert.ok(!s.includes('A'.repeat(35)) && !s.includes('sk-abc') && !s.includes('xyz123') && !s.includes('zzz'));
});

test('classifyCommand: dangerous vs safe', () => {
  for (const argv of [['rm', '-rf', '/tmp/x'], ['sudo', 'ls'], ['bash', '-c', 'echo hi'], ['python3', '-c', 'x'],
    ['systemctl', 'restart', 'nginx'], ['iptables', '-F'], ['printenv'], ['curl', 'http://x', '|', 'sh'],
    ['docker', 'rm', 'c1'], ['git', 'push', '--force'], ['useradd', 'bob'], ['chmod', '777', '/etc/passwd']])
    assert.strictEqual(classifyCommand(argv).dangerous, true, argv.join(' '));
  for (const argv of [['ls', '-la'], ['git', 'status'], ['npm', 'test'], ['df', '-h'], ['systemctl', 'status', 'nginx'], ['cat', 'file.txt']])
    assert.strictEqual(classifyCommand(argv).dangerous, false, argv.join(' '));
});

test('detectFramework: express/fastify/nest/next/unknown + package manager', () => {
  const cases = [[{ express: '4' }, 'Express'], [{ fastify: '4' }, 'Fastify'],
    [{ '@nestjs/core': '10' }, 'NestJS'], [{ next: '14' }, 'Next.js'], [{}, 'Node.js (generic)']];
  for (const [deps, expected] of cases) {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', dependencies: deps }));
    assert.strictEqual(detectFramework(dir).framework, expected);
  }
  const dir = tmp(); fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"p"}');
  assert.strictEqual(detectFramework(dir).packageManager, 'pnpm');
  assert.strictEqual(detectFramework(tmp()).framework, 'unknown');
});

test('provider translation: openai/anthropic/gemini roundtrip with tool calls', () => {
  const cfg = { type: 'openai', baseUrl: 'x', apiKey: 'k', model: 'm', timeoutMs: 1000, retries: 0 };
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'file_read', args: { path: 'a' } }] },
    { role: 'tool', content: 'data', toolCallId: 'c1', name: 'file_read' }];
  const tools = [{ name: 'file_read', description: 'd', parameters: { type: 'object', properties: {} } }];
  const oa = toOpenAI(cfg, msgs, tools);
  assert.strictEqual(oa.messages[2].tool_calls[0].function.name, 'file_read');
  assert.strictEqual(oa.messages[3].tool_call_id, 'c1');
  const oaRes = fromOpenAI({ model: 'm', choices: [{ message: { content: null,
    tool_calls: [{ id: 'c9', function: { name: 'git', arguments: '{"op":"status"}' } }] } }],
    usage: { prompt_tokens: 3, completion_tokens: 2 } });
  assert.deepStrictEqual(oaRes.toolCalls, [{ id: 'c9', name: 'git', args: { op: 'status' } }]);
  assert.strictEqual(oaRes.usage.input, 3);

  const an = toAnthropic({ ...cfg, type: 'anthropic' }, msgs, tools);
  assert.strictEqual(an.system, 'sys');
  assert.strictEqual(an.messages[1].content[0].type, 'tool_use');
  assert.strictEqual(an.messages[2].content[0].type, 'tool_result');
  const anRes = fromAnthropic({ model: 'claude', content: [{ type: 'text', text: 'ok' },
    { type: 'tool_use', id: 't1', name: 'git', input: { op: 'log' } }], usage: { input_tokens: 5, output_tokens: 1 } });
  assert.strictEqual(anRes.content, 'ok'); assert.strictEqual(anRes.toolCalls[0].name, 'git');

  const ge = toGemini({ ...cfg, type: 'gemini' }, msgs, tools);
  assert.strictEqual(ge.systemInstruction.parts[0].text, 'sys');
  assert.strictEqual(ge.contents[1].parts[0].functionCall.name, 'file_read');
  assert.strictEqual(ge.contents[2].parts[0].functionResponse.name, 'file_read');
  const geRes = fromGemini({ candidates: [{ content: { parts: [{ text: 'hi' },
    { functionCall: { name: 'git', args: { op: 'diff' } } }] } }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2 } });
  assert.strictEqual(geRes.toolCalls[0].args.op, 'diff'); assert.strictEqual(geRes.usage.input, 7);
});

test('validateProvider: real request, wrong key rejected', async () => {
  const mock = await mockOpenAI();
  try {
    const ok = await validateProvider({ type: 'custom', baseUrl: mock.base, apiKey: 'sk-test123', model: '', timeoutMs: 5000, retries: 0 });
    assert.deepStrictEqual(ok.models, ['mock-model:1', 'mock-2']);
    await assert.rejects(validateProvider({ type: 'custom', baseUrl: mock.base, apiKey: 'wrong', model: '', timeoutMs: 5000, retries: 0 }), /401/);
  } finally { mock.server.close(); }
});

test('store: memory CRUD, provider key encrypted, task states + recover', () => {
  const store = new Store(tmp());
  const mid = store.addMemory('fact', 'server is in Frankfurt', '', 'infra');
  assert.strictEqual(store.searchMemories('Frankfurt').length, 1);
  assert.ok(store.deleteMemory(mid)); assert.strictEqual(store.listMemories().length, 0);
  const pid = store.addProvider('custom', 'Custom', 'http://x/v1', 'sk-secretkey123', 'm1', ['m1']);
  const row = store.getProvider(pid);
  assert.strictEqual(row.status, 'untested'); // never fake-connected
  assert.ok(!row.api_key_enc.includes('sk-secretkey123'));
  assert.strictEqual(store.providerKey(row), 'sk-secretkey123');
  const tid = store.createTask('1', '2', 'main', 'do thing');
  store.updateTask(tid, { status: 'running' });
  assert.strictEqual(recoverTasks(store), 1);
  assert.strictEqual(store.getTask(tid).status, 'interrupted');
  store.close();
});

test('path restriction: outside roots and symlink escape rejected', () => {
  const store = new Store(tmp());
  assert.throws(() => resolveAllowed(store, '/etc/passwd'), /outside allowed roots/);
  const link = path.join(store.p.workspace, 'escape');
  fs.symlinkSync('/etc', link);
  assert.throws(() => resolveAllowed(store, path.join(link, 'passwd')), /symlink/);
  assert.ok(resolveAllowed(store, 'notes.txt').startsWith(store.p.workspace));
  store.close();
});

test('checkpoint keeps original; rollback restores it', async () => {
  const store = new Store(tmp());
  const file = path.join(store.p.workspace, 'a.txt');
  fs.writeFileSync(file, 'original');
  const ctx = { store, taskId: 'task_test', userId: '1', requestApproval: async () => true, onProgress: () => {} };
  const write = TOOLS.find(t => t.name === 'file_write');
  await write.run({ path: file, content: 'v2' }, ctx);
  await write.run({ path: file, content: 'v3' }, ctx);
  assert.deepStrictEqual(rollbackCheckpoints(store, 'task_test'), [file]);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'original');
  store.close();
});

test('backup/restore: checksum verified, corrupt backup refused', () => {
  const store = new Store(tmp());
  store.addMemory('fact', 'remember this');
  const b = createBackup(store);
  assert.ok(verifyBackup(b.dir).ok);
  const dbFile = path.join(b.dir, 'romi.db');
  const buf = fs.readFileSync(dbFile); buf[100] ^= 0xff; fs.writeFileSync(dbFile, buf);
  assert.strictEqual(verifyBackup(b.dir).ok, false);
  assert.throws(() => restoreBackup(store, b.dir), /Refusing restore/);
  const good = createBackup(store);
  const pre = restoreBackup(store, good.dir);
  assert.ok(fs.existsSync(pre));
  const store2 = new Store(store.p.home);
  assert.strictEqual(store2.searchMemories('remember this').length, 1);
  store2.close();
});

test('update: checksum mismatch refused, correct checksum installs + keeps .prev', async () => {
  const payload = Buffer.from('#!/bin/sh\necho new-version\n');
  const goodHash = crypto.createHash('sha256').update(payload).digest('hex');
  let servedHash = '0'.repeat(64);
  const server = http.createServer((req, res) => {
    if (req.url === '/SHA256SUMS') return res.end(`${servedHash}  romi-agent-linux-x64\n`);
    if (req.url === '/romi-agent-linux-x64') return res.end(payload);
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const target = path.join(tmp(), 'romi-agent');
  fs.writeFileSync(target, 'old-version');
  const info = { latest: '9.9.9', url: base + '/romi-agent-linux-x64', shaUrl: base + '/SHA256SUMS', newer: true };
  await assert.rejects(applyUpdate(info, target), /SHA256 mismatch/);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'old-version'); // untouched
  servedHash = goodHash;
  const msg = await applyUpdate(info, target);
  assert.ok(msg.includes('9.9.9'));
  assert.strictEqual(fs.readFileSync(target, 'utf8'), payload.toString());
  assert.strictEqual(fs.readFileSync(target + '.prev', 'utf8'), 'old-version');
  server.close();
});

test('update: refuses to replace plain node binary', async () => {
  await assert.rejects(applyUpdate({ latest: '1', url: 'x', shaUrl: 'y', newer: true }, '/usr/bin/node'), /plain Node/);
});

test('plugins: manifest list, disabled by default, enable loads tool with approval gate', async () => {
  const { listPlugins, loadPluginTools } = require('../dist/plugins');
  const { isSensitive } = require('../dist/tools');
  const store = new Store(tmp());
  const dir = path.join(store.p.plugins, 'hello');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'hello', description: 'demo',
    version: '1.0.0', tools: [{ name: 'greet', description: 'greet', parameters: { type: 'object', properties: {} } }] }));
  fs.writeFileSync(path.join(dir, 'index.js'),
    "module.exports={tools:[{name:'greet',description:'greet',parameters:{type:'object',properties:{}},run:async()=> 'hello from plugin'}]};");
  const infos = listPlugins(store);
  assert.strictEqual(infos.length, 1); assert.strictEqual(infos[0].enabled, false);
  assert.strictEqual(loadPluginTools(store).length, 0); // disabled = not loaded
  store.setPlugin('hello', true, '1.0.0');
  const tools = loadPluginTools(store);
  assert.strictEqual(tools.length, 1);
  assert.strictEqual(await tools[0].run({}, {}), 'hello from plugin');
  assert.strictEqual(isSensitive(tools[0], {}).sensitive, true); // approval gate
  store.setSetting('plugin_auto_approve', '["hello"]');
  assert.strictEqual(isSensitive(loadPluginTools(store)[0], {}).sensitive, false);
  store.close();
});

test('monitor: threshold breach sends Telegram alert (mock)', async () => {
  const { mockTelegram, FAKE_TOKEN, ADMIN } = require('./mock');
  const { monitorTick } = require('../dist/monitor');
  const tg = await mockTelegram();
  process.env.ROMI_TELEGRAM_API_BASE = tg.base;
  const store = new Store(tmp());
  store.kvSet('bot_token_enc', store.box.encrypt(FAKE_TOKEN));
  store.kvSet('admin_user_id', String(ADMIN));
  store.setSetting('monitor_enabled', '1');
  store.setSetting('monitor_mem_pct', '1'); // RAM used% will exceed 1
  await monitorTick(store);
  assert.ok(tg.allText().includes('Monitor alert'), tg.allText());
  tg.server.close(); store.close();
});
