/**
 * Browser half for `@hy-sde-org/dsh-web-search-public`: registers the Public
 * web search settings page, backed by the Host settings form for the
 * `web-search-public-npm` row. The DSH client module system serves this bundle
 * through the package's `dsh.client` manifest and `./client` export.
 */

import { createElement } from 'react'
import {
  WebSearchSettingsPage,
  type ConfigForm,
  type WebSearchConfig,
} from './settings-page.tsx'

/** Host Loader row id declared by `cordis.patch.yml`; settings forms use this entry id. */
const ROW_ID = 'web-search-public-npm'
/** Settings section id used by Settings navigation and the Plugins page row claim. */
const SECTION_ID = 'web-search-public'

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
 * Register the plugin's settings page. `ctx.slots.inject` waits for the
 * Settings shell to declare `settings.section`; the registration also leaves
 * when the plugin row is disabled or the page is replaced.
 * @param ctx - client plugin context.
 */
export function apply(ctx: ClientContext): void {
  const form = ctx.configForms.get<WebSearchConfig>(ROW_ID)
  const Surface = (_props: Record<string, unknown>) => createElement(WebSearchSettingsPage, { form })
  ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: SECTION_ID,
    order: 60,
    label: () => 'Public web search',
  }, Surface)), 'web-search-public: settings page')
}
