# CoWorker shared UI

[中文](ui.md) · English

## Architecture and dependencies

- **L1 primitives and generic patterns (`@coworker/ui/primitives`, `@coworker/ui/patterns`, shared icons, and hooks)**: zero business concepts, zero domain DTOs, and zero built-in copy (all strings pass through props). Every L1 runtime export is covered by the showcase (`ui-demo`). `primitives` and `hooks` never depend on `patterns`.
- **L2 domain view subpaths (exported via dedicated subpaths, never re-exported from the top-level `@coworker/ui` barrel)**: currently `@coworker/ui/platform`, `@coworker/ui/collab-editor`, `@coworker/ui/im`, `@coworker/ui/voice`, and `@coworker/ui/node-admin` compose L1 pieces, self-contained pure ViewModel types, and required frontend engines. L2 subpaths must not hard-import one another: cross-module embedding uses slots (such as an editor slot or call-bar slot), and cross-panel navigation uses host callbacks.
- **L3 thin host shells (`web/`, `packages/platform-ui`, `packages/dsh-plugin`)**: own only routing, authentication and sessions, network/protocol transport (`PlatformClient`, DSH RPC, WebRTC state machines), host lifecycle, theme/overlay mounting, and locale catalog loading, injecting data, actions, and translation functions through adapters, props, and context.
- **Zero workspace dependencies and dependency inversion**: the entire `packages/ui` package (both L1 and all L2 subpaths) never imports `@coworker/platform-core`, `@virtualbeings/im-proto`, `@coworker/i18n`, or any other workspace package, and never holds module-level mutable locale singletons. Isomorphic document schemas, block plugins, and collaborative connection factories are injected via props by the owning shell; protocol DTOs cross the boundary through structurally compatible pure ViewModel types.
- **Heavy-dependency isolation**: heavy frontend engines (such as the collaborative rich-text editor) stay isolated behind dedicated subpaths so that `sideEffects: ["**/*.css"]` keeps unrelated host bundles free of unused code, styles, and third-party license notices.
- **Host injection contracts**: copy is injected through `I18nProvider`, `useTr`, and `useI18n`, with no locale singleton in the shared package; platform surfaces receive `SurfaceValue` through `SurfaceContextProvider`, and hosts assemble the `renderCollabEditor`, `renderDocumentTitle`, and `callBar` slots; the collaborative editor receives schemas, block plugins, URI parsing, and connection factories through `CollabEditorRuntime`. IM, voice, and node-governance views depend only on structurally compatible ViewModels and callbacks, while network, RPC, WebRTC state machines, and local catalogs remain in the host shell.
- **Build and license notices**: third-party notices for `web`, `platform-ui`, and `dsh-plugin` are generated from each bundle's actual metafile/module graph; host bundles must not include unreferenced heavy subpaths.

## Design-reduction principles

- **Extract pure components first**: when decomposing platform and DSH surfaces, extract business-agnostic structures into L1 primitives and patterns (such as avatars, skeletons, kanban boards, comment threads, decision/approval cards, notice banners, step and token-exchange flows, navigation trees, profile cards, call control bars, and editor frames) instead of wrapping large business-bound blocks as black boxes.
- **Decompose workflow-heavy pages too**: proposal approvals, room invitations and migration confirmations, workbench agent-collaboration approvals, node pairing, cross-host binding codes, host-retirement countdowns, and space imports reduce to recurring standard patterns (decision cards, diff views, step/token exchange, notice banners, and bulk action bars) driven by shell-provided steps, copy, and handlers.
- **Treat an irreducible page as a design smell**: when a page cannot be composed from standard primitives and patterns without hand-rolled controls or bespoke CSS, review and simplify the interaction design into a shared pattern first rather than accumulating one-off styles or duplicate primitives in the host shell. The target steady state for host shells is near-zero private component CSS and zero hand-rolled base controls.
- **Styling and runtime surface**: shared components and pages use CSS Modules and `--cw-*` semantic tokens, with `web.css` and `dsh-host.css` exposing the exact same set of semantic aliases. Host entries mount `PortalProvider`, `ToastProvider`, and input-modality wiring uniformly without per-surface control forks or custom portal containers. The node-admin governance, pairing, identity-backup, relay, route, and workbench styles are owned by their own CSS Modules, render standalone, and do not depend on the IM scope; voice participates in a room page through its public `placement` prop and its own styles. Icons use one unsuffixed shared naming scheme: both 24-grid platform icons and 16-grid DSH-specific icons follow it. Platform styles are split by area into shell, catalog, marks, states, page, forms, search, cards, chat, board, editor, markdown, migration, accounts, onboarding, and workitem modules; [platform.module.css](../../packages/ui/src/platform/platform.module.css) keeps only the shared layout core and container-query-coupled rules (about 1,300 lines). The platform root is scoped by the `data-pw-root` attribute, and its views use the shared Button, Input, Textarea, Checkbox, Radio, and Select primitives; apart from the editor-shared `pw-title`, `pw-title-input`, and `pw-editor-tools` classes, platform no longer uses `:global` selectors for scoping. The IM and voice layout styles are resolved by their own CSS Modules and no longer contain `:global` selectors.

## Interaction contracts

- **Feedback tiers**: transient success uses `Toast`; actionable validation or submission errors render inline next to the control or form without discarding user input; page-level failures render a status card with a retry action.
- **High-risk confirmations**: irreversible actions go through the shared confirmation dialog — Cancel receives initial focus. When `action` returns a Promise, the confirmation stays open until it settles, with confirm, cancel, and `Esc` locked; on settlement it closes and returns focus to the trigger.
- **Async state distinction**: distinguish initial load, background refresh (no blank flash), true empty state (with a primary action), and empty filter results (with a clear-filters action).
- **Keyboard, focus, and IME**: shortcuts such as `Enter` and `Esc` pass through the IME composition guard; dismissible or cancellable interactions respond to `Esc` (with each active component deciding its own dismiss granularity) and restore focus to the trigger on dismiss.
- **Dirty state and drafts**: unsaved form edits are owned by the shared save bar (preserving the draft on failure), and text drafts stay isolated per target.

## Component showcase

`npm --prefix web run demo` starts the dev server and opens `http://localhost:5173/ui.html`, displaying `@coworker/ui` L1 exports with toggles for Web/DSH themes, light/dark modes, and Chinese/English. The showcase is development-only and excluded from `vite build`.

## Verification

```bash
pnpm test packages/ui/test packages/dsh-plugin/test/select-controls.browser.test.ts
pnpm test packages/platform-ui/test --exclude '**/*.browser.test.ts'
PLATFORM_UI_BROWSER_REQUIRED=1 pnpm test packages/platform-ui/test/browser
npm --prefix web test
npm --prefix web run build
pnpm --dir packages/dsh-plugin run build
```

Style invariants, component boundaries, showcase coverage, and React 19 alignment are enforced by `packages/ui/test/{invariants,component-boundaries,ui-demo}.test.ts` and `scripts/test/react19.test.ts`.
