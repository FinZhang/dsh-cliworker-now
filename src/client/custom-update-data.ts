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
  typeof input.startedAt === 'number'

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
    (next.checkedAt === undefined || typeof next.checkedAt === 'number') &&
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
  const supported =
    !!service.customUpdateSnapshot && !!service.checkCustomUpdate && !!service.startCustomUpdate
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
    setState((old) =>
      old.session === session
        ? { ...old, error: message, loading: false }
        : { session, error: message, loading: false },
    )
  }, [])

  useEffect(() => {
    if (!lifetime.current || lifetime.current.signal.aborted) lifetime.current = new AbortController()
    const controller = lifetime.current
    return () => controller.abort()
  }, [])

  // Load the local repository state, then check upstream tags once when the page opens.
  useEffect(() => {
    if (!supported) {
      setState({ session: sessionId, loading: false })
      return
    }
    let alive = true
    const controller = new AbortController()
    pendingRef.current = undefined
    setPending(undefined)
    setState((old) => (old.session === sessionId ? old : { session: sessionId, loading: true }))
    void (async () => {
      try {
        const initial = parseCustomUpdateSnapshot(
          value(await service.customUpdateSnapshot!(sessionId, controller.signal)),
        )
        if (!alive) return
        accept(sessionId, initial)
        if (!initial.repoAvailable || initial.operation?.phase === 'running') return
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

  const running = state.session === sessionId && state.snapshot?.operation?.phase === 'running'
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
        } catch {
          // Keep the last snapshot; the next poll retries.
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
  }, [api, service, sessionId, supported, running, accept])

  const check = useCallback(async () => {
    const run = service.checkCustomUpdate
    if (!run || pendingRef.current) return
    const controller = new AbortController()
    const signal = lifetime.current?.signal
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    pendingRef.current = 'check'
    setPending('check')
    try {
      const raw = value(await run(sessionId, controller.signal))
      if (!controller.signal.aborted) accept(sessionId, parseCustomUpdateSnapshot(raw))
    } catch (error) {
      if (!controller.signal.aborted) fail(sessionId, error)
    } finally {
      signal?.removeEventListener('abort', abort)
      if (pendingRef.current === 'check') {
        pendingRef.current = undefined
        setPending(undefined)
      }
    }
  }, [service, sessionId, accept, fail])

  const start = useCallback(
    async (push: boolean) => {
      const run = service.startCustomUpdate
      if (!run || pendingRef.current) return
      const controller = new AbortController()
      const signal = lifetime.current?.signal
      const abort = () => controller.abort()
      signal?.addEventListener('abort', abort, { once: true })
      pendingRef.current = 'update'
      setPending('update')
      try {
        const raw = value(await run(sessionId, push, controller.signal))
        if (!controller.signal.aborted) accept(sessionId, parseCustomUpdateSnapshot(raw))
      } catch (error) {
        if (!controller.signal.aborted) fail(sessionId, error)
      } finally {
        signal?.removeEventListener('abort', abort)
        if (pendingRef.current === 'update') {
          pendingRef.current = undefined
          setPending(undefined)
        }
      }
    },
    [service, sessionId, accept, fail],
  )

  const retry = useCallback(() => {
    setState((old) =>
      old.session === sessionId ? { ...old, error: undefined } : { session: sessionId, loading: true },
    )
    setAttempt((n) => n + 1)
  }, [sessionId])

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
