/**
 * Engine factory for `@hy-sde-org/dsh-web-search-public`.
 * @module @hy-sde-org/dsh-web-search-public/engines
 */

import type { PublicEngine, PublicEngineId } from '../types.ts'
import type { PageScraper } from './browser-page.ts'
import { DuckDuckGoEngine } from './duckduckgo.ts'
import { EcosiaEngine } from './ecosia.ts'
import { GoogleEngine } from './google.ts'
import { MojeekEngine } from './mojeek.ts'
import { StartpageEngine } from './startpage.ts'

type EngineFactory = (userAgent: string, scraper?: PageScraper, browserOnly?: boolean) => PublicEngine

/** Options shared by every engine built by {@link createEngines}. */
export interface EngineFactoryOptions {
  /** Load engine pages through the host browser directly, skipping plain fetch. */
  readonly browserOnly?: boolean
}

const ENGINE_FACTORIES: Record<string, EngineFactory> = {
  startpage: (userAgent, scraper, browserOnly) => new StartpageEngine(userAgent, scraper, browserOnly),
  duckduckgo: (userAgent, scraper, browserOnly) => new DuckDuckGoEngine(userAgent, scraper, browserOnly),
  ecosia: (userAgent, scraper, browserOnly) => new EcosiaEngine(userAgent, scraper, browserOnly),
  google: (userAgent, scraper, browserOnly) => new GoogleEngine(userAgent, scraper, browserOnly),
  mojeek: (userAgent, scraper, browserOnly) => new MojeekEngine(userAgent, scraper, browserOnly),
}

/** Build engines in the requested order, silently dropping unknown or duplicate ids. */
export function createEngines(
  ids: readonly PublicEngineId[],
  userAgent: string,
  scraper?: PageScraper,
  options: EngineFactoryOptions = {},
): PublicEngine[] {
  const engines: PublicEngine[] = []
  const seen = new Set<PublicEngineId>()
  for (const id of ids) {
    const factory = ENGINE_FACTORIES[id]
    if (factory === undefined || seen.has(id)) continue
    seen.add(id)
    engines.push(factory(userAgent, scraper, options.browserOnly ?? false))
  }
  return engines
}
