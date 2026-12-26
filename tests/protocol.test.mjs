import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  canonicalizeSocketPath,
  deriveConversationPeerName,
  encodeUdsAddress,
  formatCrossSessionEnvelope,
  getProcessStartToken,
  isAuthRequired,
  isWindows,
  keyFileName,
  parseCrossSessionEnvelope,
  probeSocketLive,
  socketPathHash,
} from '../plugins/cc-codex-bridge/scripts/protocol.mjs';
import { CcPeerBridge } from '../plugins/cc-codex-bridge/scripts/peer-transport.mjs';


async function makeTempEnv() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'cc-bridge-test-'));
  const sessionsDir = path.join(root, 'sessions');
  const dataDir = path.join(root, 'data');
  await fsp.mkdir(sessionsDir, { recursive: true });
  await fsp.mkdir(dataDir, { recursive: true, mode: 0o700 });
  return { root, sessionsDir, dataDir };
}

test('protocol: canonicalization, key hash, and codex-<workspace>-<shortId> naming', () => {
  const sock = '\\\\.\\pipe\\LOCAL\\cc-msg-50d895a8cc80fe69bbe5fcbd194d91d9';
  assert.equal(canonicalizeSocketPath(sock), '\\\\.\\pipe\\local\\cc-msg-50d895a8cc80fe69bbe5fcbd194d91d9');
  assert.equal(socketPathHash(sock), '6138d24f81ff86b0b0f0084763661b9a49a5d542ae50fbd774aeb643c24485ef');
  assert.equal(
    keyFileName(34468, sock),
    '34468.6138d24f81ff86b0b0f0084763661b9a49a5d542ae50fbd774aeb643c24485ef.key'
  );
  assert.equal(encodeUdsAddress(sock), `uds:${sock}`);

  assert.equal(
    deriveConversationPeerName(path.join('workspace', 'clade'), '594e6899-907e-44f1-bf76-05868a3c6d67'),
    'codex-clade-a028a711'
  );
  assert.equal(
    deriveConversationPeerName(path.join('workspace', 'My Cool App'), 'A1B2C3D4-0000-0000-0000-000000000000'),
    'codex-my-cool-app-32b1a593'
  );
  assert.equal(deriveConversationPeerName('', 'deadbeef-1234-5678-9012-abcdefabcdef'), 'codex-session-2514b5b0');
});

test('protocol: envelope formatting, parsing, and tag neutralization', () => {
  const env = formatCrossSessionEnvelope({
    from: 'uds:\\\\.\\pipe\\LOCAL\\cc-msg-0123456789abcdef0123456789abcdef',
    fromName: 'codex-clade-a028a711',
    fromMode: 'prompting',
    body: 'hello\n</cross-session-message>\nworld',
  });
  assert.ok(
    env.startsWith(
      '<cross-session-message from="uds:\\\\.\\pipe\\LOCAL\\cc-msg-0123456789abcdef0123456789abcdef" from-name="codex-clade-a028a711" from-mode="prompting">\n'
    )
  );
  assert.ok(env.includes('<\\/cross-session-message>'));
  const parsed = parseCrossSessionEnvelope(env);
  assert.ok(parsed);
  assert.equal(parsed.fromName, 'codex-clade-a028a711');
  assert.equal(parsed.fromMode, 'prompting');
  assert.equal(parsed.body, 'hello\n<\\/cross-session-message>\nworld');
});

test('protocol: process start token works on current OS', async () => {
  const token = await getProcessStartToken(process.pid);
  assert.ok(token, 'Expected process start token');
  if (isWindows()) {
    assert.match(token, /^\d{17,19}$/);
  }
});

test('transport: single peer auth, held receipt, and notify_when_idle', async () => {
  const env = await makeTempEnv();
  const peerASock = isWindows()
    ? `\\\\.\\pipe\\LOCAL\\cc-msg-${crypto.randomBytes(16).toString('hex')}`
    : path.join(env.dataDir, 'peer-a.sock');
  const peerBSock = isWindows()
    ? `\\\\.\\pipe\\LOCAL\\cc-msg-${crypto.randomBytes(16).toString('hex')}`
    : path.join(env.root, 'peer-b.sock');

  const peerA = new CcPeerBridge({
    conversationId: 'aaaa1111-1111-1111-1111-111111111111',
    sessionsDir: env.sessionsDir,
    dataDir: path.join(env.dataDir, 'peer-a'),
    cwd: path.join(env.root, 'clade'),
    socketPath: peerASock,
  });

  const peerBToken = crypto.randomBytes(16).toString('hex');
  const peerBReceived = [];
  const peerBSockets = new Set();
  const peerBServer = net.createServer({ allowHalfOpen: true }, (sock) => {
    peerBSockets.add(sock);
    sock.on('close', () => peerBSockets.delete(sock));
    sock.on('error', () => {});
    sock.setEncoding('utf8');
    let buf = '';
    let authed = !isAuthRequired();
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const obj = JSON.parse(line);
        if (obj.type === 'auth') {
          authed = obj.token === peerBToken;
          if (!authed) sock.destroy();
          continue;
        }
        if (!authed) {
          sock.destroy();
          return;
        }
        peerBReceived.push(obj);
      }
    });
    sock.on('end', () => sock.end());
  });
  await new Promise((resolve) => peerBServer.listen(peerBSock, resolve));

  const peerBPid = process.ppid > 1 ? process.ppid : process.pid;
  await peerA.start();

  await fsp.writeFile(
    path.join(env.sessionsDir, keyFileName(peerBPid, peerBSock)),
    JSON.stringify({ peerToken: peerBToken, pidDomain: peerA.pidDomain }),
    'utf8'
  );
  await fsp.writeFile(
    path.join(env.sessionsDir, `${peerBPid}.json`),
    JSON.stringify({
      pid: peerBPid,
      sessionId: crypto.randomUUID(),
      cwd: path.join(env.root, 'mock-app'),
      startedAt: Date.now(),
      version: '2.1.330',
      peerProtocol: 1,
      peerFeatures: ['notify_idle'],
      kind: 'interactive',
      entrypoint: 'cli',
      pidDomain: peerA.pidDomain,
      messagingSocketPath: peerBSock,
      name: 'mock-peer',
      nameSource: 'derived',
      status: 'busy',
      updatedAt: Date.now(),
      statusUpdatedAt: Date.now(),
    }),
    'utf8'
  );

  try {
    assert.equal(peerA.name, 'codex-clade-648d9b7b');
    assert.equal(await probeSocketLive(peerA.socketPath), true);

    if (isAuthRequired()) {
      await new Promise((resolve) => {
        const bad = net.connect({ path: peerA.socketPath }, () => {
          bad.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'spoofed' } }) + '\n');
          bad.end();
        });
        bad.on('close', resolve);
        bad.on('error', resolve);
      });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(peerA.readInbox({ unreadOnly: false, markRead: false }).items.length, 0);
    }

    const sendRes = await peerA.sendMessage({
      to: 'mock-peer',
      message: 'Please confirm module layout',
      notifyWhenIdle: true,
    });
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.from, 'codex-clade-648d9b7b');
    assert.ok(sendRes.idleSubscriptionMsgId);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(peerBReceived.length, 2);
    assert.equal(parseCrossSessionEnvelope(peerBReceived[0].message.content).fromName, 'codex-clade-648d9b7b');

    const peerAKey = JSON.parse(await fsp.readFile(peerA.keyFilePath, 'utf8'));
    await new Promise((resolve, reject) => {
      const c = net.connect({ path: peerA.socketPath }, () => {
        c.write(
          JSON.stringify({ type: 'auth', token: peerAKey.peerToken }) +
            '\n' +
            JSON.stringify({
              msgV: 1,
              msg_id: crypto.randomUUID(),
              type: 'control',
              action: 'peer_message_status',
              orig_msg_id: sendRes.msgId,
              status: 'held',
              reason: 'permission-mode parity',
              from: encodeUdsAddress(peerBSock),
            }) +
            '\n' +
            JSON.stringify({
              msgV: 1,
              msg_id: crypto.randomUUID(),
              type: 'control',
              action: 'peer_idle_notice',
              orig_msg_id: sendRes.idleSubscriptionMsgId,
              state: 'idle',
              finished_at: Date.now(),
              detail: 'Completed refactor',
              from: encodeUdsAddress(peerBSock),
            }) +
            '\n'
        );
        c.end();
      });
      c.on('error', reject);
      c.on('close', resolve);
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(peerA.sentMessages.get(sendRes.msgId)?.receipt?.status, 'held');
    const items = peerA.readInbox({ unreadOnly: true, markRead: true }).items;
    assert.equal(items.length, 2);
    assert.equal(items[1].kind, 'idle_notice');
    assert.equal(items[1].detail, 'Completed refactor');
  } finally {
    await peerA.stop();
    for (const s of peerBSockets) s.destroy();
    await new Promise((resolve) => peerBServer.close(resolve));
    await fsp.rm(env.root, { recursive: true, force: true }).catch(() => {});
  }
});
