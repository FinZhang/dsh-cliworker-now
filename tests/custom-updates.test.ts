/** 真实本地 Git 仓库与真实命令执行（无网络）；构建脚本与远程仓库为合成的测试夹具。 */
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { Readable } from 'node:stream'
import {
  ProcessCleanupUnconfirmedError,
  type ProcessBackend,
  type RuntimeConfig,
} from '../src/host/process.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createRunner,
  CustomUpdateManager,
  conflictFilesFrom,
  selectLatestStableTag,
  type CustomUpdateRunner,
} from '../src/host/custom-updates.ts'

const roots: string[] = []
const managers: CustomUpdateManager[] = []

const runner: CustomUpdateRunner = (argv, cwd, signal, _timeoutMs, onOutput) =>
  new Promise((resolve, reject) => {
    // Only simulate the configured identities. All transport still goes to local bare repos.
    if (argv[1] === 'remote' && argv[2] === 'get-url') {
      const owner = argv.at(-1) === 'origin' ? 'FinZhang' : 'SuperWheel'
      resolve({ code: 0, output: 'https://github.com/' + owner + '/dsh-cliworker-now.git' })
      return
    }
    const [file, ...args] = argv
    const child = spawn(file!, args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      signal,
      windowsHide: true,
    })
    let output = ''
    const publish = (chunk: Buffer) => {
      const text = chunk.toString()
      output += text
      onOutput(text)
    }
    child.stdout.on('data', publish)
    child.stderr.on('data', publish)
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output }))
  })

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim()
}

function configure(repo: string): void {
  git(repo, ['config', 'user.name', 'Synthetic'])
  git(repo, ['config', 'user.email', 'synthetic@example.invalid'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  git(repo, ['config', 'core.autocrlf', 'false'])
}

interface Fixture {
  root: string
  repo: string
  official: string
  origin: string
  upstream: string
}

function fixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'custom-updates-synthetic-')))
  roots.push(root)
  const upstream = join(root, 'upstream.git')
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  const official = join(root, 'official')
  git(root, ['init', '--bare', upstream])
  git(root, ['init', '--bare', origin])
  git(root, ['init', '-b', 'main', repo])
  configure(repo)
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'dsh-cliworker-now', version: '0.9.8' }))
  writeFileSync(join(repo, '.gitignore'), '/lib/\n')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  writeFileSync(
    join(repo, 'scripts', 'build.mjs'),
    [
      "import { mkdirSync, writeFileSync } from 'node:fs'",
      "mkdirSync('lib')",
      "writeFileSync('lib/build-complete.patch.yml', 'synthetic')",
      "if (process.env.CUSTOM_UPDATE_TEST_FAIL === '1') { console.error('synthetic build failure'); process.exit(1) }",
      "if (process.env.CUSTOM_UPDATE_TEST_MARKER) writeFileSync(process.env.CUSTOM_UPDATE_TEST_MARKER, 'built')",
      '',
    ].join('\n'),
  )
  writeFileSync(join(repo, 'a.txt'), 'base\n')
  writeFileSync(join(repo, 'b.txt'), 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'base'])
  git(repo, ['tag', 'v1.0.0'])
  git(repo, ['remote', 'add', 'origin', origin])
  git(repo, ['remote', 'add', 'upstream', upstream])
  git(repo, ['push', 'origin', 'main'])
  git(repo, ['push', 'origin', 'v1.0.0'])
  git(repo, ['push', 'upstream', 'main'])
  git(repo, ['push', 'upstream', 'v1.0.0'])
  git(root, ['clone', '-b', 'main', upstream, official])
  configure(official)
  git(official, ['config', 'core.autocrlf', 'false'])
  return { root, repo, official, origin, upstream }
}

function publishOfficial(f: Fixture, tag: string, edit: () => void): void {
  edit()
  git(f.official, ['add', '-A'])
  git(f.official, ['commit', '-m', `official ${tag}`])
  git(f.official, ['tag', tag])
  git(f.official, ['push', 'origin', 'main', '--tags'])
}

function manager(f: Fixture, active = () => false): CustomUpdateManager {
  const m = new CustomUpdateManager({ repoRoot: f.repo, activeWork: active, runner })
  managers.push(m)
  return m
}

async function settle(m: CustomUpdateManager) {
  for (let i = 0; i < 400; i += 1) {
    const snapshot = await m.snapshot()
    if (!snapshot.operation || snapshot.operation.phase !== 'running') return snapshot
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('custom update did not settle')
}

afterEach(async () => {
  for (const m of managers.splice(0)) await m.close()
  delete process.env.CUSTOM_UPDATE_TEST_FAIL
  delete process.env.CUSTOM_UPDATE_TEST_MARKER
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('stable tag and conflict parsing', () => {
  it('selects the newest stable semver tag and ignores prereleases', () => {
    expect(selectLatestStableTag(['v0.9.8', 'v0.9.10', 'v1.0.0-rc.1', '1.2.3', 'latest', ''])).toEqual({
      tag: '1.2.3',
      version: '1.2.3',
    })
    expect(
      selectLatestStableTag(['v1.0.0-rc.1', 'nightly', 'v2.0.0+meta', 'vv3.0.0', '--help']),
    ).toBeUndefined()
  })

  it('drops git object ids and conflict annotations from conflict paths', () => {
    expect(
      conflictFilesFrom(
        [
          '6f8a2c4f5e6d7c8b9a0b1c2d3e4f5a6b7c8d9e0f',
          'CONFLICT (content): Merge conflict in b.txt',
          '',
          'b.txt',
          'b.txt',
          'src/a.ts',
        ].join('\n'),
      ),
    ).toEqual(['b.txt', 'src/a.ts'])
  })
})

describe('custom update manager', () => {
  it('checks upstream and merges the newest stable tag, then runs the build', async () => {
    const f = fixture()
    publishOfficial(f, 'v1.1.0', () => writeFileSync(join(f.official, 'a.txt'), 'official\n'))
    writeFileSync(join(f.repo, 'custom.txt'), 'custom\n')
    git(f.repo, ['add', 'custom.txt'])
    git(f.repo, ['commit', '-m', 'custom work'])
    const marker = join(f.root, 'built.marker')
    process.env.CUSTOM_UPDATE_TEST_MARKER = marker
    const m = manager(f)

    const checked = await m.check(new AbortController().signal)
    expect(checked).toMatchObject({
      repoAvailable: true,
      branch: 'main',
      latestTag: 'v1.1.0',
      updateAvailable: true,
      blocked: [],
    })

    const started = await m.start(false)
    expect(started.operation?.phase).toBe('running')
    const done = await settle(m)
    expect(done.operation?.phase).toBe('success')
    expect(done.operation?.restartRequired).toBe(true)
    expect(done.operation?.push).toBe(false)
    expect(done.operation?.pushed).toBeUndefined()
    expect(readFileSync(join(f.repo, 'a.txt'), 'utf8')).toBe('official\n')
    expect(readFileSync(join(f.repo, 'custom.txt'), 'utf8')).toBe('custom\n')
    expect(existsSync(marker)).toBe(true)
    expect(git(f.repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/)).toHaveLength(3)
    expect(git(f.repo, ['status', '--porcelain'])).toBe('')
  })

  it('pushes the custom branch only when requested', async () => {
    const f = fixture()
    publishOfficial(f, 'v1.1.0', () => writeFileSync(join(f.official, 'a.txt'), 'official\n'))
    const m = manager(f)
    await m.check(new AbortController().signal)
    const started = await m.start(true)
    expect(started.operation?.phase).toBe('running')
    const done = await settle(m)
    expect(done.operation?.phase).toBe('success')
    expect(done.operation?.pushed).toBe(true)
    expect(git(f.origin, ['rev-parse', 'main'])).toBe(git(f.repo, ['rev-parse', 'HEAD']))
  })

  it('reports conflicting files, aborts the merge and leaves the work tree clean', async () => {
    const f = fixture()
    writeFileSync(join(f.repo, 'b.txt'), 'custom edit\n')
    git(f.repo, ['add', 'b.txt'])
    git(f.repo, ['commit', '-m', 'custom b'])
    const before = git(f.repo, ['rev-parse', 'HEAD'])
    publishOfficial(f, 'v1.1.0', () => writeFileSync(join(f.official, 'b.txt'), 'official edit\n'))
    const m = manager(f)

    const checked = await m.check(new AbortController().signal)
    expect(checked.updateAvailable).toBe(true)
    expect(checked.conflictFiles).toContain('b.txt')

    const started = await m.start(false)
    expect(started.operation?.phase).toBe('running')
    const done = await settle(m)
    expect(done.operation?.phase).toBe('conflict')
    expect(done.operation?.conflictFiles).toContain('b.txt')
    expect(done.operation?.error).toContain('已中止合并')
    expect(git(f.repo, ['rev-parse', 'HEAD'])).toBe(before)
    expect(readFileSync(join(f.repo, 'b.txt'), 'utf8')).toBe('custom edit\n')
    expect(git(f.repo, ['status', '--porcelain'])).toBe('')
    expect(() => git(f.repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).toThrow()
  })

  it('rolls back the merge commit when the build fails', async () => {
    const f = fixture()
    publishOfficial(f, 'v1.1.0', () => {
      writeFileSync(join(f.official, 'a.txt'), 'official\n')
      writeFileSync(join(f.official, 'new.txt'), 'official new\n')
    })
    const m = manager(f)
    await m.check(new AbortController().signal)
    const before = git(f.repo, ['rev-parse', 'HEAD'])
    process.env.CUSTOM_UPDATE_TEST_FAIL = '1'
    const started = await m.start(false)
    expect(started.operation?.phase).toBe('running')
    const done = await settle(m)
    expect(done.operation?.phase).toBe('failed')
    expect(done.operation?.error).toContain('构建失败')
    expect(done.operation?.error).toContain('已回退到合并前的提交')
    expect(git(f.repo, ['rev-parse', 'HEAD'])).toBe(before)
    expect(readFileSync(join(f.repo, 'a.txt'), 'utf8')).toBe('base\n')
    expect(existsSync(join(f.repo, 'new.txt'))).toBe(false)
    expect(git(f.repo, ['status', '--porcelain'])).toBe('')
  })

  it('blocks updates for dirty work trees and running CLI work', async () => {
    const f = fixture()
    const before = git(f.repo, ['rev-parse', 'HEAD'])
    writeFileSync(join(f.repo, 'dirty.txt'), 'untracked\n')
    const m = manager(f, () => true)
    const snapshot = await m.snapshot()
    expect(snapshot.blocked).toEqual(['dirty', 'workers'])
    await expect(m.start(false)).rejects.toThrow('现在不能更新插件')
    expect(git(f.repo, ['rev-parse', 'HEAD'])).toBe(before)
  })
})

// 模拟 Git 和构建，全程不启动子进程。只有互斥锁和 MERGE_HEAD 使用临时文件。
describe('simulated update boundaries', () => {
  const original = 'a'.repeat(40),
    target = 'b'.repeat(40)
  const official = 'https://github.com/SuperWheel/dsh-cliworker-now.git'
  function simulate() {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'simulated-update-')))
    roots.push(repo)
    const dir = join(repo, '.git')
    mkdirSync(dir)
    mkdirSync(join(repo, 'lib'))
    writeFileSync(join(repo, 'lib', 'build-complete.patch.yml'), 'previous')
    const state = {
      head: original,
      dirty: false,
      workers: false,
      upstream: official,
      origin: official.replace('SuperWheel', 'FinZhang'),
      fail: false,
      edit: false,
      conflict: false,
      ancestor: false,
      failPush: false,
      lateWorker: false,
      revisionError: false,
      missingMarker: false,
      changedDuringPreview: false,
      diffCleanup: false,
      unconfirmed: false,
      pushCleanup: false,
    }
    const calls: string[][] = []
    const run: CustomUpdateRunner = async (argv, _cwd, _signal, _timeout, publish) => {
      calls.push([...argv])
      const result = (output = '', code = 0) => ({ output, code })
      switch (argv[1]) {
        case 'rev-parse':
          return result(argv.includes('--show-toplevel') ? [repo, dir, state.head].join('\n') : target)
        case 'symbolic-ref':
          return result('refs/heads/custom')
        case 'remote':
          return result(argv.at(-1) === 'origin' ? state.origin : state.upstream)
        case 'status':
          return result(state.dirty ? ' M edit' : '')
        case 'ls-remote':
          return result(target + '\trefs/tags/v1.2.3\n' + original + '\trefs/tags/v9.0.0-rc.1')
        case 'fetch':
          state.workers = state.lateWorker
          return result()
        case 'merge-base':
          return result('', state.ancestor ? 0 : 1)
        case 'merge-tree':
          if (state.changedDuringPreview) state.head = target
          return result()
        case 'merge':
          if (argv.includes('--abort')) {
            rmSync(join(dir, 'MERGE_HEAD'))
            return result()
          }
          if (state.conflict) {
            writeFileSync(join(dir, 'MERGE_HEAD'), target)
            return result('', 1)
          }
          state.head = target
          return result()
        case 'diff':
          if (state.diffCleanup) throw new ProcessCleanupUnconfirmedError()
          return result('目录/文件.txt\0token=example.txt\0')
        case 'rev-list':
          if (state.revisionError) {
            state.revisionError = false
            throw new Error('simulated metadata error')
          }
          return result(target + ' ' + original)
        case 'scripts/build.mjs':
          mkdirSync(join(repo, 'lib'))
          if (!state.missingMarker) writeFileSync(join(repo, 'lib', 'build-complete.patch.yml'), 'new')
          if (state.unconfirmed) throw new ProcessCleanupUnconfirmedError()
          publish('x'.repeat(20000) + '\npassword=private-value\n')
          state.dirty = state.edit
          return result('', state.fail ? 1 : 0)
        case 'reset':
          state.head = original
          return result()
        case 'push':
          if (state.pushCleanup) throw new ProcessCleanupUnconfirmedError()
          if (state.failPush) throw new Error('token=secret')
          return result()
        default:
          throw new Error('Unexpected command ' + argv.join(' '))
      }
    }
    const create = () => {
      const m = new CustomUpdateManager({ repoRoot: repo, runner: run, activeWork: () => state.workers })
      managers.push(m)
      return m
    }
    return { m: create(), state, calls, dir }
  }
  it('keeps the lock and stops repository commands on unconfirmed simulated diff exit', async () => {
    const { m, state, dir, calls } = simulate()
    state.conflict = state.diffCleanup = true
    await m.start(false)
    expect((await settle(m)).operation?.phase).toBe('failed')
    expect(calls.at(-1)?.[1]).toBe('diff')
    expect(existsSync(join(dir, 'cliworker-update.lock'))).toBe(true)
    expect(m.updating).toBe(true)
  })
  it('preserves an unavailable simulated runner diagnostic', async () => {
    const { dir } = simulate()
    const m = new CustomUpdateManager({ repoRoot: join(dir, '..'), activeWork: () => false })
    expect((await m.snapshot()).error).toBe('插件更新运行环境不可用')
    await expect(m.start(false)).rejects.toThrow('插件更新运行环境不可用')
    await m.close()
  })
  it('invalidates a simulated preview if the checkout changes during merge-tree', async () => {
    const { m, state } = simulate()
    state.changedDuringPreview = true
    expect(await m.check(new AbortController().signal)).toMatchObject({
      checked: false,
      updateAvailable: false,
      error: expect.stringContaining('重新检查'),
    })
  })
  it('rejects an incomplete first build and removes its partial output before rollback', async () => {
    const { m, state, calls, dir } = simulate()
    const lib = join(dir, '..', 'lib')
    rmSync(lib, { recursive: true })
    state.missingMarker = true
    await m.start(true)
    expect((await settle(m)).operation?.phase).toBe('failed')
    expect(existsSync(lib)).toBe(false)
    expect(state.head).toBe(original)
    expect(calls.some((args) => args[1] === 'push')).toBe(false)
  })
  it('recovers the original commit if post-merge validation throws', async () => {
    const { m, state, calls } = simulate()
    state.revisionError = true
    await m.start(false)
    expect((await settle(m)).operation?.phase).toBe('failed')
    expect(state.head).toBe(original)
    expect(calls.some((a) => a[1] === 'scripts/build.mjs')).toBe(false)
  })
  it.each(['success', 'failure', 'unconfirmed'])('protects lib on %s', async (mode) => {
    const { m, state, dir } = simulate()
    state.fail = mode === 'failure'
    state.unconfirmed = mode === 'unconfirmed'
    const start = await m.start(false)
    const done = await settle(m)
    expect(readFileSync(join(dir, '..', 'lib', 'build-complete.patch.yml'), 'utf8')).toBe(
      state.fail ? 'previous' : 'new',
    )
    expect(existsSync(join(dir, 'cliworker-lib-' + start.operation!.id))).toBe(state.unconfirmed)
    expect(existsSync(join(dir, 'cliworker-update.lock'))).toBe(state.unconfirmed)
    if (state.unconfirmed) {
      expect(done.checked).toBe(false)
      expect(m.updating).toBe(true)
      expect((await m.snapshot()).blocked).toEqual(['unavailable'])
    }
  })
  it('retains the lock and reports push cleanup uncertainty', async () => {
    const { m, state, dir } = simulate()
    state.pushCleanup = true
    await m.start(true)
    expect((await settle(m)).operation?.pushError).toContain('保留更新锁')
    expect(existsSync(join(dir, 'cliworker-update.lock'))).toBe(true)
  })
  it('cancels and drains metadata commands before close returns', async () => {
    let exited = false
    const m = new CustomUpdateManager({
      repoRoot: process.cwd(),
      activeWork: () => false,
      runner: async (_args, _cwd, signal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        )
        await new Promise((resolve) => setTimeout(resolve, 10))
        exited = true
        throw new Error('cancelled')
      },
    })
    const check = expect(m.check(new AbortController().signal)).rejects.toThrow()
    await m.close()
    expect(exited).toBe(true)
    await check
  })
  it('pins the advertised object and bounds logs, without pushing by default', async () => {
    const { m, calls } = simulate()
    const check = m.check(new AbortController().signal)
    expect((await m.snapshot()).blocked).toContain('busy')
    await expect(m.start(false)).rejects.toThrow('已有插件更新')
    expect(await check).toMatchObject({ latestTag: 'v1.2.3', updateAvailable: true })
    await m.start(false)
    const { operation } = await settle(m)
    expect(operation?.phase).toBe('success')
    expect(operation?.log.length).toBeLessThanOrEqual(16384)
    expect(operation?.log).not.toContain('private-value')
    expect(calls.find((a) => a[1] === 'merge')?.at(-1)).toBe(target)
    expect(calls.some((a) => a[1] === 'push' || a[1] === 'tag')).toBe(false)
  })
  it('rejects wrong upstream and concurrent starts, including a repository lock', async () => {
    const { m, state, dir, calls } = simulate()
    state.upstream = state.origin
    expect((await m.check(new AbortController().signal)).blocked).toContain('no-upstream')
    expect(calls.some((a) => a[1] === 'ls-remote')).toBe(false)
    state.upstream = official
    mkdirSync(join(dir, 'cliworker-update.lock'))
    const first = m.start(false)
    expect((await m.snapshot()).blocked).toContain('busy')
    await expect(m.start(false)).rejects.toThrow('已有插件更新')
    await expect(first).rejects.toThrow('更新锁')
  })
  it('does not merge when a Worker becomes active during fetch', async () => {
    const { m, state, calls } = simulate()
    state.lateWorker = true
    await m.start(true)
    expect((await settle(m)).operation?.phase).toBe('failed')
    expect(calls.some((a) => a[1] === 'merge')).toBe(false)
  })
  it('does not build or push an ancestor', async () => {
    const { m, state, calls } = simulate()
    state.ancestor = true
    await m.start(true)
    expect((await settle(m)).operation?.alreadyUpToDate).toBe(true)
    expect(calls.some((a) => a[0] === process.execPath || a[1] === 'push')).toBe(false)
  })
  it('aborts only the matching merge and skips the build', async () => {
    const { m, state, calls, dir } = simulate()
    state.conflict = true
    await m.start(true)
    expect((await settle(m)).operation).toMatchObject({
      phase: 'conflict',
      conflictFiles: ['目录/文件.txt', 'token=example.txt'],
    })
    expect((await m.snapshot()).updateAvailable).toBe(false)
    expect(existsSync(join(dir, 'MERGE_HEAD'))).toBe(false)
    expect(calls.some((a) => a[0] === process.execPath)).toBe(false)
  })
  it.each([true, false])('guards rollback when modified=%s', async (edit) => {
    const { m, state, calls } = simulate()
    state.fail = true
    state.edit = edit
    await m.start(true)
    expect((await settle(m)).operation?.phase).toBe('failed')
    expect(calls.find((a) => a[1] === 'reset')).toEqual(
      edit ? undefined : ['git', 'reset', '--keep', original],
    )
    expect(calls.some((a) => a[1] === 'push')).toBe(false)
  })
  it.each([true, false])('keeps local success on push exception or unsafe destination=%s', async (unsafe) => {
    const { m, state, calls } = simulate()
    state.failPush = true
    if (unsafe) state.origin += '\n' + official
    await m.start(true)
    const { operation } = await settle(m)
    expect(operation?.phase).toBe('success')
    expect(operation?.pushError).toBeTruthy()
    expect(calls.find((a) => a[1] === 'push')?.at(-1)).toBe(
      unsafe ? undefined : target + ':refs/heads/custom',
    )
  })
})

it('keeps Git machine bytes separate from warnings and redacted diagnostics', async () => {
  const paths = '目录/secret=original\0'.repeat(6000)
  const bytes = Buffer.from(paths)
  const backend = {
    spawn: () => ({
      stdout: Readable.from([bytes.subarray(0, 1), bytes.subarray(1)]),
      stderr: Readable.from([Buffer.from('warning: token=private\n')]),
      done: Promise.resolve({ exitCode: 1 }),
      waitForExit: async () => true,
    }),
  } as unknown as ProcessBackend
  const run = createRunner(backend, { graceMs: 100 } as RuntimeConfig)
  let log = ''
  expect(
    await run(['git', 'diff', '-z'], '/SIMULATED', new AbortController().signal, 2000, (text) => {
      log += text
    }),
  ).toEqual({ code: 1, output: paths })
  expect(log).toContain('warning:')
  expect(log).not.toContain('private')
  expect(conflictFilesFrom('a'.repeat(40) + '\0目录/甲\0另一个\n文件\0')).toEqual(['目录/甲', '另一个\n文件'])
})
