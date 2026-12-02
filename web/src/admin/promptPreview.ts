/**
 * Pure client-side preview of a System Prompt template, matching the server's
 * `createPromptTemplateToolkit` validation and rendering rules without any
 * network round-trip.
 */

export type PromptPreviewSection = {
  name: string;
  variable: string;
  content_variable: string;
  full_text: string;
  content: string;
  available: boolean;
};

export type PromptTemplateIssue =
  | { code: 'too_long' }
  | { code: 'unknown_variable'; variable: string }
  | { code: 'standalone_variable'; variable: string }
  | { code: 'duplicate_variable'; variable: string }
  | { code: 'conflicting_variable'; variable: string }
  | { code: 'missing_mandatory'; variables: string[] };

export type PromptPreviewResult = {
  text: string;
  characters: number;
  lines: number;
  issues: PromptTemplateIssue[];
  usedDefault: boolean;
};

const PLACEHOLDER_RE = /(?<!\\)\{\{([A-Z0-9_]+)\}\}/g;
const STANDALONE_RE = /^\s*\{\{([A-Z0-9_]+)\}\}\s*$/;
const ESCAPED_RE = /\\(\{\{[A-Z0-9_]+\}\})/g;
const MAX_TEMPLATE_CHARS = 100_000;

export function renderPromptPreview(
  draft: string,
  sections: readonly PromptPreviewSection[],
  options: {
    defaultTemplate: string;
    allowedVariables?: readonly string[];
    fallbackToDefault?: boolean;
    mandatoryVariables?: readonly string[];
  },
): PromptPreviewResult {
  const issues: PromptTemplateIssue[] = [];
  const values = new Map<string, string>();
  const allVars = new Set<string>();
  for (const name of options.allowedVariables ?? []) {
    allVars.add(name);
    allVars.add(`${name}_CONTENT`);
  }
  for (const section of sections) {
    allVars.add(section.variable);
    allVars.add(section.content_variable);
    values.set(section.variable, section.available ? section.full_text.trim() : '');
    values.set(section.content_variable, section.available ? section.content.trim() : '');
  }

  const trimmed = draft.trim();
  const usedDefault = !trimmed && options.fallbackToDefault !== false;
  const effective = usedDefault ? options.defaultTemplate : draft;

  if (draft.length > MAX_TEMPLATE_CHARS) {
    issues.push({ code: 'too_long' });
  }

  if (trimmed) {
    const seen = new Set<string>();
    const seenSections = new Set<string>();
    const reported = new Set<string>();
    const pushOnce = (key: string, issue: PromptTemplateIssue) => {
      if (reported.has(key)) return;
      reported.add(key);
      issues.push(issue);
    };
    for (const match of draft.matchAll(PLACEHOLDER_RE)) {
      const variable = match[1] ?? '';
      if (!allVars.has(variable)) {
        pushOnce(`unknown:${variable}`, { code: 'unknown_variable', variable });
        continue;
      }
      const start = match.index ?? 0;
      const lineStart = draft.lastIndexOf('\n', start - 1) + 1;
      const lineEndIdx = draft.indexOf('\n', start + match[0].length);
      const lineEnd = lineEndIdx < 0 ? draft.length : lineEndIdx;
      if (draft.slice(lineStart, start).trim() || draft.slice(start + match[0].length, lineEnd).trim()) {
        pushOnce(`standalone:${variable}`, { code: 'standalone_variable', variable });
      }
      if (seen.has(variable)) {
        pushOnce(`dup:${variable}`, { code: 'duplicate_variable', variable });
      }
      const sectionName = variable.endsWith('_CONTENT') ? variable.slice(0, -8) : variable;
      if (seenSections.has(sectionName) && !seen.has(variable)) {
        pushOnce(`conflict:${sectionName}`, { code: 'conflicting_variable', variable: sectionName });
      }
      seen.add(variable);
      seenSections.add(sectionName);
    }
    const missing = (options.mandatoryVariables ?? []).filter(
      name => !seen.has(name) && !seen.has(`${name}_CONTENT`),
    );
    if (missing.length > 0) {
      issues.push({ code: 'missing_mandatory', variables: missing });
    }
  }

  if (!effective.trim()) {
    return { text: '', characters: 0, lines: 0, issues, usedDefault };
  }

  const output: string[] = [];
  let suppressNextBlank = false;
  for (const line of effective.split(/\r?\n/)) {
    const standalone = STANDALONE_RE.exec(line);
    if (standalone) {
      const variable = standalone[1] ?? '';
      if (allVars.has(variable)) {
        const rendered = values.get(variable) ?? '';
        if (rendered) {
          output.push(...rendered.split(/\r?\n/));
          suppressNextBlank = false;
        } else {
          suppressNextBlank = true;
        }
        continue;
      }
    }
    if (suppressNextBlank && !line.trim()) {
      suppressNextBlank = false;
      continue;
    }
    suppressNextBlank = false;
    output.push(line.replace(ESCAPED_RE, '$1'));
  }

  while (output.length > 0 && !output[0]?.trim()) output.shift();
  while (output.length > 0 && !output[output.length - 1]?.trim()) output.pop();
  const text = output.length > 0 ? output.join('\n') : '';
  return {
    text,
    characters: text.length,
    lines: text ? output.length : 0,
    issues,
    usedDefault,
  };
}
