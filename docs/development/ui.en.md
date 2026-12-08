# CoWorker shared UI

[中文](ui.md) · English

The Web console and DSH plugin import buttons and selection controls from `@coworker/ui/primitives`, and page headers, settings cards, and field rows from `@coworker/ui/patterns`. Pages own business state, API requests, and localized copy. Shared components receive labels, hints, and callbacks through props.

## Themes and overlays

Web has its own color preference and semantic tokens. The plugin inherits the host theme, text size, and hairline width through `dsh-host.css`. Controls use semantic colors and six radii (4, 8, 12, 16, 20, 28 px). Layouts can adapt to their containers and preserve adequate target size for coarse pointers.

Pages provide an overlay mount point through `PortalProvider`. The plugin mount point unmounts with its slot. Overlays inside a native `dialog` mount inside the dialog to stay in the top layer and remain keyboard-focusable.

## Selection controls

- Use `Select` for single choices from a fixed set. Pass choices as data. For longer lists, the `search` prop accepts application-localized search copy.
- `name` includes the actual value in `FormData`, and `required` participates in native form validation. Disabled options can represent the current value and are skipped during keyboard navigation. Use `triggerRef` to restore focus after an operation.
- Keep an editable input for custom model IDs. Use checkbox groups for invitations and mentions that allow multiple choices.

## Settings and messages

- `PageHeader`, `SettingsSection`, and `SettingsRow` define page headings, surfaces, and field layout. `StickyActionBar` takes save and cancel button props and preserves native form submission.
- `CopyableField` renders a selectable read-only value and a copy action. The caller owns clipboard access and feedback. `DangerZone` groups high-impact actions. `ConfirmDialog` focuses Cancel first and can disable actions and Escape while a request is pending.
- `ChatComposer`, `ChatMessageText`, and `TimelineFeed` share input, text presentation, and a named scrolling log. Each page manages drafts, retries, mentions, and read state.
- `Switch` preserves native checkbox form behavior. `SegmentedControl` uses native radios for a group of finite choices. `CodeEditorField` accepts controlled text and a line summary provided by the page.

## Verification

```bash
pnpm test packages/ui/test packages/dsh-plugin/test/select-controls.browser.test.ts
npm --prefix web test
npm --prefix web run build
pnpm --dir packages/dsh-plugin run build
```

Browser regressions use an installed Chromium and host-compatible React 18. They cover form filters, retrying part of a multiple selection, voice-device focus, dialog dismissal order, and native radio and switch keyboard behavior. Style guards cover the shared components, DSH client CSS Modules, and migrated Web control styles. Release builds copy the full third-party license from the shared package.
