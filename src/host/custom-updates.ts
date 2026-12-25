import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  renameSync,
  rmSync,
  mkdirSync,
  rmdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compare, valid } from 'semver'
import { executeCliOperation, redactOutput } from './cli-management/executor.ts'
import { CliOperationError } from './cli-management/planner.ts'
import { bounded } from './cli-management/versions.ts'
import { METADATA_EXIT_GRACE_MS } from './process.ts'
import { ProcessCleanupUnconfirmedError, type ProcessBackend, type RuntimeConfig } from './process.ts'
import type {
  CustomUpdateBlocked,
  CustomUpdateOperation,
  CustomUpdateSnapshot,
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
    if (!/^v?\d+\.\d+\.\d+$/.test(tag)) continue
    const version = valid(tag.replace(/^v/i, ''))
    if (!version) continue
    if (!latest || compare(version, latest.version) > 0) latest = { tag, version }
  }
  return latest
}

// --no-messages emits one tree ID followed by paths. A path can itself look like an ID.
export function conflictFilesFrom(output: string): string[] {
  if (output.includes('\0')) return [...new Set(output.split('\0').slice(1).filter(Boolean))]
  const lines = output.split(/\r?\n/)
  if (objectId.test(lines[0] ?? '')) lines.shift()
  return [...new Set(lines.filter((line) => line && !line.startsWith('CONFLICT (')))]
}

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
function trustedRemote(url: string, owner: 'SuperWheel' | 'FinZhang'): boolean {
  const repo = 'github.com/' + owner + '/dsh-cliworker-now'
  const normalized = url
    .trim()
    .replace(/^git@github\.com:/, 'ssh://git@github.com/')
    .replace(/\/$/, '')
    .replace(/\.git$/, '')
    .toLowerCase()
  return ['https://', 'ssh://git@'].some((prefix) => normalized === prefix + repo.toLowerCase())
}

function message(error: unknown): string {
  return redactOutput(error instanceof Error ? error.message : String(error)).slice(0, 300)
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
            return ''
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
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && !/^GIT_/i.test(key)) env[key] = value
  env.LC_ALL = 'C'
  env.GIT_NO_REPLACE_OBJECTS = '1'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GCM_INTERACTIVE = 'Never'
  return env
}

// Git protocol output is byte-limited but never rewritten. Diagnostics never enter stdout.
export function createRunner(backend: ProcessBackend, config: RuntimeConfig): CustomUpdateRunner {
  const env = commandEnv()
  return async (argv, cwd, signal, timeoutMs, onOutput) => {
    if (argv[0] !== 'git' || ['merge', 'fetch', 'push', 'reset'].includes(argv[1]!)) {
      try {
        await executeCliOperation(
          backend,
          config,
          [...argv],
          signal,
          onOutput,
          timeoutMs,
          argv[0] === process.execPath ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env,
          undefined,
          cwd,
        )
        return { code: 0, output: '' }
      } catch (error) {
        if (error instanceof CliOperationError && error.code === 'EXIT_CODE') return { code: 1, output: '' }
        throw error
      }
    }
    const control = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    control.throwIfAborted()
    const child = backend.spawn({
      argv: [...argv],
      cwd,
      env,
      signal: control,
      graceMs: config.graceMs,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    })
    const read = async (stream: typeof child.stdout) => {
      const chunks: Buffer[] = []
      let size = 0
      if (stream)
        for await (const chunk of stream) {
          size += chunk.length
          if (size > 1024 * 1024) throw new RangeError('Git 输出过长，已停止更新')
          chunks.push(chunk)
        }
      return Buffer.concat(chunks).toString('utf8')
    }
    const readers = [read(child.stdout), read(child.stderr)] as const
    const pending = Promise.all([child.done, ...readers])
    void pending.catch(() => undefined)
    let finished = false
    try {
      const [outcome, output, diagnostics] = await bounded(pending, control)
      control.throwIfAborted()
      finished = true
      if (diagnostics) onOutput(redactOutput(diagnostics).slice(-MAX_LOG_CHARS))
      return { code: outcome.exitCode, output }
    } finally {
      const cleanup = AbortSignal.timeout(config.graceMs + METADATA_EXIT_GRACE_MS)
      try {
        if (!finished) child.terminate()
        if (!(await bounded(child.waitForExit(cleanup), cleanup))) throw new ProcessCleanupUnconfirmedError()
        await bounded(Promise.allSettled([child.done, ...readers]), cleanup)
      } catch (cause) {
        child.terminate()
        throw new ProcessCleanupUnconfirmedError({ cause })
      }
    }
  }
}

interface Preconditions {
  blocked: CustomUpdateBlocked[]
  branch: string
  head?: string
  gitDir?: string
  error?: string
}

const BLOCKED_TEXT: Record<CustomUpdateBlocked, string> = {
  'no-repo': '未找到可更新的插件源码仓库',
  'no-upstream': '未配置可信的官方 upstream 远程',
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
  private cleanupUnconfirmed = false
  private checking = false
  private starting = false
  private readonly commands = new Set<Promise<CustomUpdateRunResult>>()
  get updating(): boolean {
    return this.starting || !!this.running || this.cleanupUnconfirmed
  }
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
    await Promise.allSettled([...this.commands, this.running])
  }

  private append(operation: CustomUpdateOperation | undefined, text: string): void {
    if (!operation || !text) return
    operation.log += redactOutput(text)
    if (operation.log.length > MAX_LOG_CHARS) operation.log = `…\n${operation.log.slice(2 - MAX_LOG_CHARS)}`
  }

  private async command(
    operation: CustomUpdateOperation | undefined,
    argv: readonly string[],
    timeoutMs: number,
    control: AbortSignal,
  ): Promise<CustomUpdateRunResult> {
    control.throwIfAborted()
    this.append(operation, '\n$ ' + argv.join(' ') + '\n')
    const task = this.runner(argv, this.repoRoot, control, timeoutMs, (text) => this.append(operation, text))
    this.commands.add(task)
    try {
      return await task
    } catch (error) {
      if (error instanceof ProcessCleanupUnconfirmedError) {
        this.cleanupUnconfirmed = true
        throw new Error('更新进程退出未确认，请检查仓库状态')
      }
      control.throwIfAborted()
      if (error instanceof RangeError && error.message === 'Git 输出过长，已停止更新') throw error
      throw new Error(argv[0] === 'git' ? 'Git 命令执行失败或超时' : '构建命令执行失败或超时')
    } finally {
      this.commands.delete(task)
    }
  }

  private async git(control: AbortSignal, ...args: string[]): Promise<string> {
    const result = await this.command(undefined, ['git', ...args], METADATA_TIMEOUT_MS, control)
    if (result.code !== 0) throw new Error('无法读取仓库状态')
    return result.output.trim()
  }

  private async preconditions(control: AbortSignal): Promise<Preconditions> {
    const blocked: CustomUpdateBlocked[] = []
    if (this.cleanupUnconfirmed)
      return { blocked: ['unavailable'], branch: '', error: '更新进程退出未确认，请检查仓库状态' }
    if (!this.repoAvailable) return { blocked: ['no-repo'], branch: '' }
    if (this.runner === unavailableRunner)
      return { blocked: ['unavailable'], branch: '', error: '插件更新运行环境不可用' }
    let branch = ''
    try {
      const info = await this.git(control, 'rev-parse', '--show-toplevel', '--absolute-git-dir', 'HEAD')
      const [root, gitDir, head, extra] = info.split(/\r?\n/)
      if (
        !root ||
        !gitDir ||
        !head ||
        extra ||
        !objectId.test(head) ||
        realpathSync(root) !== realpathSync(this.repoRoot)
      )
        return { blocked: ['no-repo'], branch }
      const ref = await this.command(
        undefined,
        ['git', 'symbolic-ref', '-q', 'HEAD'],
        METADATA_TIMEOUT_MS,
        control,
      )
      if (ref.code === 0 && /^refs\/heads\/[^\s]+$/.test(ref.output.trim()))
        branch = ref.output.trim().slice(11)
      else blocked.push('detached')
      const remote = await this.command(
        undefined,
        ['git', 'remote', 'get-url', '--all', 'upstream'],
        METADATA_TIMEOUT_MS,
        control,
      )
      if (remote.code !== 0 || !trustedRemote(remote.output, 'SuperWheel')) blocked.push('no-upstream')
      if (
        ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(
          (file) => existsSync(join(gitDir, file)),
        )
      )
        blocked.push('merge-in-progress')
      if (
        await this.git(
          control,
          'status',
          '--porcelain',
          '--untracked-files=normal',
          '--ignore-submodules=none',
        )
      )
        blocked.push('dirty')
      if (this.activeWork()) blocked.push('workers')
      return { blocked, branch, head, gitDir }
    } catch {
      control.throwIfAborted()
      return { blocked: ['unavailable'], branch }
    }
  }

  /** Only use objects advertised by upstream. Never import or resolve a local short tag. */
  private async discover(control: AbortSignal, operation?: CustomUpdateOperation) {
    const refs = await this.command(
      undefined,
      ['git', 'ls-remote', '--tags', '--refs', 'upstream'],
      GIT_TIMEOUT_MS,
      control,
    )
    if (refs.code !== 0) throw new Error('读取官方版本标签失败')
    const tags = new Map<string, string>()
    for (const line of refs.output.split(/\r?\n/)) {
      const [id, ref] = line.split('\t')
      if (id && objectId.test(id) && ref?.startsWith('refs/tags/')) tags.set(ref.slice(10), id)
    }
    const latest = selectLatestStableTag([...tags.keys()])
    if (!latest) throw new Error('没有找到官方版本标签')
    const fetched = await this.command(
      operation,
      [
        'git',
        'fetch',
        '--no-tags',
        '--no-write-fetch-head',
        '--no-recurse-submodules',
        '--refmap=',
        'upstream',
        'refs/tags/' + latest.tag,
      ],
      GIT_TIMEOUT_MS,
      control,
    )
    if (fetched.code !== 0) throw new Error('拉取 upstream 失败')
    const commit = await this.git(control, 'rev-parse', '--verify', tags.get(latest.tag) + '^{commit}')
    if (!objectId.test(commit)) throw new Error('读取官方版本标签失败')
    const ancestor = await this.command(
      undefined,
      ['git', 'merge-base', '--is-ancestor', commit, 'HEAD'],
      METADATA_TIMEOUT_MS,
      control,
    )
    if (ancestor.code !== 0 && ancestor.code !== 1) throw new Error('判断上游版本失败')
    this.latestTag = latest.tag
    this.latestVersion = latest.version
    this.updateAvailable = ancestor.code === 1
    this.previewConflictFiles = []
    this.checkedAt = Date.now()
    this.checkError = undefined
    return { ...latest, commit, available: this.updateAvailable }
  }

  private baseSnapshot(pre: Preconditions, currentVersion: string): CustomUpdateSnapshot {
    return {
      repoAvailable: this.repoAvailable && !pre.blocked.includes('no-repo'),
      repoRoot: this.repoRoot,
      branch: pre.branch,
      currentVersion,
      ...(this.latestTag ? { latestTag: this.latestTag } : {}),
      ...(this.latestVersion ? { latestVersion: this.latestVersion } : {}),
      updateAvailable: this.updateAvailable,
      checked: this.checkedAt !== undefined,
      ...(this.checkedAt !== undefined ? { checkedAt: this.checkedAt } : {}),
      conflictFiles: [...this.previewConflictFiles],
      blocked: pre.blocked,
      ...(pre.error || this.checkError ? { error: pre.error ?? this.checkError } : {}),
      ...(this.operation ? { operation: structuredClone(this.operation) } : {}),
    }
  }

  async snapshot(externalSignal?: AbortSignal): Promise<CustomUpdateSnapshot> {
    const control = this.control(externalSignal)
    control.throwIfAborted()
    const pre: Preconditions =
      this.starting || this.running || this.checking
        ? { blocked: ['busy'], branch: this.currentBranch }
        : await this.preconditions(control)
    return this.baseSnapshot(pre, packageVersion(this.repoRoot))
  }

  private resetCheck() {
    this.checkedAt = undefined
    this.updateAvailable = false
    this.latestTag = this.latestVersion = this.checkError = undefined
    this.previewConflictFiles = []
  }

  async check(externalSignal: AbortSignal): Promise<CustomUpdateSnapshot> {
    const control = this.control(externalSignal)
    control.throwIfAborted()
    if (this.updating || this.checking) throw new Error(BLOCKED_TEXT.busy)
    this.checking = true
    this.resetCheck()
    try {
      const pre = await this.preconditions(control)
      if (pre.blocked.some((reason) => ['no-repo', 'no-upstream', 'unavailable'].includes(reason)))
        return this.baseSnapshot(pre, packageVersion(this.repoRoot))
      const latest = await this.discover(control)
      if (latest.available) {
        const preview = await this.command(
          undefined,
          ['git', 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', latest.commit],
          60000,
          control,
        )
        if (preview.code === 1) this.previewConflictFiles = conflictFilesFrom(preview.output)
        else if (preview.code !== 0) throw new Error('合并预检失败')
      }
      const after = await this.preconditions(control)
      if (after.head !== pre.head || after.branch !== pre.branch || after.gitDir !== pre.gitDir)
        throw new Error('仓库状态或活动任务已变化，请重新检查')
      return this.baseSnapshot(after, packageVersion(this.repoRoot))
    } catch (error) {
      this.resetCheck()
      control.throwIfAborted()
      this.checkError = message(error)
      this.updateAvailable = false
      return this.baseSnapshot(await this.preconditions(control), packageVersion(this.repoRoot))
    } finally {
      this.checking = false
    }
  }

  async start(push: boolean, signal?: AbortSignal): Promise<CustomUpdateSnapshot> {
    if (this.updating || this.checking) throw new Error(BLOCKED_TEXT.busy)
    this.starting = true
    const control = this.control()
    try {
      const pre = await this.preconditions(this.control(signal))
      signal?.throwIfAborted()
      control.throwIfAborted()
      if (pre.blocked.length || !pre.gitDir || !pre.head) {
        if (pre.error) throw new Error(pre.error)
        throw new Error('现在不能更新插件：' + pre.blocked.map((reason) => BLOCKED_TEXT[reason]).join('、'))
      }
      const lock = join(pre.gitDir, 'cliworker-update.lock')
      try {
        mkdirSync(lock)
      } catch {
        throw new Error('无法获取插件更新锁，请检查仓库状态')
      }
      this.currentBranch = pre.branch
      const operation: CustomUpdateOperation = {
        id: randomUUID(),
        phase: 'running',
        step: 'fetching',
        push: push === true,
        conflictFiles: [],
        log: '',
        restartRequired: false,
        startedAt: Date.now(),
      }
      this.operation = operation
      const tracked = this.execute(operation, pre.branch, pre.head, pre.gitDir, control)
        .catch((error) => {
          if (operation.phase === 'running') {
            operation.phase = 'failed'
            operation.step = 'done'
            operation.error = message(error)
            this.append(operation, `\n${operation.error}\n`)
          }
        })
        .finally(() => {
          try {
            if (!this.cleanupUnconfirmed) rmdirSync(lock)
          } catch {
            this.append(operation, '无法释放插件更新锁，请检查仓库状态')
          }
          operation.finishedAt ??= Date.now()
          if (this.running === tracked) this.running = undefined
        })
      this.running = tracked
      return this.baseSnapshot({ ...pre, blocked: ['busy'] }, packageVersion(this.repoRoot))
    } finally {
      this.starting = false
    }
  }

  private async unchanged(branch: string, head: string, control: AbortSignal) {
    const pre = await this.preconditions(control)
    return !pre.blocked.length && pre.branch === branch && pre.head === head
  }

  private async execute(
    operation: CustomUpdateOperation,
    branch: string,
    original: string,
    gitDir: string,
    control: AbortSignal,
  ): Promise<void> {
    this.append(operation, '开始更新：' + branch + ' 分支合并 upstream 最新稳定版本\n')
    const latest = await this.discover(control, operation)
    operation.tag = latest.tag
    operation.toVersion = latest.version
    if (!(await this.unchanged(branch, original, control)))
      throw new Error('仓库状态或活动任务已变化，请重新检查')
    if (!latest.available) {
      operation.phase = 'success'
      operation.step = 'done'
      operation.alreadyUpToDate = true
      this.append(operation, '已是最新版本，无需合并。\n')
      return
    }

    operation.step = 'merging'
    let merged: CustomUpdateRunResult
    try {
      merged = await this.command(
        operation,
        [
          'git',
          'merge',
          '--no-squash',
          '--commit',
          '--ff',
          '--no-edit',
          '--no-autostash',
          '--no-overwrite-ignore',
          latest.commit,
        ],
        GIT_TIMEOUT_MS,
        control,
      )
    } catch (error) {
      await this.abortMerge(operation, branch, original, latest.commit)
      throw error
    }
    if (merged.code !== 0) {
      const aborted = await this.abortMerge(operation, branch, original, latest.commit)
      this.previewConflictFiles = [...operation.conflictFiles]
      this.checkedAt = undefined
      this.updateAvailable = false
      operation.phase = operation.conflictFiles.length ? 'conflict' : 'failed'
      operation.step = 'done'
      operation.error = operation.phase === 'conflict' ? '合并官方版本时发生冲突' : '合并官方版本失败'
      operation.error += aborted ? '，已中止合并' : '，请检查仓库状态'
      if (/gpg failed to sign|failed to sign the data|signing failed/i.test(operation.log))
        this.append(operation, '\n提交签名失败，请检查本机签名配置后重试。\n')
      return
    }
    const lib = join(this.repoRoot, 'lib')
    const backup = join(gitDir, 'cliworker-lib-' + operation.id)
    let saved = false
    let building = false
    let head: string | undefined
    const mergedHead = async (signal: AbortSignal) => {
      const [id, ...parents] = (await this.git(signal, 'rev-list', '--parents', '-n', '1', 'HEAD')).split(' ')
      if (
        id &&
        objectId.test(id) &&
        (id === latest.commit ||
          (parents.length === 2 && parents[0] === original && parents[1] === latest.commit))
      )
        return id
      throw new Error('仓库状态或活动任务已变化，请重新检查')
    }
    try {
      head = await mergedHead(control)
      if (!(await this.unchanged(branch, head, control)))
        throw new Error('仓库状态或活动任务已变化，请重新检查')
      operation.step = 'building'
      const info = lstatSync(lib, { throwIfNoEntry: false })
      if (info) {
        if (!info.isDirectory()) throw new Error('无法备份插件构建目录')
        renameSync(lib, backup)
        saved = true
      }
      building = true
      const built = await this.command(
        operation,
        [process.execPath, 'scripts/build.mjs'],
        BUILD_TIMEOUT_MS,
        control,
      )
      if (
        built.code !== 0 ||
        !lstatSync(lib, { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(join(lib, 'build-complete.patch.yml'), { throwIfNoEntry: false })?.isFile()
      )
        throw new Error('构建失败')
    } catch (error) {
      const cleanup = AbortSignal.timeout(METADATA_TIMEOUT_MS)
      let restored = false
      let outputRestored = !building
      if (building && !this.cleanupUnconfirmed) {
        try {
          if (lstatSync(lib, { throwIfNoEntry: false })) renameSync(lib, backup + '-failed')
          if (saved) renameSync(backup, lib)
          saved = false
          outputRestored = true
          rmSync(backup + '-failed', { recursive: true, force: true })
        } catch {
          this.append(operation, '构建目录恢复或清理失败，请检查备份\n')
        }
      }
      try {
        if (!this.cleanupUnconfirmed) {
          head ??= await mergedHead(cleanup)
          if (await this.unchanged(branch, head, cleanup)) {
            const reset = await this.command(
              operation,
              ['git', 'reset', '--keep', original],
              METADATA_TIMEOUT_MS,
              cleanup,
            )
            restored = reset.code === 0 && (await this.unchanged(branch, original, cleanup))
          }
        }
      } catch {
        /* Leave an uncertain checkout for manual recovery. */
      }
      this.append(operation, message(error) + '\n')
      if (saved) this.append(operation, '保留插件备份：' + backup + '\n')
      if (!restored || !outputRestored) {
        this.resetCheck()
        this.checkError = '构建失败；未确认安全回退，请检查仓库状态'
        throw new Error(this.checkError)
      }
      throw new Error('构建失败；已回退到合并前的提交')
    }
    if (saved) {
      try {
        rmSync(backup, { recursive: true, force: true })
      } catch {
        this.append(operation, '未能删除插件备份：' + backup + '\n')
      }
    }
    this.updateAvailable = false
    if (operation.push) {
      operation.step = 'pushing'
      try {
        const url = await this.git(control, 'remote', 'get-url', '--push', '--all', 'origin')
        if (!trustedRemote(url, 'FinZhang')) operation.pushError = 'origin 推送地址不是指定 fork，已跳过推送'
        else if (!(await this.unchanged(branch, head, control)))
          operation.pushError = '仓库状态或活动任务已变化，已跳过推送'
        else {
          const pushed = await this.command(
            operation,
            [
              'git',
              'push',
              '--no-follow-tags',
              '--recurse-submodules=no',
              'origin',
              head + ':refs/heads/' + branch,
            ],
            GIT_TIMEOUT_MS,
            control,
          )
          if (pushed.code === 0) operation.pushed = true
          else operation.pushError = '推送到 origin 失败'
        }
      } catch {
        operation.pushError = this.cleanupUnconfirmed
          ? '推送进程退出未确认，已保留更新锁'
          : control.aborted
            ? '推送已取消，远端状态待核实'
            : '推送到 origin 失败'
      }
    }
    operation.phase = 'success'
    operation.step = 'done'
    operation.restartRequired = true
    this.append(operation, '\n更新完成：' + latest.tag + '。请完全退出并重新启动 DSH 后生效。\n')
  }

  private async abortMerge(
    operation: CustomUpdateOperation,
    branch: string,
    original: string,
    commit: string,
  ) {
    const cleanup = AbortSignal.timeout(METADATA_TIMEOUT_MS)
    try {
      const state = await this.preconditions(cleanup)
      if (
        state.branch !== branch ||
        state.head !== original ||
        !state.blocked.includes('merge-in-progress') ||
        (await this.git(cleanup, 'rev-parse', '--verify', 'MERGE_HEAD')) !== commit
      )
        return false
      try {
        const diff = await this.command(
          undefined,
          ['git', 'diff', '--name-only', '-z', '--diff-filter=U'],
          METADATA_TIMEOUT_MS,
          cleanup,
        )
        if (diff.code === 0) operation.conflictFiles = [...new Set(diff.output.split('\0').filter(Boolean))]
      } finally {
        if (!this.cleanupUnconfirmed) {
          const abort = await this.command(
            operation,
            ['git', 'merge', '--abort'],
            METADATA_TIMEOUT_MS,
            cleanup,
          )
          if (abort.code !== 0) throw new Error('中止合并失败')
        }
      }
      return true
    } catch {
      return false
    }
  }
}

async function unavailableRunner(): Promise<CustomUpdateRunResult> {
  throw new Error('插件更新运行环境不可用')
}
