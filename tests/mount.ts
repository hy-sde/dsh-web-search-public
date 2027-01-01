/**
 * Mount a plugin and wait for its fiber to settle.
 *
 * Cordis 4.3.1-alpha.3 makes `Fiber` itself thenable: awaiting `ctx.use()`/`ctx.plugin()`
 * resolves to the class instance (or `undefined` for function/object plugins), not
 * the fiber. Tests that dispose or emit on a fiber's context keep the handle here,
 * wrapped in a plain object so awaiting the mount does not assimilate the thenable.
 */
import { Context, type Component, type Fiber } from '@deepseek-ai/cordis'

export interface MountedFiber {
  /** Settled fiber handle; its `then` is stripped so it is not assimilated when returned. */
  fiber: Omit<Fiber, 'then'>
}

export async function mountFiber(ctx: Context, plugin: Component, config?: unknown): Promise<MountedFiber> {
  const fiber = ctx[Context.components].use(plugin, config)
  await fiber
  return { fiber }
}
