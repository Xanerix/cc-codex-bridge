#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { CcBridgeHub } from './hub.mjs';
import { resolveDataDir } from './protocol.mjs';

const SERVER_NAME = 'cc-codex-bridge';
const SERVER_VERSION = '1.0.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--sessions-dir' && argv[i + 1]) {
      opts.sessionsDir = argv[++i];
    } else if (arg.startsWith('--sessions-dir=')) {
      opts.sessionsDir = arg.slice('--sessions-dir='.length);
    } else if (arg === '--name' && argv[i + 1]) {
      opts.name = argv[++i];
    } else if (arg.startsWith('--name=')) {
      opts.name = arg.slice('--name='.length);
    }
  }
  return opts;
}

const TOOLS = [
  {
    name: 'cc_list_peers',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      'List all live local Claude Code sessions and other Codex conversation peers registered in ~/.claude/sessions, plus this conversation\'s own peer identity (codex-<workspace>-<shortId>).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Current absolute workspace path for the peer name when Codex hooks are unavailable.',
        },
        include_self: {
          type: 'boolean',
          description:
            'Include this conversation\'s own peer entry in the peers array (default false; own identity is always returned separately under `self`).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cc_send',
    description:
      'Send a cross-session peer message directly to a live Claude Code session (or another Codex conversation peer) over its named pipe / UDS socket using Claude Code peerProtocol v1. Supports optional inline waiting for a reply and optional notify_when_idle subscription.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Target peer name (e.g. "my-app-be" or "codex-my-app-594e"), PID, sessionId UUID, or explicit uds: / pipe address.',
        },
        message: {
          type: 'string',
          description: 'Message text to send to the peer session.',
        },
        priority: {
          type: 'string',
          enum: ['next', 'now'],
          description: 'Delivery priority in CC queue: "next" (default, after current step) or "now" (urgent).',
        },
        from_mode: {
          type: 'string',
          enum: ['prompting', 'bypass', 'none'],
          description:
            'Permission-mode parity label in the peer envelope. Defaults to this conversation\'s default ("prompting", matching normal/auto/acceptEdits CC sessions). Never change modes to work around approval prompts.',
        },
        notify_when_idle: {
          type: 'boolean',
          description: 'Also subscribe to CC notify_when_idle so CC notifies this conversation when its turn finishes (default false).',
        },
        wait_reply_seconds: {
          type: 'number',
          description:
            'Optional seconds (0-300) to wait inline for a reply, idle notice, or hold/refusal receipt from the target peer. Default 0 (send immediately without blocking).',
        },
      },
      required: ['to', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'cc_read_inbox',
    description:
      'Read incoming messages, delivery receipts (held/delivered/denied/expired/refused/dropped), and peer_idle_notice events received by this conversation\'s isolated inbox.',
    inputSchema: {
      type: 'object',
      properties: {
        unread_only: {
          type: 'boolean',
          description: 'Return only unread items (default true). Set false to inspect recent history.',
        },
        mark_read: {
          type: 'boolean',
          description: 'Mark returned items as read (default true).',
        },
        from: {
          type: 'string',
          description: 'Optional filter by sender peer name or uds: address.',
        },
        kind: {
          type: 'string',
          enum: ['all', 'message', 'receipt', 'idle_notice'],
          description: 'Filter by inbox item kind (default "all").',
        },
        limit: {
          type: 'number',
          description: 'Maximum items to return (default 50).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cc_wait_message',
    description:
      'Wait (event-driven, no busy polling) for the next incoming message or idle notice addressed to this conversation. Use bounded waits of up to 300 seconds.',
    inputSchema: {
      type: 'object',
      properties: {
        from: {
          type: 'string',
          description: 'Optional sender peer name or uds: address to wait for.',
        },
        timeout_seconds: {
          type: 'number',
          description: 'Max seconds to wait (1-300, default 60).',
        },
        after_seq: {
          type: 'number',
          description: 'Only accept inbox items with seq > after_seq.',
        },
        include_idle_notices: {
          type: 'boolean',
          description: 'Also wake up on peer_idle_notice frames (default true).',
        },
        mark_read: {
          type: 'boolean',
          description: 'Mark the returned item as read (default true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cc_notify_when_idle',
    description:
      'Subscribe to a Claude Code session\'s notify_when_idle control event so it sends a peer_idle_notice (with one-line summary) directly to this conversation when it finishes its turn.',
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Target peer name, PID, sessionId, or uds: address.',
        },
        from_mode: {
          type: 'string',
          enum: ['prompting', 'bypass', 'none'],
          description: 'Optional permission-mode parity label for the subscription frame.',
        },
      },
      required: ['to'],
      additionalProperties: false,
    },
  },
  {
    name: 'cc_set_identity',
    description:
      'Update this conversation\'s advertised peer identity in ~/.claude/sessions/<workerPid>.json (default name is codex-<workspace>-<shortId>; rename affects only this conversation).',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Custom peer name for this conversation.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory path advertised in the session registry.',
        },
        status: {
          type: 'string',
          enum: ['idle', 'busy', 'waiting', 'shell'],
          description: 'Peer status advertised to Claude Code sessions.',
        },
        default_from_mode: {
          type: 'string',
          enum: ['prompting', 'bypass', 'none'],
          description: 'Default from_mode used by cc_send in this conversation.',
        },
      },
      additionalProperties: false,
    },
  },
];

const limits = { wait_reply_seconds: [0, 300], timeout_seconds: [1, 300], limit: [1, 300], after_seq: [0, Number.MAX_SAFE_INTEGER] };
for (const { inputSchema } of TOOLS) {
  for (const [key, prop] of Object.entries(inputSchema.properties)) {
    if (limits[key]) {
      const [minimum, maximum] = limits[key];
      Object.assign(prop, { type: 'integer', minimum, maximum });
    }
  }
}

function validate(name, args) {
  const schema = TOOLS.find(tool => tool.name === name)?.inputSchema;
  if (!schema) throw new Error('Unknown tool: ' + name);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Expected object arguments');
  for (const key of schema.required || []) {
    if (!Object.hasOwn(args, key)) throw new Error('Missing argument: ' + key);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error('Unknown argument: ' + key);
    const spec = schema.properties[key];
    if (spec.type === 'integer' ? !Number.isSafeInteger(value) || value < spec.minimum || value > spec.maximum
        : typeof value !== spec.type || (spec.enum && !spec.enum.includes(value))) {
      throw new Error('Invalid value for ' + key);
    }
  }
}

const options = parseArgs(process.argv.slice(2));
const hub = new CcBridgeHub({ ...options, dataDir: resolveDataDir(options.dataDir) });
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const requests = new Map();

function send(id, payload) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
}

async function dispatch({ id, method, params = {} }) {
  if (method === 'notifications/cancelled') {
    requests.get(params.requestId)?.abort();
    return;
  }
  if (id === undefined || id === null) return;
  switch (method) {
    case 'initialize':
      return send(id, { result: {
        protocolVersion: params.protocolVersion || DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      } });
    case 'ping':
      return send(id, { result: {} });
    case 'tools/list':
      return send(id, { result: { tools: TOOLS } });
    case 'tools/call': {
      const controller = new AbortController();
      requests.set(id, controller);
      try {
        const { name, arguments: args = {}, _meta } = params;
        validate(name, args);
        const result = await hub.call(name, args, _meta, controller.signal);
        send(id, { result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
      } catch (err) {
        if (!controller.signal.aborted) {
          send(id, { result: { isError: true, content: [{ type: 'text', text: err.message }] } });
        }
      } finally {
        requests.delete(id);
      }
      break;
    }
    default:
      send(id, { error: { code: -32601, message: 'Method not found' } });
  }
}

input.on('line', line => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return send(null, { error: { code: -32700, message: 'Invalid JSON' } });
  }
  dispatch(request).catch(err => send(request?.id ?? null, { error: { code: -32603, message: err.message } }));
});

async function close() {
  for (const controller of requests.values()) controller.abort();
  await hub.stop();
  process.exit(0);
}

input.once('close', close);
process.once('SIGINT', close);
process.once('SIGTERM', close);
