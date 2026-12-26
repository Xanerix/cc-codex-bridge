import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { getConversationDataDir, getPidDomain, keyFileName } from '../plugins/cc-codex-bridge/scripts/protocol.mjs';

const root = fileURLToPath(new URL('../plugins/cc-codex-bridge/', import.meta.url));
const a = '01999999-0000-7000-8000-aaaaaaaaaaaa';
const b = '01999999-0000-7000-8000-bbbbbbbbbbbb';
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));

function openServer(env) {
  const proc = spawn(process.execPath, ['scripts/mcp-server.mjs'], { cwd: root, env, windowsHide: true });
  const pending = new Map();
  let seq = 0;
  let errors = '';
  proc.stderr.on('data', data => { errors += data; });
  createInterface({ input: proc.stdout }).on('line', line => {
    const { id, result, error } = JSON.parse(line);
    const promise = pending.get(id);
    pending.delete(id);
    if (error || result?.isError) promise?.reject(new Error(error?.message || result.content[0].text));
    else promise?.resolve(result);
  });
  const closed = once(proc, 'close').then(([code]) => {
    for (const waiter of pending.values()) waiter.reject(new Error(errors || 'Server closed'));
    assert.equal(code, 0, errors);
  });
  const write = msg => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  function request(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      write({ id, method, params });
    });
  }
  return {
    request,
    async call(id, name, args = {}) {
      const _meta = id === b ? { 'x-codex-turn-metadata': { thread_id: id } } : { threadId: id };
      const result = await request('tools/call', { name, arguments: args, _meta });
      return JSON.parse(result.content[0].text);
    },
    async close() { proc.stdin.end(); await closed; },
  };
}

function hook(env, session_id, hook_event_name, cwd) {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/hook.mjs')], {
    env, encoding: 'utf8', windowsHide: true,
    input: JSON.stringify({ session_id, hook_event_name, cwd, prompt: 'PRIVATE-TEST-PROMPT' }),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('marketplace paths and plugin assets resolve', async () => {
  const catalog = await readJson(path.join(root, '../../.agents/plugins/marketplace.json'));
  const plugin = catalog.plugins[0];
  const manifest = await readJson(path.join(root, '.codex-plugin/plugin.json'));
  assert.equal(plugin.name, manifest.name);
  assert.equal(path.resolve(root, '../..', plugin.source.path), path.resolve(root));
  const { mcpServers: { cc_bridge: config } } = await readJson(path.join(root, manifest.mcpServers));
  await fs.access(path.join(root, config.cwd, config.args[0]));
  await fs.access(path.join(root, manifest.skills, 'cc-chat/SKILL.md'));
  const { hooks } = await readJson(path.join(root, 'hooks/hooks.json'));
  assert.deepEqual(Object.keys(hooks), ['UserPromptSubmit', 'Stop']);
});

test('Codex stdio, two simultaneous threads, idle notifications, hooks and restart', { timeout: 25000 }, async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-cc-'));
  const sessions = path.join(tmp, 'sessions');
  const env = { ...process.env, CC_BRIDGE_DATA_DIR: tmp, CC_BRIDGE_SESSIONS_DIR: sessions, CC_BRIDGE_EXTRA_SESSIONS_DIRS: '' };
  const cwd = path.join(tmp, '演示 Project');
  await fs.mkdir(sessions);
  const sock = process.platform === 'win32' ? '\\\\.\\pipe\\LOCAL\\cc-msg-' + 'a'.repeat(32) : '/tmp/unused.sock';
  for (const pid of [99999997, 99999998]) {
    const record = { pid, messagingSocketPath: sock, pidDomain: getPidDomain(), ccCodexBridge: pid === 99999997 ? 1 : undefined };
    await fs.writeFile(path.join(sessions, pid + '.json'), JSON.stringify(record));
    await fs.writeFile(path.join(sessions, keyFileName(pid, sock)), '{}');
  }
  let client = openServer(env);
  t.after(async () => {
    await client.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const init = await client.request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.serverInfo.name, 'cc-codex-bridge');
  assert.equal((await client.request('tools/list')).tools.length, 6);
  await assert.rejects(client.call(a, 'cc_read_inbox', { conversation_id: b }), /Unknown argument/);
  await assert.rejects(client.call('../bad', 'cc_list_peers'), /Invalid Codex thread ID/);
  await assert.rejects(client.call(a, 'cc_wait_message', { timeout_seconds: 900 }), /Invalid value/);
  hook(env, a, 'UserPromptSubmit', cwd);
  const [{ self: alice }, { self: bob }, again] = await Promise.all([
    client.call(a, 'cc_list_peers'), client.call(b, 'cc_list_peers', { cwd }), client.call(a, 'cc_list_peers'),
  ]);
  assert.equal(again.self.pid, alice.pid);
  assert.notEqual(alice.pid, bob.pid);
  assert.notEqual(alice.udsAddress, bob.udsAddress);
  assert.notEqual(alice.name, bob.name);
  assert.equal(alice.conversationId, a);
  assert.equal(bob.conversationId, b);
  assert.match(alice.name, /^codex-演示-project-/);
  assert.equal(alice.status, 'busy');
  assert.ok(!(await fs.readFile(path.join(getConversationDataDir(tmp, a), 'activity.json'), 'utf8')).includes('PRIVATE-TEST-PROMPT'));
  const listing = await client.call(a, 'cc_list_peers');
  assert.deepEqual(listing.peers.map(p => p.pid), [bob.pid]);
  const send = client.call(a, 'cc_send', { to: bob.name, message: '你好，CC', wait_reply_seconds: 5 });
  const received = await client.call(b, 'cc_wait_message', { from: alice.name, timeout_seconds: 4 });
  assert.equal(received.item.body, '你好，CC');
  await client.call(b, 'cc_send', { to: received.item.from, message: '收到' });
  assert.equal((await send).waitResult.item.body, '收到');
  assert.equal((await client.call(a, 'cc_read_inbox')).items.length, 0);
  await client.call(b, 'cc_notify_when_idle', { to: String(alice.pid) });
  hook(env, a, 'Stop', cwd);
  const notice = await client.call(b, 'cc_wait_message', { timeout_seconds: 4 });
  assert.equal(notice.item.state, 'idle');
  await client.call(b, 'cc_set_identity', { name: 'Reviewer' });
  await client.call(a, 'cc_send', { to: 'Reviewer', message: 'pending' });
  const preview = hook(env, b, 'UserPromptSubmit', cwd);
  assert.match(preview.hookSpecificOutput.additionalContext, /pending/);
  assert.deepEqual(hook(env, a, 'UserPromptSubmit', cwd), {});
  await client.close();
  await assert.rejects(fs.access(path.join(getConversationDataDir(tmp, a), 'worker.pid')), { code: 'ENOENT' });
  assert.deepEqual((await fs.readdir(sessions)).sort(), [keyFileName(99999998, sock), '99999998.json'].sort());

  client = openServer(env);
  const resumed = await client.call(b, 'cc_list_peers');
  assert.equal(resumed.self.name, 'Reviewer');
  const unread = await client.call(b, 'cc_read_inbox');
  assert.deepEqual(unread.items.map(item => item.body), ['pending']);
  assert.equal(unread.unreadRemaining, 0);
  const timeout = await client.call(b, 'cc_wait_message', { timeout_seconds: 1 });
  assert.equal(timeout.timedOut, true);
});
