# CoWorker Shared UI

[中文](ui.md) · English

[← Back to Development and Collaboration](README.en.md)

## Layers and dependencies

- **L1 primitives and patterns (`@coworker/ui/primitives`, `@coworker/ui/patterns`, shared icons, and hooks)**: zero domain concepts, zero domain DTOs, and zero baked-in copy (copy is passed via props). Every runtime export is covered by the component showcase (`ui-demo`). `primitives` and `hooks` never import `patterns`.
  - The inline rich composer (`InlineRichEditor`) is built on lightweight **TipTap / ProseMirror** (`@tiptap/core` and `@tiptap/pm` only — no Lexical, StarterKit, Yjs, or Hocuspocus), keeping the editor foundation unified with future collaborative document editing.
- **L2 domain subpaths (exported by subpath only, never re-exported from `@coworker/ui`)**: currently `@coworker/ui/im` (direct messages, rooms, Spaces, threads, attachments, search, system inbox) and `@coworker/ui/node-admin` (node pairing, identity backup/restore, relay settings, multi-hop routes, hosted room governance), composing L1 components with structurally compatible ViewModel types. L2 subpaths never laterally depend on one another.
- **L3 thin host shells (`apps/web/`, `packages/dsh-plugin`)**: own routing, authentication/session state, network/RPC transport, host lifecycle, theme/portal mounting, and locale catalog loading, injecting data, actions, and translators into shared components through adapters, props, and context.
- **Zero workspace dependencies and dependency inversion**: `packages/ui` imports no other workspace package (`@virtualbeings/im-proto`, `@coworker/i18n`, etc.) and holds no mutable locale singleton; protocol DTOs are received as structurally compatible ViewModels.
- **Isolation and third-party notices**: `packages/ui` declares `sideEffects: ["**/*.css"]` so host builds do not pull in unused subpaths or dependencies. Third-party notices for `apps/web` (`packages/server/public/THIRD_PARTY_NOTICES.md`) and `packages/dsh-plugin` (`packages/dsh-plugin/dist/THIRD_PARTY_NOTICES.md`) are generated from each build's actual bundle graph/metafile.

## Design reduction and styling

- **Push pure structures down first**: extract recurring structures (avatars, empty states, confirmation dialogs, status banners, chat lists, composers, selects, multi-step flows, and save bars) into domain-free L1 primitives or patterns rather than duplicating hand-rolled controls or bespoke CSS in host shells.
- **Unified tokens and scoping**: shared components and views use CSS Modules and `--cw-*` semantic tokens, with `web.css` and `dsh-host.css` exposing the same semantic aliases. Host entries mount `PortalProvider`, `ToastProvider`, and input-modality wiring uniformly. `@coworker/ui/im` and `@coworker/ui/node-admin` own their own CSS Modules, render standalone, and avoid `:global` scoping selectors.

## Interaction contracts

- **Feedback tiers**: transient success uses `Toast`; actionable validation or submission errors render inline next to the control or form without discarding user input; page-level failures render a status card with a retry action.
- **High-risk confirmations**: irreversible actions go through the shared confirmation dialog with initial focus on Cancel. When `action` returns a Promise, the dialog stays open with confirm, cancel, and `Esc` locked until settlement, then closes and restores focus to the trigger.
- **Async state distinction**: distinguish initial load, background refresh (no blank flash), true empty state (with a primary action), and empty filter results (with a clear-filters action).
- **Keyboard, focus, and IME**: shortcuts such as `Enter` and `Esc` pass through the IME composition guard; dismissible overlays respond to `Esc` and return focus to the trigger on dismiss.
- **Dirty state and drafts**: unsaved form edits are managed by the shared save bar (preserving drafts on failure), and chat drafts stay isolated per target conversation.

## Component showcase

`pnpm run web:demo` starts the dev server and opens `http://localhost:5173/ui.html`, displaying `@coworker/ui` L1 exports with toggles for Web/DSH themes, light/dark modes, and Chinese/English. The showcase is development-only and excluded from `vite build`. `pnpm run web:dev` starts the regular Web admin dev server.

## Verification

```bash
pnpm run test:ui
COWORKER_BROWSER_TEST_REQUIRED=1 pnpm test packages/ui/test/browser packages/dsh-plugin/test/select-controls.browser.test.ts packages/dsh-plugin/test/slot-layout.browser.test.ts packages/dsh-plugin/test/message-scroll.browser.test.ts packages/dsh-plugin/test/status-home.browser.test.ts
pnpm run web:test
pnpm run web:build
pnpm run dsh:build
```

`COWORKER_BROWSER_TEST_REQUIRED=1` makes browser tests fail instead of skipping when Chromium is missing; Web browser tests also accept `WEB_BROWSER_TEST_REQUIRED=1`. Style invariants, component boundaries, showcase coverage, and React 19 alignment are enforced by `packages/ui/test/{invariants,component-boundaries,ui-demo}.test.ts` and `scripts/test/react19.test.ts`.
