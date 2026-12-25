import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compare, valid } from 'semver'
import { executeCliOperation } from './cli-management/executor.ts'
import { CliOperationError } from './cli-management/planner.ts'
import type { ProcessBackend, RuntimeConfig } from './process.ts'
import type {
  CustomUpdateBlocked,
  CustomUpdateOperation,
  CustomUpdateSnapshot,
  CustomUpdateStep,
} from '../shared/custom-update.ts'

const MAX_LOG_CHARS = 16 * 1024
const GIT_TIMEOUT_MS = 120_000
const BUILD_TIMEOUT_MS = 10 * 60_000
const METADATA_TIMEOUT_MS = 30_000

export interface CustomUpdateRunResult {
  code: number | null
  output: string
}

export type CustomUpdateRunner = (
  argv: readonly string[],
  cwd: string,
  signal: AbortSignal,
  timeoutMs: number,
  onOutput: (text: string) => void,
) => Promise<CustomUpdateRunResult>

export interface CustomUpdateManagerDeps {
  /** Overrides automatic package-root discovery (tests). */
  repoRoot?: string
  activeWork: () => boolean
  lifetime?: AbortSignal
  backend?: ProcessBackend
  config?: RuntimeConfig
  runner?: CustomUpdateRunner
}

export interface StableTag {
  tag: string
  version: string
}

/** Highest stable semver tag; prerelease and non-semver tags are ignored. */
export function selectLatestStableTag(tags: readonly string[]): StableTag | undefined {
  let latest: StableTag | undefined
  for (const raw of tags) {
    const tag = raw.trim()
    if (!tag) continue
    const version = valid(tag.replace(/^v/i, ''))
    if (!version || version.includes('-')) continue
    if (!latest || compare(version, latest.version) > 0) latest = { tag, version }
  }
  return latest
}

export function conflictFilesFrom(output: string): string[] {
  return [
    ...new Set(
      output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('CONFLICT') && !/^[0-9a-f]{40,64}$/i.test(line)),
    ),
  ]
}

function outputSummary(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!lines.length) return ''
  const text = lines.slice(-2).join(' / ')
  return text.length > 300 ? `${text.slice(0, 299)}…` : text
}

function packageVersion(root: string): string {
  if (!root) return ''
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : ''
  } catch {
    return ''
  }
}

/** Locate the installed plugin package root from this module (src/host or bundled lib). */
export function locatePluginRepoRoot(start = dirname(fileURLToPath(import.meta.url))): string {
  let dir = start
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = join(dir, 'package.json')
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown }
        if (parsed.name === 'dsh-cliworker-now') {
          try {
            return realpathSync(dir)
          } catch {
            return dir
          }
        }
      } catch {
        // Keep walking; an unrelated broken manifest above the package does not identify it.
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return ''
}

function commandEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
  env.GIT_TERMINAL_PROMPT = '0'
  env.GCM_INTERACTIVE = 'Never'
  return env
}

function createRunner(backend: ProcessBackend, config: RuntimeConfig): CustomUpdateRunner {
  const env = commandEnv()
  return async (argv, cwd, signal, timeoutMs, onOutput) => {
    let output = ''
    const publish = (text: string) => {
      output += text
      onOutput(text)
    }
    try {
      await executeCliOperation(backend, config, [...argv], signal, publish, timeoutMs, env, undefined, cwd)
      return { code: 0, output }
    } catch (error) {
      if (error instanceof CliOperationError && error.code === 'EXIT_CODE') {
        const parsed = /更新命令退出码\s+(-?\d+)/.exec(error.message)
        return { code: parsed ? Number(parsed[1]) : 1, output }
      }
      if (error instanceof CliOperationError && error.code === 'INSTALL_TIMEOUT') {
        throw new Error(`命令执行超时：${argv.join(' ')}`)
      }
      throw error
    }
  }
}

interface Preconditions {
  blocked: CustomUpdateBlocked[]
  branch: string
  error?: string
}

const BLOCKED_TEXT: Record<CustomUpdateBlocked, string> = {
  'no-repo': '未找到可更新的插件源码仓库',
  'no-upstream': '当前仓库没有 upstream 远程',
  detached: '当前处于分离头状态，请先切回自定义分支',
  'merge-in-progress': '仓库中有正在进行的合并',
  dirty: '工作树有未提交的改动',
  workers: '有正在运行的 CLI 任务',
  busy: '已有插件更新任务在进行',
  unavailable: '无法读取仓库状态',
}

export class CustomUpdateManager {
  private readonly repoRoot: string
  private readonly activeWork: () => boolean
  private readonly lifetime?: AbortSignal
  private readonly closed = new AbortController()
  private readonly runner: CustomUpdateRunner
  private operation?: CustomUpdateOperation
  private running?: Promise<void>
  private starting = false
  private currentBranch = ''
  private latestTag?: string
  private latestVersion?: string
  private updateAvailable = false
  private checkedAt?: number
  private previewConflictFiles: string[] = []
  private checkError?: string

  constructor(deps: CustomUpdateManagerDeps) {
    this.repoRoot = deps.repoRoot ?? locatePluginRepoRoot()
    this.activeWork = deps.activeWork
    this.lifetime = deps.lifetime
    this.runner =
      deps.runner ??
      (deps.backend && deps.config ? createRunner(deps.backend, deps.config) : unavailableRunner)
  }

  private get repoAvailable(): boolean {
    return this.repoRoot !== '' && existsSync(join(this.repoRoot, '.git'))
  }

  private control(external?: AbortSignal): AbortSignal {
    const signals = [this.closed.signal]
    if (this.lifetime) signals.push(this.lifetime)
    if (external) signals.push(external)
    return AbortSignal.any(signals)
  }

  /** Terminate an in-flight update process range and wait for it to settle. */
  async close(): Promise<void> {
    this.closed.abort()
    await this.running?.catch(() => undefined)
  }

  private append(operation: CustomUpdateOperation | undefined, text: string): void {
    if (!operation || !text) return
    operation.log += text
    if (operation.log.length > MAX_LOG_CHARS) operation.log = `…\n${operation.log.slice(-MAX_LOG_CHARS)}`
  }

  private setStep(operation: CustomUpdateOperation, step: CustomUpdateStep): void {
    operation.step = step
  }

  private async command(
    operation: CustomUpdateOperation | undefined,
    argv: readonly string[],
    timeoutMs: number,
    control: AbortSignal,
  ): Promise<CustomUpdateRunResult> {
    this.append(operation, `\n$ ${argv.join(' ')}\n`)
    try {
      return await this.runner(argv, this.repoRoot, control, timeoutMs, (text) =>
        this.append(operation, text),
      )
    } catch (error) {
      if (control.aborted) throw error
      if (error instanceof CliOperationError) throw new Error(error.message)
      throw error
    }
  }

  private async preconditions(control: AbortSignal): Promise<Preconditions> {
    const blocked: CustomUpdateBlocked[] = []
    if (!this.repoAvailable) {
      return {
        blocked: ['no-repo'],
        branch: '',
        error: this.repoRoot ? '插件目录不是 Git 仓库' : '未找到 dsh-cliworker-now 包目录',
      }
    }
    let branch = ''
    try {
      const branchResult = await this.runner(
        ['git', 'symbolic-ref', '--short', '-q', 'HEAD'],
        this.repoRoot,
        control,
        METADATA_TIMEOUT_MS,
        () => undefined,
      )
      if (branchResult.code === 0 && branchResult.output.trim())
        branch = branchResult.output.trim().split(/\r?\n/)[0]!
      else blocked.push('detached')
    } catch (error) {
      if (control.aborted) throw error
      blocked.push('unavailable')
      return { blocked, branch, error: error instanceof Error ? error.message : String(error) }
    }
    try {
      const remoteResult = await this.runner(
        ['git', 'remote', 'get-url', 'upstream'],
        this.repoRoot,
        control,
        METADATA_TIMEOUT_MS,
        () => undefined,
      )
      if (remoteResult.code !== 0 || !remoteResult.output.trim()) blocked.push('no-upstream')
      else if (!branch) blocked.push('detached')
    } catch (error) {
      if (control.aborted) throw error
      blocked.push('unavailable')
      return { blocked, branch, error: error instanceof Error ? error.message : String(error) }
    }
    try {
      const mergeResult = await this.runner(
        ['git', 'rev-parse', '-q', '--verify', 'MERGE_HEAD'],
        this.repoRoot,
        control,
        METADATA_TIMEOUT_MS,
        () => undefined,
      )
      if (mergeResult.code === 0) blocked.push('merge-in-progress')
      const statusResult = await this.runner(
        ['git', 'status', '--porcelain', '--untracked-files=normal'],
        this.repoRoot,
        control,
        METADATA_TIMEOUT_MS,
        () => undefined,
      )
      if (statusResult.code !== 0) {
        blocked.push('unavailable')
        return { blocked, branch, error: outputSummary(statusResult.output) || '读取工作树状态失败' }
      }
      if (statusResult.output.trim() !== '') blocked.push('dirty')
    } catch (error) {
      if (control.aborted) throw error
      blocked.push('unavailable')
      return { blocked, branch, error: error instanceof Error ? error.message : String(error) }
    }
    if (this.activeWork()) blocked.push('workers')
    if (this.operation?.phase === 'running') blocked.push('busy')
    return { blocked, branch }
  }

  private baseSnapshot(pre: Preconditions, currentVersion: string): CustomUpdateSnapshot {
    return {
      repoAvailable: this.repoAvailable,
      repoRoot: this.repoRoot,
      branch: pre.branch || this.currentBranch,
      currentVersion,
      ...(this.latestTag ? { latestTag: this.latestTag } : {}),
      ...(this.latestVersion ? { latestVersion: this.latestVersion } : {}),
      updateAvailable: this.updateAvailable,
      checked: this.checkedAt !== undefined,
      ...(this.checkedAt !== undefined ? { checkedAt: this.checkedAt } : {}),
      conflictFiles: [...this.previewConflictFiles],
      blocked: pre.blocked,
      ...(pre.error || this.checkError ? { error: pre.error ?? this.checkError } : {}),
      ...(this.operation ? { operation: this.operation } : {}),
    }
  }

  async snapshot(externalSignal?: AbortSignal): Promise<CustomUpdateSnapshot> {
    const control = this.control(externalSignal)
    control.throwIfAborted()
    const pre = await this.preconditions(control)
    return this.baseSnapshot(pre, packageVersion(this.repoRoot))
  }

  async check(externalSignal: AbortSignal): Promise<CustomUpdateSnapshot> {
    const control = this.control(externalSignal)
    control.throwIfAborted()
    if (this.operation?.phase === 'running' || this.starting) throw new Error(BLOCKED_TEXT.busy)
    if (!this.repoAvailable) throw new Error('未找到可更新的插件源码仓库')
    const fetched = await this.command(
      undefined,
      ['git', 'fetch', '--tags', 'upstream'],
      GIT_TIMEOUT_MS,
      control,
    )
    if (fetched.code !== 0) {
      this.checkError = `拉取 upstream 失败${outputSummary(fetched.output) ? `：${outputSummary(fetched.output)}` : ''}`
      return this.snapshot(control)
    }
    try {
      const tagResult = await this.command(undefined, ['git', 'tag', '--list'], METADATA_TIMEOUT_MS, control)
      if (tagResult.code !== 0) throw new Error(outputSummary(tagResult.output) || '读取版本标签失败')
      const latest = selectLatestStableTag(tagResult.output.split(/\r?\n/))
      let conflictFiles: string[] = []
      let updateAvailable = false
      if (latest) {
        const ancestor = await this.command(
          undefined,
          ['git', 'merge-base', '--is-ancestor', latest.tag, 'HEAD'],
          METADATA_TIMEOUT_MS,
          control,
        )
        if (ancestor.code === 0) {
          updateAvailable = false
        } else if (ancestor.code === 1) {
          updateAvailable = true
          const preview = await this.command(
            undefined,
            ['git', 'merge-tree', '--write-tree', '--name-only', 'HEAD', latest.tag],
            60_000,
            control,
          )
          if (preview.code === 0) conflictFiles = []
          else if (preview.code === 1) {
            conflictFiles = conflictFilesFrom(preview.output)
          } else {
            throw new Error(outputSummary(preview.output) || '合并预检失败')
          }
        } else {
          throw new Error(outputSummary(ancestor.output) || '判断上游版本失败')
        }
      }
      this.latestTag = latest?.tag
      this.latestVersion = latest?.version
      this.updateAvailable = updateAvailable
      this.previewConflictFiles = conflictFiles
      this.checkError = undefined
      this.checkedAt = Date.now()
    } catch (error) {
      if (control.aborted) throw error
      this.checkError = error instanceof Error ? error.message : String(error)
    }
    return this.snapshot(control)
  }

  async start(push: boolean): Promise<CustomUpdateSnapshot> {
    if (this.operation?.phase === 'running' || this.starting) throw new Error(BLOCKED_TEXT.busy)
    this.starting = true
    const control = this.control()
    try {
      const pre = await this.preconditions(control)
      if (pre.blocked.length) {
        throw new Error(`现在不能更新插件：${pre.blocked.map((reason) => BLOCKED_TEXT[reason]).join('、')}`)
      }
      this.currentBranch = pre.branch
      const operation: CustomUpdateOperation = {
        id: randomUUID(),
        phase: 'running',
        step: 'fetching',
        push,
        conflictFiles: [],
        log: '',
        restartRequired: false,
        startedAt: Date.now(),
      }
      this.operation = operation
      const tracked = this.execute(operation, pre.branch, control)
        .catch((error) => {
          if (operation.phase === 'running') {
            operation.phase = 'failed'
            operation.step = 'done'
            operation.error = error instanceof Error ? error.message : String(error)
            this.append(operation, `\n${operation.error}\n`)
          }
        })
        .finally(() => {
          operation.finishedAt ??= Date.now()
          if (this.running === tracked) this.running = undefined
        })
      this.running = tracked
      return await this.snapshot(control)
    } finally {
      this.starting = false
    }
  }

  private async execute(
    operation: CustomUpdateOperation,
    branch: string,
    control: AbortSignal,
  ): Promise<void> {
    this.append(operation, `开始更新：${branch} 分支合并 upstream 最新稳定版本\n`)
    this.setStep(operation, 'fetching')
    const fetched = await this.command(
      operation,
      ['git', 'fetch', '--tags', 'upstream'],
      GIT_TIMEOUT_MS,
      control,
    )
    if (fetched.code !== 0) {
      operation.phase = 'failed'
      operation.step = 'done'
      operation.error = `拉取 upstream 失败${outputSummary(fetched.output) ? `：${outputSummary(fetched.output)}` : ''}`
      return
    }
    const tagResult = await this.command(operation, ['git', 'tag', '--list'], METADATA_TIMEOUT_MS, control)
    if (tagResult.code !== 0) {
      operation.phase = 'failed'
      operation.step = 'done'
      operation.error = `读取版本标签失败${outputSummary(tagResult.output) ? `：${outputSummary(tagResult.output)}` : ''}`
      return
    }
    const latest = selectLatestStableTag(tagResult.output.split(/\r?\n/))
    if (!latest) {
      operation.phase = 'success'
      operation.step = 'done'
      operation.alreadyUpToDate = true
      operation.restartRequired = false
      this.updateAvailable = false
      this.append(operation, '未找到稳定的官方版本标签，无需更新。\n')
      return
    }
    operation.tag = latest.tag
    operation.toVersion = latest.version
    const ancestor = await this.command(
      operation,
      ['git', 'merge-base', '--is-ancestor', latest.tag, 'HEAD'],
      METADATA_TIMEOUT_MS,
      control,
    )
    if (ancestor.code === 0) {
      operation.phase = 'success'
      operation.step = 'done'
      operation.alreadyUpToDate = true
      operation.restartRequired = false
      this.latestTag = latest.tag
      this.latestVersion = latest.version
      this.updateAvailable = false
      this.previewConflictFiles = []
      this.checkedAt = Date.now()
      this.checkError = undefined
      this.append(operation, `已是最新版本 ${latest.tag}，无需合并。\n`)
      return
    }
    if (ancestor.code !== 1) {
      operation.phase = 'failed'
      operation.step = 'done'
      operation.error = `判断上游版本失败${outputSummary(ancestor.output) ? `：${outputSummary(ancestor.output)}` : ''}`
      return
    }
    const headResult = await this.command(
      operation,
      ['git', 'rev-parse', 'HEAD'],
      METADATA_TIMEOUT_MS,
      control,
    )
    const originalHead = headResult.output.trim().split(/\r?\n/)[0] ?? ''
    if (headResult.code !== 0 || !originalHead) {
      operation.phase = 'failed'
      operation.step = 'done'
      operation.error = `读取当前提交失败${outputSummary(headResult.output) ? `：${outputSummary(headResult.output)}` : ''}`
      return
    }
    this.setStep(operation, 'merging')
    const merged = await this.command(
      operation,
      ['git', 'merge', '--no-edit', latest.tag],
      GIT_TIMEOUT_MS,
      control,
    )
    if (merged.code !== 0) {
      const conflicts = await this.command(
        operation,
        ['git', 'diff', '--name-only', '--diff-filter=U'],
        METADATA_TIMEOUT_MS,
        control,
      )
      const abort = await this.command(operation, ['git', 'merge', '--abort'], METADATA_TIMEOUT_MS, control)
      operation.conflictFiles = conflictFilesFrom(conflicts.output)
      const isConflict = operation.conflictFiles.length > 0 || /CONFLICT/i.test(merged.output)
      operation.phase = isConflict ? 'conflict' : 'failed'
      operation.step = 'done'
      operation.error = isConflict ? `合并 ${latest.tag} 时发生冲突，已中止合并` : `合并 ${latest.tag} 失败`
      if (abort.code !== 0) {
        operation.error += '；中止合并未确认，请检查仓库状态'
      }
      return
    }
    this.setStep(operation, 'building')
    const built = await this.command(operation, ['node', 'scripts/build.mjs'], BUILD_TIMEOUT_MS, control)
    if (built.code !== 0) {
      operation.phase = 'failed'
      operation.step = 'done'
      operation.error = `构建失败${built.code !== null ? `（退出码 ${built.code}）` : ''}`
      const reset = await this.command(
        operation,
        ['git', 'reset', '--hard', originalHead],
        METADATA_TIMEOUT_MS,
        control,
      )
      operation.error += reset.code === 0 ? '；已回退到合并前的提交' : '；回退失败，请检查仓库状态'
      this.append(operation, `\n${operation.error}\n`)
      return
    }
    this.latestTag = latest.tag
    this.latestVersion = latest.version
    this.updateAvailable = false
    this.previewConflictFiles = []
    this.checkedAt = Date.now()
    this.checkError = undefined
    if (operation.push) {
      this.setStep(operation, 'pushing')
      const pushed = await this.command(operation, ['git', 'push', 'origin', branch], GIT_TIMEOUT_MS, control)
      if (pushed.code === 0) operation.pushed = true
      else {
        operation.pushError = `推送到 origin/${branch} 失败${pushed.code !== null ? `（退出码 ${pushed.code}）` : ''}`
      }
    }
    operation.phase = 'success'
    operation.step = 'done'
    operation.restartRequired = true
    this.append(operation, `\n更新完成：${latest.tag}。请完全退出并重新启动 DSH 后生效。\n`)
  }
}

async function unavailableRunner(): Promise<CustomUpdateRunResult> {
  throw new Error('插件更新运行环境不可用')
}
