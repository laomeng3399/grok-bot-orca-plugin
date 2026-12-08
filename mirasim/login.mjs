#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createLogin, pollLogin } from '../src/vendor/grok-bot-sdk/sdk.mjs';

const BROKER_ENTRY_PATH = join(homedir(), '.config', 'orca-grok-bot-sdk', 'mcp-entry.json');
const DEFAULT_PUBLISH_BIN = join(homedir(), '.mirasim', 'bin', 'mirasim-publish');

function parseArgs(argv) {
  const opts = {
    appId: 'grok-bot',
    importExisting: false,
    writeMcpCreds: true,
    writeMirasimSecret: true,
    openBrowser: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--import-existing') opts.importExisting = true;
    else if (arg === '--no-mcp-creds') opts.writeMcpCreds = false;
    else if (arg === '--no-mirasim-secret') opts.writeMirasimSecret = false;
    else if (arg === '--no-browser') opts.openBrowser = false;
    else if (arg === '--app-id' && argv[i + 1]) opts.appId = argv[++i];
    else if (arg === '-h' || arg === '--help') {
      console.log(`Usage: node mirasim/login.mjs [options]

Authorize cloud Grok Bot via browser OAuth and store credentials locally:
  1. Delivers the token to the running Orca worker, which stores it in Orca secrets (OS keyring)
  2. Pipes token via stdin into Mirasim space app secret GROK_BOT_ACCESS_TOKEN

Options:
  --import-existing      (已停用：本机凭证文件不再使用，将改为浏览器重新登录）
  --app-id <id>          Mirasim space app id (default: grok-bot)
  --no-browser           Print login URL instead of opening the browser automatically
  --no-mcp-creds         (已停用：不再写本机凭证文件）
  --no-mirasim-secret    Skip writing Mirasim space app secret
  -h, --help             Show this help message`);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

// Only the Grok Bot OAuth login URL is ever opened: https://cursor.com/loginDeepControl
// (no userinfo, no fragment). Anything else is rejected outright — the URL is never
// passed through a shell.
function validateLoginUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`登录链接无效：${url}`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'cursor.com' ||
    parsed.pathname !== '/loginDeepControl' ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error(`登录链接不在白名单内，拒绝打开：${url}`);
  }
  return parsed.toString();
}

function openUrlInBrowser(url) {
  const safeUrl = validateLoginUrl(url);
  try {
    if (process.platform === 'darwin') {
      spawn('open', [safeUrl], { stdio: 'ignore', detached: true }).unref();
    } else if (process.platform === 'win32') {
      spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process $args[0]', safeUrl], { stdio: 'ignore', detached: true }).unref();
    } else {
      spawn('xdg-open', [safeUrl], { stdio: 'ignore', detached: true }).unref();
    }
  } catch {
    // Non-fatal: the URL is always printed to stdout
  }
}

function resolvePublishBin() {
  if (existsSync(DEFAULT_PUBLISH_BIN)) return DEFAULT_PUBLISH_BIN;
  return 'mirasim-publish';
}

function setMirasimSecret(appId, secretPayload) {
  const bin = resolvePublishBin();
  const res = spawnSync(bin, ['app', 'secret', appId, 'GROK_BOT_ACCESS_TOKEN'], {
    input: secretPayload,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`无法执行 ${bin}：${res.error.message}（请先确认 Mirasim 桌面端正在运行）`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`写入 Mirasim 密钥失败（exit ${res.status}）：${detail || '未知错误'}`);
  }
}

// Deliver credentials to the running Orca worker, which stores them in Orca
// secrets (OS keyring). This script no longer writes any credential file.
async function deliverToOrcaBroker(creds) {
  let entry;
  try {
    entry = JSON.parse(await readFile(BROKER_ENTRY_PATH, 'utf8'));
  } catch {
    return { ok: false, reason: 'no-broker-entry' };
  }
  if (!entry || typeof entry.brokerUrl !== 'string' || typeof entry.brokerToken !== 'string') {
    return { ok: false, reason: 'no-broker-entry' };
  }
  try {
    const res = await fetch(`${entry.brokerUrl}/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${entry.brokerToken}`,
      },
      body: JSON.stringify(creds),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { ok: false, reason: `broker-http-${res.status}` };
    return { ok: true };
  } catch {
    return { ok: false, reason: 'broker-unreachable' };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let creds;

  if (opts.importExisting) {
    console.log('提示：本机凭证文件已停用（凭证改存 Orca 系统钥匙串），改为浏览器重新登录。');
  }
  const flow = createLogin();
  console.log('请在浏览器中完成 Grok Bot 云端授权登录：');
  console.log(flow.loginUrl);
  if (opts.openBrowser) openUrlInBrowser(flow.loginUrl);
  process.stdout.write('等待浏览器授权完成');
  const auth = await pollLogin(flow, {
    onPending: () => process.stdout.write('.'),
  });
  process.stdout.write('\n');
  creds = {
    accessToken: auth.accessToken,
    ...(typeof auth.refreshToken === 'string' && auth.refreshToken ? { refreshToken: auth.refreshToken } : {}),
    ...(typeof auth.selectedTeamId === 'number' ? { selectedTeamId: auth.selectedTeamId } : {}),
  };
  console.log('浏览器授权成功！');

  const delivered = await deliverToOrcaBroker(creds);
  if (delivered.ok) {
    console.log('已把登录凭证交给 Orca（存进系统钥匙串）。');
  } else {
    console.log('Orca 未运行或面板未启动，凭证没有写进 Orca。');
    console.log('请在 Orca 里打开 Grok Bot 面板点登录完成授权。');
  }

  if (opts.writeMirasimSecret) {
    const secretPayload = JSON.stringify({
      accessToken: creds.accessToken,
      ...(typeof creds.selectedTeamId === 'number' ? { selectedTeamId: creds.selectedTeamId } : {}),
    });
    setMirasimSecret(opts.appId, secretPayload);
    console.log(`已安全写入 Mirasim 空间应用「${opts.appId}」的密钥 GROK_BOT_ACCESS_TOKEN。`);
  }

  console.log('\n下一步：');
  console.log(`  1. 在 Mirasim 右侧栏「应用 › Grok Bot」打开草稿，即可看到你的全部云端 Bot。`);
  console.log(`  2. 也可在终端运行 ~/.mirasim/bin/mirasim-publish app use ${opts.appId} status --draft 验证连通性。`);
}

main().catch((err) => {
  console.error(`\n登录或写入失败：${err?.message || err}`);
  process.exit(1);
});
