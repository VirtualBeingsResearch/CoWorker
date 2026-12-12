# Third-party notices

The interface (`@coworker/platform-ui`) is under the repository's MIT licence,
and is built only of pieces under permissive licences. Nothing under AGPL,
BSL, EPL or a commercial licence is bundled: no code of Plane, Outline, Huly
or TipTap Pro is in it.

What the web page and the DeepSeek Harness panel bundle:

| Package | Licence | What it is used for |
| --- | --- | --- |
| react, react-dom | MIT | the page itself |
| @tiptap/core, @tiptap/pm, @tiptap/starter-kit | MIT | the schema every editor and the server read a document with |
| prosemirror-model, -state, -view, -transform, -commands, -keymap, -history, -schema-list, -changeset, -dropcursor, -gapcursor, -inputrules | MIT | under `@tiptap/pm` |
| yjs, y-protocols, lib0 | MIT | the document every collaborator holds the same of |
| y-prosemirror | MIT | keeping ProseMirror and the Yjs document one document |
| @hocuspocus/provider | MIT | the live connection of an editor to its host |
| @coworker/ui | MIT | the design tokens of the repository |

The web build writes the exact versions out with itself, and stops if any of
them is not under a permissive licence (`scripts/build.mjs`).
