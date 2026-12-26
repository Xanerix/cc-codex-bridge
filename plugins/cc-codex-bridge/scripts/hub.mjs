import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { getConversationDataDir, getDefaultSessionsDir } from './protocol.mjs';

// Codex supplies the thread on each call, even if several threads share stdio.
// Never guess from the last tool call or accept a thread override from the model.
export function threadId(meta, fallback) {
  const turn = meta?.['x-codex-turn-metadata'];
  return meta?.threadId || turn?.thread_id || meta?.sessionId || turn?.session_id || fallback;
}

class Worker {
  constructor(options, onExit) {
    this.pending = new Map();
    this.child = fork(new URL('./worker.mjs', import.meta.url), [JSON.stringify(options)], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      windowsHide: true,
    });
    this.child.on('message', ({ id, result, error, fatal }) => {
      if (fatal) this.fail(new Error(fatal));
      else this.pending.get(id)?.(error ? new Error(error) : null, result);
    });
    this.child.on('error', err => this.fail(err));
    this.done = new Promise(resolve => {
      this.child.once('exit', () => {
        this.fail(new Error('CC peer worker exited'));
        onExit();
        resolve();
      });
    });
  }

  fail(err) {
    for (const finish of this.pending.values()) finish(err);
  }

  call(name, args, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const cancel = () => {
        if (this.child.connected) this.child.send({ cancel: id }, () => {});
        finish(signal.reason || new Error('Cancelled'));
      };
      const finish = (error, result) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(cancel, 25000 + 1000 * (args.timeout_seconds ?? args.wait_reply_seconds ?? (name === 'cc_wait_message' ? 60 : 0)));
      this.pending.set(id, finish);
      signal.addEventListener('abort', cancel, { once: true });
      this.child.send({ id, name, args }, err => { if (err) finish(err); });
    });
  }

  async stop() {
    if (this.child.connected) this.child.send({ stop: true }, () => {});
    const timer = setTimeout(() => this.child.kill(), 7000);
    await this.done;
    clearTimeout(timer);
  }
}

export class CcBridgeHub {
  constructor({ dataDir, sessionsDir, name }) {
    this.dataDir = dataDir;
    this.sessionsDir = path.resolve(sessionsDir || getDefaultSessionsDir());
    this.name = name;
    this.fallback = process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID || randomUUID();
    this.workers = new Map();
  }

  call(name, args, meta, signal) {
    const conversationId = threadId(meta, this.fallback);
    let worker = this.workers.get(conversationId);
    if (!worker) {
      const dataDir = getConversationDataDir(this.dataDir, conversationId);
      worker = new Worker({
        conversationId, dataDir, sessionsDir: this.sessionsDir, name: this.name,
        cwd: args.cwd || process.env.CC_BRIDGE_CWD,
      }, () => this.workers.delete(conversationId));
      this.workers.set(conversationId, worker);
    }
    return worker.call(name, args, signal);
  }

  async stop() {
    await Promise.all([...this.workers.values()].map(worker => worker.stop()));
  }
}
