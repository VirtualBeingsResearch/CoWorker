# @virtualbeings/dsh-plugin-coworker

Coworker teammates inside DeepSeek Harness (DSH Web and DSH Desktop).

```bash
pnpm --filter @virtualbeings/dsh-plugin-coworker run build
pnpm --filter @virtualbeings/dsh-plugin-coworker run build:dist
```

- `dist/index.js` — Host ESM plugin (`apply(ctx, config)`), with the Coworker
  server and CLI bundled for a standalone install.
- `dist/client.js` — Client classic script wrapped in
  `window.__ModuleLoader__.load({ id, factory })`.
- `dist-pkg/` — a clean, publishable tree with no `workspace:*` dependencies.

Open **Settings → Coworker** to connect a teammate. See `docs/DETAIL.md` for
the full capabilities, security model, and limitations.
