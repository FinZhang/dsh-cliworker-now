import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { CLI_IDS, CLI_LABELS, type CliId } from '../shared/types.ts'
import { captureCliMetadata, resolveCliExecutable } from './adapters.ts'
import { agyBackgroundEnvironment } from './agy-background-environment.ts'
import { claudeNativeSettingsArguments, readClaudeOwnRoute } from './claude-own-route.ts'
import { ClaudeNativeOAuthError, discoverClaudeNativeOAuth } from './claude-native-oauth.ts'
import { ProcessCleanupUnconfirmedError, type ProcessBackend, type RuntimeConfig } from './process.ts'
import { spawnProbe } from './probe-process.ts'
import { failure } from './service-errors.ts'
import type { ServiceContext } from './service-context.ts'

const record = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const isRecord = record

type QuotaState = 'ok' | 'unavailable' | 'unsupported' | 'error'

interface QuotaWindow {
  id: string
  label: string
  group?: string
  remainingPercent: number
  resetsAt: number | null
}

interface QuotaResult {
  state: QuotaState
  plan: string | null
  windows: QuotaWindow[]
  message?: string
  source?: string
  sourceAt?: number
}

interface CliQuotaResult extends QuotaResult {
  cli: CliId
  name: string
}

function normalizeClaudeQuota(usage: unknown): QuotaResult {
  const plan = record(usage) && typeof usage.subscription_type === 'string' ? usage.subscription_type : null
  const rate = record(usage) && record(usage.rate_limits) ? usage.rate_limits : null
  if (!rate)
    return { state: 'unavailable', plan, windows: [], message: 'Claude 当前账号暂时没有返回额度数据' }
  const windows: QuotaWindow[] = []
  const add = (entry: unknown, id: string, label: string, group?: string) => {
    if (!record(entry) || typeof entry.utilization !== 'number' || !Number.isFinite(entry.utilization)) return
    const resetsAt = typeof entry.resets_at === 'string' ? Date.parse(entry.resets_at) : NaN
    windows.push({
      id,
      label,
      ...(group ? { group } : {}),
      remainingPercent: Math.max(0, Math.min(100, 100 - entry.utilization)),
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
    })
  }
  add(rate.five_hour, 'five_hour', '5 小时')
  add(rate.seven_day, 'seven_day', '7 天')
  add(rate.seven_day_oauth_apps, 'seven_day_oauth_apps', '7 天 OAuth 应用')
  add(rate.seven_day_opus, 'seven_day_opus', '7 天 Opus')
  add(rate.seven_day_sonnet, 'seven_day_sonnet', '7 天 Sonnet')
  if (Array.isArray(rate.model_scoped))
    rate.model_scoped.forEach((entry, index) => {
      const label = record(entry) && typeof entry.name === 'string' ? entry.name : `模型专属限额 ${index + 1}`
      add(entry, `model_scoped-${index}`, label, '模型专属')
    })
  if (!windows.length)
    return { state: 'unavailable', plan, windows: [], message: 'Claude 当前账号暂时没有返回额度数据' }
  return { state: 'ok', plan, windows }
}

function codexQuotaWindowLabel(minutes: unknown): string {
  if (minutes === 300) return '5 小时'
  if (minutes === 1440) return '24 小时'
  if (minutes === 10080) return '7 天'
  if (minutes === 43200) return '30 天'
  if (typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0)
    return minutes % 1440 === 0 ? `${minutes / 1440} 天` : `${Math.round(minutes / 60)} 小时`
  return '限额'
}

function normalizeCodexQuota(result: unknown): QuotaResult {
  if (!record(result))
    return { state: 'unavailable', plan: null, windows: [], message: 'Codex 当前账号未返回额度数据' }
  const main = record(result.rateLimits) ? result.rateLimits : null
  const plan = main && typeof main.planType === 'string' ? main.planType : null
  const windows: QuotaWindow[] = []
  const seen = new Set<string>()
  const addSnapshot = (snapshot: unknown, fallbackId: string) => {
    if (!record(snapshot)) return
    const limitId = typeof snapshot.limitId === 'string' ? snapshot.limitId : fallbackId || 'main'
    if (seen.has(limitId)) return
    seen.add(limitId)
    const group =
      typeof snapshot.limitName === 'string'
        ? snapshot.limitName
        : limitId === 'codex' || limitId === 'main'
          ? undefined
          : limitId
    for (const [kind, entry] of [
      ['primary', snapshot.primary],
      ['secondary', snapshot.secondary],
    ] as const) {
      if (!record(entry)) continue
      const used =
        typeof entry.usedPercent === 'number'
          ? entry.usedPercent
          : typeof entry.used_percent === 'number'
            ? entry.used_percent
            : NaN
      if (!Number.isFinite(used)) continue
      const minutes =
        typeof entry.windowDurationMins === 'number'
          ? entry.windowDurationMins
          : typeof entry.window_duration_mins === 'number'
            ? entry.window_duration_mins
            : undefined
      const reset =
        typeof entry.resetsAt === 'number'
          ? entry.resetsAt
          : typeof entry.resets_at === 'number'
            ? entry.resets_at
            : NaN
      windows.push({
        id: `${limitId}-${kind}`,
        label: codexQuotaWindowLabel(minutes),
        ...(group ? { group } : {}),
        remainingPercent: Math.max(0, Math.min(100, 100 - used)),
        resetsAt: Number.isFinite(reset) ? reset * 1000 : null,
      })
    }
  }
  addSnapshot(main, 'main')
  if (record(result.rateLimitsByLimitId))
    for (const [key, snapshot] of Object.entries(result.rateLimitsByLimitId)) addSnapshot(snapshot, key)
  if (!windows.length)
    return { state: 'unavailable', plan, windows: [], message: 'Codex 当前账号未返回可用的限额数据' }
  return { state: 'ok', plan, windows }
}

function normalizeAntigravityQuota(data: unknown): QuotaResult {
  if (
    !record(data) ||
    data.status !== 'SUCCESS' ||
    !record(data.command) ||
    !record(data.command.data) ||
    !Array.isArray(data.command.data.groups)
  )
    return { state: 'unavailable', plan: null, windows: [], message: 'Antigravity 当前未返回可用的额度信息' }
  const windows: QuotaWindow[] = []
  for (const group of data.command.data.groups) {
    if (!record(group) || !Array.isArray(group.buckets)) continue
    const groupName = typeof group.name === 'string' ? group.name : undefined
    for (const bucket of group.buckets) {
      if (
        !record(bucket) ||
        typeof bucket.remaining_fraction !== 'number' ||
        !Number.isFinite(bucket.remaining_fraction)
      )
        continue
      const id = typeof bucket.id === 'string' ? bucket.id : `bucket-${windows.length}`
      const windowKey = typeof bucket.window === 'string' ? bucket.window : ''
      const label =
        windowKey === '5h'
          ? '5 小时'
          : windowKey === 'weekly'
            ? '每周'
            : typeof bucket.name === 'string'
              ? bucket.name
              : id
      const resetsAt = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
      windows.push({
        id,
        label,
        ...(groupName ? { group: groupName } : {}),
        remainingPercent: Math.max(0, Math.min(100, bucket.remaining_fraction * 100)),
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
      })
    }
  }
  if (!windows.length)
    return { state: 'unavailable', plan: null, windows: [], message: 'Antigravity 当前未返回可用的额度信息' }
  return { state: 'ok', plan: null, windows }
}

async function readAntigravityQuota(
  backend: ProcessBackend,
  config: RuntimeConfig,
  executable: string,
  cwd: string,
  signal: AbortSignal,
): Promise<QuotaResult> {
  const captured = await captureCliMetadata(
    backend,
    config,
    [executable, 'usage', '--json'],
    cwd,
    signal,
    agyBackgroundEnvironment('antigravity'),
  )
  if (captured.exitCode !== 0) throw new Error('Antigravity 额度查询失败')
  let data: unknown
  try {
    data = JSON.parse(captured.output)
  } catch {
    throw new Error('Antigravity 额度响应无法解析')
  }
  return normalizeAntigravityQuota(data)
}

async function readCodexRateLimits(
  backend: ProcessBackend,
  config: RuntimeConfig,
  executable: string,
  cwd: string,
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted()
  const limit = 2 * 1024 * 1024
  const control = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const child = await spawnProbe(backend, {
    argv: [executable, 'app-server', '--stdio'],
    cwd,
    stdio: {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    },
    graceMs: config.graceMs,
    signal: control,
  })
  void child.done.catch(() => undefined)
  let bytes = 0
  const count = (chunk: unknown) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    bytes += buffer.byteLength
    if (bytes > limit) throw new Error('Codex quota response too large')
    return buffer
  }
  const inputError = () => undefined
  child.stdin?.on('error', inputError)
  const write = (value: unknown) =>
    new Promise<void>((resolve, reject) => {
      if (!child.stdin || child.stdin.destroyed) return reject(new Error('Codex quota stdin unavailable'))
      child.stdin.write(JSON.stringify(value) + '\n', (error) => (error ? reject(error) : resolve()))
    })
  const stderr = (async () => {
    if (child.stderr) for await (const chunk of child.stderr) count(chunk)
  })()
  void stderr.catch(() => undefined)
  const stdout = (async () => {
    if (!child.stdout) return undefined
    const decoder = new StringDecoder('utf8')
    let pending = '',
      initialized = false
    for await (const chunk of child.stdout) {
      pending += decoder.write(count(chunk))
      let newline: number
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        let response: unknown
        try {
          response = JSON.parse(line)
        } catch {
          continue
        }
        if (!isRecord(response)) continue
        if (response.id === 1 && !initialized) {
          if (response.error || !isRecord(response.result)) return undefined
          initialized = true
          await write({ method: 'initialized', params: {} })
          await write({ id: 2, method: 'account/rateLimits/read', params: {} })
        } else if (response.id === 2 && initialized) return response.error ? undefined : response.result
      }
    }
  })()
  void stdout.catch(() => undefined)
  let cancel: () => void = () => undefined
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error('Codex quota lookup cancelled'))
    control.addEventListener('abort', cancel, { once: true })
    if (control.aborted) cancel()
  })
  const failed = new Promise<never>((_, reject) => {
    void stderr.catch(reject)
    void child.done.catch(reject)
  })
  try {
    await Promise.race([
      write({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: {
            name: 'cli_worker_usage_quota',
            title: 'CLI Worker Usage Quota',
            version: '1',
          },
          capabilities: {
            experimentalApi: false,
            requestAttestation: false,
            explicitGatewayOauth: true,
          },
        },
      }),
      cancelled,
    ])
    return await Promise.race([stdout, cancelled, failed])
  } catch {
    signal.throwIfAborted()
    return undefined
  } finally {
    control.removeEventListener('abort', cancel)
    let exited = false
    try {
      child.terminate()
      exited = await child.waitForExit()
    } catch {
      throw new ProcessCleanupUnconfirmedError()
    }
    if (!exited) throw new ProcessCleanupUnconfirmedError()
    await Promise.allSettled([stdout, stderr, child.done])
    child.stdin?.removeListener('error', inputError)
  }
}

async function readCodexQuota(
  backend: ProcessBackend,
  config: RuntimeConfig,
  executable: string,
  cwd: string,
  signal: AbortSignal,
): Promise<QuotaResult> {
  const result = await readCodexRateLimits(backend, config, executable, cwd, signal)
  return normalizeCodexQuota(result)
}

const CLAUDE_DESKTOP_QUOTA_MAX_AGE_MS = 24 * 60 * 60 * 1000
async function readClaudeDesktopQuota(signal: AbortSignal): Promise<QuotaResult | null> {
  signal.throwIfAborted()
  const home = homedir()
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const candidates = [
    join(localAppData, 'Claude', 'plan-usage-history.json'),
    join(appData, 'Claude', 'plan-usage-history.json'),
  ]
  try {
    for (const entry of await readdir(join(localAppData, 'Claude-Data'), { withFileTypes: true })) {
      if (entry.isDirectory())
        candidates.push(join(localAppData, 'Claude-Data', entry.name, 'plan-usage-history.json'))
    }
  } catch {}
  try {
    for (const entry of await readdir(join(localAppData, 'Packages'), { withFileTypes: true })) {
      if (entry.isDirectory() && /^Claude_/i.test(entry.name))
        candidates.push(
          join(
            localAppData,
            'Packages',
            entry.name,
            'LocalCache',
            'Roaming',
            'Claude',
            'plan-usage-history.json',
          ),
        )
    }
  } catch {}
  let organizationUuid: string | null = null
  try {
    const config: unknown = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8'))
    if (
      record(config) &&
      record(config.oauthAccount) &&
      typeof config.oauthAccount.organizationUuid === 'string'
    )
      organizationUuid = config.oauthAccount.organizationUuid
  } catch {}
  let latest: { t: number; u: Record<string, any> } | null = null
  for (const file of candidates) {
    signal.throwIfAborted()
    let data: unknown
    try {
      const info = await stat(file)
      if (!info.isFile()) continue
      data = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      continue
    }
    if (!record(data) || !Array.isArray(data.samples)) continue
    for (const sample of data.samples) {
      if (!record(sample) || typeof sample.t !== 'number' || !Number.isFinite(sample.t) || !record(sample.u))
        continue
      if (organizationUuid && typeof sample.org === 'string' && sample.org !== organizationUuid) continue
      if (!latest || sample.t > latest.t) latest = { t: sample.t, u: sample.u }
    }
  }
  if (!latest || Date.now() - latest.t > CLAUDE_DESKTOP_QUOTA_MAX_AGE_MS) return null
  const remaining = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, 100 - value)) : null
  const windows: QuotaWindow[] = []
  const fiveHour = remaining(latest.u.fh)
  if (fiveHour !== null)
    windows.push({ id: 'five_hour', label: '5 小时', remainingPercent: fiveHour, resetsAt: null })
  const sevenDay = remaining(latest.u.sd)
  if (sevenDay !== null)
    windows.push({ id: 'seven_day', label: '7 天', remainingPercent: sevenDay, resetsAt: null })
  if (!windows.length) return null
  return { state: 'ok', plan: null, windows, source: 'claude-desktop', sourceAt: latest.t }
}

async function readClaudeQuota(
  host: ServiceContext,
  executable: string,
  cwd: string,
  signal: AbortSignal,
): Promise<QuotaResult> {
  const route = await readClaudeOwnRoute(cwd, signal)
  if (route.kind !== 'native')
    return {
      state: 'unavailable',
      plan: null,
      windows: [],
      message: 'Claude 当前使用自定义 API 或代理，无法查询套餐额度',
    }
  const desktopFallback = async () => readClaudeDesktopQuota(AbortSignal.timeout(2000)).catch(() => null)
  let usage: unknown
  try {
    usage = await discoverClaudeNativeOAuth(
      host.backend,
      host.options,
      executable,
      cwd,
      signal,
      claudeNativeSettingsArguments(route.suppressedEnvironment),
      { usageOnly: true },
    )
  } catch (error) {
    const fallback = await desktopFallback()
    if (fallback) return fallback
    if (signal.aborted) throw error
    if (error instanceof ClaudeNativeOAuthError)
      return {
        state: 'unavailable',
        plan: null,
        windows: [],
        message: 'Claude 尚未登录官方账号或账号状态不可用',
      }
    throw error
  }
  const normalized = normalizeClaudeQuota(usage)
  if (normalized.state === 'ok') return normalized
  const fallback = await desktopFallback()
  return fallback ?? normalized
}

async function readCliQuota(
  host: ServiceContext,
  cli: CliId,
  executable: string,
  cwd: string,
  signal: AbortSignal,
): Promise<QuotaResult> {
  if (cli === 'antigravity') return readAntigravityQuota(host.backend, host.options, executable, cwd, signal)
  if (cli === 'codex') return readCodexQuota(host.backend, host.options, executable, cwd, signal)
  if (cli === 'claude') return readClaudeQuota(host, executable, cwd, signal)
  return { state: 'unsupported', plan: null, windows: [], message: '暂不支持查询此 CLI 的套餐额度' }
}

/** Read-only plan quota for the installed CLIs visible to this machine. */
export async function cliQuotas(
  host: ServiceContext,
  parentSessionId: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    await host.parent(parentSessionId)
    signal.throwIfAborted()
    const cwd = host.machineDirectory()
    const entries = await Promise.all(
      CLI_IDS.map(async (cli): Promise<CliQuotaResult | null> => {
        const base = { cli, name: CLI_LABELS[cli] ?? cli }
        const control = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
        let executable: string
        try {
          executable = await resolveCliExecutable(cli, host.backend, host.options, control, {
            readOnly: true,
          })
        } catch (error) {
          if (signal.aborted) throw error
          if (error instanceof ProcessCleanupUnconfirmedError)
            return {
              ...base,
              state: 'error',
              plan: null,
              windows: [],
              message: 'CLI 进程尚未退出，请稍后重试',
            }
          return null
        }
        if (!executable) return null
        if (!['antigravity', 'codex', 'claude'].includes(cli))
          return {
            ...base,
            state: 'unsupported',
            plan: null,
            windows: [],
            message: '暂不支持查询此 CLI 的套餐额度',
          }
        try {
          const result = await readCliQuota(host, cli, executable, cwd, control)
          return {
            ...base,
            plan: result.plan ?? null,
            state: result.state,
            windows: result.windows ?? [],
            ...(result.message ? { message: result.message } : {}),
            ...(result.source ? { source: result.source } : {}),
            ...(result.sourceAt ? { sourceAt: result.sourceAt } : {}),
          }
        } catch (error) {
          if (signal.aborted) throw error
          return {
            ...base,
            state: 'error',
            plan: null,
            windows: [],
            message:
              error instanceof ProcessCleanupUnconfirmedError
                ? 'CLI 进程尚未退出，请稍后重试'
                : '额度查询失败，请稍后重试',
          }
        }
      }),
    )
    const clis = entries.filter((entry): entry is CliQuotaResult => entry !== null)
    return JSON.stringify({ updatedAt: Date.now(), clis })
  } catch (error) {
    throw failure(error)
  }
}
