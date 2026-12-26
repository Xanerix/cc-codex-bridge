// Optional integration test: drive the installed CLIs with deterministic local
// Responses and Messages streams. Use disposable profiles and a private registry.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const repo = fileURLToPath(new URL('../', import.meta.url));
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-cli-'));
const home = path.join(tmp, 'codex');
const cc = path.join(tmp, 'claude');
const sessions = path.join(cc, 'sessions');
const ping = 'ping-local-only';
const pong = 'pong-local-only';
let reply;
let sent = false;
let failure;

function stream(res, events) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const event of events) {
    res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
  }
  res.end();
}

function codexResponse(res, data) {
  const output = data.input.at(-1);
  const initial = output.type !== 'function_call_output';
  if (!initial) {
    const text = output.output.at(-1).text;
    reply = JSON.parse(text);
  }
  const item = initial ? {
    type: 'function_call', id: 'fc_bridge', call_id: 'call_bridge', namespace: 'mcp__cc_bridge', name: 'cc_send',
    arguments: JSON.stringify({ to: 'bridge-check', message: ping, wait_reply_seconds: 10 }),
  } : { type: 'message', id: 'msg_done', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] };
  const id = initial ? 'resp_ping' : 'resp_done';
  stream(res, [
    { type: 'response.created', response: { id } },
    { type: 'response.output_item.added', item },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item] } },
  ]);
}

function claudeResponse(res, data) {
  const tool = !sent;
  const json = JSON.stringify(data.messages);
  const to = json.match(/codex-session-[a-f0-9]{8}/)?.[0];
  if (tool) {
    assert.ok(to && json.includes(ping), 'Missing native peer envelope');
    sent = true;
  }
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = {
    id: tool ? 'msg_cc' : 'msg_end', type: 'message', role: 'assistant', content: [],
    model: data.model, stop_reason: null, stop_sequence: null, usage,
  };
  const block = tool ? { type: 'tool_use', name: 'SendMessage', id: 'toolu_reply', input: {} } : { type: 'text', text: '' };
  const delta = tool ? {
    type: 'input_json_delta', partial_json: JSON.stringify({ to, summary: 'reply', message: pong }),
  } : { type: 'text_delta', text: 'Done' };
  stream(res, [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage },
    { type: 'message_stop' },
  ]);
}

const server = http.createServer(async (req, res) => {
  try {
    let raw = '';
    req.setEncoding('utf8');
    for await (const part of req) raw += part;
    const data = JSON.parse(raw || '{}');
    if (req.url.endsWith('/responses')) return codexResponse(res, data);
    if (req.url.startsWith('/v1/messages') && data.stream) return claudeResponse(res, data);
    res.end('{"input_tokens":1}');
  } catch (err) {
    failure ||= err;
    res.writeHead(400);
    res.end();
  }
});

let claude;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  await fs.mkdir(home);
  await fs.mkdir(cc);
  const env = {
    CODEX_HOME: home, CLAUDE_CONFIG_DIR: cc, CC_BRIDGE_DATA_DIR: path.join(tmp, 'data'),
    CC_BRIDGE_SESSIONS_DIR: sessions, ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_API_KEY: 'local-test',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', NO_PROXY: 'localhost,127.0.0.1',
  };
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'SystemRoot', 'ComSpec', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const opts = { cwd: tmp, env, windowsHide: true };
  const codex = async (...args) => {
    const child = promisify(execFile)('codex', args, { ...opts, timeout: 30000 });
    child.child.stdin.end();
    return child;
  };
  await fs.writeFile(path.join(home, 'config.toml'), `
model_provider="local-test"
model="gpt-5.4"
[model_providers.local-test]
name="Local test"
base_url="${endpoint}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
[plugins."cc-codex-bridge@xanerix-bridges".mcp_servers.cc_bridge.tools.cc_send]
approval_mode="approve"
`);
  await codex('plugin', 'marketplace', 'add', repo);
  await codex('plugin', 'add', 'cc-codex-bridge@xanerix-bridges');
  claude = spawn('claude', [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--name', 'bridge-check', '--tools', 'SendMessage', '--allowedTools', 'SendMessage', '--strict-mcp-config',
  ], { ...opts, stdio: ['pipe', 'ignore', 'inherit'] });
  await once(claude, 'spawn');
  claude.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'init', request: { subtype: 'initialize' } }) + '\n');
  for (let i = 0; i < 100; i++) {
    const raw = await fs.readFile(path.join(sessions, claude.pid + '.json'), 'utf8').catch(() => '');
    if (raw.includes('messagingSocketPath')) break;
    assert.ok(i < 99 && claude.exitCode === null, 'Claude Code did not register a peer');
    await sleep(100);
  }
  await codex('exec', '--ephemeral', '--skip-git-repo-check', 'local bridge test');
  if (failure) throw failure;
  assert.equal(reply?.toPid, claude.pid);
  assert.equal(reply.waitResult?.item?.body, pong);
  if (process.platform === 'win32') assert.equal(reply.waitResult.item.authenticated, true);
  console.log('PASS   Codex cc_send -> Claude Code SendMessage -> Codex:', pong);
} finally {
  if (claude?.pid && claude.exitCode === null) {
    const closed = once(claude, 'close');
    claude.stdin.end();
    const timer = setTimeout(() => claude.kill(), 2000);
    await closed;
    clearTimeout(timer);
  }
  server.close();
  server.closeAllConnections();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 3 });
}
