---
name: open-pull-request
description: Branch, commit and pull request conventions for this repo. Use it whenever work is ready to commit, push or put up for review, and when naming a branch or writing a commit message.
---

# Open a pull request

A reviewer should understand the change without asking its author.

1. **Branch** from an up-to-date `main`: `<type>/<short-topic>`, such as `fix/budget-race`.
2. **Commit** in steps that each make sense alone, using Conventional Commits.
   - Subject: imperative, lower case, no full stop, 72 characters at most.
   - Body: only when the reason isn't obvious. Explain why, not what.
   - Name the change, not the plan: `feat(gateway): enforce per-key rate limits`, not `step 10`.
3. **Check** before pushing: `pnpm check` passes, and `git diff main...HEAD --stat` lists only files you meant to change.
4. **Open it** with a title in the same format and this description:

   ```markdown
   ## Summary
   What changes for a caller or developer, and why.

   ## Review notes
   Where to start reading, and anything surprising.

   ## Testing
   What was run and what happened, including attempts to break it.

   ## Limitations
   What this doesn't cover. Leave the section out if there is nothing.
   ```

5. **Wait for CI** with `gh pr checks --watch`, and fix anything red. Merging is the reviewer's decision.
