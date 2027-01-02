import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import {
  buildSystemPrompt,
  DEFAULT_SYSTEM_PROMPT_TEMPLATE,
  Identity,
  loadIdentityDocument,
  loadMarkdownAsset,
  readIdentitySnapshot,
  resolveSystemPromptTemplate,
  SYSTEM_PROMPT_CONTENT_VARIABLES,
  SYSTEM_PROMPT_VARIABLES,
  tr,
} from '@coworker/core'
import { type Hono } from 'hono'
import { buildAdminConfigSnapshot } from '../../adminConfigSnapshot.js'
import { MAX_CONTENT_FILE_BYTES, CONTENT_FILENAME } from './helpers.js'
import { type AdminContext } from './context.js'

export function registerContentAndIdentityRoutes(app: Hono, ctx: AdminContext): void {
  const {
    config,
    runtime,
    inheritedConfig,
    identityDir,
    adminToken,
    parseContentKind,
    resolveContentRoot,
    resolveContentSlugDir,
    resolveContentSubFile,
    readUtf8Content,
    collectContentFiles,
    validatePrimaryContentFile,
    audit,
    extractSubFilePath,
  } = ctx

  app.get('/content/:kind', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const root = resolveContentRoot(kind)
    const primaryName = CONTENT_FILENAME[kind]
    const items: Array<Record<string, unknown>> = []
    if (existsSync(root)) {
      const dirs = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name !== 'archived')
        .map((d) => d.name)
        .sort()
      for (const slug of dirs) {
        const slugDir = path.join(root, slug)
        const filePath = path.join(slugDir, primaryName)
        if (!existsSync(filePath)) continue
        const raw = readFileSync(filePath, 'utf8')
        const st = statSync(filePath)
        const asset = loadMarkdownAsset(filePath, config.locale)
        let summary = ''
        let metadata: Record<string, unknown> = {}
        if (asset) {
          if (kind === 'skills') {
            summary = asset.description
            metadata = { version: asset.version }
          } else if (kind === 'palaces') {
            summary = asset.whenToAttach || asset.description
            metadata = {
              critical_skills: asset.criticalSkills,
              related_skills: asset.relatedSkills,
              memory_tags: asset.memoryTags,
            }
          } else {
            summary = String(asset.frontMatter['purpose'] ?? asset.frontMatter['goal'] ?? '')
            metadata = {
              enabled:
                asset.frontMatter['enabled'] !== undefined
                  ? Boolean(asset.frontMatter['enabled'])
                  : true,
              protected: Boolean(asset.frontMatter['protected']),
              trigger: String(asset.frontMatter['trigger'] ?? 'periodic'),
            }
          }
        }
        items.push({
          id: slug,
          path: filePath,
          raw,
          name: asset ? asset.name : slug,
          description: asset?.description ?? '',
          body: asset?.body ?? '',
          summary,
          valid: asset !== null,
          warning: asset ? '' : `Invalid ${primaryName}`,
          metadata,
          size_bytes: st.size,
          updated_at: new Date(st.mtimeMs).toISOString(),
          files: collectContentFiles(kind, slugDir),
        })
      }
    }
    return c.json({ items })
  })

  app.put('/content/:kind/:slug', async (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const body = (await c.req.json().catch(() => null)) as { raw?: string } | null
    if (typeof body?.raw !== 'string') {
      return c.json({ detail: 'raw markdown string is required' }, 422)
    }
    const targetPath = path.join(slugDir, CONTENT_FILENAME[kind])
    mkdirSync(slugDir, { recursive: true })
    const tmpPath = `${targetPath}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpPath, `${body.raw.trimEnd()}\n`, 'utf8')
    const check = validatePrimaryContentFile(kind, tmpPath)
    if (!check.valid) {
      unlinkSync(tmpPath)
      return c.json({ detail: check.warning || tr('api.admin.content_format_invalid') }, 422)
    }
    renameSync(tmpPath, targetPath)
    runtime.refreshSystemPrompt()
    audit(c, `content.${kind}.save`, slug)
    return c.json({ saved: true, path: targetPath })
  })

  app.get('/content/:kind/:slug/files', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    if (!existsSync(slugDir)) return c.json({ detail: tr('api.admin.content_root_missing') }, 404)
    return c.json({ files: collectContentFiles(kind, slugDir) })
  })

  app.get('/content/:kind/:slug/files/*', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const rel = extractSubFilePath(c.req.path, kind, slug)
    const resolved = resolveContentSubFile(slugDir, rel)
    if (!resolved.ok) return c.json({ detail: resolved.detail }, resolved.status)
    if (!existsSync(resolved.filePath) || lstatSync(resolved.filePath).isSymbolicLink()) {
      return c.json({ detail: tr('api.admin.file_missing') }, 404)
    }
    const st = statSync(resolved.filePath)
    if (!st.isFile()) return c.json({ detail: tr('api.admin.file_missing') }, 404)
    if (st.size > MAX_CONTENT_FILE_BYTES) {
      return c.json({ detail: tr('api.admin.file_too_large') }, 413)
    }
    const content = readUtf8Content(resolved.filePath)
    if (content === null) {
      return c.json({ detail: tr('api.admin.file_not_utf8') }, 415)
    }
    return c.json({
      path: resolved.relative,
      content,
    })
  })

  app.put('/content/:kind/:slug/files/*', async (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const rel = extractSubFilePath(c.req.path, kind, slug)
    const resolved = resolveContentSubFile(slugDir, rel)
    if (!resolved.ok) return c.json({ detail: resolved.detail }, resolved.status)
    const body = (await c.req.json().catch(() => null)) as { content?: string } | null
    if (typeof body?.content !== 'string') {
      return c.json({ detail: 'content string is required' }, 422)
    }
    const buf = Buffer.from(body.content, 'utf8')
    if (buf.byteLength > MAX_CONTENT_FILE_BYTES) {
      return c.json({ detail: tr('api.admin.file_too_large') }, 413)
    }
    mkdirSync(path.dirname(resolved.filePath), { recursive: true })
    const tmpPath = `${resolved.filePath}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpPath, buf)
    const isPrimary =
      path.basename(resolved.filePath) === CONTENT_FILENAME[kind] &&
      path.dirname(resolved.filePath) === path.resolve(slugDir)
    if (isPrimary) {
      const check = validatePrimaryContentFile(kind, tmpPath)
      if (!check.valid) {
        unlinkSync(tmpPath)
        return c.json({ detail: check.warning || tr('api.admin.content_format_invalid') }, 422)
      }
    }
    renameSync(tmpPath, resolved.filePath)
    if (isPrimary) runtime.refreshSystemPrompt()
    audit(c, `content.${kind}.file.save`, `${slug}/${resolved.relative}`)
    return c.json({ saved: true, path: resolved.filePath })
  })

  app.delete('/content/:kind/:slug/files/*', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const rel = extractSubFilePath(c.req.path, kind, slug)
    const resolved = resolveContentSubFile(slugDir, rel)
    if (!resolved.ok) return c.json({ detail: resolved.detail }, resolved.status)
    const isPrimary =
      path.basename(resolved.filePath) === CONTENT_FILENAME[kind] &&
      path.dirname(resolved.filePath) === path.resolve(slugDir)
    if (isPrimary) {
      return c.json({ detail: tr('api.admin.main_file_delete_forbidden') }, 409)
    }
    if (!existsSync(resolved.filePath) || lstatSync(resolved.filePath).isSymbolicLink()) {
      return c.json({ detail: tr('api.admin.file_missing') }, 404)
    }
    unlinkSync(resolved.filePath)
    let parent = path.dirname(resolved.filePath)
    const resolvedSlugDir = path.resolve(slugDir)
    while (parent !== resolvedSlugDir && parent.startsWith(resolvedSlugDir + path.sep)) {
      try {
        if (readdirSync(parent).length === 0) {
          rmSync(parent, { recursive: true, force: true })
          parent = path.dirname(parent)
        } else {
          break
        }
      } catch {
        break
      }
    }
    audit(c, `content.${kind}.file.delete`, `${slug}/${resolved.relative}`)
    return c.json({ deleted: true })
  })

  app.delete('/content/:kind/:slug', (c) => {
    const kind = parseContentKind(c.req.param('kind'))
    if (!kind) return c.json({ detail: 'Unknown content kind' }, 404)
    const slug = c.req.param('slug')
    const slugDir = resolveContentSlugDir(kind, slug)
    if (!slugDir) return c.json({ detail: tr('api.admin.content_identity_invalid') }, 400)
    const primaryPath = path.join(slugDir, CONTENT_FILENAME[kind])
    if (!existsSync(primaryPath)) {
      return c.json({ detail: tr('api.admin.content_missing') }, 404)
    }
    if (kind === 'subconscious') {
      const check = validatePrimaryContentFile(kind, primaryPath)
      if (check.protectedMode) {
        return c.json({ detail: tr('api.admin.protected_mode_delete_forbidden') }, 409)
      }
    }
    rmSync(slugDir, { recursive: true, force: true })
    runtime.refreshSystemPrompt()
    audit(c, `content.${kind}.delete`, slug)
    return c.json({ deleted: true })
  })

  app.get('/identity', (c) => {
    const identity = readIdentitySnapshot(identityDir)
    return c.json({
      name: identity.name || runtime.identity.name,
      location: identity.currentLocation,
      current_location: identity.currentLocation,
      personality: identity.personality,
      content: identity.personality,
      persona: identity.personality,
    })
  })

  app.put('/identity', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ detail: 'Invalid JSON body' }, 422)
    }
    const payload =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {}
    const identity = new Identity(identityDir)
    const patch: { name?: string; personality?: string; current_location?: string } = {}
    if (typeof payload['name'] === 'string') patch.name = payload['name']
    if (typeof payload['personality'] === 'string') patch.personality = payload['personality']
    else if (typeof payload['content'] === 'string') patch.personality = payload['content']
    else if (typeof payload['persona'] === 'string') patch.personality = payload['persona']
    if (typeof payload['current_location'] === 'string') {
      patch.current_location = payload['current_location']
    } else if (typeof payload['location'] === 'string') {
      patch.current_location = payload['location']
    }
    identity.update(patch)
    runtime.identity.name = identity.name
    runtime.refreshSystemPrompt()
    audit(c, 'identity.update', identity.name || 'identity')
    return c.json({
      name: identity.name,
      location: identity.currentLocation,
      current_location: identity.currentLocation,
      personality: identity.personality,
      content: identity.personality,
      persona: identity.personality,
    })
  })

  app.get('/system-prompt', (c) => {
    const snap = buildAdminConfigSnapshot(inheritedConfig, runtime, adminToken)
    const snapCfg =
      snap['config'] && typeof snap['config'] === 'object'
        ? (snap['config'] as Record<string, unknown>)
        : {}
    const snapAgent =
      snapCfg['agent'] && typeof snapCfg['agent'] === 'object'
        ? (snapCfg['agent'] as Record<string, unknown>)
        : {}
    const desiredTemplateRaw =
      typeof snapAgent['system_prompt_template'] === 'string'
        ? snapAgent['system_prompt_template']
        : ''
    const desiredTemplate = resolveSystemPromptTemplate(desiredTemplateRaw)
    const inheritedTemplate = resolveSystemPromptTemplate(config.agent.systemPromptTemplate)
    const overriddenFields = Array.isArray(snap['overridden_fields'])
      ? (snap['overridden_fields'] as string[])
      : []

    if (runtime.systemPromptBuilder) {
      const doc = runtime.systemPromptBuilder.buildDocument()
      const content = doc.prompt
      const sections = runtime.systemPromptBuilder.sectionPreviews(doc.sections)
      const activeTemplate = runtime.systemPromptBuilder.activeTemplate
      return c.json({
        template: runtime.systemPromptBuilder.rawTemplate,
        rendered: content,
        sections,
        content,
        characters: content.length,
        lines: content ? content.split(/\r?\n/).length : 0,
        active_template: activeTemplate,
        desired_template: desiredTemplate,
        inherited_template: inheritedTemplate,
        default_template: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
        variables: [...SYSTEM_PROMPT_VARIABLES],
        content_variables: [...SYSTEM_PROMPT_CONTENT_VARIABLES],
        section_previews: sections,
        overridden: overriddenFields.includes('agent.system_prompt_template'),
        prompt_pending_restart: activeTemplate !== desiredTemplate,
      })
    }
    const doc = loadIdentityDocument(config.dataDir)
    const rendered = buildSystemPrompt({ identity: doc.content, location: doc.location })
    return c.json({
      template: '',
      rendered,
      sections: [],
      content: rendered,
      characters: rendered.length,
      lines: rendered ? rendered.split(/\r?\n/).length : 0,
      active_template: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
      desired_template: desiredTemplate,
      inherited_template: inheritedTemplate,
      default_template: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
      variables: [...SYSTEM_PROMPT_VARIABLES],
      content_variables: [...SYSTEM_PROMPT_CONTENT_VARIABLES],
      section_previews: [],
      overridden: overriddenFields.includes('agent.system_prompt_template'),
      prompt_pending_restart: DEFAULT_SYSTEM_PROMPT_TEMPLATE !== desiredTemplate,
    })
  })
}
