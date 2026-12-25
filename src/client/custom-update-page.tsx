import { useState } from 'react'
import {
  Button,
  StateDot,
  Switch,
  Tooltip,
  IconRefreshOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CustomUpdateBlocked, CustomUpdateOperation, CustomUpdateStep } from '../shared/custom-update.ts'
import { useCustomUpdateData } from './custom-update-data.ts'
import { formatLocale, t, useT, uiLanguage } from './i18n.ts'
import { hostText } from './operation-error.ts'
import type { API } from './workers.ts'

function blockedLabel(reason: CustomUpdateBlocked): string {
  switch (reason) {
    case 'no-repo':
      return t('未找到插件源码仓库')
    case 'no-upstream':
      return t('未配置可信的官方 upstream 远程')
    case 'detached':
      return t('当前处于分离头状态')
    case 'merge-in-progress':
      return t('仓库中有正在进行的合并')
    case 'dirty':
      return t('工作树有未提交的改动')
    case 'workers':
      return t('有正在运行的 CLI 任务')
    case 'busy':
      return t('已有插件更新任务在进行')
    case 'unavailable':
      return t('无法读取仓库状态')
  }
}

function stepLabel(step: CustomUpdateStep): string {
  switch (step) {
    case 'fetching':
      return t('拉取官方更新')
    case 'merging':
      return t('合并官方版本')
    case 'building':
      return t('重新构建插件')
    case 'pushing':
      return t('推送到 origin')
    case 'done':
      return t('完成')
    default:
      return t('准备更新')
  }
}

function formatTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString(formatLocale(), {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return new Date(ms).toISOString()
  }
}

function ConflictFiles({ files }: { files: string[] }) {
  if (!files.length) return null
  return (
    <div className="cwn-plugin-update-block">
      <p className="cwn-update-note">{t('以下文件与官方版本冲突，更新会自动中止合并：')}</p>
      <ul className="cwn-update-notice-list cwn-plugin-update-files">
        {files.map((file) => (
          <li key={file}>
            <code>{file}</code>
          </li>
        ))}
      </ul>
    </div>
  )
}

function OperationStatus({ operation }: { operation: CustomUpdateOperation }) {
  if (operation.phase === 'running')
    return (
      <div className="cwn-update-line" role="status">
        <StateDot state="ongoing" size={12} />
        <span>{stepLabel(operation.step)}</span>
      </div>
    )
  if (operation.phase === 'success')
    return (
      <div className="cwn-update-line" role="status">
        <StateDot state="done" size={8} />
        <span>
          {operation.alreadyUpToDate
            ? t('已是最新版本，无需更新')
            : t('更新完成，请完全退出并重新启动 DSH 使新版本生效。')}
        </span>
      </div>
    )
  return (
    <div className="cwn-update-line" data-tone="error" role="status">
      <span>{hostText(operation.error || t('更新失败'))}</span>
    </div>
  )
}

export function CustomUpdatePane({ api, sessionId }: { api: API; sessionId: string }) {
  useT()
  const data = useCustomUpdateData(api, sessionId)
  const [push, setPush] = useState(false)
  const snapshot = data.snapshot
  const operation = snapshot?.operation
  const updating = data.pending === 'update' || operation?.phase === 'running'
  const checking = data.pending === 'check' || (data.loading && !snapshot)
  const blocked = snapshot?.blocked ?? []
  const reasons = blocked.filter((reason) => reason !== 'busy' || !(updating || checking))
  const canCheck =
    !!snapshot?.repoAvailable &&
    !blocked.includes('no-upstream') &&
    !blocked.includes('busy') &&
    !checking &&
    !updating &&
    data.pending === undefined
  const canStart =
    !!snapshot?.repoAvailable &&
    snapshot.updateAvailable &&
    !snapshot.error &&
    !data.error &&
    !snapshot.conflictFiles.length &&
    !blocked.length &&
    !checking &&
    !updating &&
    data.pending === undefined

  const header = (
    <div className="cwn-cli-identity">
      <div className="cwn-settings-cli-name">
        <div>
          <h2>{t('插件更新')}</h2>
          <p className="cwn-cli-subtitle">{t('把官方版本合并到自定义分支并重新构建')}</p>
        </div>
      </div>
      {data.supported && snapshot && (
        <div className="cwn-update-tools">
          <div className="cwn-update-tools-row">
            <Tooltip
              label={
                snapshot.checkedAt ? t('上次检查：{time}', { time: formatTime(snapshot.checkedAt) }) : ''
              }
              disabled={!snapshot.checkedAt}
              side="bottom"
              align="end"
              portal
            >
              <Button
                type="button"
                size="md"
                variant="outline"
                className="cwn-update-check"
                aria-label={checking ? t('正在检查') : t('检查更新')}
                icon={
                  checking ? <StateDot state="ongoing" size={12} /> : <IconRefreshOutlineRegular size={16} />
                }
                disabled={!canCheck}
                onClick={() => void data.check()}
              >
                <span className="cwn-update-check-label">{checking ? t('正在检查') : t('检查更新')}</span>
              </Button>
            </Tooltip>
            <Button
              type="button"
              size="md"
              variant="primary"
              disabled={!canStart}
              onClick={() => void data.start(push)}
            >
              {updating ? t('正在更新…') : t('更新插件')}
            </Button>
          </div>
          {reasons.length > 0 && (
            <p className="cwn-update-page-error" role="status">
              {t('现在不能更新插件：{reasons}', {
                reasons: reasons.map(blockedLabel).join(uiLanguage() === 'en' ? ', ' : '、'),
              })}
            </p>
          )}
        </div>
      )}
    </div>
  )

  if (!data.supported)
    return (
      <div className="cwn-settings-pane cwn-update-page" aria-label={t('插件更新')}>
        {header}
        <div className="cwn-update-line" role="status">
          <span>{t('当前 Host 版本不支持插件更新，请更新 CLI Worker 插件')}</span>
        </div>
      </div>
    )

  if (data.loading && !snapshot)
    return (
      <div className="cwn-settings-pane cwn-update-page" aria-label={t('插件更新')}>
        {header}
        <div className="cwn-update-line" role="status">
          <StateDot state="ongoing" size={12} />
          <span>{t('正在读取插件仓库状态…')}</span>
        </div>
      </div>
    )

  if (!snapshot)
    return (
      <div className="cwn-settings-pane cwn-update-page" aria-label={t('插件更新')}>
        {header}
        <div className="cwn-update-line" data-tone="error" role="status">
          <span>{data.error ? hostText(data.error) : t('无法读取插件仓库状态')}</span>
          <Button type="button" size="md" variant="outline" onClick={() => data.retry()}>
            {t('重试')}
          </Button>
        </div>
      </div>
    )

  const conflictFiles = snapshot.conflictFiles
  const statusText =
    operation?.phase === 'conflict' && !snapshot.checked
      ? t('合并冲突')
      : operation?.phase === 'failed' && !snapshot.updateAvailable && !operation.restartRequired
        ? t('更新失败')
        : snapshot.checked
          ? snapshot.updateAvailable
            ? t('可更新到 {tag}', { tag: snapshot.latestTag ?? '' })
            : snapshot.latestTag
              ? t('已是最新官方版本 {tag}', { tag: snapshot.latestTag })
              : t('没有找到官方版本标签')
          : t('尚未检查')

  return (
    <div className="cwn-settings-pane cwn-update-page" aria-label={t('插件更新')}>
      {header}
      {data.error && (
        <div className="cwn-update-line" data-tone="error" role="status">
          <span>{hostText(data.error)}</span>
        </div>
      )}
      <section className="cwn-settings-section">
        <div className="cwn-settings-section-head">
          <h3>{t('版本信息')}</h3>
        </div>
        <div className="cwn-plugin-update-facts">
          <div className="cwn-plugin-update-fact">
            <span className="cwn-plugin-update-key">{t('当前自定义版本')}</span>
            <span className="cwn-plugin-update-value">
              {snapshot.currentVersion ? `v${snapshot.currentVersion.replace(/^v/i, '')}` : '—'}
            </span>
          </div>
          <div className="cwn-plugin-update-fact">
            <span className="cwn-plugin-update-key">{t('当前分支')}</span>
            <span className="cwn-plugin-update-value">
              {snapshot.branch || (blocked.includes('detached') ? t('分离头状态') : '—')}
            </span>
          </div>
          <div className="cwn-plugin-update-fact">
            <span className="cwn-plugin-update-key">{t('最新官方版本')}</span>
            <span className="cwn-plugin-update-value">{snapshot.latestTag ?? '—'}</span>
          </div>
          <div className="cwn-plugin-update-fact">
            <span className="cwn-plugin-update-key">{t('插件源码仓库')}</span>
            <span className="cwn-plugin-update-value cwn-plugin-update-path">{snapshot.repoRoot || '—'}</span>
          </div>
        </div>
        <div className="cwn-update-line" role="status" data-tone={snapshot.error ? 'error' : undefined}>
          {checking ? (
            <>
              <StateDot state="ongoing" size={12} />
              <span>{t('正在检查官方版本…')}</span>
            </>
          ) : snapshot.error ? (
            <span>{hostText(snapshot.error)}</span>
          ) : (
            <span>{statusText}</span>
          )}
        </div>
        {conflictFiles.length > 0 && <ConflictFiles files={conflictFiles} />}
      </section>
      {snapshot.repoAvailable && (
        <section className="cwn-settings-section">
          <div className="cwn-settings-section-head">
            <h3>{t('推送选项')}</h3>
          </div>
          <div className="cwn-settings-form">
            <div className="cwn-setting-row">
              <span className="cwn-setting-row-text">
                <span>{t('更新完成后推送到 origin')}</span>
                <span className="cwn-setting-description">
                  {t('只推送 origin 上的当前自定义分支；推送失败不影响本地更新')}
                </span>
              </span>
              <Switch
                checked={push}
                onChange={setPush}
                label={t('更新完成后推送到 origin')}
                disabled={updating || checking}
              />
            </div>
          </div>
        </section>
      )}
      {operation && (
        <section className="cwn-settings-section">
          <div className="cwn-settings-section-head">
            <h3>{t('更新进度')}</h3>
          </div>
          <OperationStatus operation={operation} />
          {!conflictFiles.length && operation.conflictFiles.length > 0 && (
            <ConflictFiles files={operation.conflictFiles} />
          )}
          {operation.pushed && (
            <div role="status" className="cwn-update-line">
              {t('已推送到 origin')}
            </div>
          )}
          {operation.pushError && (
            <div className="cwn-update-line" data-tone="error" role="status">
              <span>{hostText(operation.pushError)}</span>
            </div>
          )}
          {operation.log && (
            <pre className="cwn-update-log cwn-plugin-update-log" aria-label={t('更新日志')}>
              {operation.log}
            </pre>
          )}
        </section>
      )}
    </div>
  )
}
