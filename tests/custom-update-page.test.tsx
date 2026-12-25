import { createElement } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionQuotaPanel } from '../src/client/quota-panel.tsx'
import { CustomUpdatePane } from '../src/client/custom-update-page.tsx'
import { parseCustomUpdateSnapshot } from '../src/client/custom-update-data.ts'
import { hostText } from '../src/client/operation-error.ts'
import { setLanguagePreference } from '../src/client/i18n.ts'
import type { API } from '../src/client/workers.ts'
import type { CustomUpdateSnapshot } from '../src/shared/custom-update.ts'

// 模拟：所有快照、Host 方法均为测试夹具；不访问仓库、不联网、不构建。
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Button: ({ children, variant, size, icon, ...props }: any) =>
    createElement('button', { ...props, 'data-variant': variant, 'data-size': size }, icon, children),
  Tooltip: ({ children, label, disabled }: any) =>
    createElement(
      'span',
      { 'data-tip': disabled ? '' : typeof label === 'function' ? label() : label },
      children,
    ),
  StateDot: ({ state }: any) => createElement('i', { 'data-state': state }),
  Switch: ({ checked, onChange, label, disabled }: any) =>
    createElement('input', {
      type: 'checkbox',
      role: 'switch',
      'aria-label': label,
      checked: !!checked,
      disabled: !!disabled,
      onChange: () => onChange?.(!checked),
    }),
  IconRefreshOutlineRegular: () => createElement('svg', { 'data-icon': 'refresh' }),
}))

const ok = (value: unknown) => ({
  ok: true as const,
  value: typeof value === 'string' ? value : JSON.stringify(value),
})

const operation = (
  patch: Partial<NonNullable<CustomUpdateSnapshot['operation']>> = {},
): NonNullable<CustomUpdateSnapshot['operation']> => ({
  id: 'SIMULATED-op',
  phase: 'success',
  step: 'done',
  push: false,
  conflictFiles: [],
  log: 'done',
  restartRequired: true,
  startedAt: 1_800_000_000_000,
  finishedAt: 1_800_000_000_100,
  ...patch,
})

const snapshot = (patch: Partial<CustomUpdateSnapshot> = {}): CustomUpdateSnapshot => ({
  repoAvailable: true,
  repoRoot: 'C:/SIMULATED/dsh-cliworker-now',
  branch: 'custom',
  currentVersion: '0.9.8',
  latestTag: 'v0.9.9',
  latestVersion: '0.9.9',
  updateAvailable: true,
  checked: true,
  checkedAt: 1_800_000_000_000,
  conflictFiles: [],
  blocked: [],
  ...patch,
})

const renders: ReactTestRenderer[] = []
afterEach(async () => {
  await act(async () => {
    for (const r of renders.splice(0)) r.unmount()
  })
  setLanguagePreference('follow')
})

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string'
    ? node
    : node.children.map((child) => textOf(child as ReactTestInstance | string)).join('')

const flush = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

async function setup(
  initial: CustomUpdateSnapshot,
  checked: CustomUpdateSnapshot = initial,
  started: CustomUpdateSnapshot = checked,
) {
  setLanguagePreference('zh')
  const service = {
    customUpdateSnapshot: vi.fn(async () => ok(initial)),
    checkCustomUpdate: vi.fn(async () => ok(checked)),
    startCustomUpdate: vi.fn(async () => ok(started)),
  }
  const api = { cliworker: service, $stream: vi.fn() } as unknown as API
  let r!: ReactTestRenderer
  await act(async () => {
    r = create(createElement(CustomUpdatePane, { api, sessionId: 'SIMULATED/parent' }))
    renders.push(r)
  })
  await flush()
  return { r, service, text: () => textOf(r.root) }
}

const buttons = (r: ReactTestRenderer) => r.root.findAll((node) => node.type === 'button')

it('resets quota on session switch and retries simulated busy responses only once', async () => {
  setLanguagePreference('zh')
  vi.useFakeTimers()
  try {
    const cliQuotas = vi
      .fn(async () => ok({ clis: [{ cli: 'codex', windows: [], message: 'BUSY', retryable: true }] }))
      .mockResolvedValueOnce(ok({ updatedAt: 1000, clis: [{ cli: 'codex', windows: [], message: 'OLD' }] }))
      .mockImplementationOnce(() => new Promise(() => {}))
    const api = { cliworker: { cliQuotas } } as unknown as API
    let r!: ReactTestRenderer
    const render = (sessionId: string) => createElement(SessionQuotaPanel, { api, sessionId })
    await act(async () => {
      r = create(render('old'))
      renders.push(r)
    })
    expect(textOf(r.root)).toContain('OLD')
    await act(async () => r.update(render('new')))
    expect(textOf(r.root)).not.toContain('OLD')
    expect(textOf(r.root)).not.toContain('更新于')
    await act(async () => r.update(render('busy')))
    expect(textOf(r.root)).toContain('BUSY')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000)
    })
    expect(cliQuotas).toHaveBeenCalledTimes(4)
  } finally {
    vi.useRealTimers()
  }
})

it('rejects malformed simulated quota cards and cancels polling on unmount', async () => {
  setLanguagePreference('zh')
  vi.useFakeTimers()
  try {
    const cliQuotas = vi.fn(async (_id: string, _signal: AbortSignal) => ok({ clis: [null] }))
    const api = { cliworker: { cliQuotas } } as unknown as API
    let r!: ReactTestRenderer
    await act(async () => {
      r = create(createElement(SessionQuotaPanel, { api, sessionId: 'SIMULATED' }))
      renders.push(r)
    })
    expect(textOf(r.root)).toContain('额度查询失败')
    cliQuotas.mockImplementationOnce(() => new Promise(() => {}))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600000)
    })
    expect(cliQuotas).toHaveBeenCalledTimes(2)
    const signal = cliQuotas.mock.calls[1]![1]
    await act(async () => r.unmount())
    expect(signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(600000)
    expect(cliQuotas).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

describe('parseCustomUpdateSnapshot', () => {
  it('accepts a complete snapshot and rejects malformed states', () => {
    expect(parseCustomUpdateSnapshot(JSON.stringify(snapshot()))).toMatchObject({
      repoAvailable: true,
      branch: 'custom',
      updateAvailable: true,
    })
    expect(() => parseCustomUpdateSnapshot(JSON.stringify(snapshot({ checkedAt: 1e20 })))).toThrow()
    expect(() => parseCustomUpdateSnapshot('{"repoAvailable":true}')).toThrow(
      '收到无效的插件更新状态，请重试',
    )
    expect(() =>
      parseCustomUpdateSnapshot(JSON.stringify(snapshot({ blocked: ['unknown' as never] }))),
    ).toThrow('收到无效的插件更新状态，请重试')
  })
})

describe('CustomUpdatePane', () => {
  it('loads the snapshot, checks upstream once and shows the available update', async () => {
    const initial = snapshot({ checked: false, checkedAt: undefined, updateAvailable: false })
    const checked = snapshot()
    const { service, text } = await setup(initial, checked)
    expect(service.customUpdateSnapshot).toHaveBeenCalledTimes(1)
    expect(service.checkCustomUpdate).toHaveBeenCalledTimes(1)
    expect(service.checkCustomUpdate.mock.calls[0]![0]).toBe('SIMULATED/parent')
    expect(text()).toContain('可更新到 v0.9.9')
    expect(text()).toContain('v0.9.8')
    expect(text()).toContain('custom')
    expect(text()).toContain('C:/SIMULATED/dsh-cliworker-now')
  })

  it('keeps pushing off by default and uses the switch value when updating', async () => {
    const initial = snapshot({ checked: false, updateAvailable: false })
    const started = snapshot({ updateAvailable: false, operation: operation() })
    const { r, service, text } = await setup(initial, snapshot(), started)
    const toggle = r.root.findByProps({ role: 'switch' })
    expect(toggle.props.checked).toBe(false)
    const update = buttons(r).find((button) => textOf(button) === '更新插件')
    expect(update?.props.disabled).toBe(false)
    await act(async () => {
      update!.props.onClick()
    })
    await flush()
    expect(service.startCustomUpdate).toHaveBeenCalledTimes(1)
    expect(service.startCustomUpdate.mock.calls[0]![1]).toBe(false)
    expect(text()).toContain('更新完成，请完全退出并重新启动 DSH 使新版本生效。')
  })

  it('sends push=true after the switch is turned on', async () => {
    const initial = snapshot({ checked: false, updateAvailable: false })
    const started = snapshot({ updateAvailable: false, operation: operation({ push: true }) })
    const { r, service } = await setup(initial, snapshot(), started)
    const toggle = r.root.findByProps({ role: 'switch' })
    await act(async () => {
      toggle.props.onChange()
    })
    expect(r.root.findByProps({ role: 'switch' }).props.checked).toBe(true)
    const update = buttons(r).find((button) => textOf(button) === '更新插件')
    await act(async () => {
      update!.props.onClick()
    })
    await flush()
    expect(service.startCustomUpdate.mock.calls[0]![1]).toBe(true)
  })

  it('shows every blocking reason and disables updating', async () => {
    const blocked = snapshot({ blocked: ['dirty', 'workers'] })
    const { r, text } = await setup(blocked, blocked)
    expect(text()).toContain('现在不能更新插件：工作树有未提交的改动、有正在运行的 CLI 任务')
    const update = buttons(r).find((button) => textOf(button) === '更新插件')
    expect(update?.props.disabled).toBe(true)
    const check = buttons(r).find((button) => textOf(button) === '检查更新')
    expect(check?.props.disabled).toBe(false)
  })

  it('lists conflicting files from the preview', async () => {
    const conflict = snapshot({ conflictFiles: ['src/a.ts'] })
    const { r, text } = await setup(conflict, conflict)
    expect(buttons(r).find((button) => textOf(button) === '更新插件')?.props.disabled).toBe(true)
    expect(text()).toContain('以下文件与官方版本冲突，更新会自动中止合并：')
    expect(text()).toContain('src/a.ts')
  })

  it('shows merge conflict rather than unchecked after a simulated conflict', async () => {
    const conflict = snapshot({
      checked: false,
      updateAvailable: false,
      operation: operation({ phase: 'conflict', restartRequired: false }),
    })
    const { text } = await setup(conflict, conflict)
    expect(text()).toContain('合并冲突')
    expect(text()).not.toContain('尚未检查')
  })

  it('polls a running update and stops after completion', async () => {
    const { service, text } = await setup(
      snapshot({ blocked: ['busy'], operation: operation({ phase: 'running', step: 'building' }) }),
    )
    expect(service.checkCustomUpdate).not.toHaveBeenCalled()
    expect(text()).not.toContain('现在不能更新插件')
    service.customUpdateSnapshot.mockResolvedValue(ok(snapshot({ operation: operation() })))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 850))
    })
    expect(text()).toContain('更新完成，请完全退出并重新启动 DSH 使新版本生效。')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 800))
    })
    expect(service.customUpdateSnapshot).toHaveBeenCalledTimes(2)
  })

  it('aborts an in-flight manual check on navigation', async () => {
    const { r, service } = await setup(snapshot())
    let signal: AbortSignal | undefined
    service.checkCustomUpdate.mockImplementationOnce(async (...args: unknown[]) => {
      signal = args[1] as AbortSignal
      await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }))
      return ok(snapshot())
    })
    await act(async () => {
      buttons(r)
        .find((b) => textOf(b) === '检查更新')!
        .props.onClick()
    })
    expect(signal?.aborted).toBe(false)
    await act(async () => r.unmount())
    expect(signal?.aborted).toBe(true)
  })

  it('explains when the Host does not support plugin updates', async () => {
    setLanguagePreference('zh')
    const api = { cliworker: {}, $stream: vi.fn() } as unknown as API
    let r!: ReactTestRenderer
    await act(async () => {
      r = create(createElement(CustomUpdatePane, { api, sessionId: 'SIMULATED/parent' }))
      renders.push(r)
    })
    await flush()
    expect(textOf(r.root)).toContain('当前 Host 版本不支持插件更新，请更新 CLI Worker 插件')
  })
})

it.each(['busy', 'unavailable', 'no-upstream'] as const)(
  'does not auto-check while blocked by %s',
  async (reason) => {
    const { service } = await setup(snapshot({ blocked: [reason] }))
    expect(service.checkCustomUpdate).not.toHaveBeenCalled()
  },
)
it('shows a confirmed push and avoids claiming detached HEAD without a repo', async () => {
  const { text } = await setup(
    snapshot({
      repoAvailable: false,
      branch: '',
      blocked: ['no-repo'],
      operation: operation({ pushed: true, push: true }),
    }),
  )
  expect(text()).not.toContain('分离头状态')
  expect(text()).toContain('已推送到 origin')
})

it('localizes combined blockers and dynamic quota labels', () => {
  setLanguagePreference('en')
  expect(hostText('现在不能更新插件：工作树有未提交的改动、有正在运行的 CLI 任务')).toContain(
    'The work tree has uncommitted changes, CLI tasks are running',
  )
  expect(hostText('模型专属限额 7')).toBe('Model-specific limit 7')
  expect(hostText('3 天')).toBe('3 days')
})
