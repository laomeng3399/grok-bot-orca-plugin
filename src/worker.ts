import { randomBytes } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { createServer, type IncomingMessage } from 'node:http'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  BootstrapResult,
  ContextPickerResult,
  ContextSnapshotResult,
  FocusedProjectContextItem,
  GrokAccount,
  GrokBotItem,
  GrokReceipt,
  GrokReply,
  MultiSendItem,
  OrcaBotTarget,
  OrcaLiveAgentTarget,
  OrcaTargetsResult,
  OrcaWorkspaceTarget,
  ProjectFileContextItem,
  PromptPreset,
  RecentBotContextItem,
  ResolvedContextResult,
} from './protocol'
import {
  createOrcaSecretsStore,
  normalizeSdkBot,
  SdkSessionManager,
  transcriptToReceipts,
  type SdkClientLike,
  type SdkCredentials,
} from './sdk-adapter'

const execFileAsync = promisify(execFile)

const SELECTED_BOT_KEY = 'selectedBotId'
const PRESETS_KEY = 'presetsByBot'
const NOTIFY_KEY = 'notifyOnReply'
const PINNED_META_KEY = 'pinnedMeta'
const STATUS_BAR_ID = 'grok-bot-status'
const MAX_STAGE_BYTES = 12 * 1024 * 1024

const DEFAULT_WAIT_TIMEOUT_SEC = 120
const FOLLOWUP_WATCH_MS = 15000

const PLUGIN_ID_SUFFIX = '.grok-bot-direct'
const DEFAULT_PRESETS_BY_NAME: Record<string, PromptPreset[]> = {}

export interface WorkerTiming {
  waitTimeoutMs: number
  followupWatchMs: number
  fastPollMs: number
  mediumPollMs: number
  slowPollMs: number
}

const DEFAULT_TIMING: WorkerTiming = {
  waitTimeoutMs: DEFAULT_WAIT_TIMEOUT_SEC * 1000,
  followupWatchMs: FOLLOWUP_WATCH_MS,
  fastPollMs: 800,
  mediumPollMs: 1500,
  slowPollMs: 3000,
}

export interface CliRunResult {
  ok: boolean
  data?: Record<string, any>
  code?: string
}

export type CliRunner = (args: string[], timeoutMs?: number) => Promise<CliRunResult>
export type OrcaCliRunner = (args: string[], options?: { input?: string; timeoutMs?: number }) => Promise<CliRunResult>
export type AppLauncher = () => Promise<void>

function resolveGrokBotCommand(): { bin: string; prefixArgs: string[] } {
  const localBin = join(homedir(), '.local', 'bin', 'grok-bot')
  if (existsSync(localBin)) return { bin: localBin, prefixArgs: [] }
  const bundledScript =
    '/Applications/Grok Bot Anywhere.app/Contents/Resources/grok-bot-skill/grok-bot/bin/gba.mjs'
  if (existsSync(bundledScript)) return { bin: process.execPath, prefixArgs: [bundledScript] }
  return { bin: 'grok-bot', prefixArgs: [] }
}

function resolveOrcaBin(): string {
  if (process.env.ORCA_CLI_COMMAND && existsSync(process.env.ORCA_CLI_COMMAND)) {
    return process.env.ORCA_CLI_COMMAND
  }
  const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (existsSync(appBin)) return appBin
  return 'orca'
}

export async function defaultCliRunner(args: string[], timeoutMs = 60000): Promise<CliRunResult> {
  const { bin, prefixArgs } = resolveGrokBotCommand()
  try {
    const { stdout } = await execFileAsync(bin, [...prefixArgs, ...args], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    })
    const parsed = JSON.parse(stdout.trim())
    if (parsed && parsed.ok) return { ok: true, data: parsed }
    return {
      ok: false,
      data: parsed,
      code: parsed?.error?.code || 'LOCAL_API_FAILED',
    }
  } catch (err: any) {
    const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : ''
    if (stdout) {
      try {
        const parsed = JSON.parse(stdout)
        return {
          ok: false,
          data: parsed,
          code: parsed?.error?.code || (err?.code === 4 ? 'APP_NOT_RUNNING' : 'LOCAL_API_FAILED'),
        }
      } catch {
        // fall through
      }
    }
    const code = err?.code === 4 || err?.status === 4 ? 'APP_NOT_RUNNING' : 'LOCAL_API_FAILED'
    return { ok: false, code }
  }
}

export function defaultOrcaCliRunner(
  args: string[],
  options: { input?: string; timeoutMs?: number } = {}
): Promise<CliRunResult> {
  const bin = resolveOrcaBin()
  const timeoutMs = options.timeoutMs ?? 25000
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolve({ ok: false, code: 'TIMEOUT' })
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: 'ORCA_CLI_UNAVAILABLE' })
    })
    child.on('close', (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const trimmed = stdout.trim()
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed)
          if (parsed && parsed.ok) {
            resolve({ ok: true, data: parsed })
            return
          }
          resolve({ ok: false, data: parsed, code: parsed?.error?.code || 'ORCA_CLI_FAILED' })
          return
        } catch {
          // non-json stdout
        }
      }
      resolve({
        ok: exitCode === 0,
        data: { stdout: trimmed, stderr: stderr.trim() },
        code: exitCode === 0 ? undefined : 'ORCA_CLI_FAILED',
      })
    })

    child.stdin.on('error', () => {})
    if (options.input !== undefined) {
      child.stdin.write(options.input)
    }
    child.stdin.end()
  })
}

export async function defaultAppLauncher(): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('open', ['-g', '-a', 'Grok Bot Anywhere'], { timeout: 10000 })
  }
}

function normalizeReplies(raw: unknown): GrokReply[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item, idx) => {
      if (typeof item === 'string') return { id: `r-${idx}`, text: item }
      if (item && typeof item === 'object') {
        const text = typeof (item as any).text === 'string' ? (item as any).text : ''
        const id = typeof (item as any).id === 'string' ? (item as any).id : `r-${idx}`
        return { id, text }
      }
      return { id: `r-${idx}`, text: '' }
    })
    .filter((r) => r.text.trim().length > 0)
}

export function normalizeReceipt(raw: any): GrokReceipt {
  const files = Array.isArray(raw?.files)
    ? raw.files.map((f: any) => (typeof f === 'string' ? f : f?.name || f?.path || '')).filter(Boolean)
    : []
  return {
    id: String(raw?.id || ''),
    accountId: String(raw?.accountId || ''),
    botId: String(raw?.botId || ''),
    botName: String(raw?.botName || ''),
    text: String(raw?.text || ''),
    files,
    status: String(raw?.status || 'sent'),
    phase: String(raw?.phase || 'queued'),
    createdAt: typeof raw?.createdAt === 'number' ? raw.createdAt : Date.now(),
    sentAt: typeof raw?.sentAt === 'number' ? raw.sentAt : null,
    replies: normalizeReplies(raw?.replies),
    error: raw?.error
      ? String(typeof raw.error === 'string' ? raw.error : raw.error?.message || raw.error?.code || 'ERROR')
      : null,
  }
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.orca',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'vendor',
])

async function collectRecentFiles(rootPath: string, limit = 30): Promise<ProjectFileContextItem[]> {
  if (!rootPath || !existsSync(rootPath)) return []
  const collected: { item: ProjectFileContextItem; mtimeMs: number }[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 2 || collected.length >= 120) return
    let entries: any[] = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (!ent?.name || ent.name.startsWith('.')) continue
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue
        await walk(full, depth + 1)
      } else if (ent.isFile()) {
        if (ent.name === 'package-lock.json' || ent.name === 'pnpm-lock.yaml' || ent.name === 'yarn.lock') continue
        try {
          const st = await stat(full)
          if (st.size > 10 * 1024 * 1024) continue
          collected.push({
            item: {
              name: ent.name,
              relPath: relative(rootPath, full),
              fullPath: full,
            },
            mtimeMs: st.mtimeMs,
          })
        } catch {
          // ignore unreadable files
        }
      }
    }
  }

  await walk(rootPath, 0)
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return collected.slice(0, limit).map((x) => x.item)
}

async function stageTextAsMarkdown(label: string, content: string): Promise<string> {
  const safe = label.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 48) || 'context'
  const dir = join(tmpdir(), 'orca-grok-bot-uploads')
  await mkdir(dir, { recursive: true })
  const fullPath = join(dir, `${Date.now()}-${safe}.md`)
  await writeFile(fullPath, content, 'utf8')
  return fullPath
}

function isProxyShellBot(bot: { specialty?: string }): boolean {
  const s = String(bot?.specialty || '')
  return s.includes('云端 Grok Bot') && s.includes('侧边栏代理')
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

let brokerServer: ReturnType<typeof createServer> | null = null

let activeWaits = new Set<string>()
let activeWatchControllers = new Map<string, AbortController>()
let activeTimers = new Set<ReturnType<typeof setTimeout>>()
let isShuttingDown = false

export interface SdkManagerLike {
  getClient(): Promise<SdkClientLike | null>
  invalidate(): void
  startBrowserLogin(onComplete: (ok: boolean, error?: string) => void): { loginUrl: string }
  getCredentialsForBroker?(): Promise<{ accessToken: string; selectedTeamId?: number } | null>
  saveCredentials?(creds: SdkCredentials): Promise<void>
  migrateLegacyCredentials?(): Promise<unknown>
}

export function registerWorkerHandlers(
  orca: OrcaWorkerApi,
  runner: CliRunner = defaultCliRunner,
  launcher: AppLauncher = defaultAppLauncher,
  timing: WorkerTiming = DEFAULT_TIMING,
  orcaCli: OrcaCliRunner = defaultOrcaCliRunner,
  sdkManager: SdkManagerLike = new SdkSessionManager(createOrcaSecretsStore(orca.host))
): void {
  isShuttingDown = false
  activeWaits = new Set<string>()
  for (const ctrl of activeWatchControllers.values()) ctrl.abort()
  activeWatchControllers = new Map<string, AbortController>()

  let lastConnected = false
  let lastEngine: 'sdk' | 'gba' | 'none' = 'none'
  let lastUnreadCount = 0
  let cachedSelfPluginKey: string | null = null
  let botNameById = new Map<string, string>()
  let botSessionById = new Map<string, string>()
  let botAccountById = new Map<string, string>()
  let notifiedEntryIds = new Set<string>()

  async function resolveSelfPluginKey(): Promise<string> {
    if (cachedSelfPluginKey) return cachedSelfPluginKey
    try {
      const res = await orcaCli(['plugin', 'list', '--json'], { timeoutMs: 6000 })
      const plugins = res.ok && Array.isArray(res.data?.result?.plugins) ? res.data.result.plugins : []
      const matches = plugins.filter(
        (p: any) => typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(PLUGIN_ID_SUFFIX)
      )
      const active = matches.find((p: any) => p.status === 'running') || matches[0]
      if (active?.pluginKey) {
        cachedSelfPluginKey = String(active.pluginKey)
        return cachedSelfPluginKey
      }
    } catch {
      // fallback below
    }
    return `local${PLUGIN_ID_SUFFIX}`
  }

  // Token broker for the MCP server: the MCP server runs as a separate stdio
  // process with no Orca host API, so it cannot read Orca secrets itself.
  // The worker serves the access token (never the refresh token) over a
  // loopback-only HTTP endpoint guarded by a random per-start bearer token.
  // The endpoint address and token are published via mcp-entry.json, which
  // the MCP launcher already reads to locate mcp-server.mjs.
  async function startTokenBroker(): Promise<{ url: string; token: string } | null> {
    const token = randomBytes(32).toString('hex')
    const server = createServer(async (req, res) => {
      try {
        if ((req.headers.authorization || '') !== `Bearer ${token}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'unauthorized' }))
          return
        }
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        if (req.method === 'GET' && url.pathname === '/token') {
          const creds = (await sdkManager.getCredentialsForBroker?.()) ?? null
          if (!creds) {
            res.writeHead(503, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'not-logged-in' }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              accessToken: creds.accessToken,
              selectedTeamId: typeof creds.selectedTeamId === 'number' ? creds.selectedTeamId : null,
            })
          )
          return
        }
        if (req.method === 'POST' && url.pathname === '/token') {
          const body = await readJsonBody(req, 64 * 1024)
          const accessToken = typeof body?.accessToken === 'string' ? body.accessToken.trim() : ''
          if (!accessToken) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'missing-access-token' }))
            return
          }
          if (typeof sdkManager.saveCredentials !== 'function') {
            res.writeHead(503, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'save-unavailable' }))
            return
          }
          await sdkManager.saveCredentials({
            accessToken,
            ...(typeof body.refreshToken === 'string' && body.refreshToken
              ? { refreshToken: body.refreshToken }
              : {}),
            ...(typeof body.selectedTeamId === 'number' ? { selectedTeamId: body.selectedTeamId } : {}),
          })
          sdkManager.invalidate()
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'not-found' }))
      } catch {
        try {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal' }))
        } catch {
          // response already gone
        }
      }
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      server.close()
      return null
    }
    brokerServer = server
    return { url: `http://127.0.0.1:${addr.port}`, token }
  }

  function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) {
          reject(new Error('body-too-large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(new Error('bad-json'))
        }
      })
      req.on('error', reject)
    })
  }

  // Record the exact installed path of mcp-server.mjs so the portable MCP launcher works on any OS/install path.
  // Also publish the token broker endpoint (loopback-only, random bearer) so the
  // MCP server can fetch the access token without any plaintext file.
  void (async () => {
    try {
      const mcpPath = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
      if (existsSync(mcpPath)) {
        const dir = join(homedir(), '.config', 'orca-grok-bot-sdk')
        await mkdir(dir, { recursive: true, mode: 0o700 })
        let broker: { url: string; token: string } | null = null
        try {
          broker = await startTokenBroker()
        } catch {
          broker = null
        }
        await writeFile(
          join(dir, 'mcp-entry.json'),
          JSON.stringify({
            path: mcpPath,
            ...(broker ? { brokerUrl: broker.url, brokerToken: broker.token } : {}),
          }) + '\n',
          'utf8'
        )
      }
    } catch {
      // ignore in restricted environments
    }
  })()

  // One-time migration: move a legacy plaintext credentials.json into Orca secrets, then delete the file.
  void (async () => {
    try {
      await sdkManager.migrateLegacyCredentials?.()
    } catch {
      // ignore: login from the panel still works
    }
  })()

  async function refreshStatusBar(): Promise<void> {
    try {
      if (!lastConnected) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: 'Grok Bot (离线)',
          tone: 'warning',
          tooltip: 'Grok Bot 未连接，点击打开面板登录',
        })
      } else if (lastUnreadCount > 0) {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: `Grok Bot · ${lastUnreadCount} 新回复`,
          tone: 'accent',
          tooltip: '点击查看云端 Grok Bot 新回复 (Cmd+Shift+G)',
        })
      } else {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: 'Grok Bot',
          tone: 'neutral',
          tooltip: '打开 Grok Bot 面板 (Cmd+Shift+G)',
        })
      }
    } catch {
      // statusBar.update may be unavailable in non-desktop or test hosts
    }
  }

  async function getNotifyEnabled(): Promise<boolean> {
    const val = await orca.storage.get(NOTIFY_KEY)
    return typeof val === 'boolean' ? val : true
  }

  async function readPinnedMeta(): Promise<{ pinnedIds: string[]; mainAgentId: string }> {
    const saved = await orca.storage.get(PINNED_META_KEY)
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      return {
        pinnedIds: Array.isArray((saved as any).pinnedIds) ? (saved as any).pinnedIds.map(String) : [],
        mainAgentId: typeof (saved as any).mainAgentId === 'string' ? (saved as any).mainAgentId : '',
      }
    }
    return { pinnedIds: [], mainAgentId: '' }
  }

  async function syncAndPushSdkHistory(client: SdkClientLike, botId: string, sessionId: string): Promise<GrokReceipt[]> {
    const tr = await client.listTranscript({ botId, sessionId, limit: 50 })
    const botName = botNameById.get(botId) || botId
    const { receipts } = transcriptToReceipts(tr.entries, botId, botName)
    if (!isShuttingDown) {
      orca.panels.post('sdk.historySync', { botId, receipts })
    }
    return receipts
  }

  function ensureSdkWatch(
    client: SdkClientLike,
    botId: string,
    sessionId: string,
    cursor?: { generation: number; afterUpdatedSeq: string }
  ): void {
    const key = `${botId}::${sessionId}`
    if (activeWatchControllers.has(key) || isShuttingDown) return

    // Keep at most 4 concurrent SSE streams to avoid resource bloat
    if (activeWatchControllers.size >= 4) {
      const oldestKey = activeWatchControllers.keys().next().value
      if (oldestKey) {
        activeWatchControllers.get(oldestKey)?.abort()
        activeWatchControllers.delete(oldestKey)
      }
    }

    const controller = new AbortController()
    activeWatchControllers.set(key, controller)

    void (async () => {
      try {
        for await (const event of client.watchBot({
          botId,
          sessionId,
          cursor,
          signal: controller.signal,
        })) {
          if (isShuttingDown || controller.signal.aborted) break
          if (event.type === 'agent.state') {
            const running = Array.isArray(event.data.live)
              ? event.data.live.some((l) => Boolean(l?.isRunning || l?.isComposingMessage))
              : false
            orca.panels.post('sdk.botRunning', { botId, isRunning: running })
            continue
          }
          if (event.type === 'turn.failed') {
            orca.panels.post('sdk.botRunning', { botId, isRunning: false })
            continue
          }
          if (event.type === 'message' || event.type === 'entry' || event.type === 'message.deleted') {
            if (event.data.replay) continue
            try {
              const receipts = await syncAndPushSdkHistory(client, botId, sessionId)
              if (event.type === 'message') {
                // Clear thinking indicator once a reply lands; any subsequent multi-step tool run will emit a fresh agent.state(true)
                orca.panels.post('sdk.botRunning', { botId, isRunning: false })
                const entryId = event.data.entryId || event.id
                if (entryId && !notifiedEntryIds.has(entryId) && (await getNotifyEnabled())) {
                  notifiedEntryIds.add(entryId)
                  if (notifiedEntryIds.size > 200) notifiedEntryIds = new Set(Array.from(notifiedEntryIds).slice(-100))
                  const titleName = botNameById.get(botId) || 'Grok Bot'
                  const preview = String(event.data.text || '').replace(/\s+/g, ' ').slice(0, 90)
                  if (preview) {
                    void orca.host
                      .call('notifications.show', { title: `${titleName} 已回复`, body: preview })
                      .catch(() => {})
                  }
                }
              }
              void receipts
            } catch (err: any) {
              orca.log(`sdk history sync failed: ${err?.message || String(err)}`)
            }
          }
        }
      } catch (err: any) {
        if (!controller.signal.aborted && !isShuttingDown) {
          orca.log(`sdk watch ended for ${botId}: ${err?.code || err?.message || String(err)}`)
        }
      } finally {
        if (activeWatchControllers.get(key) === controller) {
          activeWatchControllers.delete(key)
        }
        if (!isShuttingDown) {
          orca.panels.post('sdk.botRunning', { botId, isRunning: false })
        }
      }
    })()
  }

  async function buildBootstrap(): Promise<BootstrapResult> {
    const saved = await orca.storage.get(SELECTED_BOT_KEY)
    const savedBotId = typeof saved === 'string' && saved.trim() ? saved : null
    const cachedPinned = await readPinnedMeta()

    const [sdkClient, gbaStatusRes] = await Promise.all([
      sdkManager.getClient(),
      runner(['status', '--json'], 2500).catch(() => ({ ok: false as const })),
    ])

    const gbaConnected = Boolean(gbaStatusRes.ok && (gbaStatusRes as any).data?.result?.connected)
    const pinnedSet = new Set<string>(cachedPinned.pinnedIds)
    let mainAgentId = cachedPinned.mainAgentId
    const gbaAccounts: GrokAccount[] = []

    if (gbaStatusRes.ok && (gbaStatusRes as any).data?.result) {
      const st = (gbaStatusRes as any).data.result
      const rawAccounts = Array.isArray(st.accounts) ? st.accounts : []
      for (const row of rawAccounts) {
        if (row?.runtime?.mainAgentId) mainAgentId = String(row.runtime.mainAgentId)
        if (Array.isArray(row?.runtime?.pinnedAgentIds)) {
          pinnedSet.clear()
          for (const pid of row.runtime.pinnedAgentIds) pinnedSet.add(String(pid))
        }
        gbaAccounts.push({
          id: String(row?.account?.id || ''),
          name: String(row?.account?.name || row?.account?.email || ''),
          connected: Boolean(row?.connected),
          checked: Boolean(row?.checked),
          botCount: Array.isArray(row?.runtime?.statuses) ? row.runtime.statuses.length : 0,
        })
      }
      if (pinnedSet.size > 0 || mainAgentId) {
        void orca.storage
          .set(PINNED_META_KEY, { pinnedIds: Array.from(pinnedSet), mainAgentId })
          .catch(() => {})
      }
    }

    // 1. Prefer direct grok-bot-sdk engine (works even without GBA running, full cloud history + SSE)
    if (sdkClient) {
      try {
        const [{ bots: rawSdkBots }, statusOut] = await Promise.all([
          sdkClient.listBots(),
          sdkClient.listAgentStatuses().catch(() => ({ statuses: [] })),
        ])
        const statusById = new Map<string, any>()
        for (const s of statusOut.statuses || []) {
          if (s?.agentId) statusById.set(String(s.agentId), s)
        }

        const fallbackAccountId = gbaAccounts[0]?.id || 'sdk'
        botNameById = new Map()
        botSessionById = new Map()
        botAccountById = new Map()

        const bots: GrokBotItem[] = rawSdkBots.map((b) => {
          const item = normalizeSdkBot(b, { pinnedSet, mainAgentId, statusById })
          item.accountId = fallbackAccountId
          botNameById.set(item.id, item.name)
          botSessionById.set(item.id, item.sessionId || '')
          botAccountById.set(item.id, fallbackAccountId)
          return item
        })

        bots.sort((a, b) => {
          if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
          const actDiff = (b.lastActivityAtMs || 0) - (a.lastActivityAtMs || 0)
          if (actDiff !== 0) return actDiff
          return a.name.localeCompare(b.name, 'zh-CN')
        })

        lastConnected = true
        lastEngine = 'sdk'
        void refreshStatusBar()

        const validSelected =
          savedBotId && bots.some((b) => b.id === savedBotId) ? savedBotId : bots[0]?.id || null

        return {
          connected: true,
          engine: 'sdk',
          gbaConnected,
          appVersion: 'sdk-0.78.1',
          accounts: gbaAccounts.length
            ? gbaAccounts
            : [{ id: 'sdk', name: 'Grok Bot SDK', connected: true, checked: true, botCount: bots.length }],
          bots,
          selectedBotId: validSelected,
        }
      } catch (err: any) {
        orca.log(`SDK bootstrap failed (${err?.code || err?.message}), falling back to GBA`)
        sdkManager.invalidate()
      }
    }

    // 2. Fallback to Grok Bot Anywhere CLI
    if (!gbaStatusRes.ok || !(gbaStatusRes as any).data?.result) {
      lastConnected = false
      lastEngine = 'none'
      void refreshStatusBar()
      return {
        connected: false,
        engine: 'none',
        gbaConnected: false,
        appVersion: '',
        accounts: [],
        bots: [],
        selectedBotId: savedBotId,
        error: (gbaStatusRes as any).code || 'APP_NOT_RUNNING',
      }
    }

    const st = (gbaStatusRes as any).data.result
    const botsRes = await runner(['bots', 'list', '--json'], 20000)
    const rawBots = botsRes.ok && Array.isArray(botsRes.data?.result?.bots) ? botsRes.data.result.bots : []

    botNameById = new Map()
    botSessionById = new Map()
    botAccountById = new Map()
    const bots: GrokBotItem[] = rawBots.map((b: any) => {
      const id = String(b?.id || '')
      const name = String(b?.name || id)
      const acct = String(b?.accountId || gbaAccounts[0]?.id || '')
      botNameById.set(id, name)
      botSessionById.set(id, String(b?.sessionId || ''))
      botAccountById.set(id, acct)
      return {
        id,
        accountId: acct,
        accountName: String(b?.accountName || gbaAccounts[0]?.name || ''),
        sessionId: String(b?.sessionId || ''),
        name,
        description: String(b?.description || '').trim(),
        pinned: pinnedSet.has(id),
        isMain: id === mainAgentId,
        colorHex: /^#[0-9a-fA-F]{3,8}$/.test(String(b?.avatar?.character?.baseHex || ''))
          ? String(b.avatar.character.baseHex)
          : '#6366F1',
        shape: String(b?.avatarShape || b?.avatar?.character?.shape || 'circle'),
      }
    })

    bots.sort((a, b) => {
      if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })

    lastConnected = Boolean(st.connected)
    lastEngine = lastConnected ? 'gba' : 'none'
    void refreshStatusBar()

    const validSelected =
      savedBotId && bots.some((b) => b.id === savedBotId) ? savedBotId : bots[0]?.id || null

    return {
      connected: lastConnected,
      engine: lastEngine,
      gbaConnected: lastConnected,
      appVersion: String(st.version || ''),
      accounts: gbaAccounts,
      bots,
      selectedBotId: validSelected,
    }
  }

  function repliesSignature(replies: GrokReply[]): string {
    return replies.map((r) => `${r.id}:${r.text}`).join('\n---\n')
  }

  function startBackgroundWait(receiptId: string): void {
    if (!receiptId || activeWaits.has(receiptId) || isShuttingDown) return
    activeWaits.add(receiptId)
    void (async () => {
      try {
        const startedAt = Date.now()
        const deadline = startedAt + timing.waitTimeoutMs
        let lastSig = ''
        let firstReplyAt: number | null = null
        let lastReceipt: GrokReceipt | null = null

        while (!isShuttingDown) {
          const now = Date.now()
          if (firstReplyAt !== null) {
            if (now - firstReplyAt >= timing.followupWatchMs) break
          } else if (now >= deadline) {
            break
          }

          const getRes = await runner(['inbox', 'get', receiptId, '--json'], 15000)
          if (isShuttingDown) return

          if (getRes.ok && getRes.data?.result?.receipt) {
            const normalized = normalizeReceipt(getRes.data.result.receipt)
            lastReceipt = normalized

            if (normalized.status === 'unconfirmed' || normalized.status === 'failed') {
              orca.panels.post('gba.receiptUpdated', { receipt: normalized, timedOut: false })
              return
            }

            if (normalized.replies.length > 0) {
              const sig = repliesSignature(normalized.replies)
              if (sig !== lastSig) {
                const isFirst = firstReplyAt === null
                lastSig = sig
                if (isFirst) firstReplyAt = Date.now()
                orca.panels.post('gba.receiptUpdated', { receipt: normalized, timedOut: false })
                if (isFirst && (await getNotifyEnabled())) {
                  const titleName = normalized.botName || botNameById.get(normalized.botId) || 'Grok Bot'
                  const preview = normalized.replies[0].text.replace(/\s+/g, ' ').slice(0, 90)
                  void orca.host
                    .call('notifications.show', {
                      title: `${titleName} 已回复`,
                      body: preview,
                    })
                    .catch(() => {})
                }
              }
            }
          }

          const elapsed = Date.now() - startedAt
          const sleepMs =
            firstReplyAt !== null
              ? timing.mediumPollMs
              : elapsed < 20000
              ? timing.fastPollMs
              : elapsed < 50000
              ? timing.mediumPollMs
              : timing.slowPollMs
          await delay(sleepMs)
        }

        if (firstReplyAt === null && !isShuttingDown) {
          if (!lastReceipt) {
            const finalRes = await runner(['inbox', 'get', receiptId, '--json'], 15000)
            if (finalRes.ok && finalRes.data?.result?.receipt) {
              lastReceipt = normalizeReceipt(finalRes.data.result.receipt)
            }
          }
          if (lastReceipt) {
            orca.panels.post('gba.receiptUpdated', {
              receipt: lastReceipt,
              timedOut: lastReceipt.replies.length === 0,
            })
          }
        }
      } catch (err: any) {
        orca.log(`wait failed for ${receiptId}: ${err?.message || String(err)}`)
      } finally {
        activeWaits.delete(receiptId)
      }
    })()
  }

  // Command palette / status bar / Cmd+Shift+G
  orca.commands.register('grok-bot.openPanel', async () => {
    const pluginKey = await resolveSelfPluginKey()
    await orcaCli(['plugin', 'open', pluginKey, '--panel', 'grok-bot-chat', '--json'], {
      timeoutMs: 10000,
    })
    return { opened: true }
  })

  // Keep status bar accurate when worker starts (check SDK first, then GBA)
  void (async () => {
    const sdk = await sdkManager.getClient().catch(() => null)
    if (sdk) {
      lastConnected = true
      lastEngine = 'sdk'
      void refreshStatusBar()
      return
    }
    const st = await runner(['status', '--json'], 4000).catch(() => ({ ok: false as const }))
    lastConnected = Boolean(st.ok && (st as any).data?.result?.connected)
    lastEngine = lastConnected ? 'gba' : 'none'
    void refreshStatusBar()
  })()

  orca.panels.handle('sdk.loginStart', async () => {
    return sdkManager.startBrowserLogin((ok, error) => {
      if (!isShuttingDown) {
        orca.panels.post('sdk.authChanged', { authenticated: ok, error })
      }
    })
  })

  orca.panels.handle('gba.bootstrap', async () => buildBootstrap())

  orca.panels.handle('gba.launch', async () => {
    try {
      await launcher()
    } catch (err: any) {
      orca.log(`launch GBA error: ${err?.message || String(err)}`)
    }
    for (let i = 0; i < 16; i++) {
      await delay(500)
      const state = await buildBootstrap()
      if (state.connected) return state
    }
    return buildBootstrap()
  })

  orca.panels.handle('gba.selectBot', async ({ botId }) => {
    if (typeof botId === 'string' && botId.trim()) {
      await orca.storage.set(SELECTED_BOT_KEY, botId.trim())
    }
    return { ok: true as const }
  })

  orca.panels.handle('gba.statusBar.setUnread', async ({ count }) => {
    lastUnreadCount = Math.max(0, Number(count) || 0)
    await refreshStatusBar()
    return { ok: true as const }
  })

  orca.panels.handle('gba.prefs.get', async () => {
    const stored = await orca.storage.get(PRESETS_KEY)
    const customMap: Record<string, PromptPreset[]> =
      stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as any) : {}

    const merged: Record<string, PromptPreset[]> = { ...customMap }
    for (const [id, name] of botNameById.entries()) {
      if (!merged[id] && DEFAULT_PRESETS_BY_NAME[name]) {
        merged[id] = DEFAULT_PRESETS_BY_NAME[name]
      }
    }
    // Also expose by name for cold lookups
    for (const [name, list] of Object.entries(DEFAULT_PRESETS_BY_NAME)) {
      if (!merged[`name:${name}`]) merged[`name:${name}`] = list
    }

    return {
      presetsByBot: merged,
      notifyOnReply: await getNotifyEnabled(),
    }
  })

  orca.panels.handle('gba.presets.save', async ({ botId, presets }) => {
    const stored = await orca.storage.get(PRESETS_KEY)
    const map: Record<string, PromptPreset[]> =
      stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...(stored as any) } : {}
    map[botId] = Array.isArray(presets) ? presets.slice(0, 12) : []
    await orca.storage.set(PRESETS_KEY, map)
    return { ok: true as const }
  })

  orca.panels.handle('gba.notify.set', async ({ enabled }) => {
    await orca.storage.set(NOTIFY_KEY, Boolean(enabled))
    return { ok: true as const }
  })

  const stagedUploads = new Map<string, { path: string; size: number; createdAt: number }>()

  // Compress oversized macOS Retina PNG screenshots (>500 KiB) to sharp 1920px JPEG for 5-10x faster upload & cloud OCR
  async function optimizeScreenshotIfNeeded(filePath: string, size: number): Promise<{ path: string; size: number }> {
    if (process.platform !== 'darwin' || size <= 500 * 1024 || !/\.png$/i.test(filePath)) {
      return { path: filePath, size }
    }
    const jpgPath = filePath.replace(/\.png$/i, '.jpg')
    try {
      await execFileAsync(
        'sips',
        ['-Z', '1920', '-s', 'format', 'jpeg', '-s', 'formatOptions', '85', filePath, '--out', jpgPath],
        { timeout: 6000 }
      )
      if (existsSync(jpgPath)) {
        const st = await stat(jpgPath)
        if (st.size > 0 && st.size < size * 0.85) {
          void unlink(filePath).catch(() => {})
          return { path: jpgPath, size: st.size }
        }
        void unlink(jpgPath).catch(() => {})
      }
    } catch {
      void unlink(jpgPath).catch(() => {})
    }
    return { path: filePath, size }
  }

  orca.panels.handle('gba.stageAttachment', async ({ filename, base64, uploadId, chunkIndex, totalChunks }) => {
    const cleanB64 = String(base64 || '').replace(/^data:[^;]+;base64,/, '')
    if (!cleanB64) {
      const err: any = new Error('base64 data is required')
      err.code = 'invalid_params'
      throw err
    }
    const buf = Buffer.from(cleanB64, 'base64')
    const total = Number.isInteger(totalChunks) && (totalChunks as number) > 1 ? Number(totalChunks) : 1
    const idx = Number.isInteger(chunkIndex) && (chunkIndex as number) >= 0 ? Number(chunkIndex) : 0

    // Evict stale incomplete uploads older than 10 minutes
    const now = Date.now()
    for (const [k, v] of stagedUploads.entries()) {
      if (now - v.createdAt > 10 * 60 * 1000) {
        stagedUploads.delete(k)
        void unlink(v.path).catch(() => {})
      }
    }

    // Single-chunk fast path (backward-compatible)
    if (total === 1) {
      if (buf.length > MAX_STAGE_BYTES) {
        const err: any = new Error('file exceeds 12 MiB limit')
        err.code = 'too_large'
        throw err
      }
      const safeName = basename(String(filename || 'attachment.png')).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_')
      const dir = join(tmpdir(), 'orca-grok-bot-uploads')
      await mkdir(dir, { recursive: true })
      const fullPath = join(dir, `${now}-${Math.random().toString(36).slice(2, 7)}-${safeName}`)
      await writeFile(fullPath, buf)
      return optimizeScreenshotIfNeeded(fullPath, buf.length)
    }

    // Multi-chunk streaming path (stays well under Orca's 256 KiB IPC frame limit)
    if (idx === 0) {
      if (buf.length > MAX_STAGE_BYTES) {
        const err: any = new Error('file exceeds 12 MiB limit')
        err.code = 'too_large'
        throw err
      }
      const safeName = basename(String(filename || 'attachment.png')).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_')
      const dir = join(tmpdir(), 'orca-grok-bot-uploads')
      await mkdir(dir, { recursive: true })
      const id = `up-${now}-${Math.random().toString(36).slice(2, 8)}`
      const fullPath = join(dir, `${now}-${Math.random().toString(36).slice(2, 7)}-${safeName}`)
      await writeFile(fullPath, buf)
      stagedUploads.set(id, { path: fullPath, size: buf.length, createdAt: now })
      return { path: fullPath, size: buf.length, uploadId: id }
    }

    const entry = uploadId ? stagedUploads.get(uploadId) : undefined
    if (!entry) {
      const err: any = new Error('upload session not found')
      err.code = 'invalid_params'
      throw err
    }
    if (entry.size + buf.length > MAX_STAGE_BYTES) {
      stagedUploads.delete(uploadId!)
      void unlink(entry.path).catch(() => {})
      const err: any = new Error('file exceeds 12 MiB limit')
      err.code = 'too_large'
      throw err
    }
    await appendFile(entry.path, buf)
    entry.size += buf.length
    if (idx >= total - 1) {
      stagedUploads.delete(uploadId!)
      return optimizeScreenshotIfNeeded(entry.path, entry.size)
    }
    return { path: entry.path, size: entry.size, uploadId }
  })

  // Zero-IPC native macOS clipboard image extractor (instant, immune to IPC size/rate limits)
  orca.panels.handle('gba.stageClipboardImage', async () => {
    if (process.platform !== 'darwin') return { ok: false }
    try {
      const dir = join(tmpdir(), 'orca-grok-bot-uploads')
      await mkdir(dir, { recursive: true })
      const fullPath = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-clipboard.png`)
      const jxa = [
        'ObjC.import("AppKit");',
        'ObjC.import("Foundation");',
        'function run(argv) {',
        '  const outPath = argv[0];',
        '  const pb = $.NSPasteboard.generalPasteboard;',
        '  let data = pb.dataForType("public.png");',
        '  if (!data || data.isNil()) {',
        '    const tiff = pb.dataForType("public.tiff");',
        '    if (tiff && !tiff.isNil()) {',
        '      const rep = $.NSBitmapImageRep.imageRepWithData(tiff);',
        '      if (rep && !rep.isNil()) {',
        '        data = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));',
        '      }',
        '    }',
        '  }',
        '  if (!data || data.isNil()) return "NO_IMAGE";',
        '  if (Number(data.length) > ' + String(MAX_STAGE_BYTES) + ') return "TOO_LARGE";',
        '  data.writeToFileAtomically(outPath, true);',
        '  return "SAVED:" + String(data.length);',
        '}',
      ].join('\n')
      const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', jxa, '--', fullPath], {
        timeout: 8000,
      })
      const out = String(stdout || '').trim()
      if (out.startsWith('SAVED:') && existsSync(fullPath)) {
        const rawSize = Number(out.slice(6)) || (await stat(fullPath)).size
        const opt = await optimizeScreenshotIfNeeded(fullPath, rawSize)
        return { ok: true, path: opt.path, size: opt.size }
      }
      return { ok: false }
    } catch {
      return { ok: false }
    }
  })

  orca.panels.handle('orca.openWorkbench', async (input) => {
    const dir = join(homedir(), '.config', 'orca-grok-bot-sdk')
    const filePath = join(dir, 'workbench.grokchat')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const payload = {
      type: 'grok-bot-workbench',
      version: 1,
      selectedBotId: input?.botId || null,
    }
    await writeFile(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    const pluginKey = await resolveSelfPluginKey()
    const res = await orcaCli(
      ['plugin', 'open', pluginKey, '--editor', filePath, '--json'],
      { timeoutMs: 12000 }
    )
    return { ok: res.ok }
  })

  orca.panels.handle('gba.history', async ({ accountId, botId, sessionId, limit, beforeSeq }) => {
    const maxItems = Math.min(Math.max(Number(limit) || 50, 1), 100)
    const sdkClient = await sdkManager.getClient()
    if (sdkClient && botId) {
      try {
        const sid = sessionId ?? botSessionById.get(botId) ?? ''
        const query: { botId: string; sessionId?: string; limit?: number; beforeSeq?: string } = {
          botId,
          sessionId: sid,
          limit: maxItems,
        }
        if (beforeSeq) query.beforeSeq = beforeSeq
        const [tr, statusOut] = await Promise.all([
          sdkClient.listTranscript(query),
          !beforeSeq ? sdkClient.listAgentStatuses([botId]).catch(() => null) : Promise.resolve(null),
        ])
        const botName = botNameById.get(botId) || botId
        const { receipts, lastUpdatedSeq, oldestSeq } = transcriptToReceipts(tr.entries, botId, botName)
        if (!beforeSeq) {
          if (statusOut && Array.isArray(statusOut.statuses)) {
            const st = statusOut.statuses.find((s: any) => String(s?.agentId || '') === botId)
            if (st) {
              orca.panels.post('sdk.botRunning', { botId, isRunning: Boolean(st.isRunning) })
            }
          }
          ensureSdkWatch(sdkClient, botId, sid, {
            generation: tr.generation,
            afterUpdatedSeq: lastUpdatedSeq,
          })
        }
        return {
          receipts,
          engine: 'sdk' as const,
          oldestSeq,
          hasMore: tr.entries.length >= maxItems && Boolean(oldestSeq && oldestSeq !== '1'),
        }
      } catch (err: any) {
        orca.log(`SDK history failed (${err?.code || err?.message}), falling back to GBA`)
      }
    }

    if (beforeSeq) {
      return { receipts: [], engine: 'gba' as const, oldestSeq: null, hasMore: false }
    }

    const args = ['inbox', 'list', '--limit', String(maxItems), '--json']
    if (accountId && accountId !== 'sdk') args.splice(2, 0, '--account', accountId)
    if (botId) args.splice(2, 0, '--bot', botId)

    const res = await runner(args, 20000)
    const rawList = res.ok && Array.isArray(res.data?.result?.receipts) ? res.data.result.receipts : []
    const receipts = rawList
      .map(normalizeReceipt)
      .filter((r: GrokReceipt) => !botId || r.botId === botId)
      .sort((a: GrokReceipt, b: GrokReceipt) => a.createdAt - b.createdAt)
    return { receipts, engine: 'gba' as const, oldestSeq: null, hasMore: false }
  })

  async function sendOne(
    accountId: string,
    botId: string,
    text: string,
    files: string[],
    compose: boolean,
    sessionId?: string
  ): Promise<{ receipt: GrokReceipt; engine: 'sdk' | 'gba' }> {
    const useGba = compose || files.length > 0
    const sdkClient = !useGba ? await sdkManager.getClient() : null

    if (sdkClient) {
      const sid = sessionId ?? botSessionById.get(botId) ?? ''
      try {
        // Ensure SSE stream is watching before sending so we never miss a fast reply
        let cursor: { generation: number; afterUpdatedSeq: string } | undefined
        if (!activeWatchControllers.has(`${botId}::${sid}`)) {
          const pre = await sdkClient.listTranscript({ botId, sessionId: sid, limit: 1 }).catch(() => null)
          if (pre) {
            const seq = pre.entries[0]?.updatedSeq || pre.entries[0]?.seq || '0'
            cursor = { generation: pre.generation, afterUpdatedSeq: seq }
          }
          ensureSdkWatch(sdkClient, botId, sid, cursor)
        }

        const sent = await sdkClient.sendMessage({ botId, sessionId: sid, text })
        const now = Date.now()
        const receipt: GrokReceipt = {
          id: sent.messageId || `sdk-${now}`,
          accountId: 'sdk',
          botId,
          botName: botNameById.get(botId) || botId,
          text,
          files: [],
          status: 'sent',
          phase: 'done',
          createdAt: now,
          sentAt: now,
          replies: [],
          error: null,
        }

        // Belt-and-suspenders: two gentle transcript syncs in case SSE reconnects
        for (const waitMs of [Math.min(4000, timing.waitTimeoutMs), Math.min(12000, timing.waitTimeoutMs)]) {
          const t = setTimeout(() => {
            activeTimers.delete(t)
            if (isShuttingDown) return
            void syncAndPushSdkHistory(sdkClient, botId, sid).catch(() => {})
          }, waitMs)
          t.unref?.()
          activeTimers.add(t)
        }

        return { receipt, engine: 'sdk' }
      } catch (err: any) {
        orca.log(`SDK sendMessage failed (${err?.code || err?.message}), falling back to GBA`)
      }
    }

    const args = ['send', '--bot', botId, '--text', text]
    const gbaAcct = accountId && accountId !== 'sdk' ? accountId : botAccountById.get(botId) || ''
    if (gbaAcct && gbaAcct !== 'sdk') args.push('--account', gbaAcct)
    for (const file of files) args.push('--file', file)
    if (compose) args.push('--compose')
    args.push('--json')

    let res = await runner(args, 60000)
    // Auto-launch GBA seamlessly when user sends files/screenshots/drafts while GBA is closed
    if (!res.ok && res.code === 'APP_NOT_RUNNING') {
      try {
        await launcher()
        for (let i = 0; i < 16; i++) {
          await delay(500)
          const st = await runner(['status', '--json'], 5000)
          if (st.ok && st.data?.result?.connected) {
            res = await runner(args, 60000)
            break
          }
        }
      } catch {
        // fall through to normal error handling
      }
    }
    if (!res.ok) {
      const err: any = new Error(res.code || 'SEND_FAILED')
      err.code = res.code || 'action_failed'
      throw err
    }

    const rawReceipt = res.data?.result?.receipt || res.data?.result
    const receipt = normalizeReceipt(rawReceipt)

    if (!compose && receipt.id && receipt.status !== 'unconfirmed') {
      if (receipt.replies.length === 0) {
        startBackgroundWait(receipt.id)
      }
      // Also keep SDK SSE live push active after GBA attachment sends so delayed cloud image-reading replies push instantly
      const liveSdk = await sdkManager.getClient().catch(() => null)
      if (liveSdk) {
        const sid = sessionId ?? botSessionById.get(botId) ?? ''
        ensureSdkWatch(liveSdk, botId, sid)
        for (const waitMs of [Math.min(10000, timing.waitTimeoutMs), Math.min(25000, timing.waitTimeoutMs)]) {
          const t = setTimeout(() => {
            activeTimers.delete(t)
            if (isShuttingDown) return
            void syncAndPushSdkHistory(liveSdk, botId, sid).catch(() => {})
          }, waitMs)
          t.unref?.()
          activeTimers.add(t)
        }
      }
    }
    return { receipt, engine: 'gba' }
  }

  orca.panels.handle('gba.send', async ({ accountId, botId, sessionId, text, files, compose }) => {
    const trimmed = String(text || '')
    const attachFiles = Array.isArray(files) ? files.map((f) => String(f).trim()).filter(Boolean) : []
    if (!botId || (!trimmed && attachFiles.length === 0)) {
      const err: any = new Error('botId and text or files are required')
      err.code = 'invalid_params'
      throw err
    }
    return sendOne(accountId, botId, trimmed, attachFiles, Boolean(compose), sessionId)
  })

  orca.panels.handle('gba.sendMulti', async ({ targets, text, files, compose }) => {
    const trimmed = String(text || '')
    const attachFiles = Array.isArray(files) ? files.map((f) => String(f).trim()).filter(Boolean) : []
    const list = Array.isArray(targets) ? targets.slice(0, 6) : []
    if (list.length === 0 || (!trimmed && attachFiles.length === 0)) {
      const err: any = new Error('targets and text or files are required')
      err.code = 'invalid_params'
      throw err
    }

    const items: MultiSendItem[] = await Promise.all(
      list.map(async (t) => {
        try {
          const { receipt } = await sendOne(t.accountId, t.botId, trimmed, attachFiles, Boolean(compose))
          return { botId: t.botId, botName: t.botName || receipt.botName || t.botId, receipt }
        } catch (err: any) {
          return {
            botId: t.botId,
            botName: t.botName || t.botId,
            receipt: null,
            error: err?.code || err?.message || 'SEND_FAILED',
          }
        }
      })
    )
    return { items }
  })

  orca.panels.handle('gba.pollReceipt', async ({ receiptId }) => {
    if (!receiptId) return { receipt: null }
    const res = await runner(['inbox', 'get', receiptId, '--json'], 15000)
    if (!res.ok || !res.data?.result?.receipt) return { receipt: null }
    return { receipt: normalizeReceipt(res.data.result.receipt) }
  })

  orca.panels.handle('gba.openApp', async () => {
    const res = await runner(['app', 'show', '--json'], 10000)
    return { ok: res.ok }
  })

  orca.panels.handle('orca.contextSnapshot', async (): Promise<ContextSnapshotResult> => {
    const [focused, wsRes] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => null),
    ])
    if (!focused?.workspaceId) {
      return { ok: false, markdown: '' }
    }
    const ws = (wsRes?.workspaces || []).find((w: any) => w.id === focused.workspaceId)
    const wsPath = ws?.path || ''
    const wsName = focused.displayName || ws?.name || '当前工作区'
    const branch = focused.branch || ws?.branch || ''

    const parts: string[] = [
      `[Orca 当前工作区上下文]`,
      `- 工作区：${wsName}${branch ? ` (branch: ${branch})` : ''}`,
    ]
    if (wsPath) parts.push(`- 路径：${wsPath}`)

    if (wsPath && existsSync(join(wsPath, '.git'))) {
      try {
        const [{ stdout: statusOut }, { stdout: diffStat }] = await Promise.all([
          execFileAsync('git', ['-C', wsPath, 'status', '--short'], { timeout: 4000 }).catch(() => ({ stdout: '' })),
          execFileAsync('git', ['-C', wsPath, 'diff', '--stat'], { timeout: 4000 }).catch(() => ({ stdout: '' })),
        ])
        if (statusOut.trim()) {
          parts.push(`- Git 变更文件：\n\`\`\`\n${statusOut.trim().slice(0, 1200)}\n\`\`\``)
        }
        if (diffStat.trim()) {
          parts.push(`- Diff 摘要：\n\`\`\`\n${diffStat.trim().slice(0, 1200)}\n\`\`\``)
        }
      } catch {
        // ignore git errors
      }
    }

    return {
      ok: true,
      workspaceName: wsName,
      branch,
      markdown: parts.join('\n'),
    }
  })

  orca.panels.handle('orca.contextPicker', async (): Promise<ContextPickerResult> => {
    const [focused, wsRes, wtPsRes, botsRes] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => null),
      orcaCli(['worktree', 'ps', '--since', '7d', '--json'], { timeoutMs: 10000 }).catch(() => ({ ok: false as const })),
      orcaCli(['bot', 'list', '--json'], { timeoutMs: 10000 }).catch(() => ({ ok: false as const })),
    ])

    const proxyNames = new Set<string>()
    const rawBots = botsRes.ok && Array.isArray((botsRes as any).data?.result?.bots)
      ? (botsRes as any).data.result.bots
      : []
    for (const b of rawBots) {
      if (isProxyShellBot(b) && b?.name) proxyNames.add(String(b.name))
    }

    const rawPs = wtPsRes.ok && Array.isArray((wtPsRes as any).data?.result?.worktrees)
      ? (wtPsRes as any).data.result.worktrees
      : []

    const recentBots: RecentBotContextItem[] = []
    for (const row of rawPs) {
      if (!row?.botHome || !row?.bot) continue
      const name = String(row.bot)
      if (proxyNames.has(name) || name === 'Grok bot') continue
      const sessions = Array.isArray(row.sessions) ? row.sessions : []
      const latest = sessions[0] || row
      const lastAsked = String(latest?.lastAsked || row?.lastAsked || '').trim()
      const lastSaid = String(latest?.lastSaid || row?.lastSaid || '').trim()
      if (!lastSaid || lastAsked === 'Getting set up') continue
      recentBots.push({
        name,
        lastAsked: lastAsked.slice(0, 300),
        lastSaid: lastSaid.slice(0, 2400),
        preview: lastSaid.replace(/\s+/g, ' ').slice(0, 56),
      })
    }

    let focusedProject: FocusedProjectContextItem | null = null
    let recentFiles: ProjectFileContextItem[] = []
    if (focused?.workspaceId) {
      const ws = (wsRes?.workspaces || []).find((w: any) => w.id === focused.workspaceId)
      const wsPath = ws?.path || ''
      const wsName = focused.displayName || ws?.name || '当前项目'
      const branch = focused.branch || ws?.branch || ''
      let changedFileCount = 0
      if (wsPath && existsSync(join(wsPath, '.git'))) {
        const { stdout } = await execFileAsync('git', ['-C', wsPath, 'status', '--short'], { timeout: 3000 }).catch(
          () => ({ stdout: '' })
        )
        changedFileCount = stdout
          .trim()
          .split('\n')
          .filter((l) => l.trim().length > 0).length
      }
      focusedProject = {
        workspaceId: focused.workspaceId,
        name: wsName,
        branch,
        path: wsPath,
        changedFileCount,
      }
      if (wsPath) {
        recentFiles = await collectRecentFiles(wsPath, 24)
      }
    }

    return {
      recentBots: recentBots.slice(0, 10),
      focusedProject,
      recentFiles,
    }
  })

  orca.panels.handle('orca.resolveContext', async (input): Promise<ResolvedContextResult> => {
    if (input.kind === 'file') {
      return {
        ok: true,
        label: `📄 ${input.name}`,
        inlineText: '',
        attachmentPath: input.fullPath,
      }
    }

    if (input.kind === 'bot') {
      const fullText = [
        `【来自 Orca「${input.name}」刚才的对话】`,
        input.lastAsked ? `我的问题：${input.lastAsked}` : '',
        `它的回复：\n${input.lastSaid}`,
      ]
        .filter(Boolean)
        .join('\n\n')

      if (fullText.length > 1400) {
        const attachmentPath = await stageTextAsMarkdown(`${input.name}-最近回复`, fullText)
        return {
          ok: true,
          label: `💬 ${input.name} 刚才的回复`,
          inlineText: `（已附上 Orca「${input.name}」刚才的完整回复文档）`,
          attachmentPath,
        }
      }
      return {
        ok: true,
        label: `💬 ${input.name} 刚才的回复`,
        inlineText: fullText,
      }
    }

    // kind === 'project'
    const parts: string[] = [`【当前项目：${input.name}${input.branch ? `（分支 ${input.branch}）` : ''}】`]
    let fullDiff = ''
    if (input.path && existsSync(join(input.path, '.git'))) {
      const [{ stdout: statusOut }, { stdout: diffOut }] = await Promise.all([
        execFileAsync('git', ['-C', input.path, 'status', '--short'], { timeout: 4000 }).catch(() => ({ stdout: '' })),
        execFileAsync('git', ['-C', input.path, 'diff'], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }).catch(
          () => ({ stdout: '' })
        ),
      ])
      if (statusOut.trim()) parts.push(`改动文件：\n\`\`\`\n${statusOut.trim().slice(0, 1500)}\n\`\`\``)
      fullDiff = diffOut.trim()
    }

    const combined = fullDiff ? `${parts.join('\n\n')}\n\n具体改动：\n\`\`\`diff\n${fullDiff.slice(0, 24000)}\n\`\`\`` : parts.join('\n\n')
    if (combined.length > 1400) {
      const attachmentPath = await stageTextAsMarkdown(`${input.name}-项目改动`, combined)
      return {
        ok: true,
        label: `📁 ${input.name}`,
        inlineText: `（已附上当前项目「${input.name}」的改动详情文档）`,
        attachmentPath,
      }
    }
    return {
      ok: true,
      label: `📁 ${input.name}`,
      inlineText: combined,
    }
  })

  orca.panels.handle('orca.targets', async (): Promise<OrcaTargetsResult> => {
    const [focused, wsRes, botsRes, wtPsRes, focusedAgentsRes] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list', { includeStatus: true }).catch(() => null),
      orcaCli(['bot', 'list', '--json'], { timeoutMs: 10000 }).catch(() => ({ ok: false as const })),
      orcaCli(['worktree', 'ps', '--json'], { timeoutMs: 10000 }).catch(() => ({ ok: false as const })),
      orca.host.call('agents.list').catch(() => null),
    ])

    const focusedId = focused?.workspaceId || null
    const focusedName = focused?.displayName || null

    const botHomeMap = new Map<string, { worktreeId: string; path: string }>()
    const rawPs = wtPsRes.ok && Array.isArray((wtPsRes as any).data?.result?.worktrees)
      ? (wtPsRes as any).data.result.worktrees
      : []
    for (const row of rawPs) {
      if (row?.botHome && row?.bot && row?.worktreeId) {
        botHomeMap.set(String(row.bot), {
          worktreeId: String(row.worktreeId),
          path: String(row.path || ''),
        })
      }
    }

    const rawOrcaBots = botsRes.ok && Array.isArray((botsRes as any).data?.result?.bots)
      ? (botsRes as any).data.result.bots
      : []
    const orcaBots: OrcaBotTarget[] = rawOrcaBots
      .filter((b: any) => b && !b.paused && !isProxyShellBot(b))
      .map((b: any) => {
        const name = String(b.name || '')
        const home = botHomeMap.get(name)
        return {
          id: String(b.id || ''),
          name,
          agent: String(b.agent || 'antigravity'),
          specialty: String(b.specialty || '').trim(),
          worktreeId: home?.worktreeId || '',
          path: home?.path || '',
        }
      })
      .filter((b: OrcaBotTarget) => b.id && b.name && (b.worktreeId || b.path))

    const rawWorkspaces = Array.isArray(wsRes?.workspaces) ? wsRes.workspaces : []
    const workspaces: OrcaWorkspaceTarget[] = rawWorkspaces.map((w: any) => ({
      id: String(w.id),
      name: String(w.name || w.id),
      project: String(w.project || ''),
      branch: String(w.branch || ''),
      path: String(w.path || ''),
      kind: w.kind === 'worktree' ? 'worktree' : 'folder',
      isFocused: Boolean(focusedId && w.id === focusedId),
    }))
    workspaces.sort((a, b) => {
      if (a.isFocused !== b.isFocused) return a.isFocused ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })

    const liveAgents: OrcaLiveAgentTarget[] = []
    const seenTerm = new Set<string>()

    if (Array.isArray(focusedAgentsRes?.agents)) {
      for (const a of focusedAgentsRes.agents) {
        if (!a?.terminalId || seenTerm.has(a.terminalId)) continue
        seenTerm.add(a.terminalId)
        liveAgents.push({
          terminalId: a.terminalId,
          title: String(a.title || a.agent || 'Agent'),
          agent: String(a.agent || 'agent'),
          state: String(a.state || 'done'),
          workspaceId: focusedId || '',
          workspaceName: focusedName || '当前工作区',
        })
      }
    }

    if (Array.isArray(focused?.terminals)) {
      for (const t of focused.terminals) {
        if (!t?.id || seenTerm.has(t.id)) continue
        seenTerm.add(t.id)
        liveAgents.push({
          terminalId: t.id,
          title: String(t.title || 'Terminal'),
          agent: 'terminal',
          state: 'active',
          workspaceId: focusedId || '',
          workspaceName: focusedName || '当前工作区',
        })
      }
    }

    return {
      focusedWorkspaceId: focusedId,
      focusedWorkspaceName: focusedName,
      orcaBots,
      liveAgents,
      workspaces,
    }
  })

  orca.panels.handle('orca.sendToBot', async ({ botId, worktreeId, path, agent, text }) => {
    const prompt = String(text || '').trim()
    if (!botId || !prompt) {
      const err: any = new Error('botId and text are required')
      err.code = 'invalid_params'
      throw err
    }
    const selector = worktreeId ? worktreeId : path ? `path:${path}` : ''
    if (!selector) {
      const err: any = new Error('worktreeId or path is required to open bot chat')
      err.code = 'invalid_params'
      throw err
    }
    const res = await orcaCli(
      [
        'agent',
        'launch',
        '--agent',
        String(agent || 'antigravity'),
        '--worktree',
        selector,
        '--surface',
        'chat',
        '--prompt',
        prompt,
        '--focus',
        '--json',
      ],
      { timeoutMs: 25000 }
    )
    if (!res.ok) {
      const err: any = new Error(res.code || 'SEND_TO_BOT_FAILED')
      err.code = res.code || 'action_failed'
      throw err
    }
    const tid = String(res.data?.result?.terminalId || res.data?.result?.handle || 'chat')
    return { ok: true, terminalId: tid }
  })

  orca.panels.handle('orca.sendToTerminal', async ({ terminalId, text }) => {
    if (!terminalId || !String(text || '').trim()) {
      const err: any = new Error('terminalId and text are required')
      err.code = 'invalid_params'
      throw err
    }
    return orca.host.call('terminal.sendText', {
      terminalId,
      text: String(text),
      enter: true,
    })
  })

  orca.panels.handle('orca.launchAgent', async ({ workspaceId, workspacePath, agent, prompt, surface }) => {
    if (!workspaceId || !agent) {
      const err: any = new Error('workspaceId and agent are required')
      err.code = 'invalid_params'
      throw err
    }
    const targetSurface = surface || 'chat'
    if (targetSurface === 'chat') {
      const selector = workspacePath ? `path:${workspacePath}` : workspaceId
      const cliArgs = [
        'agent',
        'launch',
        '--agent',
        agent,
        '--worktree',
        selector,
        '--surface',
        'chat',
        '--focus',
        '--json',
      ]
      if (prompt) cliArgs.push('--prompt', String(prompt))
      const cliRes = await orcaCli(cliArgs, { timeoutMs: 25000 })
      if (cliRes.ok) {
        const tid = String(cliRes.data?.result?.terminalId || cliRes.data?.result?.handle || 'chat')
        return { terminalId: tid, surface: 'chat' }
      }
      orca.log(`chat launch failed (${cliRes.code}), falling back to host agent.launch`)
    }
    const res = await orca.host.call('agent.launch', {
      workspaceId,
      agent,
      prompt: String(prompt || ''),
    })
    return { terminalId: res.terminalId, surface: 'terminal' }
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  registerWorkerHandlers(orca)
}

export function deactivate(): void {
  isShuttingDown = true
  activeWaits.clear()
  for (const ctrl of activeWatchControllers.values()) ctrl.abort()
  activeWatchControllers.clear()
  for (const t of activeTimers) clearTimeout(t)
  activeTimers.clear()
  if (brokerServer) {
    try {
      brokerServer.close()
    } catch {
      // ignore
    }
    brokerServer = null
  }
}
