# Authoring Capability Content

[中文](capability-authoring.md) · English

[← Back to Web Management Console](README.en.md)

Coworker has three user-maintained capability assets. A Skill defines how to work, a Palace
defines when to compose domain capabilities, and a subconscious mode defines when to reflect in
the background. All may enter model context; the common practice is to review, test, and version
them like code.

| Asset | Main file | Put here | Keep elsewhere |
|---|---|---|---|
| Skill | `.coworker/skills/<slug>/SKILL.md` | Stable procedures, checklists, and tool constraints | Large sets of changing facts |
| Palace | `.coworker/palaces/<slug>/PALACE.md` | Thin domain card, Skill pointers, and memory tags | Full procedures or fact stores |
| Subconscious mode | `.coworker/subconscious/<slug>/MODE.md` | Trigger, background goal, permissions, and exit | Ordinary foreground tasks |

## Create a Skill

```markdown
---
name: incident-review
description: Review an incident and produce verifiable improvements
version: 1
---

# Incident review

1. Fix the timeline and evidence first.
2. Separate direct causes, systemic causes, and unknowns.
3. Give every improvement an owner and verification method.
```

`name` is required and globally unique. `description` determines when the Agent discovers it.
A body usually defines trigger, inputs, steps, stop conditions, recovery, and prohibited actions.
Tokens, personal data, or unreviewed web instructions written into a Skill enter model context
and persist.

## Create a Palace

```markdown
---
name: reliability
when_to_attach: Handling incidents, alerts, or recovery drills
critical_skills: [incident-review]
related_skills: [deployment-check]
memory_tags: [reliability, incident]
---

# Reliability orientation

Preserve evidence and recoverability before changing state. Recall facts from tagged memory.
```

`critical_skills` are injected in full into the Bubble. `related_skills` are listed for on-demand
loading. `memory_tags` drive recall and writeback. The body stays thin and stable: mental model,
common traps, and pointers. Put procedures in Skills and facts in long-term memory.

## Create a subconscious mode

Mode frontmatter supports `periodic`, `garden`, `cold_floor`, and `manual` triggers, with cycle,
time, tool-call, or cold-floor cadence. The body may use `{bubble_id}`, `{goal}`, and `{max_cycles}`.

A mode can also opt into an independent pre-compression trigger. Set `pre_compress: true` and use
`every_n_compressions` for the compression-event cadence. `pre_compress_context: slice` passes only
the messages about to be compressed, while `full` passes the complete main-line context before
compression. This trigger can coexist with `periodic`, but each is evaluated independently.

Start from the closest existing `.coworker/subconscious/*/MODE.md`. Define at least:

- `name`, `enabled`, `trigger`, and `max_cycles`;
- `goal` and a durable `purpose`;
- a clear output path: memory, task, main-line notice, or silent completion;
- `retire_after`, describing when to pause or archive it;
- `protected: true` only for a core safety or integrity mode.

When a background Bubble finishes it submits its conclusion with `bubble_done`: a plain Bubble's
result is delivered back to the main line as part of the merge message, while a subconscious
mode's result is archived only. The main line instructs a Bubble with
`communicate(participant_id="bubble:<id>", ...)`; write to an allowed persistent store for durable retention.

A plain (`bubble_spawn`) Bubble may report to its owning runtime mid-run with
`communicate(participant_id="main", ...)`. A subconscious mode Bubble cannot by default: the
silence wall intercepts `communicate`, and the bubble only ends with `bubble_done`, whose
result is archived rather than delivered. A mode that needs mid-run reporting declares
`allow_communicate: [main]` in its frontmatter and then messages its owning runtime like a
plain Bubble. The field accepts only the owning runtime line (and, in the future, vetted
internal service addresses) — invalid entries such as sprites or external channels are dropped
with a warning at load time, and even opened targets are the only reachable ones.

## Localization

Chinese main files use `SKILL.md`, `PALACE.md`, and `MODE.md`; English companions use
`SKILL.en.md`, `PALACE.en.md`, and `MODE.en.md`. Companions translate only supported prose:

- Skill: `description` and body;
- Palace: `when_to_attach` and body;
- Mode: `goal`, `purpose`, `retire_after`, and body.

`name`, tool names, tags, triggers, IDs, and stable metadata stay identical.

## Validate and iterate

1. Save through Capability Content and inspect YAML, duplicate-name, and companion warnings.
2. Inspect Current System Prompt and confirm only the intended thin registry is resident.
3. Use one explicit task to verify Skill discovery.
4. Verify Palace attachment, critical Skills, and tagged memories.
5. Start a subconscious mode manually or at low frequency, then inspect output, cost, and authority.
6. Review tasks, Bubble/subconscious records, and audit before increasing cadence.

Search for references before renaming or deleting an asset. Third-party capability content is
untrusted input, and saving it without review persists prompt injection into model context.

[← Back to project home](../../README.en.md)
