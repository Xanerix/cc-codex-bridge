import fs from 'node:fs';
import path from 'node:path';
import { CcPeerBridge } from './peer-transport.mjs';
import { isProcessAlive } from './protocol.mjs';

const options = JSON.parse(process.argv[2]);
const activityFile = path.join(options.dataDir, 'activity.json');
const lock = path.join(options.dataDir, 'worker.pid');
const active = new Map();
let ownsLock = false;
let closing = false;
let peer;

// A resumed thread can briefly overlap an old MCP process. Only one process
// may publish this thread's identity and update its persisted inbox.
function claimThread() {
  fs.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (!pid || isProcessAlive(pid)) throw new Error('This Codex thread already has a live peer. Retry after it closes.');
    fs.unlinkSync(lock);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
  ownsLock = true;
}

function activity() {
  try {
    const state = JSON.parse(fs.readFileSync(activityFile, 'utf8'));
    if (state.conversationId === options.conversationId) return state;
  } catch {
    // Hooks are optional.
  }
  return {};
}

async function start() {
  claimThread();
  const state = activity();
  peer = new CcPeerBridge({ ...options, cwd: options.cwd || state.cwd, status: state.status });
  await peer.start();
  const refresh = () => peer.applyHookUpdate(activity()).catch(err => console.error(err.message));
  fs.watchFile(activityFile, { interval: 400, persistent: false }, refresh);
  await refresh();
}

async function handle(name, args, signal) {
  switch (name) {
    case 'cc_list_peers': {
      if (args.cwd) await peer.applyHookUpdate({ cwd: args.cwd });
      const peers = await peer.listPeers({ includeSelf: args.include_self });
      return { self: peer.getIdentity(), peerCount: peers.length, peers };
    }
    case 'cc_send':
      return peer.sendMessage({
        to: args.to, message: args.message, priority: args.priority, fromMode: args.from_mode,
        notifyWhenIdle: args.notify_when_idle, waitReplySeconds: args.wait_reply_seconds, signal,
      });
    case 'cc_read_inbox':
      return peer.readInbox({
        unreadOnly: args.unread_only, markRead: args.mark_read, limit: args.limit,
        from: args.from, kind: args.kind,
      });
    case 'cc_wait_message':
      return peer.waitForMessage({
        from: args.from, timeoutSeconds: args.timeout_seconds, afterSeq: args.after_seq,
        includeIdleNotices: args.include_idle_notices, markRead: args.mark_read, signal,
      });
    case 'cc_notify_when_idle':
      return peer.subscribeIdle({ to: args.to, fromMode: args.from_mode });
    case 'cc_set_identity':
      return peer.setIdentity({
        name: args.name, cwd: args.cwd, status: args.status, defaultFromMode: args.default_from_mode,
      });
    default:
      throw new Error('Unknown CC tool');
  }
}

function respond(message) {
  if (process.connected) process.send(message, () => {});
}

process.on('exit', () => {
  peer?.stopSync();
  if (ownsLock) {
    try { fs.unlinkSync(lock); } catch {}
  }
});

const ready = start();
async function shutdown() {
  if (closing) return;
  closing = true;
  for (const controller of active.values()) controller.abort();
  await ready.catch(() => {});
  fs.unwatchFile(activityFile);
  await peer?.stop().catch(err => console.error(err.message));
  process.exit(0);
}

process.on('disconnect', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
ready.catch(err => {
  respond({ fatal: err.message });
  shutdown();
});

process.on('message', async ({ id, name, args, cancel, stop }) => {
  if (stop) return shutdown();
  if (cancel) return active.get(cancel)?.abort();
  if (closing) return;
  const controller = new AbortController();
  active.set(id, controller);
  try {
    await ready;
    controller.signal.throwIfAborted();
    const result = await handle(name, args, controller.signal);
    respond({ id, result });
  } catch (err) {
    respond({ id, error: err.message });
  } finally {
    active.delete(id);
  }
});
