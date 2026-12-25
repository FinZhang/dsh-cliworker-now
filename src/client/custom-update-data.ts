import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  CUSTOM_UPDATE_BLOCKED,
  CUSTOM_UPDATE_PHASES,
  CUSTOM_UPDATE_STEPS,
  type CustomUpdateOperation,
  type CustomUpdateSnapshot,
} from '../shared/custom-update.ts'
import { operationMessage } from './operation-error.ts'
import { t } from './i18n.ts'
import { value, type API } from './workers.ts'

export interface CustomUpdateData {
  snapshot?: CustomUpdateSnapshot
  supported: boolean
  loading: boolean
  error?: string
  pending?: 'check' | 'update'
  retry(): void
  check(): Promise<void>
  start(push: boolean): Promise<void>
}

const record = (input: unknown): input is Record<string, unknown> =>
  typeof input === 'object' && input !== null && !Array.isArray(input)
class InvalidCustomUpdateSnapshot extends Error {}
const validTime = (value: unknown) => typeof value === 'number' && Number.isFinite(new Date(value).getTime())
const validOperation = (input: unknown): input is CustomUpdateOperation =>
  record(input) &&
  typeof input.id === 'string' &&
  typeof input.phase === 'string' &&
  CUSTOM_UPDATE_PHASES.has(input.phase) &&
  typeof input.step === 'string' &&
  CUSTOM_UPDATE_STEPS.has(input.step) &&
  typeof input.push === 'boolean' &&
  Array.isArray(input.conflictFiles) &&
  input.conflictFiles.every((file) => typeof file === 'string') &&
  typeof input.log === 'string' &&
  typeof input.restartRequired === 'boolean' &&
  validTime(input.startedAt) &&
  ['tag', 'toVersion', 'error', 'pushError'].every(
    (key) => input[key] === undefined || typeof input[key] === 'string',
  ) &&
  ['alreadyUpToDate', 'pushed'].every((key) => input[key] === undefined || typeof input[key] === 'boolean') &&
  (input.finishedAt === undefined || validTime(input.finishedAt))

export function parseCustomUpdateSnapshot(raw: string): CustomUpdateSnapshot {
  let next: unknown
  try {
    next = JSON.parse(raw)
  } catch {
    next = undefined
  }
  const valid =
    record(next) &&
    typeof next.repoAvailable === 'boolean' &&
    typeof next.repoRoot === 'string' &&
    typeof next.branch === 'string' &&
    typeof next.currentVersion === 'string' &&
    typeof next.updateAvailable === 'boolean' &&
    typeof next.checked === 'boolean' &&
    Array.isArray(next.conflictFiles) &&
    next.conflictFiles.every((file) => typeof file === 'string') &&
    Array.isArray(next.blocked) &&
    next.blocked.every((reason) => CUSTOM_UPDATE_BLOCKED.has(reason)) &&
    (next.latestTag === undefined || typeof next.latestTag === 'string') &&
    (next.latestVersion === undefined || typeof next.latestVersion === 'string') &&
    (next.checkedAt === undefined || validTime(next.checkedAt)) &&
    (next.error === undefined || typeof next.error === 'string') &&
    (next.operation === undefined || validOperation(next.operation))
  if (!valid) throw new InvalidCustomUpdateSnapshot(t('收到无效的插件更新状态，请重试'))
  return next as unknown as CustomUpdateSnapshot
}

interface State {
  session: string
  snapshot?: CustomUpdateSnapshot
  error?: string
  loading: boolean
}

export function useCustomUpdateData(api: API, sessionId: string): CustomUpdateData {
  const service = api.cliworker
  const supported = [
    service.customUpdateSnapshot,
    service.checkCustomUpdate,
    service.startCustomUpdate,
  ].every((method) => typeof method === 'function')
  const [state, setState] = useState<State>({ session: sessionId, loading: supported })
  const [pending, setPending] = useState<'check' | 'update'>()
  const [attempt, setAttempt] = useState(0)
  const pendingRef = useRef<'check' | 'update' | undefined>(undefined)
  const lifetime = useRef<AbortController | undefined>(undefined)

  const accept = useCallback((session: string, snapshot: CustomUpdateSnapshot) => {
    setState((old) => (old.session === session ? { session, snapshot, loading: false } : old))
  }, [])
  const fail = useCallback((session: string, error: unknown) => {
    const message = operationMessage(error)
    setState((old) => (old.session === session ? { ...old, error: message, loading: false } : old))
  }, [])

  // Load the local repository state, then check upstream tags once when the page opens.
  useEffect(() => {
    pendingRef.current = undefined
    setPending(undefined)
    if (!supported) {
      setState({ session: sessionId, loading: false })
      return
    }
    let alive = true
    const controller = new AbortController()
    lifetime.current = controller
    setState({ session: sessionId, loading: true })
    void (async () => {
      try {
        const initial = parseCustomUpdateSnapshot(
          value(await service.customUpdateSnapshot!(sessionId, controller.signal)),
        )
        if (!alive) return
        accept(sessionId, initial)
        if (
          !initial.repoAvailable ||
          initial.operation?.phase === 'running' ||
          initial.blocked.some((reason) => ['busy', 'unavailable', 'no-upstream'].includes(reason))
        )
          return
        pendingRef.current = 'check'
        setPending('check')
        try {
          const checked = parseCustomUpdateSnapshot(
            value(await service.checkCustomUpdate!(sessionId, controller.signal)),
          )
          if (alive) accept(sessionId, checked)
        } catch (error) {
          if (alive && !controller.signal.aborted) fail(sessionId, error)
        } finally {
          if (alive && pendingRef.current === 'check') {
            pendingRef.current = undefined
            setPending(undefined)
          }
        }
      } catch (error) {
        if (alive) fail(sessionId, error)
      }
    })()
    return () => {
      alive = false
      controller.abort()
      if (pendingRef.current === 'check') pendingRef.current = undefined
    }
  }, [api, service, sessionId, supported, attempt, accept, fail])

  const running =
    state.session === sessionId &&
    (state.snapshot?.operation?.phase === 'running' || !!state.snapshot?.blocked.includes('busy'))
  useEffect(() => {
    if (!supported || !running) return
    let alive = true
    let inFlight = false
    let controller: AbortController | undefined
    const timer = setInterval(() => {
      if (inFlight) return
      inFlight = true
      controller = new AbortController()
      void (async () => {
        try {
          const snapshot = parseCustomUpdateSnapshot(
            value(await service.customUpdateSnapshot!(sessionId, controller!.signal)),
          )
          if (alive) accept(sessionId, snapshot)
        } catch (error) {
          if (alive) fail(sessionId, error)
        } finally {
          inFlight = false
        }
      })()
    }, 700)
    return () => {
      alive = false
      clearInterval(timer)
      controller?.abort()
    }
  }, [api, service, sessionId, supported, running, accept, fail])

  const request = useCallback(
    async (push?: boolean) => {
      const signal = lifetime.current?.signal
      if (!supported || !signal || signal.aborted || pendingRef.current || running) return
      const action = push === undefined ? 'check' : 'update'
      pendingRef.current = action
      setPending(action)
      try {
        const raw = value(
          await (push === undefined
            ? service.checkCustomUpdate!(sessionId, signal)
            : service.startCustomUpdate!(sessionId, push, signal)),
        )
        if (!signal.aborted) accept(sessionId, parseCustomUpdateSnapshot(raw))
      } catch (error) {
        if (!signal.aborted) fail(sessionId, error)
      } finally {
        if (!signal.aborted) {
          pendingRef.current = undefined
          setPending(undefined)
        }
      }
    },
    [supported, service, sessionId, running, accept, fail],
  )
  const check = useCallback(() => request(), [request])
  const start = useCallback((push: boolean) => request(push), [request])
  const retry = useCallback(() => setAttempt((n) => n + 1), [])

  const current = state.session === sessionId ? state : { session: sessionId, loading: true }
  return useMemo(
    () => ({
      snapshot: supported ? current.snapshot : undefined,
      supported,
      loading: supported ? current.loading : false,
      error: supported ? current.error : undefined,
      pending,
      retry,
      check,
      start,
    }),
    [supported, current.snapshot, current.loading, current.error, pending, retry, check, start],
  )
}
