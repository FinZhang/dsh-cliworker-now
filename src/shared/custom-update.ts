/** Local custom plugin update: merge upstream tags into the checkout and rebuild. */

export type CustomUpdateBlocked =
  | 'no-repo'
  | 'no-upstream'
  | 'detached'
  | 'merge-in-progress'
  | 'dirty'
  | 'workers'
  | 'busy'
  | 'unavailable'

export type CustomUpdateStep = 'idle' | 'fetching' | 'merging' | 'building' | 'pushing' | 'done'

export type CustomUpdatePhase = 'running' | 'success' | 'failed' | 'conflict'

export const CUSTOM_UPDATE_BLOCKED: ReadonlySet<string> = new Set([
  'no-repo',
  'no-upstream',
  'detached',
  'merge-in-progress',
  'dirty',
  'workers',
  'busy',
  'unavailable',
])

export const CUSTOM_UPDATE_STEPS: ReadonlySet<string> = new Set([
  'idle',
  'fetching',
  'merging',
  'building',
  'pushing',
  'done',
])

export const CUSTOM_UPDATE_PHASES: ReadonlySet<string> = new Set(['running', 'success', 'failed', 'conflict'])

export interface CustomUpdateOperation {
  id: string
  phase: CustomUpdatePhase
  step: CustomUpdateStep
  /** Whether the user asked to push the updated branch to the origin fork. */
  push: boolean
  tag?: string
  toVersion?: string
  alreadyUpToDate?: boolean
  conflictFiles: string[]
  log: string
  error?: string
  pushError?: string
  pushed?: boolean
  restartRequired: boolean
  startedAt: number
  finishedAt?: number
}

export interface CustomUpdateSnapshot {
  repoAvailable: boolean
  repoRoot: string
  branch: string
  currentVersion: string
  latestTag?: string
  latestVersion?: string
  updateAvailable: boolean
  checked: boolean
  checkedAt?: number
  conflictFiles: string[]
  blocked: CustomUpdateBlocked[]
  error?: string
  operation?: CustomUpdateOperation
}
