import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const PEER_PROTOCOL_VERSION = 1;
export const PEER_FEATURES = ['notify_idle'];
export const COMPAT_CC_VERSION = '2.1.330';
export const MESSAGE_TAG = 'cross-session-message';
export const PIPE_PREFIX = 'cc-msg-';
export const PIPE_LOCAL_DIR = 'LOCAL';
export const MAX_LINE_BYTES = 1024 * 1024;

const WIN_PIPE_RE = /^[\\/]{2}[.?][\\/]pipe[\\/](?:(LOCAL)[\\/])?([^\\/]+)$/i;
const VALID_CC_PIPE_RE = /^(?:LOCAL\\)?cc-msg-[0-9a-f]{32}$/i;
const KEY_FILE_RE = /^(\d+)\.([0-9a-f]{64})\.key$/;
const SESSION_FILE_RE = /^(\d+)\.json$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PEER_TOKEN_RE = /^[0-9a-f]{32}$/;
const VALID_FROM_MODES = new Set(['prompting', 'bypass']);
const VALID_STATUSES = new Set(['busy', 'shell', 'idle', 'waiting']);

export function isWindows() {
  return process.platform === 'win32';
}

export function isAuthRequired() {
  return isWindows();
}

/**
 * Compute Claude Code's pidDomain across Windows, Linux, and macOS.
 */
export function getPidDomain() {
  if (isWindows()) {
    return `win32:${os.hostname().toLowerCase()}`;
  }
  if (process.platform === 'linux') {
    let machineId = '';
    let pidNs = '';
    try {
      machineId = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    } catch {
      // Optional in minimal containers
    }
    try {
      pidNs = fs.readlinkSync('/proc/self/ns/pid');
    } catch {
      // Optional
    }
    return `linux:${machineId}:${pidNs}`;
  }
  return process.platform;
}

export function getDefaultSessionsDir() {
  if (process.env.CC_BRIDGE_SESSIONS_DIR) {
    return path.resolve(process.env.CC_BRIDGE_SESSIONS_DIR);
  }
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(claudeConfigDir, 'sessions');
}

export function getAllCandidateSessionsDirs(primaryDir = getDefaultSessionsDir(), options = {}) {
  const dirs = [];
  const seenReal = new Set();
  const defaultClaudeSessions = path.resolve(
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
    'sessions'
  );
  const resolvedPrimary = path.resolve(primaryDir);
  const usingDefault = isWindows()
    ? resolvedPrimary.toLowerCase() === defaultClaudeSessions.toLowerCase()
    : resolvedPrimary === defaultClaudeSessions;
  const includeCladeAgents = options.includeCladeAgents ?? usingDefault;

  const tryAdd = (dirPath) => {
    if (!dirPath) return;
    const resolved = path.resolve(dirPath);
    let real = resolved;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      // Directory may not exist yet; still track primaryDir
    }
    const key = isWindows() ? real.toLowerCase() : real;
    if (seenReal.has(key)) return;
    seenReal.add(key);
    dirs.push(resolved);
  };

  tryAdd(primaryDir);

  if (process.env.CC_BRIDGE_EXTRA_SESSIONS_DIRS) {
    for (const part of process.env.CC_BRIDGE_EXTRA_SESSIONS_DIRS.split(path.delimiter)) {
      if (part.trim()) tryAdd(part.trim());
    }
  }

  // Also scan clade isolated agent profiles if present (junctions dedupe via realpathSync)
  if (includeCladeAgents) {
    const cladeAgentsDir = path.join(os.homedir(), '.clade', 'Agents');
    try {
      if (fs.existsSync(cladeAgentsDir)) {
        for (const entry of fs.readdirSync(cladeAgentsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const agentSessions = path.join(cladeAgentsDir, entry.name, 'sessions');
          if (fs.existsSync(agentSessions)) {
            tryAdd(agentSessions);
          }
        }
      }
    } catch {
      // Best-effort discovery only
    }
  }

  return dirs;
}

// Codex uses time-ordered IDs. Their leading digits are shared by many threads.
export function deriveConversationPeerName(cwd, conversationId) {
  let rawBase = '';
  if (typeof cwd === 'string' && cwd.trim()) {
    const trimmed = cwd.trim().replace(/[\\/]+$/, '');
    rawBase = path.basename(trimmed);
    if (/^[a-zA-Z]:$/.test(rawBase)) rawBase = '';
  }

  const workspaceSlug =
    rawBase
      .toLowerCase()
      .replace(/[^a-z0-9\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28)
      .replace(/-+$/, '') || 'session';

  const shortId = crypto.createHash('sha256').update(conversationId).digest('hex').slice(0, 8);
  return normalizePeerName(`codex-${workspaceSlug}-${shortId}`);
}

export function getConversationDataDir(baseDataDir, conversationId) {
  if (typeof conversationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) {
    throw new Error('Invalid Codex thread ID');
  }
  return path.join(path.resolve(baseDataDir), 'threads', 'thread-' + conversationId);
}

/**
 * Extract normalized pipe leaf name matching Claude Code's gPe().
 * Example: "\\\\.\\pipe\\LOCAL\\cc-msg-abc..." -> "LOCAL\\cc-msg-abc..."
 */
export function parseWindowsPipeLeaf(sockPath) {
  if (typeof sockPath !== 'string') return undefined;
  const m = WIN_PIPE_RE.exec(sockPath);
  if (!m || m[2] === '.' || m[2] === '..') return undefined;
  if (/[. ]$/.test(m[2])) return undefined;
  if (sockPath.startsWith('\\\\?\\') && sockPath.includes('/')) return undefined;
  return m[1] === undefined ? m[2] : `${PIPE_LOCAL_DIR}\\${m[2]}`;
}

/**
 * Canonical socket path matching Claude Code's GF().
 * On Windows named pipes, lowercase ASCII A-Z after "\\\\.\\pipe\\".
 */
export function canonicalizeSocketPath(sockPath) {
  if (typeof sockPath !== 'string' || sockPath.length === 0) return undefined;
  const leaf = parseWindowsPipeLeaf(sockPath);
  if (leaf !== undefined) {
    return `\\\\.\\pipe\\${leaf.replace(/[A-Z]/g, (ch) => ch.toLowerCase())}`;
  }
  if (sockPath.startsWith('\\\\') || sockPath.startsWith('//')) {
    return undefined;
  }
  return path.resolve(sockPath);
}

export function socketPathHash(sockPath) {
  const canon = canonicalizeSocketPath(sockPath);
  if (!canon) return undefined;
  return crypto.createHash('sha256').update(canon).digest('hex');
}

export function keyFileName(pid, sockPath) {
  const hash = socketPathHash(sockPath);
  if (!hash) {
    throw new Error(`Cannot derive key file name for non-canonical socket path: ${sockPath}`);
  }
  return `${pid}.${hash}.key`;
}

/**
 * Generate a Claude Code-compliant IPC socket/pipe path across platforms:
 * - Windows: \\.\pipe\LOCAL\cc-msg-<32hex>
 * - Unix (macOS/Linux): /tmp/cc-socks-<uid>/<pid>.sock (matches CC's allowlisted socket dir)
 */
export function generateSocketPath() {
  if (isWindows()) {
    return `\\\\.\\pipe\\${PIPE_LOCAL_DIR}\\${PIPE_PREFIX}${crypto.randomBytes(16).toString('hex')}`;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const baseTmp = process.env.TERMUX_VERSION && process.env.PREFIX ? path.join(process.env.PREFIX, 'tmp') : '/tmp';
  const sockDir = path.join(baseTmp, `cc-socks-${uid}`);
  return path.join(sockDir, `${process.pid}.sock`);
}

export function isValidLocalSocketAddress(sockPath) {
  if (typeof sockPath !== 'string' || sockPath.trim().length === 0) return false;
  if (isWindows()) {
    const leaf = parseWindowsPipeLeaf(sockPath);
    return leaf !== undefined && VALID_CC_PIPE_RE.test(leaf);
  }
  return path.isAbsolute(sockPath) && sockPath.endsWith('.sock');
}

export function encodeUdsAddress(sockPath) {
  const encoded = sockPath.replace(/[^A-Za-z0-9:_/.\\-]/gu, (ch) =>
    Array.from(Buffer.from(ch, 'utf8'), (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('')
  );
  return `uds:${encoded}`;
}

export function decodeUdsAddress(address) {
  if (typeof address !== 'string') return '';
  if (address.startsWith('uds:')) {
    const raw = address.slice(4);
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return address;
}

export function normalizePeerName(name) {
  if (typeof name !== 'string') return '';
  const cleaned = name
    .replace(/[\p{Cf}\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, '')
    .replace(/["<>]/g, '')
    .trim();
  const cps = [...cleaned];
  return cps.length > 64 ? `${cps.slice(0, 64).join('')}\u2026` : cleaned;
}

export function canonicalNameKey(name) {
  if (typeof name !== 'string') return '';
  return name
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, (ch) => (/\s/.test(ch) ? ch : ''))
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-');
}

export function escapeCrossSessionBody(body) {
  return String(body ?? '').replace(/<(?!\\)(?=\/?cross-session-message(?:\s|>|\/|$))/gi, '<\\');
}

/**
 * Format `<cross-session-message ...>\n<body>\n</cross-session-message>`
 * Attribute order matches Claude Code's envelope parser:
 *   from, from-session, hop-chain, from-name, from-mode, from-plugin
 */
export function formatCrossSessionEnvelope({
  from,
  fromSession,
  hopChain,
  fromName,
  fromMode,
  fromPlugin,
  body,
}) {
  const attrs = [];
  if (from) attrs.push(`from="${from}"`);
  if (fromSession && /^[A-Za-z0-9_-]{1,80}$/.test(fromSession)) {
    attrs.push(`from-session="${fromSession}"`);
  }
  if (Array.isArray(hopChain) && hopChain.length > 0) {
    const joined = hopChain.join(',');
    if (/^[0-9a-f]{24}(?:,[0-9a-f]{24}){0,31}$/.test(joined)) {
      attrs.push(`hop-chain="${joined}"`);
    }
  }
  if (fromName !== undefined) {
    const safeName = normalizePeerName(fromName);
    if (safeName) attrs.push(`from-name="${safeName}"`);
  }
  if (fromMode && VALID_FROM_MODES.has(fromMode)) {
    attrs.push(`from-mode="${fromMode}"`);
  }
  if (fromPlugin !== undefined) {
    const safePlugin = normalizePeerName(fromPlugin);
    if (safePlugin) attrs.push(`from-plugin="${safePlugin}"`);
  }
  const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
  return `<${MESSAGE_TAG}${attrStr}>\n${escapeCrossSessionBody(body)}\n</${MESSAGE_TAG}>`;
}

export function parseCrossSessionEnvelope(content) {
  if (typeof content !== 'string') return null;
  const re = new RegExp(
    `^<${MESSAGE_TAG}(?: from="([A-Za-z0-9%:_/.\\\\-]+)")?(?: from-session="([A-Za-z0-9_-]{1,80})")?(?: hop-chain="([0-9a-f,]+)")?(?: from-name="([^"<>\\n\\r]+)")?(?: from-mode="(bypass|prompting)")?(?: from-plugin="([^"<>\\n\\r]+)")?>\\n([\\s\\S]*)\\n</${MESSAGE_TAG}>$`
  );
  const m = re.exec(content);
  if (!m) return null;
  return {
    from: m[1] || undefined,
    fromSession: m[2] || undefined,
    hopChain: m[3] ? m[3].split(',') : undefined,
    fromName: m[4] || undefined,
    fromMode: m[5] || undefined,
    fromPlugin: m[6] || undefined,
    body: m[7] ?? '',
  };
}

export function sanitizeStatus(status) {
  return VALID_STATUSES.has(status) ? status : 'idle';
}

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

export function timingSafeTokenEqual(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || candidate.length === 0) {
    return false;
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Obtain process start token matching Claude Code's identity validation:
 * - Windows: 18-digit FILETIME integer via Get-Process.StartTime.ToFileTimeUtc()
 * - macOS/Linux: UTC `ps -o lstart= -p <pid>`
 */
export async function getProcessStartToken(pid = process.pid) {
  if (!isWindows()) {
    try {
      const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        timeout: 2000,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      });
      const trimmed = stdout.trim();
      return trimmed || undefined;
    } catch {
      return undefined;
    }
  }

  const cmd = `(Get-Process -Id ${Number(pid)}).StartTime.ToFileTimeUtc()`;
  for (const shell of ['pwsh', 'powershell.exe']) {
    try {
      const { stdout } = await execFileAsync(shell, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        timeout: 4000,
        windowsHide: true,
      });
      const trimmed = stdout.trim();
      if (/^\d{15,22}$/.test(trimmed)) {
        return trimmed;
      }
    } catch {
      // Try next shell
    }
  }
  return undefined;
}

export function probeSocketLive(sockPath, timeoutMs = 250) {
  return new Promise((resolve) => {
    if (!sockPath || typeof sockPath !== 'string') {
      resolve(false);
      return;
    }
    const client = net.connect({ path: sockPath });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolve(ok);
    };
    client.on('connect', () => finish(true));
    client.on('error', (err) => finish(err && err.code === 'EBUSY'));
    client.setTimeout(timeoutMs, () => finish(false));
  });
}

export async function findPeerAuthToken(sockPath, sessionsDirs = getAllCandidateSessionsDirs()) {
  const hash = socketPathHash(sockPath);
  if (!hash) return { kind: 'no-key' };
  const suffix = `.${hash}.key`;

  const matches = [];
  for (const dir of sessionsDirs) {
    let entries;
    try {
      entries = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!file.endsWith(suffix)) continue;
      const m = KEY_FILE_RE.exec(file);
      if (!m) continue;
      matches.push({ dir, file, pid: Number.parseInt(m[1], 10) });
    }
  }

  if (matches.length === 0) {
    return { kind: 'no-key' };
  }

  let best = null;
  for (const item of matches) {
    let raw;
    try {
      raw = await fsp.readFile(path.join(item.dir, item.file), 'utf8');
    } catch {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed.peerToken !== 'string' || !PEER_TOKEN_RE.test(parsed.peerToken)) {
      continue;
    }
    const alive = isProcessAlive(item.pid);
    const rank = alive ? 2 : 0;
    if (!best || rank > best.rank) {
      best = { rank, token: parsed.peerToken, pid: item.pid, file: path.join(item.dir, item.file) };
    }
  }

  if (!best) return { kind: 'unusable' };
  if (isAuthRequired() && best.rank === 0) return { kind: 'dead-owner' };
  return { kind: 'token', token: best.token, pid: best.pid };
}

export async function discoverPeers({
  sessionsDirs = getAllCandidateSessionsDirs(),
  excludeSocketPath,
  includeSelf = false,
} = {}) {
  const ownCanon = excludeSocketPath ? canonicalizeSocketPath(excludeSocketPath) : undefined;
  const rawRecords = [];

  for (const dir of sessionsDirs) {
    let entries;
    try {
      entries = await fsp.readdir(dir);
    } catch {
      continue;
    }
    for (const file of entries) {
      const m = SESSION_FILE_RE.exec(file);
      if (!m) continue;
      const pid = Number.parseInt(m[1], 10);
      const fullPath = path.join(dir, file);
      let raw;
      try {
        raw = await fsp.readFile(fullPath, 'utf8');
      } catch {
        continue;
      }
      let rec;
      try {
        rec = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!rec || typeof rec !== 'object') continue;
      const sock = typeof rec.messagingSocketPath === 'string' ? rec.messagingSocketPath : '';
      if (!isValidLocalSocketAddress(sock)) continue;
      if (rec.spare === true || rec.parkedJobId !== undefined) continue;

      const canon = canonicalizeSocketPath(sock);
      if (!canon) continue;
      const isSelf = ownCanon !== undefined && canon === ownCanon;
      if (isSelf && !includeSelf) continue;

      rawRecords.push({
        pid,
        sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : undefined,
        name: typeof rec.name === 'string' ? rec.name : typeof rec.cwd === 'string' ? path.basename(rec.cwd) : 'unknown',
        nameSource: typeof rec.nameSource === 'string' ? rec.nameSource : undefined,
        cwd: typeof rec.cwd === 'string' ? rec.cwd : undefined,
        status: typeof rec.status === 'string' ? rec.status : 'unknown',
        version: typeof rec.version === 'string' ? rec.version : undefined,
        kind: typeof rec.kind === 'string' ? rec.kind : undefined,
        entrypoint: typeof rec.entrypoint === 'string' ? rec.entrypoint : undefined,
        peerProtocol: typeof rec.peerProtocol === 'number' ? rec.peerProtocol : undefined,
        peerFeatures: Array.isArray(rec.peerFeatures) ? rec.peerFeatures : [],
        messagingSocketPath: sock,
        udsAddress: encodeUdsAddress(sock),
        canonicalSocket: canon,
        startedAt: typeof rec.startedAt === 'number' ? rec.startedAt : undefined,
        updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : undefined,
        statusUpdatedAt: typeof rec.statusUpdatedAt === 'number' ? rec.statusUpdatedAt : undefined,
        sessionsDir: dir,
        isSelf,
      });
    }
  }

  const byCanon = new Map();
  for (const rec of rawRecords) {
    const existing = byCanon.get(rec.canonicalSocket);
    if (!existing || (!isProcessAlive(existing.pid) && isProcessAlive(rec.pid))) {
      byCanon.set(rec.canonicalSocket, rec);
    }
  }

  const deduped = [...byCanon.values()];
  const checks = await Promise.all(
    deduped.map(async (rec) => {
      if (rec.isSelf) return { rec, alive: true, reachable: true };
      const alive = isProcessAlive(rec.pid);
      if (!alive) return { rec, alive: false, reachable: false };
      const reachable = await probeSocketLive(rec.messagingSocketPath);
      return { rec, alive, reachable };
    })
  );

  return checks
    .filter((item) => item.alive && item.reachable)
    .map((item) => item.rec)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fsp.writeFile(tmpPath, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export function resolveDataDir(cliDataDir) {
  const override = cliDataDir || process.env.CC_BRIDGE_DATA_DIR;
  if (override) return path.resolve(override);
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'cc-codex-bridge');
}
