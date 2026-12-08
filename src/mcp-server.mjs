#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { GrokBotClient } from './vendor/grok-bot-sdk/sdk.mjs'

const execFileAsync = promisify(execFile)

const SERVER_INFO = {
  name: 'grok-bot',
  version: '0.5.4',
}

// The worker publishes the token broker endpoint (loopback-only, random bearer)
// in mcp-entry.json. The MCP server has no Orca host API, so it fetches the
// access token from the broker instead of reading any plaintext file.
// The refresh token never leaves the worker's OS-keyring secrets.
const BROKER_ENTRY_PATH = join(homedir(), '.config', 'orca-grok-bot-sdk', 'mcp-entry.json')

function resolveGrokBotCommand() {
  const localBin = join(homedir(), '.local', 'bin', 'grok-bot')
  if (existsSync(localBin)) return { bin: localBin, prefixArgs: [] }
  const bundledScript =
    '/Applications/Grok Bot Anywhere.app/Contents/Resources/grok-bot-skill/grok-bot/bin/gba.mjs'
  if (existsSync(bundledScript)) return { bin: process.execPath, prefixArgs: [bundledScript] }
  return { bin: 'grok-bot', prefixArgs: [] }
}

export async function defaultCliRunner(args, timeoutMs = 60000) {
  const { bin, prefixArgs } = resolveGrokBotCommand()
  try {
    const { stdout } = await execFileAsync(bin, [...prefixArgs, ...args], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    })
    const parsed = JSON.parse(stdout.trim())
    if (parsed && parsed.ok) return { ok: true, data: parsed }
    return { ok: false, data: parsed, code: parsed?.error?.code || 'LOCAL_API_FAILED' }
  } catch (err) {
    const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : ''
    if (stdout) {
      try {
        const parsed = JSON.parse(stdout)
        return {
          ok: false,
          data: parsed,
          code: parsed?.error?.code || (err?.code === 4 ? 'APP_NOT_RUNNING' : 'LOCAL_API_FAILED'),
        }
      } catch {}
    }
    const code = err?.code === 4 || err?.status === 4 ? 'APP_NOT_RUNNING' : 'LOCAL_API_FAILED'
    return { ok: false, code }
  }
}

let cachedBrokerToken = ''
let cachedSdkClient = null

async function readBrokerEntry() {
  try {
    const raw = JSON.parse(await readFile(BROKER_ENTRY_PATH, 'utf8'))
    if (raw && typeof raw.brokerUrl === 'string' && typeof raw.brokerToken === 'string') {
      return { brokerUrl: raw.brokerUrl, brokerToken: raw.brokerToken }
    }
  } catch {
    // no entry yet (worker hasn't started) — fall through to null
  }
  return null
}

async function fetchBrokerToken(entry) {
  const res = await fetch(`${entry.brokerUrl}/token`, {
    headers: { Authorization: `Bearer ${entry.brokerToken}` },
    signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) return null
  const data = await res.json()
  if (!data || typeof data.accessToken !== 'string' || !data.accessToken.trim()) return null
  return {
    accessToken: data.accessToken.trim(),
    selectedTeamId: typeof data.selectedTeamId === 'number' ? data.selectedTeamId : undefined,
  }
}

export async function defaultSdkLoader() {
  const entry = await readBrokerEntry()
  if (!entry) return null
  try {
    const creds = await fetchBrokerToken(entry)
    if (!creds) return null
    if (cachedSdkClient && creds.accessToken === cachedBrokerToken) return cachedSdkClient
    const opts = { accessToken: creds.accessToken }
    if (typeof creds.selectedTeamId === 'number') opts.teamId = creds.selectedTeamId
    cachedSdkClient = new GrokBotClient(opts)
    cachedBrokerToken = creds.accessToken
    return cachedSdkClient
  } catch {
    return null
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function ensureAppRunning(runner) {
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('open', ['-g', '-a', 'Grok Bot Anywhere'], { timeout: 10000 })
    } catch {}
  }
  for (let i = 0; i < 16; i++) {
    await delay(500)
    const st = await runner(['status', '--json'], 10000)
    if (st.ok && st.data?.result?.connected) return true
  }
  return false
}

function normalizeReplies(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item, idx) => {
      if (typeof item === 'string') return { id: `r-${idx}`, text: item }
      if (item && typeof item === 'object') {
        return {
          id: typeof item.id === 'string' ? item.id : `r-${idx}`,
          text: typeof item.text === 'string' ? item.text : '',
        }
      }
      return { id: `r-${idx}`, text: '' }
    })
    .filter((r) => r.text.trim().length > 0)
}

function extractBodyText(body) {
  if (!body || typeof body !== 'object') return ''
  if (body.kind === 'send-message') return String(body.message?.content || body.message?.text || '')
  return String(body.content || body.text || body.message?.content || '')
}

export const TOOLS = [
  {
    name: 'list_grok_bots',
    description:
      'List all cloud Grok Bots available (via direct grok-bot-sdk with GBA fallback). Use this to find a bot name or ID before asking it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword filter matching bot name or description.' },
        pinnedOnly: { type: 'boolean', description: 'If true, return only pinned/main bots.' },
      },
    },
  },
  {
    name: 'ask_grok_bot',
    description:
      'Send a message (and optional local file attachments) to a cloud Grok Bot and wait for its reply. Uses direct grok-bot-sdk for text and GBA for local files.',
    inputSchema: {
      type: 'object',
      required: ['bot', 'message'],
      properties: {
        bot: { type: 'string', description: 'Exact cloud Grok Bot ID or bot name (e.g. "Design Assistant", "Research Bot").' },
        message: { type: 'string', description: 'Message text to send to the cloud Grok Bot.' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional absolute file paths on this machine to attach.',
        },
        accountId: { type: 'string', description: 'Optional account ID when multiple accounts exist.' },
        timeoutSec: {
          type: 'number',
          description: 'Max seconds to wait for reply (default 90, max 180).',
        },
      },
    },
  },
  {
    name: 'draft_grok_bot',
    description: 'Create a draft in Grok Bot Anywhere without sending it immediately.',
    inputSchema: {
      type: 'object',
      required: ['bot', 'message'],
      properties: {
        bot: { type: 'string', description: 'Exact cloud Grok Bot ID or bot name.' },
        message: { type: 'string', description: 'Draft text.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Optional absolute file paths.' },
        accountId: { type: 'string', description: 'Optional account ID.' },
      },
    },
  },
  {
    name: 'get_grok_bot_history',
    description: 'Read full cloud chat history (across mobile, desktop app, and Orca) for a Grok Bot.',
    inputSchema: {
      type: 'object',
      properties: {
        bot: { type: 'string', description: 'Bot ID or name (recommended for full cloud transcript).' },
        limit: { type: 'number', description: 'Number of recent entries to return (default 20, max 50).' },
        accountId: { type: 'string', description: 'Optional account ID.' },
      },
    },
  },
  {
    name: 'list_grok_bot_files',
    description: 'List cloud sandbox files stored inside a Grok Bot (requires SDK login).',
    inputSchema: {
      type: 'object',
      required: ['bot'],
      properties: {
        bot: { type: 'string', description: 'Exact cloud Grok Bot ID or bot name (e.g. "Design Assistant").' },
        pageToken: { type: 'string', description: 'Optional pagination token.' },
      },
    },
  },
  {
    name: 'list_grok_bot_skills',
    description: 'List skills configured on a cloud Grok Bot (requires SDK login).',
    inputSchema: {
      type: 'object',
      required: ['bot'],
      properties: {
        bot: { type: 'string', description: 'Exact cloud Grok Bot ID or bot name.' },
      },
    },
  },
]

export function createMcpHandler(
  runner = defaultCliRunner,
  timing = { pollMs: 800 },
  sdkLoader = defaultSdkLoader
) {
  async function fetchBots(allowLaunch = true) {
    const [sdk, gbaSt] = await Promise.all([
      sdkLoader().catch(() => null),
      runner(['status', '--json'], 2500).catch(() => ({ ok: false })),
    ])

    const pinnedSet = new Set()
    let mainId = ''
    let defaultAccountId = ''
    if (gbaSt.ok && gbaSt.data?.result?.accounts) {
      for (const row of gbaSt.data.result.accounts) {
        if (!defaultAccountId && row?.account?.id) defaultAccountId = String(row.account.id)
        if (row?.runtime?.mainAgentId && !mainId) mainId = String(row.runtime.mainAgentId)
        if (Array.isArray(row?.runtime?.pinnedAgentIds)) {
          for (const pid of row.runtime.pinnedAgentIds) pinnedSet.add(String(pid))
        }
      }
    }

    if (sdk) {
      try {
        const { bots: rawSdkBots } = await sdk.listBots()
        const bots = rawSdkBots.map((b) => ({
          id: b.id,
          name: b.name || b.id,
          description: (b.description || '').trim(),
          accountId: defaultAccountId || 'sdk',
          sessionId: b.sessionId || '',
          pinned: pinnedSet.has(b.id),
          isMain: b.id === mainId,
        }))
        bots.sort((a, b) => {
          if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
          return a.name.localeCompare(b.name, 'zh-CN')
        })
        return { bots, defaultAccountId: defaultAccountId || 'sdk', sdk }
      } catch {}
    }

    let stRes = gbaSt
    if (!stRes.ok && stRes.code === 'APP_NOT_RUNNING' && allowLaunch) {
      if (await ensureAppRunning(runner)) {
        stRes = await runner(['status', '--json'], 15000)
      }
    }
    if (!stRes.ok || !stRes.data?.result) {
      throw new Error(`Grok Bot SDK not logged in and GBA unavailable (${stRes.code || 'APP_NOT_RUNNING'}).`)
    }
    const accounts = Array.isArray(stRes.data.result.accounts) ? stRes.data.result.accounts : []
    for (const row of accounts) {
      if (!defaultAccountId && row?.account?.id) defaultAccountId = String(row.account.id)
      if (row?.runtime?.mainAgentId && !mainId) mainId = String(row.runtime.mainAgentId)
      if (Array.isArray(row?.runtime?.pinnedAgentIds)) {
        for (const pid of row.runtime.pinnedAgentIds) pinnedSet.add(String(pid))
      }
    }

    const botsRes = await runner(['bots', 'list', '--json'], 20000)
    const rawBots = botsRes.ok && Array.isArray(botsRes.data?.result?.bots) ? botsRes.data.result.bots : []
    const bots = rawBots.map((b) => {
      const id = String(b?.id || '')
      return {
        id,
        name: String(b?.name || id),
        description: String(b?.description || '').trim(),
        accountId: String(b?.accountId || defaultAccountId),
        sessionId: String(b?.sessionId || ''),
        pinned: pinnedSet.has(id),
        isMain: id === mainId,
      }
    })
    bots.sort((a, b) => {
      if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    return { bots, defaultAccountId, sdk: null }
  }

  async function resolveBot(botQuery, explicitAccountId) {
    const { bots, defaultAccountId, sdk } = await fetchBots(true)
    const q = String(botQuery || '').trim()
    if (!q) throw new Error('bot is required')
    const byId = bots.find((b) => b.id === q && (!explicitAccountId || b.accountId === explicitAccountId))
    if (byId) return { target: byId, sdk }
    const exactName = bots.filter(
      (b) => b.name.toLowerCase() === q.toLowerCase() && (!explicitAccountId || b.accountId === explicitAccountId)
    )
    if (exactName.length === 1) return { target: exactName[0], sdk }
    if (exactName.length > 1) {
      const choices = exactName
        .map((b) => `- ${b.name} (id: ${b.id}): ${b.description.slice(0, 60)}`)
        .join('\n')
      throw new Error(`Ambiguous bot name "${q}". Please pass the exact bot id:\n${choices}`)
    }
    const partial = bots.filter((b) => b.name.toLowerCase().includes(q.toLowerCase()))
    if (partial.length === 1) return { target: partial[0], sdk }
    if (partial.length > 1) {
      const choices = partial.slice(0, 8).map((b) => `- ${b.name} (id: ${b.id})`).join('\n')
      throw new Error(`Multiple bots matched "${q}". Please specify one:\n${choices}`)
    }
    throw new Error(`Bot "${q}" not found (account: ${explicitAccountId || defaultAccountId}). Call list_grok_bots first.`)
  }

  async function callTool(name, args = {}) {
    if (name === 'list_grok_bots') {
      const { bots, sdk } = await fetchBots(true)
      const q = String(args.query || '').trim().toLowerCase()
      const filtered = bots.filter((b) => {
        if (args.pinnedOnly && !b.pinned && !b.isMain) return false
        if (!q) return true
        return b.name.toLowerCase().includes(q) || b.description.toLowerCase().includes(q)
      })
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ engine: sdk ? 'sdk' : 'gba', total: filtered.length, bots: filtered }, null, 2),
          },
        ],
      }
    }

    if (name === 'draft_grok_bot') {
      const { target } = await resolveBot(args.bot, args.accountId)
      const cliArgs = ['send', '--bot', target.id, '--text', String(args.message || ''), '--compose']
      if (target.accountId && target.accountId !== 'sdk') cliArgs.push('--account', target.accountId)
      if (Array.isArray(args.files)) {
        for (const f of args.files) if (f) cliArgs.push('--file', String(f))
      }
      cliArgs.push('--json')
      const res = await runner(cliArgs, 60000)
      if (!res.ok) throw new Error(`Draft failed: ${res.code || 'LOCAL_API_FAILED'}`)
      const receipt = res.data?.result?.receipt || res.data?.result
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, bot: target.name, receiptId: receipt?.id, status: receipt?.status }, null, 2),
          },
        ],
      }
    }

    if (name === 'ask_grok_bot') {
      const { target, sdk } = await resolveBot(args.bot, args.accountId)
      const attachFiles = Array.isArray(args.files) ? args.files.filter(Boolean).map(String) : []
      const timeoutSec = Math.min(Math.max(Number(args.timeoutSec) || 90, 5), 180)

      // Use direct SDK for pure text messages (works without GBA running!)
      if (sdk && attachFiles.length === 0) {
        const sid = target.sessionId || ''
        const pre = await sdk.listTranscript({ botId: target.id, sessionId: sid, limit: 1 }).catch(() => null)
        const baseSeq = BigInt(pre?.entries?.[0]?.seq || '0')
        const sent = await sdk.sendMessage({ botId: target.id, sessionId: sid, text: String(args.message || '') })

        const deadline = Date.now() + timeoutSec * 1000
        const collected = []

        // Watch SSE stream with timeout
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(), timeoutSec * 1000)
        try {
          for await (const ev of sdk.watchBot({
            botId: target.id,
            sessionId: sid,
            cursor: pre ? { generation: pre.generation, afterUpdatedSeq: baseSeq.toString() } : undefined,
            signal: ac.signal,
          })) {
            if (ev.type === 'message' && !ev.data.replay && ev.data.text) {
              collected.push({ id: ev.data.entryId || ev.id, text: ev.data.text })
              break
            }
          }
        } catch {
          // Fall back to one transcript read if SSE closed/timed out
        } finally {
          clearTimeout(timer)
        }

        if (collected.length === 0 && Date.now() < deadline) {
          const tr = await sdk.listTranscript({ botId: target.id, sessionId: sid, limit: 10 }).catch(() => null)
          for (const e of (tr?.entries || []).reverse()) {
            if (BigInt(e.seq || '0') > baseSeq && e.body?.kind === 'send-message') {
              const t = extractBodyText(e.body).trim()
              if (t) collected.push({ id: e.entryId || e.seq, text: t })
            }
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: collected.length > 0,
                  engine: 'sdk',
                  bot: target.name,
                  botId: target.id,
                  messageId: sent.messageId,
                  delivery: sent.delivery,
                  replyText: collected.map((r) => r.text).join('\n\n'),
                  replies: collected,
                },
                null,
                2
              ),
            },
          ],
        }
      }

      // GBA path (for local files or when SDK isn't logged in)
      const cliArgs = ['send', '--bot', target.id, '--text', String(args.message || '')]
      if (target.accountId && target.accountId !== 'sdk') cliArgs.push('--account', target.accountId)
      for (const f of attachFiles) cliArgs.push('--file', f)
      cliArgs.push('--json')
      const sendRes = await runner(cliArgs, 60000)
      if (!sendRes.ok) throw new Error(`Send failed: ${sendRes.code || 'LOCAL_API_FAILED'}`)
      const sent = sendRes.data?.result?.receipt || sendRes.data?.result
      const receiptId = sent?.id
      if (!receiptId) throw new Error('Send returned no receipt id')
      if (sent?.status === 'unconfirmed') {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: false,
                  status: 'unconfirmed',
                  receiptId,
                  note: 'Delivery unconfirmed; do not auto-retry. Ask the user to verify in Grok Bot Anywhere history.',
                },
                null,
                2
              ),
            },
          ],
        }
      }

      const deadline = Date.now() + timeoutSec * 1000
      let finalReceipt = sent
      let replies = normalizeReplies(sent?.replies)

      while (replies.length === 0 && Date.now() < deadline) {
        await delay(timing.pollMs)
        const getRes = await runner(['inbox', 'get', receiptId, '--json'], 15000)
        if (getRes.ok && getRes.data?.result?.receipt) {
          finalReceipt = getRes.data.result.receipt
          replies = normalizeReplies(finalReceipt.replies)
          if (finalReceipt.status === 'unconfirmed' || finalReceipt.status === 'failed') break
        }
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: replies.length > 0,
                engine: 'gba',
                bot: target.name,
                botId: target.id,
                receiptId,
                status: finalReceipt?.status || 'sent',
                timedOut: replies.length === 0 && Date.now() >= deadline,
                replyText: replies.map((r) => r.text).join('\n\n'),
                replies,
              },
              null,
              2
            ),
          },
        ],
      }
    }

    if (name === 'get_grok_bot_history') {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50)
      if (args.bot) {
        const { target, sdk } = await resolveBot(args.bot, args.accountId)
        if (sdk) {
          const tr = await sdk.listTranscript({ botId: target.id, sessionId: target.sessionId || '', limit })
          const messages = [...tr.entries]
            .reverse()
            .map((e) => {
              const b = e.body || {}
              const role = b.kind === 'message' && b.role === 'user' ? 'user' : b.kind === 'send-message' ? 'assistant' : null
              const text = extractBodyText(b).trim()
              if (!role || !text) return null
              return { seq: e.seq, entryId: e.entryId, role, text, timestampMs: b.timestampMs ?? null }
            })
            .filter(Boolean)
          return {
            content: [{ type: 'text', text: JSON.stringify({ engine: 'sdk', bot: target.name, messages }, null, 2) }],
          }
        }
      }

      let botId = ''
      let accountId = args.accountId || ''
      if (args.bot) {
        const { target } = await resolveBot(args.bot, args.accountId)
        botId = target.id
        accountId = target.accountId
      }
      const cliArgs = ['inbox', 'list', '--limit', String(limit)]
      if (accountId && accountId !== 'sdk') cliArgs.push('--account', accountId)
      if (botId) cliArgs.push('--bot', botId)
      cliArgs.push('--json')
      const res = await runner(cliArgs, 20000)
      if (!res.ok) throw new Error(`History failed: ${res.code || 'LOCAL_API_FAILED'}`)
      const receipts = (res.data?.result?.receipts || []).map((r) => ({
        id: r.id,
        botId: r.botId,
        botName: r.botName,
        text: r.text,
        status: r.status,
        createdAt: r.createdAt,
        replies: normalizeReplies(r.replies),
      }))
      return {
        content: [{ type: 'text', text: JSON.stringify({ engine: 'gba', receipts }, null, 2) }],
      }
    }

    if (name === 'list_grok_bot_files') {
      const { target, sdk } = await resolveBot(args.bot, args.accountId)
      if (!sdk) throw new Error('list_grok_bot_files requires grok-bot-sdk login.')
      const res = await sdk.listAgentFiles({
        botId: target.id,
        ...(args.pageToken ? { pageToken: String(args.pageToken) } : {}),
      })
      return {
        content: [{ type: 'text', text: JSON.stringify({ bot: target.name, botId: target.id, ...res }, null, 2) }],
      }
    }

    if (name === 'list_grok_bot_skills') {
      const { target, sdk } = await resolveBot(args.bot, args.accountId)
      if (!sdk) throw new Error('list_grok_bot_skills requires grok-bot-sdk login.')
      const res = await sdk.listAgentSkills(target.id)
      return {
        content: [{ type: 'text', text: JSON.stringify({ bot: target.name, botId: target.id, skills: res.skills || [] }, null, 2) }],
      }
    }

    throw new Error(`Unknown tool: ${name}`)
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null
    const { id, method, params } = msg
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        }
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      if (method === 'tools/call') {
        const result = await callTool(params?.name, params?.arguments || {})
        return { jsonrpc: '2.0', id, result }
      }
      if (id === undefined) return null
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    } catch (err) {
      if (id === undefined) return null
      if (method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] },
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32000, message: String(err?.message || err) } }
    }
  }
}

export function startStdioServer() {
  process.stdout.on('error', () => process.exit(0))
  const handle = createMcpHandler()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed)
      const reply = await handle(msg)
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n')
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${err?.message || err}` },
        }) + '\n'
      )
    }
  })
}

const isMain = process.argv[1] && process.argv[1].endsWith('mcp-server.mjs')
if (isMain) {
  startStdioServer()
}
