import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  COMPAT_CC_VERSION,
  MAX_LINE_BYTES,
  PEER_FEATURES,
  PEER_PROTOCOL_VERSION,
  atomicWriteJson,
  canonicalNameKey,
  canonicalizeSocketPath,
  decodeUdsAddress,
  deriveConversationPeerName,
  discoverPeers,
  encodeUdsAddress,
  findPeerAuthToken,
  formatCrossSessionEnvelope,
  generateSocketPath,
  getAllCandidateSessionsDirs,
  getDefaultSessionsDir,
  getPidDomain,
  getProcessStartToken,
  isAuthRequired,
  isProcessAlive,
  isValidLocalSocketAddress,
  isValidUuid,
  isWindows,
  keyFileName,
  normalizePeerName,
  parseCrossSessionEnvelope,
  sanitizeStatus,
  timingSafeTokenEqual,
} from './protocol.mjs';

const FIRST_LINE_DEADLINE_MS = 30000;
const MAX_INBOX_ITEMS = 300;
const MAX_IDLE_SUBSCRIBERS = 32;

export class CcPeerBridge extends EventEmitter {
  constructor(options = {}) {
    super();
    this.sessionsDir = options.sessionsDir || getDefaultSessionsDir();
    this.dataDir = options.dataDir;
    this.conversationId = options.conversationId || 'default';
    this.explicitCwd = false;
    this.explicitName = Boolean(options.name);

    this.pid = process.pid;
    this.sessionId = isValidUuid(this.conversationId) ? this.conversationId : crypto.randomUUID();
    this.startedAt = Date.now();
    this.procStart = undefined;
    this.pidDomain = getPidDomain();

    this.cwd = options.cwd || process.env.CC_BRIDGE_CWD || os.homedir();
    this.name =
      (options.name ? normalizePeerName(options.name) : '') ||
      deriveConversationPeerName(options.cwd || '', this.conversationId);
    this.nameSource = this.explicitName ? 'user' : 'derived';
    this.nameSince = this.startedAt;
    this.status = sanitizeStatus(options.status || 'idle');
    this.defaultFromMode = 'prompting';

    this.socketPath = options.socketPath || generateSocketPath();
    this.udsAddress = encodeUdsAddress(this.socketPath);
    this.peerToken = crypto.randomBytes(16).toString('hex');

    this.keyFilePath = undefined;
    this.sessionFilePath = path.join(this.sessionsDir, `${this.pid}.json`);

    this.server = null;
    this.connectedClients = new Set();
    this.started = false;
    this.stopped = false;

    this.seq = 0;
    this.inbox = [];
    this.sentMessages = new Map();
    this.idleSubscribers = [];
    this.outboundIdleSubs = new Map();

    this.persistChain = Promise.resolve();
    this.sessionWriteChain = Promise.resolve();
  }

  get inboxFilePath() {
    return path.join(this.dataDir, 'inbox.json');
  }

  get identityFilePath() {
    return path.join(this.dataDir, 'identity.json');
  }

  getIdentity() {
    return {
      conversationId: this.conversationId,
      pid: this.pid,
      sessionId: this.sessionId,
      name: this.name,
      nameSource: this.nameSource,
      cwd: this.cwd,
      status: this.status,
      defaultFromMode: this.defaultFromMode,
      messagingSocketPath: this.socketPath,
      udsAddress: this.udsAddress,
      sessionsDir: this.sessionsDir,
      dataDir: this.dataDir,
      inboxFile: this.inboxFilePath,
      startedAt: this.startedAt,
      peerProtocol: PEER_PROTOCOL_VERSION,
      peerFeatures: [...PEER_FEATURES],
      unreadCount: this.inbox.filter((item) => !item.read).length,
      totalInboxCount: this.inbox.length,
      idleSubscriberCount: this.idleSubscribers.length,
      lastSeq: this.seq,
    };
  }

  async start() {
    if (this.started) return;
    await fsp.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.sessionsDir, { recursive: true, mode: 0o700 });
    await this._loadPersistedIdentity();
    try {
      const saved = JSON.parse(await fsp.readFile(this.inboxFilePath, 'utf8'));
      if (saved.conversationId === this.conversationId && Array.isArray(saved.items)) {
        this.inbox = saved.items.slice(-MAX_INBOX_ITEMS);
        this.seq = saved.lastSeq || 0;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    await this._cleanupPreviousCrashState();

    if (!isWindows()) {
      await fsp.mkdir(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
      const dir = await fsp.lstat(path.dirname(this.socketPath));
      if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) {
        throw new Error('Expected a private socket directory owned by this user');
      }
      await fsp.unlink(this.socketPath).catch(() => {});
    }

    this.server = net.createServer({ allowHalfOpen: true }, (socket) => {
      this._handleConnection(socket);
    });

    this.server.on('error', (err) => {
      this._log(`server error: ${err.message}`);
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      this.server.once('error', onError);
      this.server.listen(this.socketPath, () => {
        this.server.removeListener('error', onError);
        resolve();
      });
    });

    if (!isWindows()) {
      await fsp.chmod(this.socketPath, 0o600).catch(() => {});
    }

    this.procStart = await getProcessStartToken(this.pid);

    await this._publishKeyFile();
    await this._writeSessionRecord();
    await this._persistInbox();

    this.started = true;
    this._log(`listening on ${this.socketPath} as "${this.name}" (conv=${this.conversationId}, pid=${this.pid})`);
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;

    if (this.idleSubscribers.length > 0) {
      await this._flushIdleSubscribers('exited').catch(() => {});
    }

    for (const client of this.connectedClients) {
      try {
        client.destroy();
      } catch {
        // ignore
      }
    }
    this.connectedClients.clear();

    if (this.server) {
      await new Promise((resolve) => {
        try {
          this.server.close(() => resolve());
        } catch {
          resolve();
        }
      });
      this.server = null;
    }

    await Promise.all([this.persistChain, this.sessionWriteChain]);
    await this._cleanupFiles();
  }

  stopSync() {
    try {
      if (this.keyFilePath) fs.unlinkSync(this.keyFilePath);
    } catch {
      // ignore
    }
    try {
      if (this.sessionFilePath) fs.unlinkSync(this.sessionFilePath);
    } catch {
      // ignore
    }
    if (!isWindows()) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // ignore
      }
    }
  }

  async _cleanupFiles() {
    if (this.keyFilePath) {
      await fsp.unlink(this.keyFilePath).catch(() => {});
      this.keyFilePath = undefined;
    }
    if (this.sessionFilePath) {
      await fsp.unlink(this.sessionFilePath).catch(() => {});
    }
    if (!isWindows()) {
      await fsp.unlink(this.socketPath).catch(() => {});
    }
  }

  async _loadPersistedIdentity() {
    try {
      const raw = await fsp.readFile(this.identityFilePath, 'utf8');
      const saved = JSON.parse(raw);
      if (!this.explicitName && typeof saved.name === 'string' && saved.name.trim()) {
        const clean = normalizePeerName(saved.name);
        if (clean) {
          this.name = clean;
          this.explicitName = true;
          this.nameSource = 'user';
        }
      }
      if (typeof saved.defaultFromMode === 'string' && ['prompting', 'bypass', 'none'].includes(saved.defaultFromMode)) {
        this.defaultFromMode = saved.defaultFromMode;
      }
    } catch {
      // No saved identity yet
    }
  }

  // Windows can terminate the entire Codex job before Node sees stdin EOF.
  // Reclaim only this plugin's own dead records in the primary registry.
  async _cleanupPreviousCrashState() {
    for (const file of await fsp.readdir(this.sessionsDir)) {
      if (!/^\d+\.json$/.test(file)) continue;
      const pid = Number.parseInt(file, 10);
      if (pid < 2 || isProcessAlive(pid)) continue;
      const session = path.join(this.sessionsDir, file);
      try {
        const record = JSON.parse(await fsp.readFile(session, 'utf8'));
        if (record.ccCodexBridge !== 1 || record.pid !== pid || record.pidDomain !== this.pidDomain ||
            !isValidLocalSocketAddress(record.messagingSocketPath) || isProcessAlive(pid)) continue;
        const key = path.join(this.sessionsDir, keyFileName(pid, record.messagingSocketPath));
        await fsp.unlink(key).catch(() => {});
        await fsp.unlink(session);
      } catch {
        // Concurrent sweep, foreign or incomplete registry record.
      }
    }
  }

  async _publishKeyFile() {
    const kName = keyFileName(this.pid, this.socketPath);
    this.keyFilePath = path.join(this.sessionsDir, kName);
    const payload = {
      peerToken: this.peerToken,
      ...(this.procStart ? (isWindows() ? { procStartFt: this.procStart } : { procStart: this.procStart }) : {}),
      pidDomain: this.pidDomain,
    };
    await atomicWriteJson(this.keyFilePath, payload);
    if (!isWindows()) {
      await fsp.chmod(this.keyFilePath, 0o600).catch(() => {});
    }
  }

  async _writeSessionRecord() {
    const now = Date.now();
    const record = {
      ccCodexBridge: 1,
      pid: this.pid,
      sessionId: this.sessionId,
      cwd: this.cwd,
      startedAt: this.startedAt,
      ...(this.procStart ? { procStart: this.procStart } : {}),
      version: COMPAT_CC_VERSION,
      peerProtocol: PEER_PROTOCOL_VERSION,
      peerFeatures: [...PEER_FEATURES],
      kind: 'interactive',
      entrypoint: 'cli',
      pidDomain: this.pidDomain,
      asksForConvertedSkills: null,
      messagingSocketPath: this.socketPath,
      name: this.name,
      nameSource: 'user',
      nameSince: this.nameSince,
      status: this.status,
      updatedAt: now,
      statusUpdatedAt: now,
    };
    this.sessionWriteChain = this.sessionWriteChain
      .catch(() => {})
      .then(() => atomicWriteJson(this.sessionFilePath, record));
    await this.sessionWriteChain;
  }

  async applyHookUpdate({ status, cwd } = {}) {
    let changed = false;
    const prevStatus = this.status;

    if (typeof status === 'string' && status.trim()) {
      const nextStatus = sanitizeStatus(status.trim());
      if (nextStatus !== this.status) {
        this.status = nextStatus;
        changed = true;
      }
    }

    if (!this.explicitCwd && typeof cwd === 'string' && cwd.trim() && cwd.trim() !== this.cwd) {
      this.cwd = cwd.trim();
      changed = true;
      if (!this.explicitName) {
        const derived = deriveConversationPeerName(this.cwd, this.conversationId);
        if (derived && derived !== this.name) {
          this.name = derived;
          this.nameSince = Date.now();
        }
      }
    }

    if (changed) {
      await this._writeSessionRecord();
      await this._persistInbox();
    }

    if (prevStatus !== 'idle' && this.status === 'idle' && this.idleSubscribers.length > 0) {
      await this._flushIdleSubscribers('idle').catch(() => {});
    }

    return this.getIdentity();
  }

  async setIdentity({ name, cwd, status, defaultFromMode } = {}) {
    let persistPref = false;
    if (typeof name === 'string' && name.trim()) {
      const clean = normalizePeerName(name);
      if (clean) {
        if (clean !== this.name || !this.explicitName) {
          this.name = clean;
          this.nameSince = Date.now();
          this.explicitName = true;
          this.nameSource = 'user';
          persistPref = true;
        }
      }
    }
    if (typeof cwd === 'string' && cwd.trim()) {
      this.cwd = cwd.trim();
      this.explicitCwd = true;
    }
    const prevStatus = this.status;
    if (typeof status === 'string' && status.trim()) {
      this.status = sanitizeStatus(status.trim());
    }
    if (typeof defaultFromMode === 'string' && ['prompting', 'bypass', 'none'].includes(defaultFromMode)) {
      this.defaultFromMode = defaultFromMode;
      persistPref = true;
    }

    if (persistPref) {
      await atomicWriteJson(this.identityFilePath, {
        name: this.explicitName ? this.name : undefined,
        defaultFromMode: this.defaultFromMode,
        updatedAt: Date.now(),
      });
    }

    await this._writeSessionRecord();
    await this._persistInbox();

    if (prevStatus !== 'idle' && this.status === 'idle' && this.idleSubscribers.length > 0) {
      await this._flushIdleSubscribers('idle').catch(() => {});
    }

    return this.getIdentity();
  }

  async listPeers({ includeSelf = false } = {}) {
    const dirs = getAllCandidateSessionsDirs(this.sessionsDir);
    return discoverPeers({
      sessionsDirs: dirs,
      excludeSocketPath: this.socketPath,
      includeSelf,
    });
  }

  async resolveTarget(to) {
    if (typeof to !== 'string' || !to.trim()) {
      throw new Error('Target peer `to` must be a non-empty string (peer name, PID, sessionId, or uds: address).');
    }
    const raw = to.trim();

    if (
      raw.startsWith('uds:') ||
      raw.startsWith('\\\\.\\pipe\\') ||
      raw.startsWith('\\\\?\\pipe\\') ||
      (raw.startsWith('/') && raw.endsWith('.sock'))
    ) {
      const sock = decodeUdsAddress(raw);
      const canon = canonicalizeSocketPath(sock);
      if (!canon || !isValidLocalSocketAddress(sock)) {
        throw new Error(`Invalid local socket path: ${raw}`);
      }
      if (canon === canonicalizeSocketPath(this.socketPath)) {
        throw new Error('Cannot send a message to yourself.');
      }
      const peers = await this.listPeers();
      const matched = peers.find((p) => p.canonicalSocket === canon);
      if (!matched) throw new Error('Address does not match a live registered peer.');
      return { sock, name: matched.name, peer: matched, sessionsDirs: [matched.sessionsDir] };
    }

    const peers = await this.listPeers();
    if (peers.length === 0) {
      throw new Error(`No live peer sessions found in ${this.sessionsDir}.`);
    }

    if (/^\d+$/.test(raw)) {
      const pidNum = Number.parseInt(raw, 10);
      const matched = peers.find((p) => p.pid === pidNum);
      if (matched) {
        return { sock: matched.messagingSocketPath, name: matched.name, peer: matched, sessionsDirs: [matched.sessionsDir] };
      }
    }

    if (isValidUuid(raw)) {
      const matched = peers.filter((p) => p.sessionId && p.sessionId.toLowerCase() === raw.toLowerCase());
      if (matched.length === 1) {
        return { sock: matched[0].messagingSocketPath, name: matched[0].name, peer: matched[0], sessionsDirs: [matched[0].sessionsDir] };
      }
    }

    const stripped = raw.replace(/\s*\[[0-9a-f]{6,12}\]$/i, '').trim();
    const targetKey = canonicalNameKey(stripped);

    let matches = peers.filter((p) => p.name === stripped);
    if (matches.length === 0) {
      matches = peers.filter((p) => canonicalNameKey(p.name) === targetKey);
    }

    if (matches.length === 1) {
      return {
        sock: matches[0].messagingSocketPath,
        name: matches[0].name,
        peer: matches[0],
        sessionsDirs: [matches[0].sessionsDir],
      };
    }

    if (matches.length > 1) {
      const details = matches
        .map((p) => `  - ${p.name} (pid=${p.pid}, status=${p.status}, cwd=${p.cwd}, address=${p.udsAddress})`)
        .join('\n');
      throw new Error(`Multiple live peers match "${to}". Disambiguate using PID or uds: address:\n${details}`);
    }

    const available = peers.map((p) => `${p.name} (pid=${p.pid}, status=${p.status})`).join(', ');
    throw new Error(`No live peer matching "${to}". Active peers: ${available}`);
  }

  async _sendRawFrame(targetSock, frameObj, sessionsDirs) {
    const serialized = JSON.stringify(frameObj);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_LINE_BYTES - 128) {
      throw new Error(`Message exceeds maximum frame size (${MAX_LINE_BYTES} bytes).`);
    }

    let authLine = '';
    const authNeeded = isAuthRequired();
    const tokenRes = await findPeerAuthToken(targetSock, sessionsDirs || getAllCandidateSessionsDirs(this.sessionsDir));
    if (tokenRes.kind === 'token') {
      authLine = `${JSON.stringify({ type: 'auth', token: tokenRes.token })}\n`;
    } else if (authNeeded) {
      throw new Error(
        `No valid auth key found for ${targetSock} (${tokenRes.kind}). Ensure the peer is running and registered in ${this.sessionsDir}.`
      );
    }

    const wirePayload = `${authLine}${serialized}\n`;

    await new Promise((resolve, reject) => {
      const client = net.connect({ path: targetSock });
      let errored = false;
      client.setTimeout(5000, () => {
        errored = true;
        client.destroy();
        reject(new Error(`Timed out connecting to peer socket: ${targetSock}`));
      });
      client.on('error', (err) => {
        errored = true;
        reject(new Error(`Failed to send to ${targetSock}: ${err.message}`));
      });
      client.on('connect', () => {
        client.write(wirePayload);
        if (process.platform === 'darwin') {
          setTimeout(() => {
            if (!client.destroyed) client.end();
          }, 150);
        } else {
          client.end();
        }
      });
      client.on('close', () => {
        if (!errored) resolve();
      });
    });
  }

  async sendMessage({
    to,
    message,
    priority = 'next',
    fromMode,
    notifyWhenIdle = false,
    waitReplySeconds = 0,
    signal,
  }) {
    if (typeof message !== 'string' || message.trim().length === 0) {
      throw new Error('`message` must be a non-empty string.');
    }

    const resolved = await this.resolveTarget(to);
    signal?.throwIfAborted();
    const effectiveMode = fromMode === undefined ? this.defaultFromMode : fromMode;
    const envelopeMode = effectiveMode === 'none' ? undefined : effectiveMode;
    const msgId = crypto.randomUUID();
    const safePriority = priority === 'now' ? 'now' : 'next';

    const envelope = formatCrossSessionEnvelope({
      from: this.udsAddress,
      fromName: this.name,
      fromMode: envelopeMode,
      body: message,
    });

    const frame = {
      msgV: 1,
      msg_id: msgId,
      type: 'user',
      message: {
        role: 'user',
        content: envelope,
      },
      priority: safePriority,
      from: this.udsAddress,
    };

    const sentRecord = {
      msgId,
      to: encodeUdsAddress(resolved.sock),
      toSocket: resolved.sock,
      toName: resolved.name,
      sentAt: Date.now(),
      receipt: null,
    };
    this.sentMessages.set(msgId, sentRecord);
    if (this.sentMessages.size > 200) {
      const oldest = this.sentMessages.keys().next().value;
      if (oldest) this.sentMessages.delete(oldest);
    }

    const seqBeforeSend = this.seq;
    await this._sendRawFrame(resolved.sock, frame, resolved.sessionsDirs);

    let idleSubMsgId, idleSubscriptionError;
    if (notifyWhenIdle) {
      const subRes = await this.subscribeIdle({ to: resolved.sock, fromMode: effectiveMode }).catch((err) => ({
        error: err.message,
      }));
      idleSubscriptionError = subRes.error;
      if (subRes.msgId) {
        idleSubMsgId = subRes.msgId;
      }
    }

    const initialReceiptWaitMs = waitReplySeconds > 0 ? 0 : 300;
    if (initialReceiptWaitMs > 0) {
      await this._waitForReceiptOrDelay(msgId, initialReceiptWaitMs);
    }

    let replyResult = null;
    if (waitReplySeconds > 0) {
      replyResult = await this.waitForMessage({
        timeoutSeconds: waitReplySeconds,
        fromSocket: resolved.sock,
        afterSeq: seqBeforeSend,
        includeIdleNotices: notifyWhenIdle,
        watchMsgId: msgId,
        signal,
      });
    }

    return {
      ok: true,
      msgId,
      conversationId: this.conversationId,
      to: resolved.name,
      toAddress: encodeUdsAddress(resolved.sock),
      toPid: resolved.peer?.pid,
      from: this.name,
      fromAddress: this.udsAddress,
      fromMode: envelopeMode || 'none',
      receipt: sentRecord.receipt,
      ...(idleSubscriptionError ? { idleSubscriptionError } : {}),
      ...(idleSubMsgId ? { idleSubscriptionMsgId: idleSubMsgId } : {}),
      ...(replyResult ? { waitResult: replyResult } : {}),
      lastSeq: this.seq,
    };
  }

  async subscribeIdle({ to, fromMode } = {}) {
    const resolved = await this.resolveTarget(to);
    const effectiveMode = fromMode === undefined ? this.defaultFromMode : fromMode;
    const msgId = crypto.randomUUID();

    const frame = {
      msgV: 1,
      msg_id: msgId,
      type: 'control',
      action: 'notify_when_idle',
      from: this.udsAddress,
      ...(effectiveMode && effectiveMode !== 'none' ? { from_mode: effectiveMode } : {}),
    };

    this.outboundIdleSubs.set(msgId, {
      to: encodeUdsAddress(resolved.sock),
      toSocket: resolved.sock,
      toName: resolved.name,
      subscribedAt: Date.now(),
    });
    if (this.outboundIdleSubs.size > 100) {
      const oldest = this.outboundIdleSubs.keys().next().value;
      if (oldest) this.outboundIdleSubs.delete(oldest);
    }

    await this._sendRawFrame(resolved.sock, frame, resolved.sessionsDirs);
    return {
      ok: true,
      msgId,
      conversationId: this.conversationId,
      from: this.name,
      to: resolved.name,
      toAddress: encodeUdsAddress(resolved.sock),
      lastSeq: this.seq,
    };
  }

  _waitForReceiptOrDelay(msgId, delayMs) {
    return new Promise((resolve) => {
      const existing = this.sentMessages.get(msgId)?.receipt;
      if (existing) {
        resolve(existing);
        return;
      }
      const onReceipt = (item) => {
        if (item.origMsgId === msgId) {
          cleanup();
          resolve(item);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, delayMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.removeListener('receipt', onReceipt);
      };
      this.on('receipt', onReceipt);
    });
  }

  readInbox({ unreadOnly = true, markRead = true, limit = 50, from, kind } = {}) {
    let items = this.inbox;
    if (unreadOnly) {
      items = items.filter((item) => !item.read);
    }
    if (kind && kind !== 'all') {
      items = items.filter((item) => item.kind === kind);
    }
    if (from && typeof from === 'string' && from.trim()) {
      const q = from.trim();
      const qCanonSock = canonicalizeSocketPath(decodeUdsAddress(q));
      const qNameKey = canonicalNameKey(q);
      items = items.filter((item) => {
        if (qCanonSock && item.fromSocket && canonicalizeSocketPath(item.fromSocket) === qCanonSock) {
          return true;
        }
        return (
          (item.fromName && canonicalNameKey(item.fromName) === qNameKey) ||
          (item.from && item.from === q)
        );
      });
    }

    const count = Math.max(1, Math.min(limit, MAX_INBOX_ITEMS));
    const capped = unreadOnly ? items.slice(0, count) : items.slice(-count);
    const snapshot = capped.map((item) => ({ ...item }));

    if (markRead && capped.length > 0) {
      for (const item of capped) {
        item.read = true;
      }
      this._persistInbox().catch(() => {});
    }

    return {
      conversationId: this.conversationId,
      items: snapshot,
      unreadRemaining: this.inbox.filter((item) => !item.read).length,
      lastSeq: this.seq,
    };
  }

  async waitForMessage({
    timeoutSeconds = 60,
    from,
    fromSocket,
    afterSeq,
    includeIdleNotices = true,
    markRead = true,
    watchMsgId,
    signal,
  } = {}) {
    signal?.throwIfAborted();
    const timeoutMs = Math.max(1000, Math.min(Number(timeoutSeconds) || 60, 600) * 1000);
    const filterCanonSock = fromSocket
      ? canonicalizeSocketPath(fromSocket)
      : from && (from.startsWith('uds:') || from.startsWith('\\\\.\\pipe\\') || from.startsWith('/'))
        ? canonicalizeSocketPath(decodeUdsAddress(from))
        : undefined;
    const filterNameKey = from && !filterCanonSock ? canonicalNameKey(from) : undefined;

    const matchesItem = (item) => {
      if (afterSeq !== undefined && item.seq <= afterSeq) return false;
      if (item.kind === 'receipt') {
        if (watchMsgId && item.origMsgId === watchMsgId) {
          return ['held', 'denied', 'expired', 'refused', 'dropped'].includes(item.status);
        }
        return false;
      }
      if (item.kind === 'idle_notice' && !includeIdleNotices) return false;
      if (filterCanonSock) {
        if (!item.fromSocket) return false;
        return canonicalizeSocketPath(item.fromSocket) === filterCanonSock;
      }
      if (filterNameKey) {
        return item.fromName ? canonicalNameKey(item.fromName) === filterNameKey : false;
      }
      return item.kind === 'message' || (includeIdleNotices && item.kind === 'idle_notice');
    };

    const existing = this.inbox.find((item) =>
      afterSeq !== undefined ? matchesItem(item) : !item.read && matchesItem(item)
    );
    if (existing) {
      if (markRead) {
        existing.read = true;
        this._persistInbox().catch(() => {});
      }
      return { conversationId: this.conversationId, timedOut: false, item: { ...existing }, lastSeq: this.seq };
    }

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const onItem = (item) => {
        if (!matchesItem(item)) return;
        cleanup();
        if (markRead) {
          item.read = true;
          this._persistInbox().catch(() => {});
        }
        resolve({ conversationId: this.conversationId, timedOut: false, item: { ...item }, lastSeq: this.seq });
      };

      const timer = setTimeout(() => {
        cleanup();
        resolve({
          conversationId: this.conversationId,
          timedOut: true,
          item: null,
          receipt: watchMsgId ? this.sentMessages.get(watchMsgId)?.receipt || null : null,
          lastSeq: this.seq,
        });
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.removeListener('inbox_item', onItem);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      this.on('inbox_item', onItem);
    });
  }

  _handleConnection(socket) {
    if (this.stopped) return socket.destroy();
    this.connectedClients.add(socket);
    socket.setEncoding('utf8');

    const authRequired = isAuthRequired();
    let authedRole = undefined;
    let sawFirstLine = false;
    let buffer = '';

    const deadline = setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, FIRST_LINE_DEADLINE_MS);
    deadline.unref?.();

    const clearDeadline = () => {
      clearTimeout(deadline);
    };

    socket.once('close', () => {
      clearDeadline();
      this.connectedClients.delete(socket);
    });
    socket.once('error', () => {
      clearDeadline();
      this.connectedClients.delete(socket);
    });

    const handleParsedLine = (obj) => {
      const isFirst = !sawFirstLine;
      sawFirstLine = true;

      if (obj && typeof obj === 'object' && obj.type === 'auth') {
        if (isFirst) {
          if (timingSafeTokenEqual(obj.token, this.peerToken)) {
            authedRole = 'peer';
          } else if (authRequired) {
            this._log('dropped connection with invalid auth token');
            socket.destroy();
          }
        }
        return;
      }

      if (authRequired && authedRole === undefined) {
        this._log('dropped unauthenticated connection');
        socket.destroy();
        return;
      }

      this._handleFrame(obj, authedRole).catch((err) => {
        this._log(`failed to process incoming frame: ${err.message}`);
      });
    };

    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) {
        this._log('dropped oversized frame');
        buffer = '';
        socket.destroy();
        return;
      }

      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) {
          if (authRequired && authedRole === undefined) {
            sawFirstLine = true;
            socket.destroy();
            buffer = '';
            return;
          }
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          if (authRequired && authedRole === undefined) {
            socket.destroy();
            buffer = '';
            return;
          }
          continue;
        }
        handleParsedLine(parsed);
        if (socket.destroyed) {
          buffer = '';
          return;
        }
      }
    });

    socket.on('end', () => {
      if (buffer.trim() && !socket.destroyed) {
        try {
          const parsed = JSON.parse(buffer);
          handleParsedLine(parsed);
        } catch {
          // ignore malformed trailing fragment
        }
      }
      if (!socket.destroyed) {
        socket.end();
      }
    });
  }

  async _handleFrame(frame, authedRole) {
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') {
      return;
    }

    if (frame.session_id !== undefined && frame.session_id !== this.sessionId) {
      this._log(`ignoring frame with mismatched session_id: ${frame.session_id}`);
      return;
    }

    if (frame.type === 'user') {
      const rawContent = frame.message?.content;
      if (typeof rawContent !== 'string' || rawContent.length === 0) return;

      const parsedEnv = parseCrossSessionEnvelope(rawContent);
      const fromAddress = parsedEnv?.from || (typeof frame.from === 'string' ? frame.from : undefined);
      const fromSocket = fromAddress ? decodeUdsAddress(fromAddress) : undefined;
      let fromName = parsedEnv?.fromName;

      if (!fromName && fromSocket) {
        const peers = await this.listPeers().catch(() => []);
        const canon = canonicalizeSocketPath(fromSocket);
        const found = peers.find((p) => p.canonicalSocket === canon);
        if (found) fromName = found.name;
      }

      const item = this._pushInbox({
        kind: 'message',
        msgId: typeof frame.msg_id === 'string' ? frame.msg_id : crypto.randomUUID(),
        from: fromAddress || 'unknown',
        fromSocket,
        fromName: fromName || fromAddress || 'unknown',
        fromMode: parsedEnv?.fromMode,
        fromSession: parsedEnv?.fromSession,
        priority: frame.priority || 'next',
        body: parsedEnv ? parsedEnv.body : rawContent,
        authenticated: authedRole !== undefined,
      });

      this.emit('message', item);
      return;
    }

    if (frame.type === 'control') {
      const action = frame.action;

      if (action === 'peer_message_status') {
        const origMsgId = typeof frame.orig_msg_id === 'string' ? frame.orig_msg_id : undefined;
        const status =
          frame.status === 'expired' && frame.status_detail === 'refused' ? 'refused' : frame.status;
        const sentRec = origMsgId ? this.sentMessages.get(origMsgId) : undefined;
        const receiptObj = {
          status,
          reason: typeof frame.reason === 'string' ? frame.reason : undefined,
          dropReason: typeof frame.drop_reason === 'string' ? frame.drop_reason : undefined,
          from: typeof frame.from === 'string' ? frame.from : sentRec?.to,
          receivedAt: Date.now(),
        };
        if (sentRec) {
          sentRec.receipt = receiptObj;
        }
        const fromSocket = receiptObj.from ? decodeUdsAddress(receiptObj.from) : sentRec?.toSocket;
        const item = this._pushInbox({
          kind: 'receipt',
          msgId: typeof frame.msg_id === 'string' ? frame.msg_id : crypto.randomUUID(),
          origMsgId,
          status,
          reason: receiptObj.reason,
          dropReason: receiptObj.dropReason,
          from: receiptObj.from || 'unknown',
          fromSocket,
          fromName: sentRec?.toName || receiptObj.from || 'unknown',
          body: `[Delivery receipt: ${status}] ${receiptObj.reason || receiptObj.dropReason || ''}`.trim(),
        });
        this.emit('receipt', item);
        return;
      }

      if (action === 'peer_idle_notice') {
        const origMsgId = typeof frame.orig_msg_id === 'string' ? frame.orig_msg_id : undefined;
        const sub = origMsgId ? this.outboundIdleSubs.get(origMsgId) : undefined;
        if (origMsgId && frame.state !== 'unavailable') {
          this.outboundIdleSubs.delete(origMsgId);
        }
        const fromAddr = typeof frame.from === 'string' ? frame.from : sub?.to;
        const fromSocket = fromAddr ? decodeUdsAddress(fromAddr) : sub?.toSocket;
        const state = typeof frame.state === 'string' ? frame.state : 'idle';
        const detail = typeof frame.detail === 'string' ? frame.detail : undefined;
        const finishedAt = typeof frame.finished_at === 'number' ? frame.finished_at : undefined;
        const label = sub?.toName || fromAddr || 'peer';

        const item = this._pushInbox({
          kind: 'idle_notice',
          msgId: typeof frame.msg_id === 'string' ? frame.msg_id : crypto.randomUUID(),
          origMsgId,
          state,
          finishedAt,
          detail,
          from: fromAddr || 'unknown',
          fromSocket,
          fromName: label,
          body: `[Peer ${label} is ${state}]${detail ? ` ${detail}` : ''}`,
        });
        this.emit('idle_notice', item);
        return;
      }

      if (action === 'notify_when_idle') {
        const fromAddr = typeof frame.from === 'string' ? frame.from : undefined;
        const origMsgId = typeof frame.msg_id === 'string' ? frame.msg_id : undefined;
        if (!fromAddr || !origMsgId) return;
        const replyTarget = decodeUdsAddress(fromAddr);
        if (!isValidLocalSocketAddress(replyTarget)) return;
        if (canonicalizeSocketPath(replyTarget) === canonicalizeSocketPath(this.socketPath)) return;

        const targetKey = canonicalizeSocketPath(replyTarget);
        this.idleSubscribers = this.idleSubscribers.filter((s) => s.targetKey !== targetKey);
        if (this.idleSubscribers.length >= MAX_IDLE_SUBSCRIBERS) {
          this.idleSubscribers.shift();
        }
        this.idleSubscribers.push({
          targetKey,
          replyTarget,
          replyAddress: fromAddr,
          origMsgId,
          requestedAt: Date.now(),
        });

        if (this.status === 'idle') {
          await this._flushIdleSubscribers('idle').catch(() => {});
        }
      }
    }
  }

  async _flushIdleSubscribers(state = 'idle') {
    const subs = this.idleSubscribers.splice(0, this.idleSubscribers.length);
    if (subs.length === 0) return;

    const now = Date.now();
    await Promise.all(
      subs.map(async (sub) => {
        const frame = {
          msgV: 1,
          msg_id: crypto.randomUUID(),
          type: 'control',
          action: 'peer_idle_notice',
          orig_msg_id: sub.origMsgId,
          state,
          finished_at: now,
          from: this.udsAddress,
          ...(this.defaultFromMode && this.defaultFromMode !== 'none' ? { from_mode: this.defaultFromMode } : {}),
        };
        try {
          const target = await this.resolveTarget(sub.replyTarget);
          await this._sendRawFrame(target.sock, frame, target.sessionsDirs);
        } catch (err) {
          this._log(`failed to send peer_idle_notice to ${sub.replyAddress}: ${err.message}`);
        }
      })
    );
  }

  _pushInbox(entry) {
    this.seq += 1;
    const item = {
      seq: this.seq,
      receivedAt: Date.now(),
      read: false,
      ...entry,
    };
    this.inbox.push(item);
    if (this.inbox.length > MAX_INBOX_ITEMS) {
      this.inbox.splice(0, this.inbox.length - MAX_INBOX_ITEMS);
    }
    this._persistInbox().catch(() => {});
    this.emit('inbox_item', item);
    return item;
  }

  async _persistInbox() {
    const snapshot = {
      version: 2,
      conversationId: this.conversationId,
      pid: this.pid,
      peerName: this.name,
      udsAddress: this.udsAddress,
      status: this.status,
      lastSeq: this.seq,
      updatedAt: Date.now(),
      items: this.inbox,
    };
    this.persistChain = this.persistChain
      .then(() => atomicWriteJson(this.inboxFilePath, snapshot))
      .catch((err) => this._log(`failed to persist inbox: ${err.message}`));
    await this.persistChain;
  }

  _log(msg) {
    process.stderr.write(`[cc-bridge:${this.name}] ${msg}\n`);
  }
}
