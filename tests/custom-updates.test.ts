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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CustomUpdateManager,
  conflictFilesFrom,
  selectLatestStableTag,
  type CustomUpdateRunner,
} from '../src/host/custom-updates.ts'

const roots: string[] = []
const managers: CustomUpdateManager[] = []

const runner: CustomUpdateRunner = (argv, cwd, signal, _timeoutMs, onOutput) =>
  new Promise((resolve, reject) => {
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
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  writeFileSync(
    join(repo, 'scripts', 'build.mjs'),
    [
      "import { writeFileSync } from 'node:fs'",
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
    expect(selectLatestStableTag(['v1.0.0-rc.1', 'nightly'])).toBeUndefined()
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
