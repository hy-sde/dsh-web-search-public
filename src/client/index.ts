/**
 * Browser half for `@hy-sde-org/dsh-web-search-public`: registers the Public
 * web search settings page (search-proxy row) and the Agentic browser settings
 * page (browser row), each backed by the Host settings form for its row. The
 * DSH client module system serves this bundle through the package's
 * `dsh.client` manifest and `./client` export.
 */

import { createElement } from 'react'
import {
  WebSearchSettingsPage,
  type ConfigForm,
  type WebSearchConfig,
} from './settings-page.tsx'
import {
  BrowserSettingsPage,
  type BrowserSettingsConfig,
} from './browser-settings-page.tsx'

/** Host Loader row id for the search-proxy plugin row. */
const SEARCH_ROW_ID = 'search-proxy'
/** Settings section id used by Settings navigation and the Plugins page row claim. */
const SEARCH_SECTION_ID = 'search-proxy'
/** Host Loader row id for the browser service row. */
const BROWSER_ROW_ID = 'browser'
/** Settings section id used by Settings navigation and the Plugins page row claim. */
const BROWSER_SECTION_ID = 'browser'

interface SlotsService {
  inject(name: string, callback: () => () => void): () => void
  register(
    options: {
      name: 'settings.section'
      id: string
      order?: number
      label?: string | (() => string)
    },
    component: unknown,
  ): () => void
}

interface ConfigFormsService {
  get<T>(entryId: string): ConfigForm<T>
}

interface ClientContext {
  slots: SlotsService
  configForms: ConfigFormsService
  effect(fn: () => unknown, key?: string): unknown
}

/** Required browser services: slot registration and the shared config-form mirror. */
export const inject = ['slots', 'configForms']

/**
 * Register both plugin settings pages. `ctx.slots.inject` waits for the
 * Settings shell to declare `settings.section`; the registrations leave
 * independently when their plugin row is disabled or replaced.
 * @param ctx - client plugin context.
 */
export function apply(ctx: ClientContext): void {
  const searchForm = ctx.configForms.get<WebSearchConfig>(SEARCH_ROW_ID)
  const SearchSurface = (_props: Record<string, unknown>) => createElement(WebSearchSettingsPage, { form: searchForm })
  ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: SEARCH_SECTION_ID,
    order: 60,
    label: () => 'Public web search',
  }, SearchSurface)), 'search-proxy: settings page')

  const browserForm = ctx.configForms.get<BrowserSettingsConfig>(BROWSER_ROW_ID)
  const BrowserSurface = (_props: Record<string, unknown>) => createElement(BrowserSettingsPage, { form: browserForm })
  ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: BROWSER_SECTION_ID,
    order: 61,
    label: () => 'Browser',
  }, BrowserSurface)), 'browser: settings page')
}
