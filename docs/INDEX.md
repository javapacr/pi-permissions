# Documentation Index

Catalog of every doc under `docs/domain/` and `docs/rules/`. Freshness is derived from git history (each doc's last commit vs its `## Source Files`), so this file carries no commit SHAs. Run the knowledge-keeper to check staleness.

| Document | Type | Description |
| -------- | ---- | ----------- |
| [bash-rule-matching](domain/bash-rule-matching.md) | domain | How ask and deny bash rules match inside chains and wrappers, and why allow rules do not |
| [permission-self-edits](domain/permission-self-edits.md) | domain | How a call that may change the agent's own permissions is found and asked about |
| [project-files-only-tighten](domain/project-files-only-tighten.md) | domain | How project files can make session and subagent modes stricter but never looser |
| [safety-floor-bash-checks](domain/safety-floor-bash-checks.md) | domain | How the safety floor reads bash commands as shell words, and what it does not evaluate |
| [safety-floor-path-checks](domain/safety-floor-path-checks.md) | domain | How the safety floor checks every path pi may open, and its known limits |
