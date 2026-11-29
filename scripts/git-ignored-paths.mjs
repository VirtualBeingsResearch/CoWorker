import { execFileSync } from 'node:child_process'

/**
 * The paths Git ignores under `root`, as ESLint ignore patterns relative to it.
 *
 * Git applies every `.gitignore` of the tree, including the ones tools write
 * into their own directories: uv ignores the whole of a cache or environment
 * directory that way, which is how JavaScript from inside such directories
 * ended up being linted. Only untracked paths are reported, so build output
 * that is tracked has to be ignored where the linter is configured.
 *
 * Without Git, outside a repository, or when Git fails or does not answer in
 * time, nothing is known and an empty list is returned: the caller's own list
 * then has to do.
 *
 * @param {string} root - the directory to list from, normally the repository.
 * @returns {string[]}
 */
export function gitIgnored(root) {
  try {
    const output = execFileSync(
      'git',
      [
        '-C',
        root,
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        // A directory whose content is ignored as a whole is named once.
        '--directory',
        '-z',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 },
    )
    return output
      .split('\0')
      .filter(Boolean)
      .map((entry) => (entry.endsWith('/') ? `${entry}**` : entry))
  } catch {
    return []
  }
}
