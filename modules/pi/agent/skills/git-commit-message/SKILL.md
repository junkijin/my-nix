---
name: git-commit-message
description: Write Git commit messages in English following the seven rules from Chris Beams' "How to Write a Git Commit Message". Load this skill before every git commit.
---

# Git commit message

Before writing the message, look for an explicit commit convention in the repository:

- Contributor docs: `CONTRIBUTING.md`, `README.md`, or files under `docs/` or `.github/` that describe how to write commit messages
- Agent instructions: `AGENTS.md` or `CLAUDE.md` in the repo or its parent directories
- Lint configuration: `commitlint.config.*`, `.commitlintrc*`, a `commitlint` key in `package.json`, `.gitlint`, `.czrc`, `.cz.toml`
- Hooks: `.husky/commit-msg`, or a `commit-msg` stage in `.pre-commit-config.yaml`
- A commit template: `git config --get commit.template`, or a `.gitmessage` file

If the repository has an explicit convention, follow it and ignore the rules below.

## The seven rules

1. Separate the subject from the body with a blank line.
2. Limit the subject line to 50 characters. Treat 50 as the target and 72 as the hard limit.
3. Capitalize the first letter of the subject line.
4. Do not end the subject line with a period.
5. Use the imperative mood in the subject line.
6. Wrap the body at 72 characters. A line that cannot be broken, such as a long URL, may run over.
7. Use the body to explain what changed and why, not how.

Write the why only when you know it, from the conversation, the code, or an issue. Do not guess it: anyone who reads the history later will take a guessed reason as fact. When you do not know why, leave it out, and write only the subject if that says enough.

When you know which issue the commit relates to, from the conversation, the branch name, or the code, reference it on its own line at the end of the body, after a blank line.

A subject that cannot be made to fit usually means the commit holds several unrelated changes. This skill covers the message, not what goes into the commit, so commit what was staged and tell the user that it could be split.

Subject and body, for a commit whose issue numbers were given in the conversation:

```text
Retry webhook delivery on connection reset

Deliveries that hit a connection reset were marked as failed
immediately, so a brief network blip on the receiver's side dropped
the event for good. Customers had to notice the gap and request a
manual replay.

Resolves: #482
See also: #455
```

## Create the commit

```bash
msg=$(mktemp)
cat > "$msg" <<'EOF'
Retry webhook delivery on connection reset
EOF
awk '
  NR == 1 && length($0) > 72 { print "subject is " length($0) " chars, over the 72 limit"; bad = 1 }
  NR == 1 && length($0) > 50 && length($0) <= 72 { print "note: subject is " length($0) " chars, target is 50" }
  NR == 2 && length($0) > 0 { print "line 2 must be blank"; bad = 1 }
  NR > 2 && length($0) > 72 && NF > 1 { print "line " NR " is " length($0) " chars, wrap at 72"; bad = 1 }
  END { exit bad }
' "$msg" && git commit -F "$msg"
```
