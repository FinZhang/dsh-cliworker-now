import { createElement } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CustomUpdatePane } from '../src/client/custom-update-page.tsx'
import { parseCustomUpdateSnapshot } from '../src/client/custom-update-data.ts'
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

describe('parseCustomUpdateSnapshot', () => {
  it('accepts a complete snapshot and rejects malformed states', () => {
    expect(parseCustomUpdateSnapshot(JSON.stringify(snapshot()))).toMatchObject({
      repoAvailable: true,
      branch: 'custom',
      updateAvailable: true,
    })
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
    const { text } = await setup(conflict, conflict)
    expect(text()).toContain('以下文件与官方版本冲突，更新会自动中止合并：')
    expect(text()).toContain('src/a.ts')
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
