# CoWorker shared UI

[中文](ui.md) · English

The Web console, collaboration platform, and DSH plugin share primitives and reusable patterns from `@coworker/ui` (`@coworker/ui/primitives`, `@coworker/ui/patterns`, and dedicated subpaths). Thin host shells own business state, API transport, host integration, and localized copy; shared components receive data, labels, hints, and callbacks through props, slots, and context.

## Layering and design-reduction principles

To prevent the Web console, `packages/platform-ui`, and `packages/dsh-plugin` from drifting into duplicate controls, private stylesheets, or business-coupled monoliths, UI decomposition and evolution follow these rules:

### Three-layer boundaries and dependency direction

- **L1 primitives and generic patterns (`@coworker/ui/primitives`, `@coworker/ui/patterns`, shared icons, and hooks)**: zero business concepts, zero domain DTOs, and zero built-in copy (all strings pass through props). Every L1 runtime export is covered by the showcase (`ui-demo`). `primitives` and `hooks` never depend on `patterns`.
- **L2 domain view subpaths (exported via dedicated subpaths, never re-exported from the top-level `@coworker/ui` barrel)**: compose L1 pieces, self-contained pure ViewModel types, and required frontend engines. L2 subpaths must not hard-import one another: cross-module embedding uses slots (such as an editor slot or call-bar slot), and cross-panel navigation uses host callbacks.
- **L3 thin host shells (`web/`, `packages/platform-ui`, `packages/dsh-plugin`)**: own only routing, authentication/sessions, network and protocol transport (`PlatformClient`, DSH RPC, WebRTC state machines), host lifecycle, CSS/theme mounting, and locale catalog loading, injecting data, actions, and translation functions through adapters, props, and context.

### Zero workspace dependencies and dependency inversion

- The entire `packages/ui` package (both L1 and all L2 subpaths) never imports `@coworker/platform-core`, `@virtualbeings/im-proto`, `@coworker/i18n`, or any other workspace package, and never holds module-level mutable locale singletons.
- Isomorphic document schemas, block plugins, and collaborative connection factories are injected via props by the owning shell; protocol DTOs cross the boundary through structurally compatible pure ViewModel types with zero cross-package runtime dependency.
- Heavy frontend dependencies (such as the collaborative rich-text editor engine) stay isolated behind dedicated subpaths so that `sideEffects: ["**/*.css"]` keeps unrelated bundles (such as `web/`) free of unused code, styles, and third-party license notices.

### Design-reduction principles

- **Extract pure components first**: when refactoring platform and DSH surfaces, extract business-agnostic structures into L1 primitives and patterns (such as avatars, skeletons, kanban boards, comment threads, decision/approval cards, notice banners, step and token-exchange flows, navigation trees, profile cards, call control bars, and editor frames) instead of wrapping large business-bound blocks as black boxes.
- **Decompose workflow-heavy pages too**: proposal approvals, room invitations and migration confirmations, workbench agent-collaboration approvals, node pairing, cross-host binding codes, host-retirement countdowns, and space imports reduce to a small set of recurring interaction patterns (decision cards, diff views, step/token exchange, notice banners, and bulk action bars) driven by shell-provided state, copy, and handlers.
- **Treat an irreducible page as a design smell**: when a page cannot be composed from standard primitives and patterns without hand-rolled controls or bespoke CSS, review and simplify the interaction design into a shared pattern first rather than accumulating one-off styles or duplicate primitives in the host shell. The target steady state for host shells is near-zero private component CSS and zero hand-rolled base controls.
- **Strict visual and infrastructure unification**: avoid per-surface forks of shared controls (such as separate `Button`, `Chip`, `Modal`, or custom portal containers). Every component uses CSS Modules, the six radii, hairline widths, `--cw-alias-*` semantic tokens, and `PortalProvider` / `ToastProvider` / input-modality wiring, while `web.css` and `dsh-host.css` expose the exact same set of semantic aliases.

## Themes and overlays

Web has its own color preference and semantic tokens. The plugin inherits the host theme, text size, and hairline width through `dsh-host.css`. Controls use semantic colors and six radii (4, 8, 12, 16, 20, 28 px). Layouts can adapt to their containers and preserve adequate target size for coarse pointers.

Pages provide an overlay mount point through `PortalProvider`. The plugin mount point unmounts with its slot. Overlays inside a native `dialog` mount inside the dialog to stay in the top layer and remain keyboard-focusable.

- Pair `IconButton` with an accessible name and a visible `Tooltip` hint; touch taps now toggle the hint too. Use `HoverCard` for read-only previews that open on hover or button activation and close with Escape.
- `Menu` and option lists use the `MenuSurface` material. In the conversation list, the menu expands inline and scrolls with its row; pass `container` and `anchor` to float it beside the trigger through clipping ancestors, where its width follows the trigger but never drops below 176px so short labels stay off a second line beside the check glyph and padding. After Escape dismisses, the caller restores trigger focus; after Tab dismisses, the browser has already moved focus, so do not steal it back. A pointer press or focus outside the menu and its anchor also dismisses it with `outside`, which likewise must not steal focus back. Arrow keys move between enabled rows and skip disabled ones.
- Place `ToastProvider` within the portal provider and call `useToast` for short success messages: up to three are stacked and each repeat is re-announced; anchored toasts float beside their trigger while the rest use the bottom viewport. Keep errors and messages that require an action next to the relevant control.

## Selection controls

- Use `Select` for single choices from a fixed set. Pass choices as data. The menu width follows its trigger but never drops below 176px, or 224px for searchable menus, so short labels are not squeezed onto a second line by the selected check glyph. The check glyph alone marks the selected option — no selected fill — and the hover and keyboard cursor is independent of selection. While the menu is open the trigger keeps its open-state indication (accent border plus translucent halo), pointer interaction included; ordinary focus indication still stays hidden under pointer modality. For longer lists, the `search` prop accepts application-localized search copy: Escape clears the query before closing, and the closed trigger still supports type-ahead.
- `name` includes the actual value in `FormData`, and `required` participates in native form validation. Disabled options can represent the current value and are skipped during keyboard navigation. Use `triggerRef` to restore focus after an operation.
- Use `EditableCombobox` for free text such as custom model IDs; its suggestion list shares the 176px width floor with select menus. Callers provide the toggle and empty-state copy. Use checkbox groups for invitations and mentions that allow multiple choices.
- `SegmentedTabs` links tabs and panels. Use Arrow keys, Home, and End to move focus. Tabs can activate with focus or on Enter and Space. A `className` merges with the defaults, which are zero-specificity, so ordinary page CSS overrides them; the selected button also carries an `active` class.
- `SearchField` shows unfinished IME text and updates the search when composition ends; the clear action hides during a live composition, and the decorated field shows no native cancel marker. `FilterBar` uses `Pill` buttons with a pressed state and ships its own wrapping layout with 8px gaps. Use `Tag` for read-only labels.

## Settings and messages

- `PageHeader`, `SettingsSection`, and `SettingsRow` define page headings, surfaces, and field layout. `SettingsRow` renders a `div` (labels never nest) and associates a single control child via `htmlFor` or an automatically injected id and `aria-labelledby`. `StickyActionBar` takes save and cancel button props and preserves native form submission.
- `CopyableField` renders a selectable read-only value and a copy action. The caller owns clipboard access and feedback. `DangerZone` groups high-impact actions. `ConfirmDialog` focuses Cancel first and can disable actions and Escape while a request is pending.
- `ChatComposer`, `InlineRichEditor`, `ChatMessageContent`, `MessageBubble`, `AttachmentStrip`, `TimelineFeed`, and `JumpToBottomButton` share chat input, message rendering, attachments, and named scrolling logs. `ChatComposer` embeds an inline atomic-token editor built on Lexical core (`lexical`, `@lexical/plain-text`, `@lexical/history`, without `@lexical/react`), supporting `@mention` trigger completion inside `MenuSurface`, auto-growing height, unified `Enter` / `Ctrl/Cmd+Enter` submit shortcuts with IME composition guards, drag-and-drop and pasted file attachments, and structured `ComposerDocument` drafts that pages isolate and persist per conversation. `MessageBubble` renders safe full Markdown (headings, fenced code blocks with one-click copy, lists/task lists, nested blockquotes, tables, allow-listed links, inline/display LaTeX math, bidirectional text, and zero raw HTML) plus inline mention chip highlights through `ChatMessageContent` (powered by the `marked` lexer AST and `katex` native MathML output without external font assets, also reused for Web profile README previews), alongside one-click message copy; `useStickyMessageScroll` and `JumpToBottomButton` unify sticky-bottom following without stealing scroll position while reading history.
- `AttachmentPicker` provides a hidden file input and a trigger button, drops selections beyond `maxCount` given the current count, and keeps list keys stable. `AttachmentChip` renders one attachment chip — extension badge, one-line truncated name, human-readable size — where `actions` appends controls such as removal or download and native `li` attributes (for example `data-oversize`) pass through. `PendingAttachments` renders each pending entry as that chip with an icon removal button and highlights entries beyond `maxBytes` individually; `hasOversizeAttachments` lets the page reuse the same check as the alert. Pending entries, the upload flow, and localized texts stay with the page.
- `FileInput` keeps a hidden native input for the `name`, `accept`, `required`, and FormData contract, opens the picker through a trigger button, and shows the chosen file name. Remount the field when the surrounding form is reset programmatically.
- `KeyValueList` associates field names and values with native description list markup. It supports aligned rows and a card layout.
- `MasterDetailLayout` provides a two-column grid with columns that can shrink. The page owns breakpoints, scrolling, and narrow-screen back navigation. `DisclosureRow` uses native disclosure behavior. `CodeSurface` keeps text selectable, and `JsonTree` expands branches on demand. Overflowing content in either component becomes a named region that keyboard users can focus and scroll.
- `Switch` preserves native checkbox form behavior. `SegmentedControl` uses native radios for a group of finite choices. `CodeEditorField` accepts controlled text and a line summary provided by the page.
- `DataList` renders directories such as people and sprites as named native lists. The caller provides stable item IDs and chooses whether each row is a button, a link, or text.
- `DataTable` renders structured rows with native table semantics, row headers, and sort indicators. The page owns sorting and data fetching. When a table overflows horizontally, keyboard users can focus and scroll its viewport.

## Component implementation

- Use CSS for layout. Pixel measurements belong in dedicated hooks for cases such as choosing where to place a popup or giving keyboard users access to actual scroll overflow.
- Compute derived state during render. Keep shared form drafts with their common owner and assign stable list IDs when loading or adding rows.
- The component guard checks direct layout reads inside effects, synchronous calls to common parent state setters, drafts populated on mount, and named child components defined during render. Reviewers still check indirect state writes and whether list keys stay stable as product data changes.
- Use the composition guard for Enter and Escape. Focus indication uses shared tokens: the control's border turns accent and a translucent halo accompanies it. Web tracks input modality and the DSH plugin reads it from the host.

## Status page cube

The status page draws the 3×3×3 cube in CSS 3D. The whole cube rotates slowly around two axes to reveal all six faces as individual layers make random 90-degree turns. Sticker colors stay attached to their pieces. With reduced motion enabled, colored ASCII art renders the same two-axis spin and random layer turns at eight frames per second. Animation pauses in the runtime log and in background tabs.

## Component showcase

`npm --prefix web run demo` starts the dev server and opens `http://localhost:5173/ui.html`, showing every `@coworker/ui` export in one place. The page toggles between the Web and DSH themes, light and dark, and Chinese and English. The DSH theme offers "host tokens" (the real `--dsw-*` palette and host mechanics transcribed from deepseek-harness `ui-theme`) and "system fallback" (the semantic system colors the browser tests see). Preferences persist in the URL, so a link lands on a specific theme and section.

The showcase is development-only: `ui.html` is not in the `vite build` entry list, the shipped bundle under `packages/server/public` stays untouched, and product entries must not reference the demo code. `pnpm test packages/ui/test/ui-demo.test.ts` requires every new runtime export to gain a demo and checks that the `PortalProvider`, `ToastProvider`, and input-modality wiring stays intact.

## Verification

```bash
pnpm test packages/ui/test packages/dsh-plugin/test/select-controls.browser.test.ts
npm --prefix web test
npm --prefix web run build
pnpm --dir packages/dsh-plugin run build
```

The DSH `0.3` host provides **React 19** to the browser module table through `@deepseek-ai/dsh-client-ui-react` (`react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, and `@tanstack/react-virtual`), matching the Web console (`web/`). The whole repository's shared packages now standardize on React 19. Workspace browser regressions currently run with an installed Chromium against `@coworker/ui`'s React 19 dev dependency (`peerDependencies` accept only React 19); they cover selection controls, native switches, overlays, narrow tables, and the call bar. Style guards cover shared components, DSH client CSS Modules, and all Web stylesheets — including the showcase sources. Exceptions for palette definitions, chart marks, and decorative shapes are recorded by declaration. Release builds copy the full third-party license from the shared package.
