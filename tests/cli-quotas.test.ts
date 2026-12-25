import { ProcessCleanupUnconfirmedError } from '../src/host/process.ts'
import { expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { tmpdir } from 'node:os'
import { cliQuotas, normalizeCodexQuota, readClaudeDesktopQuota } from '../src/host/cli-quotas.ts'
import type { ServiceContext } from '../src/host/service-context.ts'
import { resolveCliExecutable } from '../src/host/adapters.ts'

// 模拟可执行文件探测，禁止访问真实 CLI 或账号。
vi.mock('../src/host/adapters.ts', () => ({ resolveCliExecutable: vi.fn(), captureCliMetadata: vi.fn() }))

it('drains all simulated quota probes on Host disposal', async () => {
  const disposed = new AbortController()
  const host = {
    parent: async () => undefined,
    machineDirectory: () => '/SIMULATED',
    disposed,
    options: {},
    accounts: { isBusy: () => false, hasActiveQuery: () => false },
    runtime: {
      storage: { cliSettings: () => ({ enabled: { codex: true, claude: true } }) },
      quotaQueries: new Set(),
      assertCliEnabled: vi.fn(),
      catalogCleanupMessage: vi.fn(),
    },
  } as unknown as ServiceContext
  let active = 0
  vi.mocked(resolveCliExecutable).mockImplementation(async (_cli, _backend, _config, signal) => {
    active++
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    active--
    throw new Error('simulated cancellation')
  })
  const query = cliQuotas(host, 'SIMULATED', new AbortController().signal)
  await Promise.resolve()
  expect(active).toBe(2)
  disposed.abort()
  await expect(query).rejects.toThrow()
  expect(active).toBe(0)
})

it('quarantines a failed probe and skips disabled or occupied CLIs', async () => {
  const blockCatalogOnCleanup = vi.fn()
  const host = {
    parent: async () => undefined,
    disposed: new AbortController(),
    machineDirectory: () => '/SIMULATED',
    options: {},
    accounts: { isBusy: (cli: string) => cli === 'claude', hasActiveQuery: () => false },
    runtime: {
      quotaQueries: new Set(),
      assertCliEnabled: vi.fn(),
      catalogCleanupMessage: vi.fn(),
      blockCatalogOnCleanup,
      storage: { cliSettings: () => ({ enabled: { claude: true, codex: true } }) },
    },
  } as unknown as ServiceContext
  const error = new ProcessCleanupUnconfirmedError()
  vi.mocked(resolveCliExecutable).mockClear().mockRejectedValue(error)
  await cliQuotas(host, 'SIMULATED', new AbortController().signal)
  expect(resolveCliExecutable).toHaveBeenCalledTimes(1)
  expect(blockCatalogOnCleanup).toHaveBeenCalledWith('codex', error)
})

it('combines simulated Codex windows by kind without rounding short windows', () => {
  const result = normalizeCodexQuota({
    rateLimits: { limitId: 'codex', primary: { usedPercent: 30, windowDurationMins: 15 } },
    rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 40 }, secondary: { used_percent: 85, window_duration_mins: 90 } },
    },
  })
  expect(result.windows).toMatchObject([
    { label: '15 分钟', remainingPercent: 70 },
    { label: '90 分钟', remainingPercent: 15 },
  ])
})

it('only accepts recent simulated Desktop samples bound to the configured organization', async () => {
  const root = mkdtempSync(join(tmpdir(), 'simulated-quota-'))
  try {
    for (const key of ['LOCALAPPDATA', 'APPDATA', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME'])
      vi.stubEnv(key, root)
    mkdirSync(join(root, 'Claude'))
    const t = Date.now()
    writeFileSync(
      join(root, 'Claude', 'plan-usage-history.json'),
      JSON.stringify({
        samples: [
          { t, u: { fh: 1 } },
          { t, org: 'other', u: { fh: 2 } },
          { t: t + 60000, org: 'test', u: { fh: 3 } },
          { t, org: 'test', u: {} },
          { t: t - 1000, org: 'test', u: { fh: 45 } },
        ],
      }),
    )
    const signal = new AbortController().signal
    expect(await readClaudeDesktopQuota(signal, root)).toBeNull()
    writeFileSync(join(root, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'test' } }))
    expect(await readClaudeDesktopQuota(signal, root)).toMatchObject({
      sourceAt: t - 1000,
      windows: [{ remainingPercent: 55 }],
    })
  } finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})

it.each(['darwin', 'linux'] as const)(
  'reads the simulated %s Desktop cache under an isolated home',
  async (platform) => {
    const root = mkdtempSync(join(tmpdir(), 'simulated-desktop-'))
    try {
      for (const key of ['LOCALAPPDATA', 'APPDATA', 'CLAUDE_CONFIG_DIR']) vi.stubEnv(key, root)
      vi.stubEnv('XDG_CONFIG_HOME', '')
      const dir =
        platform === 'darwin'
          ? join(root, 'Library', 'Application Support', 'Claude')
          : join(root, '.config', 'Claude')
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(root, '.claude.json'),
        JSON.stringify({ oauthAccount: { organizationUuid: 'test' } }),
      )
      writeFileSync(
        join(dir, 'plan-usage-history.json'),
        JSON.stringify({ samples: [{ t: Date.now(), org: 'test', u: { sd: 45 } }] }),
      )
      expect(await readClaudeDesktopQuota(new AbortController().signal, root, platform)).toMatchObject({
        windows: [{ remainingPercent: 55 }],
      })
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  },
)

function simulatedHost() {
  return {
    parent: async () => undefined,
    disposed: new AbortController(),
    machineDirectory: () => '/SIMULATED',
    options: { graceMs: 100 },
    accounts: { isBusy: () => false, hasActiveQuery: () => false },
    runtime: {
      quotaQueries: new Set(),
      assertCliEnabled: vi.fn(),
      catalogCleanupMessage: vi.fn(),
      blockCatalogOnCleanup: vi.fn(),
      storage: { cliSettings: () => ({ enabled: { codex: true } }) },
    },
  } as unknown as ServiceContext
}

it('keeps a simulated cancelled probe reserved through late cleanup and admits the next session afterwards', async () => {
  const host = simulatedHost()
  const old = new AbortController()
  const tail = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  vi.mocked(resolveCliExecutable)
    .mockClear()
    .mockImplementationOnce(async () => {
      started.resolve()
      await tail.promise
      throw new Error('simulated late exit')
    })
    .mockRejectedValueOnce(new Error('simulated new probe'))
  const pending = cliQuotas(host, 'old', old.signal)
  await started.promise
  old.abort()
  const read = async () => JSON.parse(await cliQuotas(host, 'new', new AbortController().signal))
  expect((await read()).clis[0].retryable).toBe(true)
  expect(resolveCliExecutable).toHaveBeenCalledOnce()
  tail.resolve()
  await expect(pending).rejects.toThrow()
  expect((await read()).clis[0].retryable).toBeUndefined()
  expect(resolveCliExecutable).toHaveBeenCalledTimes(2)
})

it('classifies a simulated Codex deadline during executable discovery as a failed query', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort())
  try {
    vi.mocked(resolveCliExecutable).mockResolvedValueOnce('/simulated/codex')
    const result = JSON.parse(await cliQuotas(simulatedHost(), 'SIMULATED', new AbortController().signal))
    expect(result.clis).toMatchObject([{ state: 'error', message: '额度查询失败，请稍后重试' }])
  } finally {
    timeout.mockRestore()
  }
})

it.each(['quota', 'account', 'update'])(
  'reports simulated %s contention without starting a second child',
  async (kind) => {
    const host = simulatedHost()
    if (kind === 'quota') host.runtime.quotaQueries.add('codex')
    if (kind === 'account') host.accounts.hasActiveQuery = () => true
    if (kind === 'update') Object.assign(host, { pluginUpdates: { updating: true } })
    vi.mocked(resolveCliExecutable).mockClear()
    const result = JSON.parse(await cliQuotas(host, 'SIMULATED', new AbortController().signal))
    expect(result.clis).toMatchObject([{ cli: 'codex', state: 'error', retryable: true }])
    expect(resolveCliExecutable).not.toHaveBeenCalled()
  },
)

it.each(['empty', 'overflow', 'eof', 'rpcError', 'crash', 'exit'])(
  'classifies simulated Codex %s and drains the process',
  async (kind) => {
    const host = simulatedHost()
    vi.mocked(resolveCliExecutable).mockResolvedValue('/simulated/codex')
    const stdout = new PassThrough()
    const terminate = vi.fn(() => stdout.end())
    const stdin = new Writable({
      write(chunk, _encoding, done) {
        const { id } = JSON.parse(String(chunk))
        if (id === 1) stdout.write(JSON.stringify({ id, result: {} }) + '\n')
        if (id === 2) {
          if (kind === 'overflow') stdout.write(Buffer.alloc(2 * 1024 * 1024 + 1))
          else if (kind === 'eof') stdout.end()
          else if (kind !== 'crash' && kind !== 'exit')
            stdout.write(JSON.stringify(kind === 'rpcError' ? { id, error: {} } : { id, result: {} }) + '\n')
        }
        done()
      },
    })
    Object.assign(host, {
      backend: {
        spawn: () => ({
          stdin,
          stdout,
          terminate,
          done:
            kind === 'crash'
              ? Promise.reject(new Error('simulated'))
              : Promise.resolve({ exitCode: kind === 'exit' ? 1 : 0 }),
          waitForExit: async () => true,
        }),
      },
    })
    const result = JSON.parse(await cliQuotas(host, 'SIMULATED', new AbortController().signal))
    expect(result.clis[0].state).toBe(kind === 'empty' ? 'unavailable' : 'error')
    expect(terminate).toHaveBeenCalledOnce()
    expect(host.runtime.quotaQueries.size).toBe(0)
  },
)

it('rounds fractional simulated Codex windows to whole minutes', () => {
  expect(
    normalizeCodexQuota({ rateLimits: { primary: { windowDurationMins: 1.5, usedPercent: 0 } } }).windows[0]
      ?.label,
  ).toBe('2 分钟')
})
