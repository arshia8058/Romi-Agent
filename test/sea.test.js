// Clean-install test with the built SEA binary. Skipped when binary not built yet
// (CI runs tests before building SEA, then smoke-tests the binary separately).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
const { mockTelegram, FAKE_TOKEN, ADMIN } = require('./mock');

const BIN = path.join(__dirname, '..', 'dist', 'romi-agent-linux-' + (process.arch === 'arm64' ? 'arm64' : 'x64'));

function run(bin, args, env, stdin) {
  return new Promise(resolve => {
    const child = spawn(bin, args, { env: { ...process.env, ...env } });
    let out = '', err = '';
    child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
    child.on('close', code => resolve({ code, out, err }));
    if (stdin) child.stdin.write(stdin);
    child.stdin.end();
  });
}

test('SEA binary: version, clean install via piped stdin, doctor, no plaintext secrets',
  { skip: !fs.existsSync(BIN) && 'SEA binary not built yet' }, async () => {
    const tg = await mockTelegram();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'romi-sea-'));
    const env = { ROMI_HOME: home, ROMI_TELEGRAM_API_BASE: tg.base, ROMI_NO_SYSTEMD: '1' };
    try {
      const v = await run(BIN, ['version'], env);
      assert.strictEqual(v.code, 0);
      assert.ok(v.out.includes('romi-agent ' + require('../package.json').version), v.out);

      const inst = await run(BIN, ['install'], env, FAKE_TOKEN + '\n' + ADMIN + '\n');
      assert.strictEqual(inst.code, 0, inst.out + inst.err);
      assert.ok(inst.out.includes('Please enter your Telegram Bot Token:'));
      assert.ok(inst.out.includes('Please enter your authorized Telegram User ID:'));
      assert.ok(inst.out.includes('Installation complete'), inst.out);
      assert.ok(!inst.out.includes(FAKE_TOKEN), 'token must not be echoed');
      assert.ok(fs.existsSync(path.join(home, 'romi.db')));
      assert.ok(fs.existsSync(path.join(home, 'master.key')));
      const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
        e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
      for (const f of walk(home))
        assert.ok(!fs.readFileSync(f).includes(FAKE_TOKEN), 'plaintext token in ' + f);
      assert.ok(tg.allText().includes('installed and connected'));

      const doc = await run(BIN, ['doctor'], env);
      assert.strictEqual(doc.code, 0, doc.out);
      assert.ok(doc.out.includes('telegram getMe'));

      const bk = await run(BIN, ['backup'], env);
      assert.strictEqual(bk.code, 0, bk.out + bk.err);
      assert.ok(bk.out.includes('"ok":true') || bk.out.includes('"ok": true'));
    } finally { tg.server.close(); }
  });
