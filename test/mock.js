// Local mock servers for tests: Telegram Bot API + OpenAI-compatible provider. No real tokens.
const http = require('http');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}
function readBody(req) {
  return new Promise(resolve => { let d = ''; req.on('data', c => d += c); req.on('end', () => resolve(d)); });
}

async function mockTelegram() {
  const sent = [], edits = [], docs = [], methods = [];
  let msgId = 100;
  const server = http.createServer(async (req, res) => {
    const url = req.url;
    const json = obj => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (url.startsWith('/file/bot')) { res.writeHead(200); return res.end('mock file content'); }
    const m = url.match(/^\/bot[^/]+\/(\w+)$/);
    if (!m) { res.writeHead(404); return res.end('{}'); }
    const method = m[1]; methods.push(method);
    const raw = await readBody(req);
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch { body = { multipart: raw.slice(0, 200) }; }
    if (method === 'getMe') return json({ ok: true, result: { id: 424242, is_bot: true, username: 'romi_test_bot', first_name: 'Romi' } });
    if (method === 'sendMessage') { sent.push(body); return json({ ok: true, result: { message_id: ++msgId } }); }
    if (method === 'editMessageText') { edits.push(body); return json({ ok: true, result: true }); }
    if (method === 'answerCallbackQuery') return json({ ok: true, result: true });
    if (method === 'getUpdates') return json({ ok: true, result: [] });
    if (method === 'getFile') return json({ ok: true, result: { file_path: 'docs/note.txt' } });
    if (method === 'sendDocument') { docs.push(body); return json({ ok: true, result: { message_id: ++msgId } }); }
    return json({ ok: true, result: true });
  });
  const port = await listen(server);
  return { server, sent, edits, docs, methods, base: `http://127.0.0.1:${port}`,
    lastText: () => sent.length ? sent[sent.length - 1].text : '',
    allText: () => sent.map(s => s.text).join('\n---\n') };
}

async function mockOpenAI() {
  const requests = [];
  let script = [];
  const server = http.createServer(async (req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url.endsWith('/models')) {
      requests.push({ url: req.url, auth: req.headers.authorization || '' });
      if (req.headers.authorization && !req.headers.authorization.includes('sk-test'))
        return json(401, { error: { message: 'invalid api key' } });
      return json(200, { data: [{ id: 'mock-model:1' }, { id: 'mock-2' }] });
    }
    if (req.url.endsWith('/chat/completions')) {
      const body = JSON.parse((await readBody(req)) || '{}');
      requests.push({ url: req.url, auth: req.headers.authorization || '', body });
      const next = script.length ? script.shift() : { content: 'pong' };
      if (next.error) return json(next.error, { error: { message: 'mock error' } });
      const message = { role: 'assistant', content: next.content ?? null };
      if (next.toolCalls) message.tool_calls = next.toolCalls.map((t, i) => ({
        id: 'call_' + i + '_' + Math.random().toString(36).slice(2, 7), type: 'function',
        function: { name: t.name, arguments: JSON.stringify(t.args) } }));
      return json(200, { model: body.model, choices: [{ message }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } });
    }
    res.writeHead(404); res.end('{}');
  });
  const port = await listen(server);
  return { server, requests, base: `http://127.0.0.1:${port}/v1`,
    setScript(s) { script = [...s]; } };
}

const FAKE_TOKEN = '123456789:' + 'A'.repeat(35);
const ADMIN = 999888777;
let updId = 1;
const msg = (text, from = ADMIN, chat = ADMIN) => ({ update_id: updId++,
  message: { message_id: updId, from: { id: from }, chat: { id: chat }, text } });
const callback = (data, from = ADMIN, chat = ADMIN) => ({ update_id: updId++,
  callback_query: { id: 'cb' + updId, from: { id: from }, data, message: { message_id: 1, chat: { id: chat } } } });

module.exports = { mockTelegram, mockOpenAI, FAKE_TOKEN, ADMIN, msg, callback };
