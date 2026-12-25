import { isWorkBuddyCli } from './workbuddy-variant.ts'
import { WorkBuddyUnavailableError } from './workbuddy-installation.ts'
import { readDshChildren } from './dsh-subagents.ts'
import { SettingsCatalogCache } from './settings-catalog-cache.ts'
import type { AuthorizedCatalog } from './authorized-catalog.ts'
import { CatalogChoiceUnavailable } from './catalog-choice-unavailable.ts'
import { resolveModel } from '../shared/models.ts'
import { displayModelName, nativeModelName, visibleModelChoices } from '../shared/model-presentation.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SubprocessExecutableNotFoundError } from '@deepseek-ai/dsh-subprocess'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'
import {
  CLI_LABELS,
  cliOf,
  workerName,
  effortLabel,
  type CliId,
  type Effort,
  type ModelChoice,
  type RolePreset,
  type RoleSnapshot,
  type WorkerInitiator,
} from '../shared/types.ts'
import { NO_ROLE_LABEL, readRoleAnswer, roleQuestion, roleSnapshot } from './roles.ts'
import { ProcessCleanupUnconfirmedError } from './process.ts'
import { validatePreference, configuredCliExecutable, resolveCliExecutable } from './adapters.ts'
import { WindowsCliNotFoundError } from './windows-cli-installation.ts'
import { type DispatchSetup } from './storage.ts'
import { isGenericWorkBuddyName, resolveAvailableWorkBuddyName, resolveAvailableCliName } from './routing.ts'
import { waitForInput } from './service-errors.ts'
import type { ServiceContext } from './service-context.ts'
import { preferenceSchema } from './service-models.ts'

export async function dispatchSubject(this: ServiceContext, caller: Agent): Promise<Agent> {
  if (caller.session.header.origin !== 'subagent') return caller
  const parentId = caller.session.header.parentSession
  // A background Worker can outlive its parent's resident Agent; load it the
  // same way native Remote Agent parameters do before deciding it is gone.
  if (parentId)
    try {
      await this.ctx.typert.lookups.get('agent')?.resolve(parentId)
    } catch {
      /* reported below */
    }
  const parent = parentId && this.ctx.agents.get(parentId)
  if (!parent) throw new Error('无法解析子 Agent 所属主对话；任务尚未创建')
  if (
    parent.id === caller.id ||
    parent.session.header.origin === 'subagent' ||
    parent.session.header.parentSession
  )
    throw new Error('只允许主对话的直接子 Agent 同级派遣；第三层调用被拒绝')
  return parent
}

export async function siblingDispatch(
  this: ServiceContext,
  caller: Agent,
  parent: Agent,
  signal: AbortSignal,
) {
  if (caller === parent) return { questionAgent: parent }
  this.runtime.assertSiblingCapacity(parent.id)
  const worker = [...this.runtime.storage.workers.values()].find(
    (row) => row.parentSessionId === parent.id && row.harnessConversation?.sessionId === caller.id,
  )
  const surface =
    worker &&
    (this.runQuestionSessions?.get(worker.runId) ??
      (this.runOrigins?.get(worker.runId) === 'agent' ? parent.id : caller.id))
  const questionAgent = (surface && this.ctx.agents.get(surface as Agent['id'])) || parent
  const label = worker
    ? workerName(worker)
    : (await readDshChildren(this.ctx.get('sessionQuery'), parent.id, signal)).find(
        (row) => row.id === caller.id,
      )?.label
  return {
    questionAgent,
    initiator: {
      kind: worker ? ('worker' as const) : ('subagent' as const),
      id: worker?.id ?? caller.id,
      name: label || caller.id,
    },
  }
}

/** Retry only an undeliverable selection. A user's answer or cancellation is final. */
async function askDispatchQuestions(
  host: ServiceContext,
  parent: Agent,
  surface: Agent,
  questions: AskUserQuestionItem[],
  signal: AbortSignal,
  initiator?: WorkerInitiator,
) {
  const ask = async (agent: Agent, items: AskUserQuestionItem[]) => {
    signal.throwIfAborted()
    const service = agent.ctx.get('userQuestions')
    if (!service) return
    try {
      return await waitForInput(service.ask({ agent, signal, questions: items }), signal)
    } catch (error) {
      signal.throwIfAborted()
      const code = (error as { code?: string })?.code
      if (!['CALLER_NOT_LIVE', 'DELEGATED_CALLER', 'NO_PROVIDER'].includes(code ?? '')) throw error
    }
  }
  if (surface !== parent) {
    const response = await ask(surface, questions)
    if (response) return response
  }
  const labelled = initiator
    ? questions.map((question) => ({ ...question, question: `来自 ${initiator.name}：${question.question}` }))
    : questions
  const response = await ask(parent, labelled)
  if (response) return response
  const reason = '原审批窗口不可用，已拒绝'
  const worker = initiator?.kind === 'worker' && host.runtime.storage.workers.get(initiator.id)
  if (worker && worker.parentSessionId === parent.id) {
    host.runtime.storage.append(worker, { kind: 'status', text: reason })
    host.runtime.changed()
  }
  throw new Error(reason)
}

/** Read installation paths without saving discovery or opening a native account/model process. */
export async function resolveDispatchName(this: ServiceContext, name: string, signal: AbortSignal) {
  const installed = async (cli: 'qoder' | 'qodercn' | 'workbuddycn' | 'workbuddy') => {
    signal.throwIfAborted()
    this.runtime.assertPluginNotUpdating?.()
    const saved = this.options.cliExecutablePaths?.read(cli)
    const config = {
      ...this.options,
      cliExecutablePaths: undefined,
      ...(saved?.mode === 'manual' ? { [`${cli}Executable`]: saved.path } : {}),
    }
    const release = this.options.cliMaintenance?.using(cli)
    try {
      await resolveCliExecutable(cli, this.backend, config, signal)
      signal.throwIfAborted()
      return true
    } catch (error) {
      if (error instanceof ProcessCleanupUnconfirmedError) {
        this.runtime.blockCatalogOnCleanup(cli, error)
        throw error
      }
      signal.throwIfAborted()
      // A missing manually configured entry is a broken selection, not absence.
      if (!saved || saved.mode !== 'manual') {
        if (
          !configuredCliExecutable(cli, config) &&
          ((error instanceof WorkBuddyUnavailableError && error.reason === 'not-installed') ||
            error instanceof WindowsCliNotFoundError ||
            error instanceof SubprocessExecutableNotFoundError ||
            ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? ''))
        )
          return false
      }
      throw error
    } finally {
      release?.()
    }
  }
  return isGenericWorkBuddyName(name)
    ? resolveAvailableWorkBuddyName(name, installed)
    : resolveAvailableCliName(name, installed)
}

export async function chooseQoderVariant(
  this: ServiceContext,
  agent: Agent,
  callerSignal: AbortSignal,
  name: string,
  questionAgent = agent,
  initiator?: WorkerInitiator,
) {
  this.runtime.assertPluginNotUpdating?.()
  const signal = AbortSignal.any([callerSignal, this.disposed.signal])
  signal.throwIfAborted()
  const project = this.project(agent)
  const key = JSON.stringify([agent.id, project, 'qoder-variant'])
  const waits = (this.dispatchWaits ??= new Map())
  const previous = waits.get(key) ?? Promise.resolve()
  let release!: () => void
  const owned = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => owned)
  waits.set(key, tail)
  void tail.then(() => {
    if (waits.get(key) === tail) waits.delete(key)
  })
  this.pending.set(agent.id, (this.pending.get(agent.id) ?? 0) + 1)
  this.runtime.changed()
  try {
    await waitForInput(previous, signal)
    this.assertExecution(agent, true)
    const resolution = await this.resolveDispatchName(name, signal)
    signal.throwIfAborted()
    let cli: 'qoder' | 'qodercn'
    if (resolution.status === 'resolved' && (resolution.cli === 'qoder' || resolution.cli === 'qodercn'))
      cli = resolution.cli
    else if (resolution.status === 'ambiguous') {
      const response = await askDispatchQuestions(
        this,
        agent,
        questionAgent,
        [
          {
            id: 'cliworker_qoder_variant',
            header: 'Qoder 版本',
            question: '检测到 Qoder 和 Qoder CN，请选择本次使用的版本',
            options: [{ label: 'Qoder' }, { label: 'Qoder CN' }],
          },
        ],
        signal,
        initiator,
      )
      signal.throwIfAborted()
      const answer = response.answers.find((item) => item.id === 'cliworker_qoder_variant')
      if (
        answer?.custom !== undefined ||
        answer?.selected.length !== 1 ||
        !['Qoder', 'Qoder CN'].includes(answer.selected[0]!)
      )
        throw new Error('请选择 Qoder 或 Qoder CN；任务尚未启动')
      cli = answer.selected[0] === 'Qoder' ? 'qoder' : 'qodercn'
    } else throw new Error('未找到 Qoder 或 Qoder CN 安装，请先安装或配置 CLI 路径；任务尚未启动')
    signal.throwIfAborted()
    this.assertExecution(agent, true)
    if (this.project(agent) !== project) throw new Error('项目已变更，请重新选择')
    this.runtime.assertCliEnabled(cli)
    return cli
  } finally {
    release()
    const pending = (this.pending.get(agent.id) ?? 1) - 1
    if (pending) this.pending.set(agent.id, pending)
    else this.pending.delete(agent.id)
    this.runtime.changed()
  }
}

export async function chooseWorkBuddyVariant(
  this: ServiceContext,
  agent: Agent,
  callerSignal: AbortSignal,
  name: string,
  questionAgent = agent,
  initiator?: WorkerInitiator,
) {
  this.runtime.assertPluginNotUpdating?.()
  const signal = AbortSignal.any([callerSignal, this.disposed.signal])
  signal.throwIfAborted()
  const project = this.project(agent)
  const key = JSON.stringify([agent.id, project, 'workbuddy-variant'])
  const waits = (this.dispatchWaits ??= new Map())
  const previous = waits.get(key) ?? Promise.resolve()
  let release!: () => void
  const owned = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => owned)
  waits.set(key, tail)
  void tail.then(() => {
    if (waits.get(key) === tail) waits.delete(key)
  })
  this.pending.set(agent.id, (this.pending.get(agent.id) ?? 0) + 1)
  this.runtime.changed()
  try {
    await waitForInput(previous, signal)
    this.assertExecution(agent, true)
    const resolution = await this.resolveDispatchName(name, signal)
    signal.throwIfAborted()
    let cli: 'workbuddycn' | 'workbuddy'
    if (resolution.status === 'resolved' && isWorkBuddyCli(resolution.cli)) cli = resolution.cli
    else if (resolution.status === 'ambiguous') {
      const response = await askDispatchQuestions(
        this,
        agent,
        questionAgent,
        [
          {
            id: 'cliworker_workbuddy_variant',
            header: 'WorkBuddy 版本',
            question: '检测到 WorkBuddy CN 和 WorkBuddy（国际版），请选择本次使用的版本',
            options: [{ label: 'WorkBuddy CN' }, { label: 'WorkBuddy（国际版）' }],
          },
        ],
        signal,
        initiator,
      )
      signal.throwIfAborted()
      const answer = response.answers.find((item) => item.id === 'cliworker_workbuddy_variant')
      if (
        answer?.custom !== undefined ||
        answer?.selected.length !== 1 ||
        !['WorkBuddy CN', 'WorkBuddy（国际版）'].includes(answer.selected[0]!)
      )
        throw new Error('请选择 WorkBuddy CN 或 WorkBuddy（国际版）；任务尚未启动')
      cli = answer.selected[0] === 'WorkBuddy CN' ? 'workbuddycn' : 'workbuddy'
    } else
      throw new Error('未找到 WorkBuddy CN 或 WorkBuddy（国际版）安装，请先安装或配置 CLI 路径；任务尚未启动')
    signal.throwIfAborted()
    this.assertExecution(agent, true)
    if (this.project(agent) !== project) throw new Error('项目已变更，请重新选择')
    this.runtime.assertCliEnabled(cli)
    return cli
  } finally {
    release()
    const pending = (this.pending.get(agent.id) ?? 1) - 1
    if (pending) this.pending.set(agent.id, pending)
    else this.pending.delete(agent.id)
    this.runtime.changed()
  }
}

/** Model, effort or role explicitly supplied by the calling Agent. */
export interface DirectDispatch {
  model?: string
  effort?: string
  role?: string
}

/** Match a caller-supplied model ID, variant ID, native ID or displayed label. */
function resolveDirectModel(models: ModelChoice[], input: string): ModelChoice | undefined {
  const text = input.trim()
  if (!text) return undefined
  const lower = text.toLowerCase()
  const exact = models.filter(
    (model) =>
      model.id.toLowerCase() === lower ||
      Object.values(model.variants ?? {}).some((id) => id.toLowerCase() === lower),
  )
  const matches = exact.length
    ? exact
    : models.filter(
        (model) =>
          nativeModelName(model.id).trim().toLowerCase() === lower ||
          displayModelName(model).toLowerCase() === lower,
      )
  if (!matches.length) return visibleModelChoices(models).find((model) => model.label.toLowerCase() === lower)
  if (new Set(matches.map((model) => model.id)).size > 1)
    throw new Error('模型短名对应多个来源，请指定完整模型 ID')
  return matches[0]
}

/** Resolve an optional direct role: preset name/id, or an explicit no-role marker. */
function resolveDirectRole(presets: RolePreset[], input: string | undefined): RoleSnapshot | null {
  if (input === undefined) return null
  const text = input.trim()
  if (!text || text === NO_ROLE_LABEL || ['none', 'null', 'no', '无', '不使用'].includes(text.toLowerCase()))
    return null
  const lower = text.toLowerCase()
  const preset =
    presets.find((item) => item.name.toLowerCase() === lower) ?? presets.find((item) => item.id === text)
  if (!preset)
    throw new Error(
      `未找到角色预设“${text}”；可用角色：${presets.map((item) => item.name).join('、') || '无'}；任务尚未启动`,
    )
  return roleSnapshot(preset)
}

/**
 * Serialize only this conversation's questions; a cancelled waiter never owns
 * the question. A settled setup asks nothing, so its catalog check leaves the
 * queue and parallel dispatches of one conversation start together.
 */
export async function chooseDispatch(
  this: ServiceContext,
  agent: Agent,
  callerSignal: AbortSignal,
  cli: CliId,
  questionAgent = agent,
  initiator?: WorkerInitiator,
  direct?: DirectDispatch,
): Promise<DispatchSetup> {
  this.runtime.assertPluginNotUpdating?.()
  const signal = AbortSignal.any([callerSignal, this.disposed.signal])
  signal.throwIfAborted()
  this.runtime.assertCliEnabled(cli)
  const directRequested = direct?.model !== undefined || direct?.effort !== undefined
  const project = this.project(agent)
  const key = JSON.stringify([agent.id, project, cli])
  const waits = (this.dispatchWaits ??= new Map())
  const turn = () => {
    const previous = waits.get(key) ?? Promise.resolve()
    let release!: () => void
    const owned = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => owned)
    waits.set(key, tail)
    void tail.then(() => {
      if (waits.get(key) === tail) waits.delete(key)
    })
    return { previous, release }
  }
  this.pending.set(agent.id, (this.pending.get(agent.id) ?? 0) + 1)
  this.runtime.changed()
  try {
    let reselect: { snapshot: AuthorizedCatalog; revision: number; pathRevision?: number } | undefined
    for (let queued = false; ; queued = true) {
      const { previous, release } = turn()
      let held = true
      try {
        await waitForInput(previous, signal)
        signal.throwIfAborted()
        this.assertExecution(agent, true)
        this.runtime.assertCliEnabled(cli)
        if (
          !queued &&
          !directRequested &&
          direct?.role === undefined &&
          this.runtime.storage.conversationSetup(agent.id, project, cli)
        ) {
          release()
          held = false
        }
        this.settingsCatalogs ??= new SettingsCatalogCache(this.runtime.storage.directory)
        let catalogRevision = this.settingsCatalogs.revision(cli)
        const paths = this.options?.cliExecutablePaths
        let pathRevision = paths?.revision(cli)
        if (
          reselect &&
          (catalogRevision !== reselect.revision ||
            pathRevision !== reselect.pathRevision ||
            this.project(agent) !== project)
        )
          throw new Error('项目或模型来源已变化，请重新派遣')
        const queried =
          reselect?.snapshot ??
          (await this.queryCatalog(cli, this.backend, this.options, project, signal, undefined, agent))
        const { catalog } = queried
        let { binding } = queried
        signal.throwIfAborted()
        this.runtime.assertCliEnabled(cli)
        this.settingsCatalogs.remember(project, { catalog, binding }, catalogRevision)
        const models = catalog.models
        const valid = (setup: DispatchSetup | undefined): setup is DispatchSetup => {
          // A saved choice outlives an account change: the current account must still offer it,
          // and launch authorizes it again under that account.
          if (!setup || cliOf(setup.preference) !== cli) return false
          try {
            validatePreference(setup.preference, catalog)
            return resolveModel(setup.preference, models).model === setup.preference.model
          } catch {
            return false
          }
        }
        let asked = false
        const ask = async (questions: AskUserQuestionItem[]) => {
          signal.throwIfAborted()
          asked = true
          const response = await askDispatchQuestions(
            this,
            agent,
            questionAgent,
            questions,
            signal,
            initiator,
          )
          signal.throwIfAborted()
          this.runtime.assertCliEnabled(cli)
          return response
        }
        const current = this.runtime.storage.conversationSetup(agent.id, project, cli)
        const useDirect = directRequested
        const request = direct ?? {}
        const explicitRole =
          request.role === undefined
            ? undefined
            : resolveDirectRole(this.runtime.storage.rolePresets(), request.role)
        let setup: DispatchSetup | undefined
        let selected = false
        if (!useDirect) {
          setup = !reselect && valid(current) ? current : undefined
          // The settled setup no longer fits this catalog: ask again in turn.
          if (!setup && !held) continue
          // The only unasked start: the user turned asking off and the saved complete setup still checks out.
          if (!reselect && !setup && this.runtime.storage.generalSettings().askBeforeDispatch === false) {
            const saved = this.runtime.storage.dispatchSetup(project, cli)
            if (valid(saved)) setup = saved
          } else if (!reselect && !current) {
            const saved = this.runtime.storage.dispatchSetup(project, cli)
            if (valid(saved)) {
              const modelLabel =
                models.find(
                  (model) =>
                    model.id === saved.preference.model ||
                    Object.values(model.variants ?? {}).includes(saved.preference.model),
                )?.label ?? saved.preference.model
              const response = await ask([
                {
                  id: 'cliworker_reuse',
                  header: '沿用设定',
                  question: `是否沿用 ${modelLabel} · ${effortLabel(saved.preference.effort)} · ${(explicitRole === undefined ? saved.role : explicitRole)?.name ?? '不使用角色预设'}？`,
                  options: [{ label: '沿用' }, { label: '重新选择' }],
                },
              ])
              const answer = response.answers.find((item) => item.id === 'cliworker_reuse')
              if (
                answer?.custom !== undefined ||
                answer?.selected.length !== 1 ||
                !['沿用', '重新选择'].includes(answer.selected[0]!)
              )
                throw new Error('请选择沿用或重新选择；任务尚未启动')
              if (answer.selected[0] === '沿用') setup = saved
            }
          }
        }
        if (!setup) {
          const offered = structuredClone(this.runtime.storage.rolePresets())
          if (useDirect) {
            const requestedEffort = request.effort?.trim() as Effort | undefined
            let chosen = request.model === undefined ? undefined : resolveDirectModel(models, request.model)
            if (request.model !== undefined && !chosen)
              throw new Error(
                `当前目录没有模型“${request.model}”；可用模型：${
                  visibleModelChoices(models)
                    .map((model) => model.label)
                    .join('、') || '无'
                }`,
              )
            if (chosen && requestedEffort !== undefined && !(chosen.efforts ?? []).includes(requestedEffort))
              throw new Error(
                `模型“${chosen.label ?? displayModelName(chosen)}”不支持思考强度“${requestedEffort}”；可用强度：${(chosen.efforts ?? []).map(effortLabel).join('、') || '无'}`,
              )
            if (!chosen) {
              const choices = visibleModelChoices(models).filter(
                (model) => requestedEffort !== undefined && model.efforts?.includes(requestedEffort),
              )
              if (!choices.length) throw new Error('当前目录没有支持该思考强度的模型；任务尚未启动')
              const response = await ask([
                {
                  id: 'cliworker_model',
                  header: `${CLI_LABELS[cli]} 模型`,
                  question: '选择模型',
                  options: choices.map((model) => ({ label: model.label })),
                },
              ])
              const answer = response.answers.find((item) => item.id === 'cliworker_model')
              chosen =
                answer?.custom === undefined && answer?.selected.length === 1
                  ? choices.find((model) => model.label === answer.selected[0])
                  : undefined
              if (!chosen?.efforts?.length) throw new Error('请选择列表中的模型')
            }
            const input = request.model?.trim().toLowerCase()
            const variant =
              input &&
              input !== chosen.id.toLowerCase() &&
              Object.values(chosen.variants ?? {}).some((id) => id.toLowerCase() === input)
            const efforts = (chosen.efforts ?? []).filter(
              (item) => !variant || chosen.variants?.[item]?.toLowerCase() === input,
            )
            if (!efforts.length || (requestedEffort !== undefined && !efforts.includes(requestedEffort)))
              throw new Error('模型变体与思考强度不匹配；任务尚未启动')
            let effort: Effort | undefined = requestedEffort
            if (effort === undefined) {
              if (efforts.length === 1) effort = efforts[0]
              else {
                const response = await ask([
                  {
                    id: 'cliworker_effort',
                    header: '思考强度',
                    question: `选择 ${chosen.label ?? displayModelName(chosen)} 的思考强度`,
                    options: efforts.map((item) => ({ label: effortLabel(item) })),
                  },
                ])
                const answer = response.answers.find((item) => item.id === 'cliworker_effort')
                effort =
                  answer?.custom === undefined && answer?.selected.length === 1
                    ? efforts.find((item) => effortLabel(item) === answer.selected[0])
                    : undefined
              }
            }
            if (!effort || !efforts.includes(effort)) throw new Error('请选择思考强度；任务尚未启动')
            setup = {
              preference: resolveModel(preferenceSchema.parse({ cli, model: chosen.id, effort }), models),
              role: explicitRole ?? null,
              binding,
            }
          } else {
            const choices = visibleModelChoices(models)
            const response = await ask([
              {
                id: 'cliworker_model',
                header: `${CLI_LABELS[cli]} 模型`,
                question: reselect ? '模型目录已变化，原模型或思考强度已不可用，请重新选择' : '选择模型',
                options: choices.map((model) => ({ label: model.label })),
              },
            ])
            const answer = response.answers.find((item) => item.id === 'cliworker_model')
            const chosen =
              answer?.custom === undefined && answer?.selected.length === 1
                ? choices.find((model) => model.label === answer.selected[0])
                : undefined
            if (!chosen?.efforts?.length) throw new Error('请选择列表中的模型')
            const questions: AskUserQuestionItem[] = []
            if (chosen.efforts.length > 1)
              questions.push({
                id: 'cliworker_effort',
                header: '思考强度',
                question: `选择 ${chosen.label} 的思考强度`,
                options: chosen.efforts.map((effort) => ({ label: effortLabel(effort) })),
              })
            if (explicitRole === undefined) questions.push(roleQuestion(offered))
            const selection = questions.length ? await ask(questions) : { answers: [] }
            const effortAnswer = selection.answers.find((item) => item.id === 'cliworker_effort')
            const effort =
              chosen.efforts.length === 1
                ? chosen.efforts[0]
                : effortAnswer?.custom === undefined && effortAnswer?.selected.length === 1
                  ? chosen.efforts.find((effort) => effortLabel(effort) === effortAnswer.selected[0])
                  : undefined
            const preference = resolveModel(preferenceSchema.parse({ cli, model: chosen.id, effort }), models)
            setup = {
              preference,
              role: explicitRole === undefined ? (readRoleAnswer(offered, selection) ?? null) : explicitRole,
              binding,
            }
            selected = true
          }
        }
        if (explicitRole !== undefined) setup = { ...setup, role: explicitRole }
        // A remembered answer is never execution authority. Detect changes during any
        // question; an unasked setup was just checked, and launch checks it again.
        if (asked) {
          catalogRevision = this.settingsCatalogs.revision(cli)
          pathRevision = paths?.revision(cli)
          let checked
          try {
            checked = await this.authorizeChoice(
              setup.preference,
              this.backend,
              this.options,
              project,
              signal,
              binding,
              agent,
            )
          } catch (error) {
            if (reselect || !(error instanceof CatalogChoiceUnavailable)) throw error
            // Ask again under the same question queue. Never accept a namesake
            // or reuse an older saved answer, even if it reappears.
            signal.throwIfAborted()
            reselect = { snapshot: error.snapshot, revision: catalogRevision, pathRevision }
            continue
          }
          if (checked.preference.model !== setup.preference.model)
            throw new Error('模型与思考强度已变更，请重新选择')
          binding = checked.binding
          setup = { ...setup, binding }
        }
        signal.throwIfAborted()
        this.assertExecution(agent, true)
        this.runtime.assertCliEnabled(cli)
        if (this.project(agent) !== project) throw new Error('项目已变更，请重新选择')
        this.runtime.assertPluginNotUpdating?.()
        if (selected && explicitRole === undefined) this.runtime.storage.setDispatchSetup(project, setup)
        if (current !== setup) this.runtime.storage.setConversationSetup(agent.id, project, setup)
        // resolveCliExecutable records its first auto-discovery in the empty path store.
        // Manual choices and subsequent revisions still require full authorization.
        if (pathRevision === 0 && paths?.revision(cli) === 1 && paths.read(cli)?.mode === 'auto')
          pathRevision = 1
        const preference = { ...setup.preference }
        this.selectionProofs.set(preference, {
          parent: agent.id,
          project,
          cli,
          model: preference.model,
          effort: preference.effort,
          binding,
          catalogRevision,
          pathRevision,
        })
        return { ...setup, preference }
      } finally {
        if (held) release()
      }
    }
  } finally {
    const pending = (this.pending.get(agent.id) ?? 1) - 1
    if (pending) this.pending.set(agent.id, pending)
    else this.pending.delete(agent.id)
    this.runtime.changed()
  }
}
