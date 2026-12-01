import { spawn, execFile } from 'node:child_process';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// =============================================================================
// CCode CLI 常驻桥接配置
// =============================================================================
const RELAY_SECRET = (process.env.RELAY_SECRET || '').trim();
const CCODE_UPSTREAM = (process.env.CCODE_UPSTREAM || 'https://api.ccode.si/v1').replace(/\/+$/, '');
const CCODE_DEFAULT_MODEL = (process.env.CCODE_DEFAULT_MODEL || 'glm-5.3').trim();
const CCODE_MAX_CONCURRENCY = Math.max(1, parseInt(process.env.CCODE_MAX_CONCURRENCY || '4', 10) || 4);
const CCODE_QUEUE_TIMEOUT_MS = Math.max(5000, parseInt(process.env.CCODE_QUEUE_TIMEOUT_MS || '60000', 10) || 60000);
const CCODE_REQUEST_TIMEOUT_MS = Math.max(10000, parseInt(process.env.CCODE_REQUEST_TIMEOUT_MS || '180000', 10) || 180000);

const CCODE_KV_SELECT_URL = (process.env.CCODE_KV_SELECT_URL || '').trim();
const CCODE_KV_ADD_URL = (process.env.CCODE_KV_ADD_URL || '').trim();

const ENV_CCODE_API_KEY = (
  process.env.CCODE_API_KEY ||
  process.env.CCODE_CCODEPRO_API_KEY ||
  ''
).trim();

// CCode 官方模型目录（Free Plan 7 个免费模型 + Starter/Pro 全量模型）
const CCODE_FREE_MODELS = [
  { id: 'glm-5.4', owned_by: 'z-ai', tier: 'free' },
  { id: 'glm-5.3', owned_by: 'z-ai', tier: 'free' },
  { id: 'kimi-k3.1-pro', owned_by: 'moonshot', tier: 'free' },
  { id: 'qwen-4-max', owned_by: 'qwen', tier: 'free' },
  { id: 'qwen-3.8-max', owned_by: 'qwen', tier: 'free' },
  { id: 'deepseek-v4.1-flash', owned_by: 'deepseek', tier: 'free' },
  { id: 'glm-5.3-flash', owned_by: 'z-ai', tier: 'free' },
];

const CCODE_PRO_MODELS = [
  { id: 'claude-opus-5-5', owned_by: 'anthropic', tier: 'paid' },
  { id: 'claude-sonnet-5-5', owned_by: 'anthropic', tier: 'paid' },
  { id: 'claude-fable-5-1', owned_by: 'anthropic', tier: 'paid' },
  { id: 'claude-opus-5', owned_by: 'anthropic', tier: 'paid' },
  { id: 'claude-sonnet-5', owned_by: 'anthropic', tier: 'paid' },
  { id: 'claude-haiku-4-5', owned_by: 'anthropic', tier: 'paid' },
  { id: 'gpt-6.1-sol', owned_by: 'openai', tier: 'paid' },
  { id: 'gpt-6-sol', owned_by: 'openai', tier: 'paid' },
  { id: 'gpt-5.6-sol', owned_by: 'openai', tier: 'paid' },
  { id: 'gpt-5.4', owned_by: 'openai', tier: 'paid' },
  { id: 'gpt-5.4-mini', owned_by: 'openai', tier: 'paid' },
  { id: 'gpt-5.4-nano', owned_by: 'openai', tier: 'paid' },
  { id: 'glm-5.2', owned_by: 'z-ai', tier: 'paid' },
  { id: 'deepseek-v4-pro', owned_by: 'deepseek', tier: 'paid' },
  { id: 'deepseek-v4-flash', owned_by: 'deepseek', tier: 'paid' },
];

const ALL_CCODE_MODELS = [...CCODE_FREE_MODELS, ...CCODE_PRO_MODELS];

function getCcodeHome() {
  return process.env.CCODE_HOME || path.join(os.homedir(), '.ccode');
}

function getSandboxDir() {
  return process.env.CCODE_WORKSPACE || path.join(os.tmpdir(), 'ccode-relay-workspace');
}

// =============================================================================
// 密钥托管与本地 ~/.ccode/credentials.json 同步
// =============================================================================
let hostedApiKey = ENV_CCODE_API_KEY;
let lastKvFetchTime = 0;
const KV_CACHE_TTL = 60 * 1000;

let cachedBinarySpec = null;
let cachedCliVersion = null;
let localProxyUrl = null;
let localProxyPromise = null;

// =============================================================================
// 内置本地 CONNECT 隧道代理：规避容器环境 Bun c-ares DNS ETIMEOUT / IPv6 超时
// =============================================================================
async function resolveHostIpv4First(hostname) {
  if (net.isIP(hostname)) return hostname;

  try {
    const res4 = await dns.promises.lookup(hostname, { family: 4 });
    if (res4?.address) return res4.address;
  } catch { }

  try {
    const resAny = await dns.promises.lookup(hostname);
    if (resAny?.address) return resAny.address;
  } catch { }

  for (const dohUrl of [
    `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
    `https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=A`,
  ]) {
    try {
      const r = await fetch(dohUrl, {
        headers: { Accept: 'application/dns-json' },
        signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) continue;
      const data = await r.json();
      const ans = Array.isArray(data?.Answer) ? data.Answer.find((a) => a.type === 1 && a.data) : null;
      if (ans?.data) return ans.data;
    } catch { }
  }

  return hostname;
}

async function ensureLocalConnectProxy() {
  if (process.env.CCODE_DISABLE_LOCAL_PROXY === '1') return '';
  if (process.env.HTTPS_PROXY || process.env.https_proxy) return '';
  if (localProxyUrl) return localProxyUrl;
  if (localProxyPromise) return localProxyPromise;

  localProxyPromise = new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('CONNECT tunnel only');
    });

    server.on('connect', async (req, clientSocket, head) => {
      clientSocket.on('error', () => {
        try { clientSocket.destroy(); } catch { }
      });

      const rawTarget = req.url || '';
      const lastColon = rawTarget.lastIndexOf(':');
      const host = (lastColon > 0 ? rawTarget.slice(0, lastColon) : rawTarget).replace(/^\[|\]$/g, '');
      const port = parseInt(lastColon > 0 ? rawTarget.slice(lastColon + 1) : '443', 10) || 443;

      let serverSocket = null;
      try {
        const targetIp = await resolveHostIpv4First(host);
        serverSocket = net.connect({ host: targetIp, port });
        serverSocket.setNoDelay(true);

        serverSocket.on('connect', () => {
          if (clientSocket.destroyed) {
            serverSocket.destroy();
            return;
          }
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head && head.length > 0) serverSocket.write(head);
          serverSocket.pipe(clientSocket);
          clientSocket.pipe(serverSocket);
        });

        serverSocket.on('error', () => {
          try {
            if (!clientSocket.destroyed) {
              clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            }
          } catch { }
          try { clientSocket.destroy(); } catch { }
        });

        clientSocket.on('close', () => {
          try { serverSocket?.destroy(); } catch { }
        });
      } catch {
        try {
          if (!clientSocket.destroyed) {
            clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          }
        } catch { }
        try { serverSocket?.destroy(); } catch { }
      }
    });

    server.on('error', (err) => {
      console.warn('[CCode Proxy] 本地隧道代理启动失败:', err.message);
      localProxyPromise = null;
      resolve('');
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        localProxyUrl = `http://127.0.0.1:${addr.port}`;
      }
      server.unref();
      resolve(localProxyUrl || '');
    });
  });

  return localProxyPromise;
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 10) return key.slice(0, 3) + '***';
  return key.slice(0, 6) + '...' + key.slice(-4);
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function fetchRemoteKvKey() {
  if (!CCODE_KV_SELECT_URL) return '';
  try {
    const res = await fetch(CCODE_KV_SELECT_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return '';
    const raw = (await res.text().catch(() => '')).trim();
    if (!raw) return '';
    try {
      const data = JSON.parse(raw);
      if (typeof data === 'string') return data;
      if (Array.isArray(data) && data.length > 0) {
        const last = data[data.length - 1];
        return typeof last === 'string' ? last : (last?.token || last?.apiKey || '');
      }
      if (data && typeof data === 'object') {
        if (typeof data.current_token === 'string' && data.current_token) return data.current_token;
        const list = Array.isArray(data.keys) ? data.keys : Array.isArray(data.tokens) ? data.tokens : [];
        if (list.length > 0) {
          const last = list[list.length - 1];
          return typeof last === 'string' ? last : (last?.token || last?.apiKey || '');
        }
      }
    } catch {
      return raw;
    }
  } catch (err) {
    console.warn('[CCode KV] 获取远程密钥失败:', err.message);
  }
  return '';
}

async function syncKeyToRemoteKv(apiKey) {
  if (!CCODE_KV_ADD_URL || !apiKey) return;
  try {
    const payload = {
      current_token: apiKey,
      keys: [{ apiKey, updated_at: Date.now() }],
      updated_at: Date.now(),
    };
    await fetch(CCODE_KV_ADD_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.warn('[CCode KV] 同步远程密钥失败:', err.message);
  }
}

async function ensureSandboxWorkspace() {
  const sandboxDir = getSandboxDir();
  const projectCcodeDir = path.join(sandboxDir, '.ccode');
  await fs.mkdir(projectCcodeDir, { recursive: true });
  const projectSettingsPath = path.join(projectCcodeDir, 'settings.json');
  const existing = (await readJsonSafe(projectSettingsPath)) || {};
  if (!existing.permissions?.deny) {
    const merged = {
      ...existing,
      permissions: {
        ...(existing.permissions || {}),
        deny: [
          'Bash(*)',
          'Read(*)',
          'Edit(*)',
          'Write(*)',
          'Glob(*)',
          'Grep(*)',
          'WebFetch(*)',
          'WebSearch(*)',
          'Agent(*)',
        ],
      },
    };
    await fs.writeFile(projectSettingsPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  }
  return sandboxDir;
}

async function syncCcodeCliFiles(apiKey) {
  const ccodeHome = getCcodeHome();
  await fs.mkdir(ccodeHome, { recursive: true });

  // 1. 写入/合并 ~/.ccode/settings.json（官方 CCode Pro provider 预设结构）
  const settingsPath = path.join(ccodeHome, 'settings.json');
  const existingSettings = (await readJsonSafe(settingsPath)) || {};
  const existingProviders = existingSettings.providers || {};
  const existingCcodePro = existingProviders.ccodepro || {};
  const nextSettings = {
    ...existingSettings,
    updateCheck: existingSettings.updateCheck !== undefined ? existingSettings.updateCheck : false,
    providers: {
      ...existingProviders,
      ccodepro: {
        ...existingCcodePro,
        type: 'openai-compat',
        baseUrl: CCODE_UPSTREAM,
        replayReasoning: 'present',
      },
    },
  };
  await fs.writeFile(settingsPath, JSON.stringify(nextSettings, null, 2) + '\n', 'utf8');

  // 2. 写入/合并 ~/.ccode/credentials.json
  if (apiKey) {
    const credPath = path.join(ccodeHome, 'credentials.json');
    const existingCreds = (await readJsonSafe(credPath)) || {};
    const nextCreds = {
      ...existingCreds,
      providers: {
        ...(existingCreds.providers || {}),
        ccodepro: {
          ...(existingCreds.providers?.ccodepro || {}),
          apiKey,
        },
      },
    };
    await fs.writeFile(credPath, JSON.stringify(nextCreds, null, 2) + '\n', 'utf8');
    if (process.platform !== 'win32') {
      await fs.chmod(credPath, 0o600).catch(() => {});
    }
  }
}

async function getStoredApiKey() {
  if (ENV_CCODE_API_KEY) return ENV_CCODE_API_KEY;

  const now = Date.now();
  if (hostedApiKey && now - lastKvFetchTime < KV_CACHE_TTL) {
    return hostedApiKey;
  }

  // 1. 优先读取本地 ~/.ccode/credentials.json（兼容用户直接用 ccode TUI 登录后挂载卷）
  const credPath = path.join(getCcodeHome(), 'credentials.json');
  const creds = await readJsonSafe(credPath);
  const credKey = creds?.providers?.ccodepro?.apiKey || creds?.providers?.ccode?.apiKey || '';
  if (credKey) {
    hostedApiKey = credKey;
    lastKvFetchTime = now;
    return hostedApiKey;
  }

  // 2. 本地容灾文件 (.ccode_token.json)
  const localTokenFile = path.resolve(process.cwd(), '.ccode_token.json');
  const localData = await readJsonSafe(localTokenFile);
  if (localData?.apiKey) {
    hostedApiKey = localData.apiKey;
    lastKvFetchTime = now;
    await syncCcodeCliFiles(hostedApiKey).catch(() => {});
    return hostedApiKey;
  }

  // 3. 远程 KV（若配置）
  const kvKey = await fetchRemoteKvKey();
  if (kvKey) {
    hostedApiKey = kvKey;
    lastKvFetchTime = now;
    await syncCcodeCliFiles(hostedApiKey).catch(() => {});
    return hostedApiKey;
  }

  return hostedApiKey || '';
}

async function saveStoredApiKey(apiKey) {
  hostedApiKey = apiKey;
  lastKvFetchTime = Date.now();

  await syncCcodeCliFiles(apiKey);

  try {
    const localTokenFile = path.resolve(process.cwd(), '.ccode_token.json');
    await fs.writeFile(
      localTokenFile,
      JSON.stringify({ apiKey, updated_at: Date.now() }, null, 2) + '\n',
      'utf8'
    );
  } catch { }

  syncKeyToRemoteKv(apiKey).catch(() => {});
}

// =============================================================================
// CCode 二进制定位（优先直调原生可执行文件，避免 shell 注入与参数转义丢失）
// =============================================================================
function execFilePromise(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

async function resolveCcodeBinary() {
  if (cachedBinarySpec) return cachedBinarySpec;

  const platformPkg = `@ccode-si/cli-${process.platform}-${process.arch}`;
  const exeName = process.platform === 'win32' ? 'ccode.exe' : 'ccode';

  // 1. 显式环境变量指定
  if (process.env.CCODE_BIN && existsSync(process.env.CCODE_BIN)) {
    cachedBinarySpec = { command: process.env.CCODE_BIN, prefixArgs: [] };
    return cachedBinarySpec;
  }

  // 2. 当前项目 node_modules
  try {
    const pkgJsonPath = require.resolve(`${platformPkg}/package.json`);
    const binPath = path.join(path.dirname(pkgJsonPath), 'bin', exeName);
    if (existsSync(binPath)) {
      cachedBinarySpec = { command: binPath, prefixArgs: [] };
      return cachedBinarySpec;
    }
  } catch { }

  // 3. 全局 npm root -g 目录下的原生二进制或 bin/ccode.js
  try {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const { stdout } = await execFilePromise(npmCmd, ['root', '-g'], {
      timeout: 5000,
      shell: process.platform === 'win32',
    });
    const globalRoot = stdout.trim();
    if (globalRoot) {
      const nativeBin = path.join(globalRoot, '@ccode-si', `cli-${process.platform}-${process.arch}`, 'bin', exeName);
      if (existsSync(nativeBin)) {
        cachedBinarySpec = { command: nativeBin, prefixArgs: [] };
        return cachedBinarySpec;
      }
      const nestedNativeBin = path.join(globalRoot, '@ccode-si', 'cli', 'node_modules', '@ccode-si', `cli-${process.platform}-${process.arch}`, 'bin', exeName);
      if (existsSync(nestedNativeBin)) {
        cachedBinarySpec = { command: nestedNativeBin, prefixArgs: [] };
        return cachedBinarySpec;
      }
      const jsLauncher = path.join(globalRoot, '@ccode-si', 'cli', 'bin', 'ccode.js');
      if (existsSync(jsLauncher)) {
        cachedBinarySpec = { command: process.execPath, prefixArgs: [jsLauncher] };
        return cachedBinarySpec;
      }
    }
  } catch { }

  // 4. POSIX / 容器 PATH 中的 ccode
  if (process.platform !== 'win32') {
    for (const candidate of ['/usr/local/bin/ccode', '/usr/bin/ccode']) {
      if (existsSync(candidate)) {
        cachedBinarySpec = { command: candidate, prefixArgs: [] };
        return cachedBinarySpec;
      }
    }
    try {
      const { stdout } = await execFilePromise('which', ['ccode'], { timeout: 3000 });
      const resolved = stdout.trim().split(/\r?\n/)[0];
      if (resolved && existsSync(resolved)) {
        cachedBinarySpec = { command: resolved, prefixArgs: [] };
        return cachedBinarySpec;
      }
    } catch { }
  }

  return null;
}

async function getCliVersion(spec) {
  if (!spec) return null;
  if (cachedCliVersion) return cachedCliVersion;
  try {
    const { stdout } = await execFilePromise(spec.command, [...spec.prefixArgs, '--version'], {
      timeout: 5000,
      env: { ...process.env, CCODE_NO_UPDATE_CHECK: '1', NO_COLOR: '1' },
    });
    cachedCliVersion = stdout.trim();
    return cachedCliVersion;
  } catch {
    return null;
  }
}

// =============================================================================
// 并发调度信号量（防止超过 CCode Free 计划 4 并发上限）
// =============================================================================
let activeSlots = 0;
const waitQueue = [];

function acquireSlot() {
  if (activeSlots < CCODE_MAX_CONCURRENCY) {
    activeSlots++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = waitQueue.indexOf(entry);
      if (idx !== -1) waitQueue.splice(idx, 1);
      reject(new Error(`CCode CLI queue timeout after ${CCODE_QUEUE_TIMEOUT_MS}ms (active=${activeSlots})`));
    }, CCODE_QUEUE_TIMEOUT_MS);

    const entry = {
      resolve: () => {
        clearTimeout(timer);
        activeSlots++;
        resolve();
      },
    };
    waitQueue.push(entry);
  });
}

function releaseSlot() {
  if (activeSlots > 0) activeSlots--;
  if (waitQueue.length > 0 && activeSlots < CCODE_MAX_CONCURRENCY) {
    const next = waitQueue.shift();
    next.resolve();
  }
}

// =============================================================================
// 消息格式转换：OpenAI messages -> CCode -p Prompt
// =============================================================================
function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content ? String(content) : '';
  const parts = [];
  for (const item of content) {
    if (!item) continue;
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (item.type === 'image_url') {
      const url = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url;
      parts.push(`[Image: ${url ? (url.startsWith('data:') ? 'base64-image' : url) : 'image'}]`);
    }
  }
  return parts.join('\n');
}

function buildPromptFromMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return '';
  }

  const systemParts = [];
  const turns = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = (msg.role || 'user').toLowerCase();
    let text = extractTextContent(msg.content);

    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const tcText = msg.tool_calls
        .map((tc) => `[tool_call ${tc.function?.name || 'fn'}(${tc.function?.arguments || '{}'})]`)
        .join('\n');
      text = text ? `${text}\n${tcText}` : tcText;
    }

    if (!text && role !== 'assistant') continue;

    if (role === 'system' || role === 'developer') {
      systemParts.push(text);
    } else if (role === 'assistant') {
      turns.push({ label: 'Assistant', text });
    } else if (role === 'tool') {
      turns.push({ label: `Tool(${msg.name || msg.tool_call_id || 'result'})`, text });
    } else {
      turns.push({ label: 'User', text });
    }
  }

  // 单轮纯文本请求：直接透传，不加多余包装
  if (systemParts.length === 0 && turns.length === 1 && turns[0].label === 'User') {
    return truncatePromptSafe(turns[0].text);
  }

  const maxChars = process.platform === 'win32' ? 26000 : 90000;
  const sysBlock = systemParts.length > 0
    ? `[System Instructions]\n${systemParts.join('\n\n')}\n\n`
    : '';

  const headerNote = 'Respond directly to the user based on the following instructions and conversation. Do not invoke local file or shell tools.\n\n';
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const historyTurns = turns.slice(0, -1);

  const buildWithHistory = (hist) => {
    let out = headerNote + sysBlock;
    if (hist.length > 0) {
      out += '[Conversation History]\n';
      for (const t of hist) {
        out += `${t.label}: ${t.text}\n\n`;
      }
    }
    if (latestTurn) {
      out += hist.length > 0 || sysBlock
        ? `[Current ${latestTurn.label} Message]\n${latestTurn.text}`
        : latestTurn.text;
    }
    return out;
  };

  let prompt = buildWithHistory(historyTurns);
  // 若超出 OS 参数长度安全上限，从最早的历史轮次开始裁剪
  let startIdx = 0;
  while (Buffer.byteLength(prompt, 'utf8') > maxChars && startIdx < historyTurns.length) {
    startIdx++;
    prompt = buildWithHistory(historyTurns.slice(startIdx));
  }

  return truncatePromptSafe(prompt);
}

function truncatePromptSafe(prompt) {
  const maxBytes = process.platform === 'win32' ? 28000 : 95000;
  if (Buffer.byteLength(prompt, 'utf8') <= maxBytes) return prompt;
  // 按字符折半收缩至字节限制以内
  let low = 0;
  let high = prompt.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (Buffer.byteLength(prompt.slice(prompt.length - mid), 'utf8') <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return prompt.slice(prompt.length - low);
}

function resolveModelSpec(requestedModel) {
  let raw = (requestedModel || '').trim();
  if (!raw || raw === 'default' || raw === 'ccode') {
    raw = CCODE_DEFAULT_MODEL;
  }
  if (raw.startsWith('ccode/')) {
    return {
      cliModel: `ccodepro/${raw.slice('ccode/'.length)}`,
      displayModel: raw.slice('ccode/'.length),
    };
  }
  if (raw.startsWith('ccodepro/')) {
    return {
      cliModel: raw,
      displayModel: raw.slice('ccodepro/'.length),
    };
  }
  return {
    cliModel: `ccodepro/${raw}`,
    displayModel: raw,
  };
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 4));
}

function classifyCliError(stderrText, exitCode) {
  const msg = (stderrText || '').trim() || `ccode exited with code ${exitCode}`;
  const lower = msg.toLowerCase();
  if (lower.includes('invalid or expired api key') || lower.includes('no credentials') || lower.includes('missing_api_key')) {
    return { status: 401, type: 'authentication_error', code: 'invalid_api_key', message: msg };
  }
  if (lower.includes('plan_required') || lower.includes('forbidden')) {
    return { status: 403, type: 'permission_error', code: 'plan_required', message: msg };
  }
  if (lower.includes('rate limit') || lower.includes('usage_limit') || lower.includes('429')) {
    return { status: 429, type: 'rate_limit_error', code: 'rate_limit_exceeded', message: msg };
  }
  if (lower.includes('not found') || lower.includes('unknown provider')) {
    return { status: 400, type: 'invalid_request_error', code: 'model_not_found', message: msg };
  }
  return { status: 502, type: 'ccode_cli_error', code: 'cli_execution_failed', message: msg };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

function checkRelayAuth(request) {
  if (!RELAY_SECRET) return true;
  const headerSecret = request.headers.get('x-relay-secret') || '';
  const authHeader = request.headers.get('authorization') || '';
  const bearerSecret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return headerSecret === RELAY_SECRET || bearerSecret === RELAY_SECRET;
}

// =============================================================================
// 核心执行：启动 ccode -p 并转为 OpenAI 响应（流式 SSE / 非流式 JSON）
// =============================================================================
async function runCcodeChat({ request, prompt, modelSpec, stream, includeUsage, overrideApiKey }) {
  const spec = await resolveCcodeBinary();
  if (!spec) {
    return jsonResponse({
      error: {
        message: '服务器未安装 @ccode-si/cli，请先执行 npm i -g @ccode-si/cli 或使用 Docker 镜像部署。',
        type: 'ccode_cli_not_installed',
      },
    }, 500);
  }

  const hostedKey = overrideApiKey ? '' : (await getStoredApiKey());
  const apiKey = overrideApiKey || hostedKey;
  if (!apiKey) {
    return jsonResponse({
      error: {
        message: 'CCode 尚未配置 API Key。请配置环境变量 CCODE_API_KEY 或访问 /ccode/login 绑定密钥。',
        type: 'ccode_auth_required',
      },
    }, 401);
  }

  // 若是单次请求头临时覆盖 Key，仅同步 settings.json，不覆盖托管的 credentials.json
  await syncCcodeCliFiles(overrideApiKey ? '' : hostedKey);
  const sandboxDir = await ensureSandboxWorkspace();

  try {
    await acquireSlot();
  } catch (queueErr) {
    return jsonResponse({
      error: {
        message: queueErr.message,
        type: 'rate_limit_error',
        code: 'concurrency_limit_exceeded',
      },
    }, 429);
  }

  const completionId = `chatcmpl-ccode-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const created = Math.floor(Date.now() / 1000);
  const promptTokens = estimateTokens(prompt);

  const childArgs = [
    ...spec.prefixArgs,
    '--model',
    modelSpec.cliModel,
    '-p',
    prompt,
  ];

  const proxyUrl = await ensureLocalConnectProxy();
  const childEnv = {
    ...process.env,
    CCODE_HOME: getCcodeHome(),
    CCODE_NO_UPDATE_CHECK: '1',
    CCODE_NO_RIPGREP: '1',
    NO_COLOR: '1',
    TERM: 'dumb',
  };
  if (proxyUrl) {
    childEnv.HTTPS_PROXY = proxyUrl;
    childEnv.https_proxy = proxyUrl;
    childEnv.HTTP_PROXY = proxyUrl;
    childEnv.http_proxy = proxyUrl;
    childEnv.NO_PROXY = childEnv.NO_PROXY
      ? `${childEnv.NO_PROXY},127.0.0.1,localhost`
      : '127.0.0.1,localhost';
    childEnv.no_proxy = childEnv.NO_PROXY;
  }
  if (overrideApiKey) {
    childEnv.CCODE_CCODEPRO_API_KEY = overrideApiKey;
  }

  const spawnCli = () =>
    spawn(spec.command, childArgs, {
      cwd: sandboxDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });

  if (!stream) {
    return await new Promise((resolve) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let child;

      const finish = (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        releaseSlot();
        resolve(response);
      };

      try {
        child = spawnCli();
      } catch (spawnErr) {
        finish(jsonResponse({ error: { message: spawnErr.message, type: 'ccode_spawn_error' } }, 500));
        return;
      }

      const timeoutTimer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, 1500);
        finish(jsonResponse({
          error: { message: `CCode CLI timed out after ${CCODE_REQUEST_TIMEOUT_MS}ms`, type: 'timeout_error' },
        }, 504));
      }, CCODE_REQUEST_TIMEOUT_MS);

      const onAbort = () => {
        try { child.kill('SIGTERM'); } catch { }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, 1000);
        finish(jsonResponse({ error: { message: 'Client aborted request', type: 'client_aborted' } }, 499));
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdoutBuf += chunk; });
      child.stderr.on('data', (chunk) => { stderrBuf += chunk; });

      child.on('error', (err) => {
        request.signal?.removeEventListener('abort', onAbort);
        finish(jsonResponse({ error: { message: err.message, type: 'ccode_spawn_error' } }, 500));
      });

      child.on('exit', (code) => {
        request.signal?.removeEventListener('abort', onAbort);
        if (code !== 0) {
          const classified = classifyCliError(stderrBuf || stdoutBuf, code);
          finish(jsonResponse({
            error: {
              message: classified.message,
              type: classified.type,
              code: classified.code,
            },
          }, classified.status));
          return;
        }

        const content = stdoutBuf.replace(/\r?\n$/, '');
        const completionTokens = estimateTokens(content);
        finish(jsonResponse({
          id: completionId,
          object: 'chat.completion',
          created,
          model: modelSpec.displayModel,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content,
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        }, 200));
      });
    });
  }

  // 流式 SSE 模式：等待首包有效（非纯空白）stdout 再确定 HTTP 200，若启动期即鉴权/参数失败则直接返回真实 HTTP 错误码
  return await new Promise((resolve) => {
    let responseResolved = false;
    let streamClosed = false;
    let roleChunkSent = false;
    let pendingLeadingWhitespace = '';
    let fullOutput = '';
    let stderrBuf = '';
    let child;
    let streamController = null;
    const encoder = new TextEncoder();

    const cleanupSlotOnce = (() => {
      let released = false;
      return () => {
        if (!released) {
          released = true;
          clearTimeout(timeoutTimer);
          releaseSlot();
        }
      };
    })();

    const pushSse = (obj) => {
      if (!streamController || streamClosed) return;
      const line = typeof obj === 'string' ? `data: ${obj}\n\n` : `data: ${JSON.stringify(obj)}\n\n`;
      try {
        streamController.enqueue(encoder.encode(line));
      } catch { }
    };

    const closeStream = () => {
      if (streamClosed) return;
      streamClosed = true;
      try { streamController?.close(); } catch { }
      cleanupSlotOnce();
    };

    const startStreamIfNeeded = () => {
      if (responseResolved) return;
      responseResolved = true;
      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
          if (!roleChunkSent) {
            roleChunkSent = true;
            pushSse({
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: modelSpec.displayModel,
              choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
            });
          }
        },
        cancel() {
          streamClosed = true;
          try { child?.kill('SIGTERM'); } catch { }
          cleanupSlotOnce();
        },
      });

      resolve(new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        },
      }));
    };

    try {
      child = spawnCli();
    } catch (spawnErr) {
      cleanupSlotOnce();
      resolve(jsonResponse({ error: { message: spawnErr.message, type: 'ccode_spawn_error' } }, 500));
      return;
    }

    const timeoutTimer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, 1500);
      if (!responseResolved) {
        responseResolved = true;
        cleanupSlotOnce();
        resolve(jsonResponse({
          error: { message: `CCode CLI timed out after ${CCODE_REQUEST_TIMEOUT_MS}ms`, type: 'timeout_error' },
        }, 504));
      } else {
        pushSse({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: modelSpec.displayModel,
          choices: [{ index: 0, delta: { content: '\n\n[Request timed out]' }, finish_reason: 'length' }],
        });
        pushSse('[DONE]');
        closeStream();
      }
    }, CCODE_REQUEST_TIMEOUT_MS);

    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { }
      setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, 1000);
      if (!responseResolved) {
        responseResolved = true;
        cleanupSlotOnce();
        resolve(jsonResponse({ error: { message: 'Client aborted request', type: 'client_aborted' } }, 499));
      } else {
        closeStream();
      }
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      if (!chunk) return;
      if (!responseResolved) {
        pendingLeadingWhitespace += chunk;
        if (!/\S/.test(pendingLeadingWhitespace)) {
          return;
        }
        startStreamIfNeeded();
        const firstPayload = pendingLeadingWhitespace;
        pendingLeadingWhitespace = '';
        fullOutput += firstPayload;
        pushSse({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: modelSpec.displayModel,
          choices: [{ index: 0, delta: { content: firstPayload }, finish_reason: null }],
        });
        return;
      }
      fullOutput += chunk;
      pushSse({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: modelSpec.displayModel,
        choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
      });
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
    });

    child.on('error', (err) => {
      request.signal?.removeEventListener('abort', onAbort);
      if (!responseResolved) {
        responseResolved = true;
        cleanupSlotOnce();
        resolve(jsonResponse({ error: { message: err.message, type: 'ccode_spawn_error' } }, 500));
      } else {
        pushSse({ error: { message: err.message, type: 'ccode_spawn_error' } });
        pushSse('[DONE]');
        closeStream();
      }
    });

    child.on('exit', (code) => {
      request.signal?.removeEventListener('abort', onAbort);
      if (code !== 0) {
        const classified = classifyCliError(stderrBuf || fullOutput, code);
        if (!responseResolved) {
          responseResolved = true;
          cleanupSlotOnce();
          resolve(jsonResponse({
            error: {
              message: classified.message,
              type: classified.type,
              code: classified.code,
            },
          }, classified.status));
        } else {
          pushSse({
            error: {
              message: classified.message,
              type: classified.type,
              code: classified.code,
            },
          });
          pushSse('[DONE]');
          closeStream();
        }
        return;
      }

      startStreamIfNeeded();
      if (pendingLeadingWhitespace) {
        const leftover = pendingLeadingWhitespace;
        pendingLeadingWhitespace = '';
        fullOutput += leftover;
        pushSse({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: modelSpec.displayModel,
          choices: [{ index: 0, delta: { content: leftover }, finish_reason: null }],
        });
      }
      pushSse({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: modelSpec.displayModel,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      });
      if (includeUsage) {
        const completionTokens = estimateTokens(fullOutput);
        pushSse({
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: modelSpec.displayModel,
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        });
      }
      pushSse('[DONE]');
      closeStream();
    });
  });
}

// =============================================================================
// 路由处理器
// =============================================================================
export async function handleCcode(request, url) {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  const normPath = url.pathname.toLowerCase().replace(/\/+$/, '');
  const subPath = normPath.replace(/^\/(ccode|cc)(?=\/|$)/, '') || '/';

  // 1. Web 管理与绑定界面
  if (subPath === '/login' || subPath === '/auth' || subPath === '/') {
    return await handleLoginUi(url);
  }

  // 2. 状态探针
  if (subPath === '/status') {
    return await handleStatus(url);
  }

  // 3. 绑定 API Key
  if (subPath === '/token' && request.method === 'POST') {
    if (!checkRelayAuth(request)) {
      return jsonResponse({ error: { message: 'Unauthorized (invalid RELAY_SECRET)', type: 'auth_error' } }, 403);
    }
    return await handleSaveToken(request);
  }

  // 4. 在线测试调用
  if (subPath === '/test' && request.method === 'POST') {
    if (!checkRelayAuth(request)) {
      return jsonResponse({ error: { message: 'Unauthorized (invalid RELAY_SECRET)', type: 'auth_error' } }, 403);
    }
    let body = {};
    try { body = await request.json(); } catch { }
    const testModel = resolveModelSpec(body.model || CCODE_DEFAULT_MODEL);
    const testPrompt = (body.prompt || 'Reply with only: OK').trim();
    return await runCcodeChat({
      request,
      prompt: testPrompt,
      modelSpec: testModel,
      stream: false,
      includeUsage: false,
      overrideApiKey: '',
    });
  }

  // 以下 API 接口受 RELAY_SECRET 保护
  if (!checkRelayAuth(request)) {
    return jsonResponse({ error: { message: 'Unauthorized', type: 'auth_error' } }, 403);
  }

  // 5. 模型列表
  if ((subPath === '/v1/models' || subPath === '/models') && request.method === 'GET') {
    const now = Math.floor(Date.now() / 1000);
    return jsonResponse({
      object: 'list',
      data: ALL_CCODE_MODELS.map((m) => ({
        id: m.id,
        object: 'model',
        created: now,
        owned_by: m.owned_by,
        tier: m.tier,
      })),
    });
  }

  // 6. OpenAI Chat Completions 接口
  if ((subPath === '/v1/chat/completions' || subPath === '/chat/completions') && request.method === 'POST') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: { message: 'Invalid JSON request body', type: 'invalid_request_error' } }, 400);
    }

    if (!Array.isArray(body?.messages) || body.messages.length === 0) {
      return jsonResponse({ error: { message: '`messages` must be a non-empty array', type: 'invalid_request_error' } }, 400);
    }

    const prompt = buildPromptFromMessages(body.messages);
    if (!prompt) {
      return jsonResponse({ error: { message: 'No text content found in `messages`', type: 'invalid_request_error' } }, 400);
    }

    const modelSpec = resolveModelSpec(body.model);
    const stream = Boolean(body.stream);
    const includeUsage = Boolean(body.stream_options?.include_usage);
    const overrideApiKey = (request.headers.get('x-ccode-api-key') || '').trim();

    return await runCcodeChat({
      request,
      prompt,
      modelSpec,
      stream,
      includeUsage,
      overrideApiKey,
    });
  }

  return jsonResponse({
    error: {
      message: `Unsupported CCode endpoint: ${url.pathname}`,
      type: 'invalid_request_error',
    },
  }, 404);
}

async function handleSaveToken(request) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    const raw = await request.text().catch(() => '');
    body = { apiKey: raw.trim() };
  }
  const apiKey = (body.apiKey || body.token || body.key || '').trim();
  if (!apiKey) {
    return jsonResponse({ error: { message: 'API Key 不能为空', type: 'invalid_request_error' } }, 400);
  }

  await saveStoredApiKey(apiKey);
  return jsonResponse({
    success: true,
    message: 'CCode API Key 已写入 ~/.ccode/credentials.json 并同步配置',
    masked_key: maskKey(apiKey),
    ccode_home: getCcodeHome(),
  });
}

async function handleStatus(url) {
  const spec = await resolveCcodeBinary();
  const version = await getCliVersion(spec);
  const apiKey = await getStoredApiKey();
  const proxyUrl = await ensureLocalConnectProxy();

  let diag;
  if (url?.searchParams?.get('diag') === '1') {
    let upstreamHost = 'api.ccode.si';
    try { upstreamHost = new URL(CCODE_UPSTREAM).hostname; } catch { }
    let resolvedIp = null;
    let dnsErr = null;
    try {
      resolvedIp = await resolveHostIpv4First(upstreamHost);
    } catch (e) {
      dnsErr = e.message;
    }
    let httpStatus = null;
    let httpErr = null;
    try {
      const r = await fetch(`${CCODE_UPSTREAM}/models`, { signal: AbortSignal.timeout(6000) });
      httpStatus = r.status;
    } catch (e) {
      httpErr = e.message;
    }
    diag = { upstream_host: upstreamHost, resolved_ip: resolvedIp, dns_error: dnsErr, node_fetch_status: httpStatus, node_fetch_error: httpErr };
  }

  return jsonResponse({
    cli_installed: Boolean(spec),
    cli_version: version,
    cli_command: spec ? spec.command : null,
    authenticated: Boolean(apiKey),
    masked_key: maskKey(apiKey),
    key_source: ENV_CCODE_API_KEY ? 'env' : (apiKey ? 'credentials_file' : 'none'),
    ccode_home: getCcodeHome(),
    upstream: CCODE_UPSTREAM,
    local_connect_proxy: proxyUrl || 'disabled',
    default_model: CCODE_DEFAULT_MODEL,
    concurrency: {
      active: activeSlots,
      queued: waitQueue.length,
      max: CCODE_MAX_CONCURRENCY,
    },
    free_models: CCODE_FREE_MODELS.map((m) => m.id),
    all_models_count: ALL_CCODE_MODELS.length,
    ...(diag ? { diag } : {}),
  });
}

async function handleLoginUi(url) {
  const spec = await resolveCcodeBinary();
  const version = await getCliVersion(spec);
  const apiKey = await getStoredApiKey();
  const origin = url.origin;
  const requiresSecret = Boolean(RELAY_SECRET);

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CCode 常驻 CLI 转 API 托管面板</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: #0b0f19;
      color: #e2e8f0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .container {
      width: 100%;
      max-width: 640px;
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 16px;
      padding: 32px;
      box-shadow: 0 20px 40px -15px rgba(0,0,0,0.5), 0 0 50px -10px rgba(123,108,246,0.18);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 9999px;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 16px;
    }
    .badge-success { background: rgba(16,185,129,0.15); color: #34d399; border: 1px solid rgba(16,185,129,0.3); }
    .badge-warn { background: rgba(245,158,11,0.15); color: #fbbf24; border: 1px solid rgba(245,158,11,0.3); }
    .title { font-size: 24px; font-weight: 700; color: #f8fafc; margin-bottom: 8px; }
    .subtitle { font-size: 14px; color: #94a3b8; line-height: 1.6; margin-bottom: 20px; }
    .card-info {
      background: #1e293b;
      border-radius: 10px;
      padding: 16px;
      margin-bottom: 20px;
      font-size: 14px;
    }
    .info-row { display: flex; justify-content: space-between; gap: 12px; padding: 7px 0; border-bottom: 1px solid #334155; }
    .info-row:last-child { border-bottom: none; }
    .info-label { color: #94a3b8; white-space: nowrap; }
    .info-value { color: #f1f5f9; font-weight: 600; text-align: right; word-break: break-all; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 13px; font-weight: 600; color: #cbd5e1; margin-bottom: 6px; }
    .input {
      width: 100%;
      background: #1e293b;
      border: 1px solid #334155;
      border-radius: 8px;
      padding: 10px 14px;
      color: #f1f5f9;
      font-size: 14px;
      outline: none;
    }
    .input:focus { border-color: #7b6cf6; }
    .btn-group { display: flex; gap: 10px; margin-top: 14px; flex-wrap: wrap; }
    .btn {
      flex: 1;
      min-width: 140px;
      padding: 11px 18px;
      border-radius: 10px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
      text-decoration: none;
      border: none;
      transition: all 0.15s ease;
    }
    .btn-primary { background: #6d5dfc; color: #fff; }
    .btn-primary:hover { background: #5b4be6; }
    .btn-secondary { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; }
    .btn-secondary:hover { background: #334155; color: #fff; }
    .msg { font-size: 13px; margin-top: 10px; min-height: 20px; }
    .tips {
      margin-top: 20px;
      background: rgba(123,108,246,0.08);
      border-left: 3px solid #7b6cf6;
      padding: 12px 16px;
      border-radius: 0 8px 8px 0;
      font-size: 13px;
      color: #c7d2fe;
      line-height: 1.6;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="badge ${spec && apiKey ? 'badge-success' : 'badge-warn'}">
      ● ${spec ? (apiKey ? '常驻 CLI 已就绪 (Active & Ready)' : 'CLI 已安装 · 等待绑定密钥') : '未检测到 ccode CLI'}
    </div>
    <h1 class="title">CCode 常驻 CLI 转 OpenAI API</h1>
    <p class="subtitle">容器内常驻运行官方 <code class="mono">@ccode-si/cli</code>，自动同步 <code class="mono">~/.ccode/credentials.json</code>，将 Free 计划（每月 $10 额度，7 款模型）转为标准 OpenAI 接口供 OneAPI / NewAPI 接入。</p>

    <div class="card-info">
      <div class="info-row">
        <span class="info-label">CLI 状态</span>
        <span class="info-value">${spec ? `已安装 (${version || 'ready'})` : '未安装 (npm i -g @ccode-si/cli)'}</span>
      </div>
      <div class="info-row">
        <span class="info-label">密钥状态</span>
        <span class="info-value mono">${apiKey ? maskKey(apiKey) : '未配置'}</span>
      </div>
      <div class="info-row">
        <span class="info-label">并发限制</span>
        <span class="info-value">${activeSlots} / ${CCODE_MAX_CONCURRENCY} (排队 ${waitQueue.length})</span>
      </div>
      <div class="info-row">
        <span class="info-label">OneAPI Base URL</span>
        <span class="info-value mono">${origin}/ccode</span>
      </div>
      <div class="info-row">
        <span class="info-label">免费模型 (Free)</span>
        <span class="info-value mono">glm-5.4, glm-5.3, kimi-k3.1-pro, qwen-4-max, qwen-3.8-max, deepseek-v4.1-flash, glm-5.3-flash</span>
      </div>
    </div>

    ${requiresSecret ? `
    <div class="field">
      <label>网关鉴权密钥 (RELAY_SECRET)</label>
      <input type="password" id="relaySecret" class="input mono" placeholder="已启用 RELAY_SECRET，保存或测试时需填写" />
    </div>` : ''}

    <div class="field">
      <label>CCode API Key（从 <a href="https://app.ccode.si/keys" target="_blank" style="color:#a5b4fc;">app.ccode.si/keys</a> 获取）</label>
      <input type="password" id="apiKeyInput" class="input mono" placeholder="粘贴你的 CCode API Key" />
    </div>

    <div class="btn-group">
      <button class="btn btn-primary" onclick="saveKey()">💾 保存并写入 ~/.ccode/credentials.json</button>
      <button class="btn btn-secondary" onclick="testChat()">⚡ 测试 CLI 对话</button>
      <a href="${origin}/ccode/status" target="_blank" class="btn btn-secondary">🔍 查看 JSON 状态</a>
    </div>
    <div id="msg" class="msg"></div>

    <div class="tips">
      💡 <strong>OneAPI / NewAPI 配置说明</strong>：<br/>
      1. 渠道类型选择 <strong>OpenAI</strong>，代理地址 (Base URL) 填 <code class="mono">${origin}/ccode</code>（或 <code class="mono">${origin}/cc</code>）。<br/>
      2. 密钥填 ${requiresSecret ? '你的 <code class="mono">RELAY_SECRET</code>' : '任意占位符（如 <code class="mono">sk-ccode</code>）'}。<br/>
      3. 点击“获取模型列表”即可拉取全部模型；亦可通过环境变量 <code class="mono">CCODE_API_KEY</code> 启动时自动注入。
    </div>
  </div>

  <script>
    function authHeaders() {
      const h = { 'Content-Type': 'application/json' };
      const secEl = document.getElementById('relaySecret');
      if (secEl && secEl.value.trim()) {
        h['x-relay-secret'] = secEl.value.trim();
      }
      return h;
    }
    async function saveKey() {
      const msg = document.getElementById('msg');
      const apiKey = document.getElementById('apiKeyInput').value.trim();
      if (!apiKey) {
        msg.style.color = '#f87171';
        msg.innerText = '⚠️ 请先输入 CCode API Key';
        return;
      }
      msg.style.color = '#a5b4fc';
      msg.innerText = '正在写入 credentials.json 与 settings.json...';
      try {
        const res = await fetch('/ccode/token', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ apiKey })
        });
        const data = await res.json();
        if (res.ok && data.success) {
          msg.style.color = '#34d399';
          msg.innerText = '✅ 保存成功 (' + data.masked_key + ')，正在刷新...';
          setTimeout(() => location.reload(), 900);
        } else {
          msg.style.color = '#f87171';
          msg.innerText = '❌ 保存失败: ' + (data.error?.message || res.status);
        }
      } catch (e) {
        msg.style.color = '#f87171';
        msg.innerText = '❌ 请求失败: ' + e.message;
      }
    }
    async function testChat() {
      const msg = document.getElementById('msg');
      msg.style.color = '#a5b4fc';
      msg.innerText = '⏳ 正在调用常驻 ccode CLI 测试响应...';
      try {
        const res = await fetch('/ccode/test', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ prompt: 'Reply with only: PONG' })
        });
        const data = await res.json();
        if (res.ok && data.choices?.[0]?.message?.content) {
          msg.style.color = '#34d399';
          msg.innerText = '✅ CLI 测试成功 (' + data.model + '): ' + data.choices[0].message.content;
        } else {
          msg.style.color = '#f87171';
          msg.innerText = '❌ CLI 返回错误: ' + (data.error?.message || JSON.stringify(data));
        }
      } catch (e) {
        msg.style.color = '#f87171';
        msg.innerText = '❌ 请求异常: ' + e.message;
      }
    }
  </script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}

// =============================================================================
// 启动预热：确保沙盒目录、配置同步就绪，并探测 CLI 版本
// =============================================================================
export async function initCcodeBridge() {
  try {
    await ensureSandboxWorkspace();
    const key = await getStoredApiKey();
    await syncCcodeCliFiles(key);
    const proxyUrl = await ensureLocalConnectProxy();
    const spec = await resolveCcodeBinary();
    const version = await getCliVersion(spec);
    if (spec) {
      console.log(
        `[CCode Bridge] Ready (${version || spec.command}), auth=${key ? maskKey(key) : 'unconfigured'}, proxy=${proxyUrl || 'direct'}, maxConcurrency=${CCODE_MAX_CONCURRENCY}`
      );
    } else {
      console.warn('[CCode Bridge] @ccode-si/cli not found on system. Install via: npm i -g @ccode-si/cli');
    }
  } catch (err) {
    console.warn('[CCode Bridge] Warmup warning:', err.message);
  }
}
