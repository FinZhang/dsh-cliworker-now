import { failure } from './service-errors.ts'
import type { ServiceContext } from './service-context.ts'

export async function customUpdateSnapshot(
  host: ServiceContext,
  parentSessionId: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    await host.parent(parentSessionId)
    signal.throwIfAborted()
    return JSON.stringify(await host.pluginUpdates.snapshot(signal))
  } catch (error) {
    throw failure(error)
  }
}

export async function checkCustomUpdate(
  host: ServiceContext,
  parentSessionId: string,
  signal: AbortSignal,
): Promise<string> {
  try {
    await host.parent(parentSessionId)
    signal.throwIfAborted()
    return JSON.stringify(await host.pluginUpdates.check(signal))
  } catch (error) {
    throw failure(error)
  }
}

export async function startCustomUpdate(
  host: ServiceContext,
  parentSessionId: string,
  push: boolean,
  signal: AbortSignal,
): Promise<string> {
  try {
    const parent = await host.parent(parentSessionId)
    signal.throwIfAborted()
    host.assertExecution(parent)
    return JSON.stringify(await host.pluginUpdates.start(push === true, signal))
  } catch (error) {
    throw failure(error)
  }
}
