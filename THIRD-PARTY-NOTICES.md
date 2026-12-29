# Third-party notices

This package includes code and design derived from
[oh-my-pi](https://github.com/can1357/oh-my-pi), specifically the credential-free engine
chain and per-engine scrapers originally at:

- `packages/coding-agent/src/web/search/providers/public.ts`
- `packages/coding-agent/src/web/search/providers/startpage.ts`
- `packages/coding-agent/src/web/search/providers/duckduckgo.ts`
- `packages/coding-agent/src/web/search/providers/ecosia.ts`
- `packages/coding-agent/src/web/search/providers/google.ts`
- `packages/coding-agent/src/web/search/providers/mojeek.ts`

The ported portions are adapted to the DeepSeek Harness `ctx.web` seam; the provider is a
faithful port of oh-my-pi’s parallel `searchPublicWeb` aggregate (fan-out with soft/hard
deadlines, cross-engine consensus merge — Startpage, DuckDuckGo, Ecosia, Google, Mojeek).

oh-my-pi is distributed under the following MIT License:

```text
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## @hy-sde-org/effect

The provider's concurrency layer (fan-out with soft/hard deadlines, cross-engine
consensus merge) uses [`@hy-sde-org/effect`](https://www.npmjs.com/package/@hy-sde-org/effect) —
a trimmed source fork of [`effect`](https://github.com/Effect-TS/effect) `packages/effect`
at tag `effect@4.0.5` (commit `7f524e25cfb49a71ac39b0f44278d08d40dda5de`). The fork carries
only the combinator core (`Effect`, `Cause`, `Data`, `Deferred`, `Exit`, `Scheduler` and their
closed dependency set); the kept fiber runtime is unmodified upstream source. effect is
distributed under the MIT License (© the Effect-TS authors), included in the fork's LICENSE.

## Browser service and tool (oh-my-pi)

The agentic browser portion incorporated from the retired
`@hy-sde-org/dsh-browser` and `@hy-sde-org/dsh-tool-browser` packages is derived from
[oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT License, Copyright (c) 2025 Mario
Zechner, Copyright (c) 2025-2026 Can Bölük):

- `src/browser/stealth*.ts` — stealth launch flags and init scripts;
- `src/browser/relay/*` — browser-relay bridge/protocol multiplexing and kind resolution;
- `src/browser/service.ts`, `src/browser/aria.ts` — ARIA snapshot driving contract and
  browser-service backends;
- `src/tool-browser/*` — the model-facing `browser` tool surface.

## Playwright (bundled ARIA snapshot sources)

`src/browser/aria-bundle.ts` is the generated, vendored build of
[Playwright](https://github.com/microsoft/playwright)'s ARIA snapshot sources
(Apache-2.0, Copyright (c) Microsoft Corporation), used verbatim (bundle + evaluator shim)
exactly as oh-my-pi bundles it.

## Patchright (optional runtime integration)

[Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright) (Apache-2.0, Copyright
2026 Kaliiiiiiiiii-Vinyzu) is not vendored or compiled in — loaded at runtime as the
optional `patchright` peer behind the `app.patch` backend (`src/browser/patchright.ts`).

## DeepSeek Harness

The `ctx.browser` and `ctx.web` service shapes follow the DeepSeek Harness service seam
conventions (`Service`, inject, effect-scoped registration). DeepSeek Harness is MIT
License, Copyright (c) 2026 DeepSeek.

All other code in this package is MIT (see LICENSE).