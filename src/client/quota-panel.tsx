import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { CLI_LABELS, type CliId } from '../shared/types.ts'
import { hostText, operationMessage } from './operation-error.ts'
import { Glyph } from './icons.tsx'
import { t as translate, useT } from './i18n.ts'
import { value, type API } from './workers.ts'

const QUOTA_REFRESH_MS = 600000

interface QuotaWindow {
  id?: string
  label?: string
  group?: string
  remainingPercent?: number
  resetsAt?: number | null
}

interface QuotaCli {
  cli?: string
  name?: string
  plan?: string | null
  state?: string
  windows?: QuotaWindow[]
  message?: string
  source?: string
  sourceAt?: number
  retryable?: boolean
}

interface QuotaPage {
  updatedAt?: number
  clis?: QuotaCli[]
}

interface QuotaData {
  data?: QuotaPage
  loading: boolean
  error: string
  updatedAt: number
  refresh: () => Promise<void>
}

const plans = new Map(
  ['Free', 'Plus', 'Pro', 'Team', 'Enterprise', 'Business', 'Edu'].map(
    (plan) => [plan.toLowerCase(), plan] as const,
  ),
)

function parseQuotaPage(raw: string): QuotaPage {
  const page = JSON.parse(raw) as QuotaPage
  const text = (value: unknown) => value == null || typeof value === 'string'
  const time = (value: unknown) =>
    value == null || (typeof value === 'number' && Number.isFinite(new Date(value).getTime()))
  if (
    !time(page?.updatedAt) ||
    !Array.isArray(page?.clis) ||
    !page.clis.every(
      (cli) =>
        cli &&
        typeof cli.cli === 'string' &&
        Object.hasOwn(CLI_LABELS, cli.cli) &&
        [cli.name, cli.plan, cli.state, cli.message, cli.source].every(text) &&
        time(cli.sourceAt) &&
        (cli.retryable === undefined || typeof cli.retryable === 'boolean') &&
        Array.isArray(cli.windows) &&
        cli.windows.every(
          (win) =>
            win &&
            [win.id, win.label, win.group].every(text) &&
            Number.isFinite(win.remainingPercent) &&
            time(win.resetsAt),
        ),
    )
  )
    throw new Error(translate('额度查询失败，请稍后重试'))
  return page
}

function formatQuotaTime(ms: number | null | undefined, options?: Intl.DateTimeFormatOptions) {
  const number = Number(ms)
  if (!Number.isFinite(number)) return ''
  const date = new Date(number)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString([], options ?? undefined)
}

/** Read-only plan quota data for this machine's CLIs. */
export function useQuotaData(api: API, sessionId: string): QuotaData {
  const [data, setData] = useState<QuotaPage>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [updatedAt, setUpdatedAt] = useState(0)
  const alive = useRef(true)
  const active = useRef<AbortController | undefined>(undefined)
  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const load = useCallback(
    async function refresh(retrying = false) {
      clearTimeout(retry.current)
      active.current?.abort()
      const controller = new AbortController()
      active.current = controller
      setLoading(true)
      setError('')
      try {
        if (typeof api?.cliworker?.cliQuotas !== 'function') {
          if (alive.current && !controller.signal.aborted) setLoading(false)
          return
        }
        const raw = value(await api.cliworker.cliQuotas(sessionId, controller.signal))
        if (!alive.current || controller.signal.aborted) return
        const page = parseQuotaPage(raw)
        setData(page)
        if (!retrying && page.clis?.some((cli) => cli.retryable))
          retry.current = setTimeout(() => void refresh(true), 2000)
        setUpdatedAt(Number(page?.updatedAt) || Date.now())
      } catch (cause) {
        if (alive.current && !controller.signal.aborted) setError(operationMessage(cause))
      } finally {
        if (alive.current && !controller.signal.aborted) setLoading(false)
      }
    },
    [api, sessionId],
  )
  useEffect(() => {
    alive.current = true
    setData(undefined)
    setUpdatedAt(0)
    void load()
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void load()
    }, QUOTA_REFRESH_MS)
    return () => {
      alive.current = false
      clearInterval(timer)
      clearTimeout(retry.current)
      active.current?.abort()
    }
  }, [load])
  return { data, loading, error, updatedAt, refresh: load }
}

const text = (message: string) => hostText(message)
export function SessionQuotaPanel({ api, sessionId }: { api: API; sessionId: string }) {
  const quota = useQuotaData(api, sessionId)
  return <QuotaPanel {...quota} />
}

/** Plan quota panel shown from the main header. */
export function QuotaPanel({ data, loading, error, updatedAt, refresh }: QuotaData) {
  useT()
  const cards =
    data && Array.isArray(data.clis)
      ? data.clis.map((cli, index) => {
          const plan = cli.plan && (plans.get(cli.plan.toLowerCase()) ?? cli.plan)
          const windows = Array.isArray(cli.windows) ? cli.windows : []
          const message = cli.message ? text(cli.message) : translate('暂无可用额度数据')
          return (
            <div className="cwn-quota-cli" key={cli.cli ?? index}>
              <div className="cwn-quota-cli-head">
                <strong>{cli.name || CLI_LABELS[(cli.cli ?? '') as CliId] || cli.cli}</strong>
                {plan && <span className="cwn-quota-plan">{plan}</span>}
              </div>
              {cli.state === 'ok' && windows.length > 0 ? (
                windows.map((win, winIndex) => {
                  const pct = Math.max(0, Math.min(100, Number(win.remainingPercent) || 0))
                  const label = win.group
                    ? `${text(win.group)} · ${text(String(win.label ?? ''))}`
                    : text(String(win.label ?? ''))
                  const reset = win.resetsAt
                    ? formatQuotaTime(win.resetsAt, {
                        month: 'numeric',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : ''
                  return (
                    <div className="cwn-quota-window" key={`${win.group ?? ''}:${win.id ?? winIndex}`}>
                      <div className="cwn-quota-window-head">
                        <span>{label}</span>
                        <strong>
                          {translate('剩余')} {Math.round(pct)}%
                        </strong>
                      </div>
                      <div
                        className={`cwn-quota-bar${pct <= 20 ? ' cwn-quota-low' : ''}`}
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(pct)}
                        aria-label={label}
                      >
                        <span style={{ width: `${pct}%` }} />
                      </div>
                      {reset && <small>{`${translate('重置时间：')}${reset}`}</small>}
                    </div>
                  )
                })
              ) : (
                <div className="cwn-quota-message">{message}</div>
              )}
              {cli.source === 'claude-desktop' && (
                <small className="cwn-quota-message">
                  {`${translate('Claude 桌面端本地记录')}${
                    cli.sourceAt
                      ? ` · ${formatQuotaTime(cli.sourceAt, {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}`
                      : ''
                  }`}
                </small>
              )}
            </div>
          )
        })
      : null
  return (
    <div className="cwn-quota-panel" role="region" aria-label={translate('套餐额度')}>
      <div className="cwn-quota-panel-head">
        <strong>{translate('套餐额度')}</strong>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="cwn-quota-refresh"
          aria-label={translate('刷新额度')}
          disabled={loading}
          onClick={() => void refresh()}
        >
          <Glyph name="refresh" />
        </Button>
      </div>
      {error && <div className="cwn-quota-error">{error}</div>}
      {!data && loading && <div className="cwn-quota-state">{translate('正在查询套餐额度…')}</div>}
      {data && Array.isArray(data.clis) && data.clis.length === 0 && (
        <div className="cwn-quota-state">{translate('暂无可用额度数据')}</div>
      )}
      {cards && cards.length > 0 && <div className="cwn-quota-list">{cards}</div>}
      <div className="cwn-quota-foot">
        <span>
          {updatedAt
            ? `${translate('更新于')} ${formatQuotaTime(updatedAt, {
                hour: '2-digit',
                minute: '2-digit',
              })}`
            : ''}
        </span>
        <span>{translate('每 10 分钟自动刷新')}</span>
      </div>
    </div>
  )
}
