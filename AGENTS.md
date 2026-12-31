# Agent development workflow

## Project documentation index

Consult the relevant canonical docs as needed rather than relying on assumptions:

- `CONTRIBUTING.md` (`CONTRIBUTING.en.md`): contribution scope, validation checks, localization/i18n, changelog policy, and pull-request requirements (including documenting model-facing prompt changes).
- `docs/development/README.md` (`README.en.md`) and `docs/development/development.md` (`development.en.md`): environment setup, local commands, UI/desktop/documentation maintenance guides.
- `SECURITY.md` (`SECURITY.en.md`): security boundaries and vulnerability reporting.

## Repository roles

- Canonical upstream repository: `git@github.com:VirtualBeingsResearch/CoWorker.git` (`upstream`). If missing, add it with:

  ```bash
  git remote add upstream git@github.com:VirtualBeingsResearch/CoWorker.git
  ```

- Local `origin` is the developer's personal fork. Resolve `<fork-owner>` from `origin` rather than hard-coding it.
- Verify resolved repository and branch targets before changing remotes, pushing, or opening a PR. Never force-push `main` or discard divergent work unless the user explicitly approves.

## Branch synchronization and isolation

Before starting new work from `main`, fast-forward local `main` from upstream and mirror it to the fork (or run `gh repo sync <fork-owner>/CoWorker --source VirtualBeingsResearch/CoWorker --branch main` followed by a fast-forward-only local pull; never use `--force` automatically):

```bash
git switch main
git fetch upstream
git merge --ff-only upstream/main
git push origin main
```

- Start new work only from this synchronized `main` on a focused branch (`feat/<slug>`, `fix/<slug>`, or `chore/<slug>`).
- Keep `main` free of feature commits. If fast-forward fails, stop and inspect the divergence instead of creating a merge commit or forcing.
- When the current branch already belongs to the assigned work, stay on it rather than switching to `main`.
- Never overwrite, stash, commit, or absorb unrelated local changes.

## Local delivery and commit boundary

- Default delivery boundary is local completion: implement, run relevant checks from `CONTRIBUTING.md`, review the final diff, create scoped conventional commit(s), and report results alongside any unrun or failing checks.
- Scoped local commits are authorized by default unless the user asks not to, validation materially failed, the current branch is ambiguous, or the commit would include unrelated work.
- Do not push, create a PR, or merge unless the user explicitly requests that specific remote operation in the current conversation. General requests to implement, complete, ship, or deliver authorize only scoped local commits.

## Optional push and pull-request workflow

Run only when the user explicitly requests pushing or opening a PR in the current conversation:

```bash
git push -u origin <feature-branch>

gh pr create \
  --repo VirtualBeingsResearch/CoWorker \
  --base main \
  --head <fork-owner>:<feature-branch> \
  --title "<conventional PR title>" \
  --body-file <pr-body-file>
```

- Push feature branches to `origin`, never `upstream`.
- Fill the PR body per `CONTRIBUTING.md` (outcome, implementation, validation, risks/compatibility/security, unrun checks, related issues, and model-facing prompt change details when applicable).
- Open as ready for review when complete; use a draft only when intentionally incomplete or externally blocked.
- Return the PR URL and inspect CI with `gh pr view` / `gh pr checks <number> --repo VirtualBeingsResearch/CoWorker --watch` when practical.

## Manual merge only

- Always leave created PRs open for human review, even when every check passes and merge permission exists.
- Never run `gh pr merge`, enable auto-merge, enqueue in a merge queue, invoke equivalent GraphQL/API merges, or bypass branch policies unless the user explicitly requests merging that specific PR.
- Never merge a feature branch into local or fork `main` before opening the PR. After upstream merge, sync `main` from `upstream/main`, push `main` to `origin`, and only then delete the feature branch once verified clean.
