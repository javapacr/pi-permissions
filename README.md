# pi-permissions

Claude-Code-parity permission engine for the [pi coding agent](https://github.com/earendil-works/pi-coding-agent): the full Claude rule grammar (`Bash(glob)`, `Read/Edit/Write(path)`, `WebFetch(domain:…)`, `mcp__server__tool`, `Agent(name)`), three permission modes, pi-only config (three pi permission files, hot-reloaded live), one single-ask UX with session/persistent memory, an always-on safety floor, and pi-subagents child enforcement (mode inheritance + spawn gating).

pi has no native permission surface — everything here lives in the extension `tool_call` hook. One engine replaces the two-extension stack (`@zackify/pi-claude-permissions` for modes + `pi-claude-permissions-bridge` for rules) and fixes its defects: no double-prompt, no dead `mcp__*` rules, path-granular file rules, read-gated secrets, headless fail-closed.

- Build plan + settled decisions → `../docs/pi-permissions-backlog.md` (monorepo)
- Research basis → `../docs/permissions-deep-research.md` (monorepo)
- Per-feature-set engineering detail → `NOTES.md`
- Acceptance battery → `probes/acceptance.md`

## Modes

Cycle with **`ctrl+shift+m`** (or `/permissions`). Order: `default → acceptEdits → bypass`.

| Mode | Status | Behavior |
|---|---|---|
| `default` | ⏵ | Reads free; every other tool prompts unless an allow rule matches |
| `acceptEdits` | ⏵⏵ | Write/edit auto-allowed (minus deny/ask rules, safety floor and [permission files](#permission-files-are-protected)); rest per `default` |
| `bypassPermissions` | ⏭ | **Startup default.** Everything passes except deny/ask rules, safety floor and [permission files](#permission-files-are-protected) |

**Invariant: `deny > ask > mode baseline > allow`.** Deny rules and the always-on safety floor block in *every* mode, including bypass; ask rules prompt in *every* mode, including bypass. Allow rules are consulted only where they change the outcome. A call that may change the agent's own permissions [prompts in every mode too](#permission-files-are-protected); that check comes after deny and before ask.

Composition matrix (as unit-pinned):

| Mode | deny | ask | allow rule | unmatched, non-free |
|---|---|---|---|---|
| `bypassPermissions` | block | prompt | moot | pass |
| `default` | block | prompt | pass | prompt |
| `acceptEdits` | block | prompt | pass | Edit/Write pass; else prompt |

Free in every non-bypass baseline (and never asked about by the [permission file check](#permission-files-are-protected)): read-class tools (`read`, `grep`, `find`, `ls` — all canonicalize to `Read`) plus `todo` and `ask_user_question`.

### Keyboard shortcut — why not Shift+Tab

pi 0.84.3 binds `shift+tab` natively (`app.thinking.cycle`) and places it on the extension-conflict RESERVED list — an extension registering it is silently dropped with a startup warning, and `registerShortcut` has no override flag. The cycle key is therefore **`ctrl+shift+m`** (mnemonic: *mode*; verified free across pi's entire builtin keymap). The `/permissions` picker title carries the same hint.

### Mode resolution at startup

`--dangerously-skip-permissions` (forces bypass) > `--permission-mode <mode>` flag > `defaultMode` config key > hard default `bypassPermissions` (both flags are checked in that order; when both are passed, bypass wins). A `defaultMode` in a project file counts only if it is [not looser than yours](#project-files-can-only-tighten). An unknown mode name in the flag is ignored with a warning, and `defaultMode` applies. There is **no persistence across restarts** — a deliberate choice (predictable sessions; pin with `defaultMode` when wanted). Changing mode clears the session ask-cache.

## Rule grammar

Rules are Claude-format strings in `allow` / `deny` / `ask` lists. Evaluation is first-match per list, composed as `deny → ask → mode baseline → allow` (see invariant above).

| Spec form | Matches | Notes |
|---|---|---|
| `Bash(npm run *)` | `npm run build`, `npm run test -- --watch`, and bare `npm run` | trailing `*` (or `:*`) = Claude prefix semantics incl. the bare prefix |
| `Bash(ls *)` vs `Bash(ls*)` | `ls *` → `ls` + args only; `ls*` → also `lsof`, `lsblk`… | glued `*` = `^ls.*`; mid-`*` = `.*`; no glob = exact |
| `Read`, `Edit`, `Write`, `WebFetch`, `WebSearch`… | the whole tool | bare tool names |
| `Read(.env)` / `Edit(src/**)` / `Read(~/.ssh/config)` | gitignore-style path globs | see path anchors below |
| `WebFetch(domain:example.com)` | `example.com` apex only | `*.example.com` = subdomains (no apex); `example.*` = dot-bounded tail; `domain:*` = all; comma lists OR |
| `mcp__mempalace` | the whole MCP server (any tool) | gateway meta actions canonicalize here |
| `mcp__mempalace__mempalace_search` | one MCP tool — **on both surfaces** | see MCP canonical form |
| `mcp__mempalace__*` | tool glob within a server | literal-prefix match |
| `Agent(name)` | spawning the named subagent | bare `Agent` = the whole subagent tool; as deny/ask it also covers `subagent_workflow` |
| `*` / `mcp__*` | whole-tool globs | **deny/ask only** (an allow-everything glob is a foot-gun) |

**Invalid or unknown specs are never silently skipped** — they surface as counted issues (`⚠N` in the status bar, full list in `/permissions` → 🩺 Diagnostics). Examples that count as issues: `Write(/path)` (see below), `Tool(param:value)` parameter matching, `Agent(*)`, specs on unknown tool names.

### Path-rule anchors (gitignore-style)

| Prefix | Anchored at |
|---|---|
| `//abs/path` | filesystem root (the only form that re-matches an absolute path from *any* scope) |
| `~/…` | home directory |
| `/…` | the scope's anchor dir (pi-user → home; pi-project/local → cwd) |
| `./…` | cwd |
| `bare/path` | any depth for **deny/ask** rules and single bare names (no `/`); cwd-anchored for multi-segment **allow** rules (e.g. `Edit(src/**)`) |

`*` = one segment, `**` = any depth; a trailing `/**` (or bare `/`) also matches the named root itself. Deny/ask path rules get any-depth matching for cwd-relative patterns with a leading literal segment (Claude's depth asymmetry — a secret pattern must not be escaped by running from a subdirectory).

### The Read/Edit/Write matrix

Edit is the governing row for file *mutation*; Read rules guard *reading*:

- **Edit rules govern Edit AND Write** (a `write` tool call canonicalizes to `Write`, which Edit rules match).
- **Read deny/ask also blocks Edit/Write on that path** — including creating it (you may not write your way around a read deny).
- **Edit allow also grants Read** on that path.
- Bare `Write` is a valid whole-tool rule; **`Write(path)` specs are rejected** (counted issue) — they are never consulted, so accepting them would be a silent no-op lie.

### MCP canonical form — one rule, both surfaces

pi exposes MCP twice: **direct tools** (first-class tools named e.g. `mempalace_search`) and the **gateway tool** (`mcp` with `input.tool`/`input.server`). Both canonicalize to the same name — `mcp__<server>__<raw tool name>` — via a registry built from your `mcp.json` configs + the pi-mcp-adapter cache. So **one rule covers both surfaces**:

- `deny: ["mcp__mempalace__mempalace_search"]` blocks the direct tool *and* the gateway call `{server: "mempalace", tool: "mempalace_search"}`.
- Gateway meta actions: `connect` / `instructions` / a bare `server` input → `mcp__<server>`; `search` without a server filter, server-less auth actions, server-less list/`status` → the whole gateway tool (matched by bare `mcp` rules and deny-`*`).
- Unregistered direct tools fall back to a name-split heuristic (visible in the ask-dialog title, which always shows the canonical name).

## Configuration — three pi scopes, one merged rule set

| Scope | File | Notes |
|---|---|---|
| pi-defaults | `defaults/permissions.json` (shipped with the package) | lowest scope; ask rules only — see [Bundled defaults](#bundled-defaults) |
| pi-user | `<agentDir>/permissions.json` | `<agentDir>` honors `PI_CODING_AGENT_DIR`; default `~/.pi/agent/permissions.json` |
| pi-project | `<cwd>/.pi/permissions.json` | |
| pi-local | `<cwd>/.pi/permissions.local.json` | hand-editable machine-local scope (dialog persistence writes pi-project / pi-user — see below) |

Rules live under `"permissions": { "allow": […], "deny": […], "ask": […] }` (top-level arrays tolerated). The pi scopes are merged into **one rule set: union + dedupe, with deny-dominance** — *deny anywhere beats allow anywhere; ask beats allow; first-match within a list* (decision D7). Source order affects only display and persistence targeting, never evaluation.

Only these three pi files set rules. Claude Code settings files are not read, not watched, and have no effect on any tool call.

### Migrating from Claude settings

If you relied on rules in Claude Code settings files, move them into a pi file: copy the `permissions` block (`allow` / `deny` / `ask`) into `<agentDir>/permissions.json` (all projects), `<cwd>/.pi/permissions.json` (committed) or `<cwd>/.pi/permissions.local.json` (machine-local). The rule syntax is unchanged. Rules left in `.claude/settings*.json` are ignored by pi, and nothing converts them automatically.

### pi-scope config keys

Pi scope files may additionally carry these root-level keys (merged per key in order user → project → local, later wins, with two exceptions: `defaultMode` and `children` in a project file [can only tighten yours](#project-files-can-only-tighten), and the floor keys below only add — see Safety floor):

```jsonc
// ~/.pi/agent/permissions.json  (or <agentDir>, or .pi/permissions.json variants)
{
  "permissions": { "allow": ["Bash(git status)"], "deny": [], "ask": [] },
  "defaultMode": "default",                     // one of the 3 modes; startup default when no flag; a project file can only make it stricter
  "protectedPaths": ["~/.config/sops/age/keys.txt"], // floor keys add to the bundled defaults, never replace them — see Safety floor
  "safety": { "blockPatterns": [{ "pattern": "curl evil", "description": "exfiltration" }], "criticalDeletePaths": ["/data"], "dangerLabels": [] },
  "children": { "agentModes": { "worker": "bypassPermissions" } } // modes per subagent; a project file can only make them stricter
}
```

A project's `children` block replaces yours as a whole, and the local file's replaces the project's. Your own block still counts as a limit: leaving an entry out of a project file does not remove it.

### Configs that still name production-support

The `production-support` mode was removed. Old configs keep loading, each with a warning notification (permissions-file uses also count as a ⚠ issue):

- `defaultMode`, `--permission-mode`, a `children.agentModes` entry, an agent's frontmatter `permissionMode` or a mode inherited from an older parent session naming it is treated as `default`; the usual precedence still applies, so another scope or `--dangerously-skip-permissions` can win (for `defaultMode`, a project file cannot make [your own value](#project-files-can-only-tighten) looser). A child cannot prompt, so what `default` would ask about is blocked there; the parent session shows the warning; the block reason carries it only when the child itself resolves the old value (for example a mode inherited from an older parent, which shows none).
- Allow rules now apply. The old mode ignored them; `default` does not, so a call that matches one runs without a prompt unless a deny or ask rule or the safety floor also matches. Check your `allow` lists for rules broader than you want.
- A `productionSupport` key is ignored.

Agent files are also read more fully than before: `permissionMode` now takes effect in files with CRLF line endings and when a ` # comment` follows the value. Both used to be ignored, so a `permissionMode: bypassPermissions` written that way in a user agent file starts to apply, with no warning. Check your agent files for it. In a project's agent file it [can only tighten](#project-files-can-only-tighten).

## Bundled defaults

The package ships `defaults/permissions.json`, loaded as the lowest scope, `pi-defaults` (shown as `pi-defaults (bundled)` in `/permissions`). It holds the seed ask rules and the safety-floor lists (see Safety floor), so a fresh install asks before `gh pr merge *`, `gh release *` and `rm -rf *` even in bypass mode. An allow rule in any pi file does not silence them (ask beats allow).

Switch them off with `useDefaults` in the **pi-user** `permissions.json` (`<agentDir>`, see above):

```json
{ "useDefaults": false }
{ "useDefaults": { "rules": false } }
{ "useDefaults": { "floor": false } }
```

- `false` turns both off; `true` or absent leaves both on.
- `"rules"` switches the seed ask rules; `"floor"` switches the safety floor. A missing key in the object is on. The bundled floor lists apply iff `"floor"` is on.
- In pi-project and pi-local `useDefaults` is ignored and shows as a ⚠ issue naming the scope. An invalid pi-user value is also an issue and leaves both on.

A missing or invalid bundled file (unparsable JSON, an unknown key, an `allow`/`deny` list, an unparsable spec, an unknown `safety` key, a non-array list, a malformed floor entry, or a floor key that is missing or empty) fails extension load with no fallback. pi 1.7.0 reports "Failed to load extension" and exits 1, so no session runs without the engine.

When the matched rule is an ask rule, the dialog offers only `Allow now`, `Allow for this session` and `Deny`: a persisted allow could not beat the ask rule. Where nothing can prompt (headless parent, subagent child) the call is denied and the reason names the rule, its source file and, for a bundled rule, the `{"useDefaults":{"rules":false}}` opt-out. "Allow for this session" on an ask-rule prompt covers only that exact command.

Match limits: deny and ask bash rules (the seed rules and your own) are matched against the raw command, against normalised forms of it, and against each command found inside it:

- Each line of a multi-line command is its own command, and so is the whole command. `\`-continued lines are joined.
- Runs of spaces, tabs and newlines collapse to one space.
- A leading `sudo` with its flags (`sudo -u root`, `sudo -uroot`, `sudo -E`, `sudo -p "x: "`, `sudo --user root`, abbreviations like `--us root`, `sudo --`) and leading `VAR=val` / `VAR+=val` assignments are stripped, repeatedly. When an assignment value or a sudo option argument holds a substitution, expansion, `$'…'` or array (`$(…)`, `${…}`, `$[…]`, `` `…` ``, `<(…)`, `=(…)`), every later word is tried as the command start.
- Every command in a chain is checked on its own: `&&`, `||`, `;`, `&`, pipes, `( … )`, `{ …; }`, `!`, `if` and loops, `$(…)`, and the code of `bash -c`, `eval` or a heredoc fed to a shell.
- Quotes and backslashes are removed, so `'rm'`, `\rm` and `\sudo` count as `rm` and `sudo`.
- The command word is also tried as its file name, as written and in lowercase. So `/bin/rm` and `RM` count as `rm`, and `Rscript *` matches `/usr/bin/Rscript`.
- `sudo` (also `/usr/bin/sudo`) and `VAR=val` are stripped at every command start, also after `-exec` or a wrapper.
- After a wrapper, every later word may start a command. The wrappers are `env`, `doas`, `nice`, `ionice`, `nohup`, `timeout`, `gtimeout`, `stdbuf`, `setsid`, `time`, `command`, `builtin`, `exec`, `xargs`, `caffeinate`, `flock`, `chroot`, `sh`, `ash`, `bash`, `zsh`, `dash`, `ksh`, `csh`, `tcsh`, `fish`, `su`, `trap` and `watch`. The word after `find`'s `-exec`, `-execdir`, `-ok` or `-okdir` starts one too. `command -v` and `command -V` only look names up, so the names after them don't count. They still count after `sudo` and after most wrappers (`env command -v curl`, `timeout 60 command -v curl`) and behind `rtk` and `mise exec --`, but not after plain `time` or inside `bash -c '…'`.
- Behind `rtk` and `mise exec … --` (also `mise x`), only the command itself counts, not every later word: `gh pr merge *` matches `rtk gh pr merge 5`, and `curl *` does not match `rtk grep curl src`. The `rtk` subcommands that run a command count too: `proxy`, `bypass`, `run`, `err`, `test` and `summary`. The whole command is also tried without its `rtk` and `rtk proxy` words, so `curl * | sh` matches `rtk curl x | sh` and `uv run pytest *` matches `uv run rtk pytest`. That does not work for `rtk -v`, a path to `rtk`, or `mise exec --`: `curl * | sh` misses `mise exec -- curl x | sh`, while `curl *` catches it.
- The recursive and force flags of `rm` are merged, so `rm -fr`, `rm -r -f` and `rm x --recursive --force` match `Bash(rm -rf *)`. Write rules with `-rf`: `Bash(rm -fr *)` matches only that spelling. Flags and path are normalised only for the command after `sudo`, so write `Bash(rm -rf *)`, which also catches `sudo /bin/rm -fr x`. `Bash(sudo rm -rf *)` misses it.

So `rm  -rf x`, `true\nrm -rf x`, `sudo rm -rf x` and `VAR=x gh pr merge` are all caught. A line inside a heredoc or a multi-line quoted string is caught too, so a commit message line starting `rm -rf` prompts.

Known false positives, tracked in [#49](https://github.com/javapacr/pi-permissions/issues/49): the commit message line above; `git ls-files | xargs grep 'rm -rf'` and `timeout 60 rg "rm -rf" docs`, where a word after a wrapper is only an argument; and `bash -c 'cd ~/repos/curl && make' _ x` under a `curl *` rule, where quoted text after a wrapper is read as a path. For a rule on a single command name, one word is enough: `timeout 30 rg -n curl src` matches `curl *`. When any word of a command is named like a shell, `su`, `trap`, `watch` or `eval` (`rg -t sh 'rm -rf' .`), its quoted arguments are read as shell code, so this prompts too.

Normalising is bounded: a line, or the whole command read as one line, that needs more than 64 command starts (stacked prefixes, or a substitution-valued prefix followed by more than about 64 words, fewer when several such prefixes are stacked) matches every deny and ask rule rather than being cut short. So does a command with more than 64 words after a wrapper (`timeout 120 npx eslint` with 70 files), more than 64 `-exec`s in one `find`, or nesting too deep to read. So does one whose forms add up to more than 4 million characters. The prompt or block reason then names the first such rule (`Bash(gh pr merge *)` with the bundled rules), even if the command has nothing to do with it. An unrelated deny rule refuses such a command outright, with no prompt: `Bash(sudo *)` as a deny rule blocks that `eslint` command.

Allow rules get none of this: they match only the raw command, so this can only make deny and ask match more, never widen an allow. A trailing ` *` or `:*` boundary is a space or tab, never a line break, so `Bash(ls *)` allows `ls -la` but not `ls\ncurl … | sh`.

Still not caught: a command that RTK runs under another name (`cat f` becomes `rtk read f`, `npx eslint` becomes `rtk lint`, `python3 -m pytest` becomes `rtk pytest`), so with RTK installed a `cat *` rule misses most `cat` commands (see [Sandbox original-command contract](#sandbox-original-command-contract-pi-claude-sandbox)); a command name or flags taken from a variable or another command's output (`$CMD`, `x=rm; $x -rf y`, `$(command -v curl) URL`), a command name written as a glob (`/bin/r?`), what a script file runs, arguments that reach `xargs` as input, code piped into a shell (`echo … | sh`), wrappers not listed above (`ssh`, `parallel`), other spellings of another command's options (`git push origin --force`, `gh -R x pr merge`), code strings given to `env -S`, `flock -c`, `rtk run -c`, `mise x -c` or the `--shell` option of `rtk err`, `rtk test` and `rtk summary` unless they start the way the rule does, and for `rtk` and `mise` also when the code is attached to its option or the option is combined with another (`--command=…`, `-c'…'`, `-qc`), input read by `source`, a quoted path with a space in its first folder as the last word after a wrapper (`… | xargs 'a b/rm'`), a command after `time` with an option that takes a value, where the shell runs the `time` program (`echo a | time -o f rm -rf y`), words after `command -v` when the command redefines `command`, and rare prefixes (`a[0]=1 …`, `{fd}>f …`). Inside a chain, a rule does not match if it contains quotes, variables, redirects, `|`, or a prefix such as `A=1` or `time` (write `~` rather than `$HOME`). `PowerShell` rules are matched the same way, with the command read as bash: most commands in script blocks (`ForEach-Object { … }`, `try { … }`) and commands written with a backslash path (`C:\bin\x`) are missed, and a backtick escape can make quoted text match. The safety floor still applies (risk R4).

## Ask UX — one prompt, session memory

A single dialog replaces the old double-prompt:

```
🔒 Bash(git push origin main)
  Allow now · Allow for this session · Allow in project directory · Allow in global directory · Deny      (esc = deny once)
```

Bash titles carry a risk annotation (⚠️ DANGEROUS recursive-delete-outside-project / chmod -R …; 🚫 CATASTROPHIC mkfs/dd/fork-bomb …).

- **Session cache is keyed on the exact target** for an ask-rule match (W2): approving `git push origin main` under `Bash(git push *)` does not cover `git push origin dev`, so one approval never widens to every command the rule matches. Cache clears on mode change, session start, and any watched-file rule edit.
- **"Allow in project directory" persists an allow rule** to the committed `.pi/permissions.json`; **"Allow in global directory"** persists to `<agentDir>/permissions.json` (honors `PI_CODING_AGENT_DIR`, default `~/.pi/agent/permissions.json` — the loader's own pi-user path, so the rule reloads in every later session). Both are decision D5 (revised 2026-08-30 by user choice: the dialog may write the committed project config). Writes are atomic (tmp+rename) and effective from the next call with no restart. Persisted path specs use the `//` fs-root anchor (`Edit(//Users/you/project/src/foo.ts)`) so they re-match from any scope; `Write` approvals persist as `Edit` (the governing row). Unpersistable targets (WebFetch without a hostname — no narrower rule than whole-tool exists — plus whole-gateway `mcp` and registry-unresolved fallbacks) get a warning and session-only allow.
- **A matched *ask* rule hides the two persist options** (W2): a persisted allow cannot override an ask rule (`ask > allow` globally), so the dialog offers only `Allow now`, `Allow for this session` and `Deny`; the ask rule is never edited or removed.
- **Headless (`pi -p`, no UI) fails closed** with an instructive reason naming the spec, the mode, and the unblock paths (add an allow rule / restart in bypass). Ask dialogs can never hang a headless run.

## Permission files are protected

An agent has to ask you before it changes its own permissions. This holds in every mode, bypass included.

These calls prompt:

- **Edit or write of a permission file**: `permissions.json` or `permissions.local.json` anywhere under a `.pi` folder, or `<agentDir>/permissions.json`. Links and other spellings of the path count too.
- **Edit or write of an agent file that changes a mode**: the edit is tried in memory first. It prompts if any name the file answers to (`name`, `package.name`, an alias or the file name) then gets another mode, looser or stricter. So a new agent file with a `permissionMode` prompts, and so does a new file that hides another agent. An entry in `children.agentModes` does not hide such a change, and neither does a stricter mode of your own that would still [limit the project's](#project-files-can-only-tighten). An edit that cannot be applied exactly prompts too. Other edits of agent files, such as the prompt text, work as before.
- **Edit or write of a file that hides agents**: a `.git`, `.pi` or `.agents` inside an agent folder (not in `.agents/skills`), or a file in one. pi-subagents then skips the agents beside it, so another agent of the same name could run instead.
- **A bash or PowerShell command that names a permission file, an agent file or an agent folder**, even only to read it, because the check does not know what the command does with it. Use the read tool instead: `read`, `grep`, `find` and `ls` stay free. The name and the folder can also be two words: `cp x/permissions.json .pi`, `cd .pi && curl -O https://example.com/permissions.json`. A copy or move of a file only the shell knows into `.pi` or the agent dir (`cp "$SRC" .pi/`) prompts too. So does a command that is too complex to read.

If an agent folder holds more than 1,000 folders, every command, edit and write prompts, and the prompt says why.

Agent files are the `.md` files in `.pi/agents`, `.agents` (without `.agents/skills`), `<agentDir>/agents` and the `agents` folder of pi-subagents, and the files that links in those folders lead to.

The prompt says what the call would change. It offers only `Allow now` and `Deny`. Nothing is remembered or saved: the next call asks again. No allow rule, earlier approval or `useDefaults` setting skips it. Deny rules and the safety floor still block first. Where nobody can be asked (a subagent, or no UI), the call is denied, and the reason tells the agent to bring it to you.

Your own ways still work without a prompt: the save options of the ask dialog, and editing the files by hand.

Some ordinary commands now prompt: `ls .pi/agents`, `git add .pi/agents/worker.md`, `git diff -- .pi/permissions.json`, `rg x .pi/agents`, `echo .pi/agents`, `ls -d .*` (it matches `.agents`), `ls .pi/*`, `yq '.agents' x.yml`, `cp docs/* .pi/`, `git add permissions.json .pi`, `fd permissions.json .pi`, and `cat "$DIR/permissions.json"` or `ls "$DIR/agents"`, where only the shell knows the folder. `curl "$API/agents"` looks the same and prompts too. After `cd "$DIR"`, `cat permissions.json` and `ls agents` prompt for the same reason. A commit message, or a search pattern such as `rg '.pi/agents' docs`, does not.

The check has limits. It does not see:

- **Scripts**: what `python x.py`, `npm run x` or `./x.sh` writes, and code in another program's argument (`node -e '…'`).
- **MCP and extension tools that write files**: for example the `create` and `update` actions of pi-subagents, which write agent files.
- **Whole-folder commands**: `rm -r .pi`, `mv .pi x`, `cp -r x/.pi .`, `git checkout .`, `git apply x.patch`, `tar -x`. They change the files without naming them.
- **Programs that pick the file name themselves**: `cd .pi && gunzip permissions.json.gz`, `unzip x.zip -d .pi`, `cd .pi && curl -OJ "$URL"`, `rename`, and web addresses that spell the name another way (`%70ermissions.json`).
- **Some names and folders in two words**: `cp -t .pi "$SRC"`, and in PowerShell `Rename-Item .pi\x.json permissions.json` or a folder from a variable (`Set-Location $d; Set-Content permissions.json`). In PowerShell also an agent file: `Set-Location .pi; Set-Content agents\w.md`.
- **Searches that act**: `find . -name permissions.json -delete`, and names that reach `xargs` as input.
- **Values only the shell knows** anywhere but at the start of a path: `cat .pi/$F`, `rm .pi/$A/$B/*.json`. In a folder only the shell knows, a glob counts only if it spells part of the name (`rm "$D"/perm*`) or comes after `.pi` or `.agents`: `rm "$D"/*.json` passes, and so does `cd "$D" && rm *.json`. Deeper below `.pi`, such a glob counts only where a permission file exists: `ls .pi/docs/*` passes. The other limits of [how bash is read](#how-the-floor-reads-a-bash-command) apply too.
- **Links made in the same command or the same turn**: `ln -s .pi p && rm p/permissions.json`. Hard links to these files are not followed either.
- **Other files of pi that hold code or settings**: pi's `settings.json`, extensions such as those in `.pi/extensions`, and this extension's own files. Agent file fields other than the mode are not checked either. An agent whose `extensions` list leaves this extension out runs without any rules (see [Known gaps](#known-gaps)).
- **Agent folders of other profiles and linked agent folders of other projects**: their permission files are protected, those agent files are not. In a bash command, the folder of another profile as a word of its own counts only for copies and moves that spell the file's name.
- **Other projects' agents when a user agent file changes**: modes are compared for this project and for your user agents alone, so a user file that takes over the name of an agent in another project can pass.
- **A new `.pi` or `.agents` folder inside the project**: it makes that subfolder a project of its own, so agents started there can miss the outer project's agent files.
- **Several edits of one agent file in the same turn**: each is checked against the file as it is when the check runs.

## Project files can only tighten

A project you open can make permission modes stricter, never looser. This holds for your session and for its subagents.

**`defaultMode`** in the project's `.pi/permissions.json` or `.pi/permissions.local.json` is compared with yours: the `defaultMode` in your pi-user file, or the built-in `bypassPermissions` if that file sets none, sets an unknown one or cannot be read. From strict to loose, the modes are `default`, `acceptEdits`, `bypassPermissions`.

- An equal or stricter value applies. If both project files have one, the local file wins, even if its value is the looser of the two.
- A looser value, or one that is not a mode, is ignored with a warning. The other project file's value, or else yours, then applies.

| Your `defaultMode` | Project says `default` | Project says `acceptEdits` | Project says `bypassPermissions` |
|---|---|---|---|
| `default` | `default` | ignored: `default` | ignored: `default` |
| `acceptEdits` | `default` | `acceptEdits` | ignored: `acceptEdits` |
| `bypassPermissions` or not set | `default` | `acceptEdits` | `bypassPermissions` |

`--permission-mode`, `--dangerously-skip-permissions`, the `/permissions` picker and the cycle key are your own choice and can still set any mode.

**Upgrade note:** a project `defaultMode` looser than yours stops working. To keep the looser mode, set `defaultMode` in your pi-user file, `<agentDir>/permissions.json` (by default `~/.pi/agent/permissions.json`). It then holds for every project that does not set a stricter one.

### Subagents

These project settings are limited:

- **`children.agentModes`** in the project's `.pi/permissions.json` and `.pi/permissions.local.json`.
- **`permissionMode` in project agent files**: the files in `.pi/agents` and `.agents` of the project, of the folder an agent is started in, and of their parent folders up to your home folder.

Your own settings are the limit: the `children.agentModes` in your pi-user file, and `permissionMode` in your user agent files (`~/.agents`, `<agentDir>/agents`, and pi-subagents' own agents). For sessions inside your home folder, `~/.pi/agents` counts as well, but it only makes an agent stricter. If you set no mode for the agent, the limit is the mode of the session that starts it.

The mode of a subagent is looked up twice: once with all files, and once with your own settings alone. The stricter result applies. For an agent started on its own, that gives:

| Session | Your mode for `worker` | Project says | `worker` runs in |
|---|---|---|---|
| `default` | not set | `bypassPermissions` | ignored: `default` |
| `bypassPermissions` | not set | `default` | `default` |
| `bypassPermissions` | `default` | `bypassPermissions`, or a `worker` file without a mode | ignored: `default` |
| `default` | `bypassPermissions` | not set | `bypassPermissions` |
| `default` | `bypassPermissions` | `acceptEdits` | `acceptEdits` |

In the last row, a project agent file is not enough if your mode is a `children.agentModes` entry: such an entry beats any agent file. The project then needs an entry of its own.

- **A project cannot hide your setting.** Your entry still counts when the project's `children` block leaves it out. Your agent's mode still counts when a project agent file takes the agent's name through `name`, `package` or `aliases`, with or without a mode.
- **A project agent that answers to several names** is limited by your modes for all of them. Say the project has an agent `x` with `aliases: reviewer`, and your own `reviewer` is set to `default`. Then `x` runs in `default`, also when it is started as `x`. If your own `reviewer` has no mode, `x` runs no looser than the session, even if you set a looser mode for `x`. To loosen `x`, set a mode for both names.
- **Your mode for an agent's full name** also applies when it was started by a short name or an alias that a project file gives it, if this session did not see that start: a workflow inside a subagent, or a resumed run.
- **A looser mode is ignored with a warning.** Your session shows it once. In a subagent, the block reason says it. An equal or stricter mode gives no warning.

**Upgrade note for subagents:** project files that make a subagent looser today stop doing so. That includes `children.agentModes` entries such as `"worker": "bypassPermissions"` in `.pi/permissions.json`, and `permissionMode: bypassPermissions` in `.pi/agents/worker.md`. To keep the looser mode, move the setting to your pi-user file, `<agentDir>/permissions.json` (by default `~/.pi/agent/permissions.json`), or set `permissionMode` in a user agent file of that name. An entry in the pi-user file is enough to loosen an agent whose file stays in the project. A `children` block in the project still replaces yours, so remove that block or list the entry in both files.

If a session starts in your home folder itself, `~/.pi/permissions.json` is its project file and can only tighten too. `<agentDir>/permissions.json` is yours everywhere.

### What stays as it was

This is about modes only. Allow rules in project files work as before: a call that matches one runs without a prompt in the prompting modes, unless a deny or ask rule, the safety floor or the [permission file check](#permission-files-are-protected) also matches.

## Child policy (pi-subagents)

Children have no TUI, so they can never prompt. Policy (decision D8):

- **Mode inheritance — snapshot at spawn.** The parent keeps its current mode and its per-agent modes in its own environment (`PI_PERMISSIONS_SPAWN_POLICY`), which every background child inherits, whatever started it: single `subagent`, `tasks`, `chain` or `subagent_workflow`. A `subagent` call also carries the mode in pi-subagents' `extensionBindings` (`pi-permissions/1` namespace). A workflow script can write that binding too, so the child takes the stricter of the two. The binding is an upper limit, whatever name the child knows itself by and whatever its own files say, also when it is resumed in a later session; start the agent again to apply a looser mode. It also names the mode of each agent the call starts. The child reads both once at startup.
- **The limit for a `subagent` call.** For a single start it is the mode set for the name used in the call, looked up in the session's own directory, else the session's mode. Only [your own settings](#subagents) can make it looser than the session's mode; a project's can make it stricter. A `cwd` on the call cannot drop that. For `tasks` and `chain` it is the session's mode: a looser pin there has no effect, a stricter one does. To run an agent looser than the session, start it on its own.
- **Resolution order** (same resolver both sides), within that limit and [the one your own settings give](#subagents): config `children.agentModes[agent]` > agent-definition frontmatter `permissionMode` > inherited snapshot > **rules-on-bypass floor** (deny + safety floor + ask-as-fail-closed enforced, everything else allowed). When the parent's and the child's own config both have an entry, the strictest one counts. An entry of yours for the name used in the call or the agent's full name can loosen; one for its short name or an alias may be meant for another agent, so it only tightens. An entry for an alias this extension cannot resolve (see Known gaps) changes only the limit of the call and the foreground check: call the agent by its real name and set the entry for that. The parent also hands down the mode of every agent it started, because a child can see other files than its parent did (a worktree, another project): the stricter of the two counts, and the parent's alone when the child finds no mode or file for its agent. Once the parent started an agent by an alias, an entry for that alias also counts for later children of that agent whose start it does not see. If agents of one name ran in several projects, or one agent was started by names with different modes, the strictest of those modes counts from then on. Set modes under the agent's full name to avoid that. Flags and `defaultMode` are ignored in children, except in a foreground child that loads this extension: it never runs looser than a session started in its directory would.
- **Which agent file counts** follows pi-subagents: a file needs `name` and `description`, an exact name beats an alias in a nearer directory, and the file's own name means nothing. A `permissionMode` in a file pi-subagents skips (no `name` or `description`), in a file only named like the agent, or in an agent folder of a parent directory up to the home directory still counts for starts made from that directory, but only to make the agent stricter.
- **Looser pins for single starts** work through `children.agentModes` in your pi-user file under the name you call, or through a file directly in a user agent folder (`~/.agents`, `<agentDir>/agents`) whose `name` or alias is that name. In project files they [have no effect](#subagents). A project file directly in an agent folder that matches the name but sets no mode hides a looser pin in your agent file. It does not hide an entry in your pi-user file, but a project `children` block without that entry does. A looser pin in a file in a subfolder, or called by a packaged agent's full name (`team.worker`), has no effect on a single start: use `children.agentModes`. An alias this extension cannot resolve (see Known gaps) does not work here either: call the agent by its real name and set the entry for that.
- **Your own `coder` agent and the built-in `worker`**: `coder` is also an alias of `worker`, so a strict `children.agentModes` entry for your own `coder` also limits `worker`, and adding a looser `worker` entry doesn't undo it. To limit only your own agent, leave out the `coder` entry and set `permissionMode` in your own `coder.md`. This works only for a `coder.md` in an agent folder (`.pi/agents`, `.agents`, `~/.agents` or `<agentDir>/agents`); `permissionMode` is not read in `subagents.agentScanDirs`, so keep the `coder` entry for a file there.
- **Which agent a child is** comes from the `<active_agent>` tag pi-subagents puts at the start of the agent's system prompt. If it is missing, the child takes the strictest of the inherited mode, all `children.agentModes` entries (yours and the project's) and the modes of agents the parent started.
- **Ask degrades to fail-closed**, with a reason directing the model to surface the request:

  > `Blocked by child permission policy: Bash(node --version) requires approval under the parent session's Default mode (subagent sessions cannot prompt). Surface this request to the parent session in your final result.`

  Deny rules block with the normal rule+source reason — in every child mode, including inherited bypass.
- **Per-agent overrides keep workers usable** while the parent runs a prompting mode, for single starts and workflow children: pin `worker` to `bypassPermissions` via `children.agentModes` in your pi-user file, or via `permissionMode: bypassPermissions` in a user agent file; rules still apply (deny survives the override). The same in a project file is ignored with a warning.
- **Parent-side `Agent(name)` gating**: the parent's hook evaluates the spawn itself — deny blocks the spawn, ask prompts the parent. A `tasks` or `chain` call is checked for every agent it names. Workflow children are checked one by one, when pi-subagents offers each start as a `subagent_launch` call; an `Agent` ask rule already answered on the `tasks` call doesn't prompt again there. Bare `Agent` rules govern the whole subagent tool (valid under any action, including allow); as deny or ask they also cover `subagent_workflow`. `Agent(name)` as an allow rule, or a session approval of one agent, covers single starts only; a `tasks` or `chain` call needs a bare `Agent` allow. An `Agent` allow rule covers neither `subagent_workflow` nor these launches, so in a prompting mode each child of a workflow, `tasks` or `chain` asks as `subagent_launch`, and is blocked without a UI. Allow `subagent_launch` to start them without asking; deny and ask rules still apply.
- **Foreground children** (`async: false` in the call or agent file, or pi-subagents' `asyncByDefault: false`) run inside the parent process, where pi-subagents loads no permission extension. A spawn whose child should run stricter than bypass is therefore blocked when the call, the launch offer or those settings show that it runs there (exceptions in Known gaps), with a reason that says to run it in the background. A launch offer does not show whether the child comes from `tasks`, `chain` or a workflow, so after a `tasks` or `chain` call the foreground check also holds workflow children of the same agents to that call's limit, until another allowed `tasks` or `chain` call names that agent or the session's mode is changed; that call's limit then also applies to children of the earlier call that have not been offered yet.
- **Workflows whose starts are not offered** (started inside a child, or in a session whose `--tools` list leaves out `subagent_launch`) are blocked while a deny or ask rule names an agent, because the agents they start cannot be checked. The same goes for a workflow child that resumes an earlier run without naming its agent.
- **Perf-opted children** (`extensions: []` agent overrides) load the engine child-only via pi-subagents' `subagentOnlyExtensions`:

  ```jsonc
  // <project>/.pi/settings.json
  {
    "subagents": {
      "agentOverrides": {
        "worker": {
          "extensions": [],
          "subagentOnlyExtensions": ["<path-to-pi-permissions>"]
        }
      }
    }
  }
  ```

  The child then enforces rules + floor even when the parent session runs no permission extension (floor semantics — no inheritance available).
- Background children run **without watchers** — per-spawn processes read fresh state at startup. A foreground child that loads this extension picks up rule edits like any session. The child's own mode stays fixed while it runs.

### Known gaps

- **Children that never load this extension** run without modes, rules or floor: foreground children allowed to start in bypass, agents whose `extensions` list leaves it out (use the recipe above), external CLI and job runners, and children placed on another machine.
- **Starts with no tool call behind them** (schedule ticks, auto-resume, `/prompt-workflow`, RPC) and `subagent_resume`: background children still get their mode (but see the next point), and `Agent(name)` rules and the foreground check do not apply.
- **Resumed workflow children** carry no binding. After a restart, `/new` or the removal of their start directory, or when a nested run is resumed from the top session, they get the resuming session's mode or the one your own settings give, and any stricter one their own directory sets. Use `children.agentModes` in your pi-user file for agents that must stay strict.
- **`subagent_refine`** starts the `reviewer` agent in the foreground itself, without an agent or mode check.
- **Shell commands a spawn carries** (`gate`, `acceptance.verify`) and a script's `runs.host` commands are not matched against `Bash` rules. In a prompting mode, a workflow child with such commands asks like any other, unless `subagent_launch` is allowed or approved for the session; the prompt does not show the commands.
- **Uncommitted agent files and worktrees**: an agent pinned only in an uncommitted project file is not found from a worktree and runs in the inherited mode when this extension does not see its start (a workflow started inside a child, a schedule tick) or when the child that starts it runs in a worktree itself. The same goes for an uncommitted file that gives an agent of its own the name of one of yours as an alias: in the worktree, nothing shows that your mode for that name should count. Use `children.agentModes` in your pi-user file, under the agent's full name, for such agents. Your own pi-user file and user agent files are found from every worktree.
- **Agent files pi-subagents leaves out for other reasons** still count here: folders in `subagents.agentExcludeDirs`, and files it rejects as invalid (such as a removed field). Such a file can hide the `permissionMode` of the agent that really runs, if both share a name. A project's file cannot hide a stricter mode of yours.
- **Children sharing one process** (a resumed run with an attached chain, a child reopened after an aborted compaction, or a foreground child that loads this extension) also share the modes handed to their own children: the strictest one counts, so an agent pinned looser can lose that pin there.
- **`agentScope`** is not considered: when a project and a user agent share a name, the project file's `async` counts, and the stricter of the two modes.
- **A workflow script started inside a child** can run a foreground child (`async: false`) without the foreground check.
- **Foreground workflow children the launch offer does not show**: a script can start one with a value for `async` that is not a boolean but counts as false (`async: 0`, `async: ""`), with `clarify: true`, or with `async: false` and `foregroundOnly: true` when pi-subagents' `forceTopLevelAsync` is on. The offer does not show `clarify`, `foregroundOnly` or an `async` that is not a boolean, so the child is taken for a background one and runs without modes, rules or floor.
- **`Agent(name)` rules match the name used in the call**, not the agent's aliases.
- **Frontmatter `permissionMode` and `async` in `subagents.agentScanDirs`** directories are not read, unless the directory is an agent folder of the session's directory or a parent of it (then a stricter mode counts); use `children.agentModes` for those agents, in your pi-user file if it should loosen. If a project agent takes the name of such an agent, only an entry for that name in your pi-user file limits it. pi-subagents' own agent files are read where the agent is started, with the exception in the next point; a child reads them only from an npm install.
- **A project agent can take a built-in agent's alias** if this extension does not read its file, for example when its name is on the line after `name:`. Say you have the entry `worker: default`, and the project has such an agent named `coder`, which is also an alias of `worker`. If pi-subagents is installed from git, your entry does not limit that agent in `tasks`, `chain` and workflows. Add an entry for `coder` in your pi-user file. An alias of your own agents is not affected.
- **Aliases must be on one line** (`aliases: helper, hand`). A YAML block list isn't recognised, so spawning by such an alias ignores that file's `permissionMode`. The same goes for aliases of agents whose files are not read: those in `agentScanDirs` or brought by another pi package, and pi-subagents' own agents when it is not installed from npm and `disableBuiltins` or `agentScanDirs` is set. If only the project's settings set it, a stricter entry of yours still counts where the agent is started. Such a child still keeps to the call's limit. The child doesn't know a `children.agentModes` entry for such an alias; the entry changes only the limit of a single start and the foreground check. A stricter entry therefore works on a single start, but not for background children of `tasks`, `chain` and workflows. A looser one does not make the child looser by itself: it lets a looser mode in a user agent file apply, and lets `async: false` through. Call the agent by its real name and set the entry for that. In the other direction, an agent from another pi package whose name is an alias of a pi-subagents agent is taken for that agent: a stricter entry for that agent also limits single starts of this one, and a looser one lets it through the foreground check. In a project with a `.pi` or `.agents` folder, or a `package.json` that names agents for pi-subagents, an agent whose file is not found and whose name is an alias of one of your agents gets that agent's mode if it is stricter. An agent with a package (`team.rev`) is also held to your mode for its short name (`rev`), unless you have an entry for the full name.
- **Unknown mode values are skipped without a warning** in `children.agentModes` and `permissionMode`; the next source in the resolution order applies. Check the spelling of a mode that seems to have no effect.
- **An agent file with no closing `---` still supplies its `permissionMode`**, although pi-subagents skips the file and may run another agent of the same name.

## Status bar, hot-reload, diagnostics

Two footer slots:

- `permissions` — mode icon + label, e.g. `⏵⏵ Accept Edits`
- `permissions-rules` — `π 53a·13d·1q` (allow·deny·ask counts), plus `⚠1` when invalid specs were counted

**Hot-reload**: the session watches all six inputs — the three pi rule/config scopes above plus the MCP registry inputs (`<agentDir>/mcp.json`, `<agentDir>/mcp-cache.json`, `<cwd>/.pi/mcp.json`). Any change **applies from the next tool call** — no restart, no prompt; rule edits also clear the session ask-cache (a removed rule must not keep honoring old approvals) and rebuild the MCP registry. Directories that don't exist yet are covered by watching their nearest existing ancestor (creation of `.pi/` in a bare project fires); atomic tmp+rename writes are seen because directories, not files, are watched.

**`/permissions`** keeps the 3-mode picker primary with a trailing **🩺 Diagnostics** entry (paged, esc = back):

- 🧭 Mode — active mode + origin (`set by --permission-mode flag` / config / hard default / cycling / picker)
- 📜 Rules by source — the full rule table grouped by source file, with `(+N more source)` provenance on deduped rules
- ⚠️ Invalid specs — every rejected spec with file + message + count
- 👥 Children — agentModes overrides (as written: a project's looser entry is listed too, although it is ignored), inheritance channel state, floor, ask degradation
- 🔁 Hot-reload — watched dirs, pending change, last load time

## Always-on safety floor

Non-overridable — by rules, modes, or dialog choices — and runs before deny/ask/allow:

The floor lives in the bundled defaults file and in your pi files, under four keys:

- **`safety.blockPatterns`** — `{ "pattern", "description" }` entries; a bash command containing the pattern is blocked (`mkfs.*`, `dd if=`, raw device writes, fork bombs, `sudo` forms).
- **`safety.criticalDeletePaths`** — `rm -rf` targets that are blocked, including behind `sudo`; `~`-form or absolute (`/`, `~`, `/bin`, `/etc`, `/usr`, `/var`, … ship in the defaults).
- **`safety.dangerLabels`** — `{ "pattern", "description" }` entries that label the ask dialog with ⚠️ (`chmod -R 777`, `chown -R`, `> /dev/`); the ⚠️ text comes from these entries, and labeling never blocks.
- **`protectedPaths` — read-gated** (the never-gated-read hole, fixed): bash commands referencing a protected path *and* Read/Edit/Write calls targeting one are blocked in every mode. Read/Edit/Write targets are matched by real path, so a symlink into a protected dir, a protected entry that is itself a symlink, and a not-yet-existing file under one all block; on a case-insensitive filesystem a case-folded spelling (`~/.SSH/id_rsa`) blocks too. Pi also looks a path up under other spellings (narrow no-break space before AM/PM, NFD, curly apostrophe, plain for Unicode spaces) and its versions differ on a leading `@`; every spelling pi may open is checked, whether or not it is the one pi picks (floor only: deny/ask path rules match one resolved path). `grep` and `find` search hidden files, so they are also blocked on a folder that contains an existing protected path (`~`, `/`, `~/.config` when `~/.config/git/credentials` exists, or a repo root holding a protected `.env`): search a folder that does not contain it. Without a `path` they search the cwd, so the same holds for a session started in such a folder. `ls` shows one level of names and is blocked only on or inside the protected path. Bash commands are checked twice: on the raw text, and on the words the shell would see (next section). A recursive search above a protected path (`grep -r x ~`) is not caught in bash.

Edit and Write of the bundled defaults file itself are also blocked by the engine while `useDefaults.rules` or `useDefaults.floor` is on (reads and bash writes such as `sed -i` are not covered). The match is by realpath, so a path that reaches the file through a symlink blocks too, and so do a hard link to it, a dangling symlink that would recreate it, and a case-folded spelling when the filesystem holding the file is case-insensitive (probed, not assumed from the platform).

The built-in defaults: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.gpg`, `~/.bashrc`, `~/.bash_profile`, `~/.profile`, `~/.zshrc`, `~/.zprofile`, `~/.config/git/credentials`, `~/.netrc`, `~/.npmrc`, `~/.docker/config.json`, `~/.kube/config`, `~/.pi/agent/auth.json`, `~/.pi/personal/auth.json`, `~/.pi/work/auth.json` (the last two cover the per-profile credential files — profiles run with their own `PI_CODING_AGENT_DIR`).

### How the floor reads a bash command

The raw-text check matches a protected path or block pattern anywhere in the command, also inside quoted text and comments. The second check (`shell-words.ts`) splits the command into simple commands and removes quoting as bash does, without running anything. It covers:

- quotes, escapes, `$'…'`, `\`-continued lines, and targets glued to `;`, `&&`, `)` or `>`;
- `$HOME`, `$USER`, `$PWD` (also `${HOME:-x}`), `~`, `~/`, `~+` and `~<your user>`;
- `//`, `.` and `..` segments, relative paths, `cd` and `pushd` earlier in the command, symlinks (also `link/..`), and case folds on a case-insensitive filesystem;
- `*`, `?`, `[…]` and `{a,b}`;
- subshells, `$(…)`, backticks, `<(…)`, and code passed to `bash -c` (or another shell), `eval`, `su -c`, `trap` or `watch`;
- a here-string on the shell's own command (`bash <<< '…'`);
- a heredoc that feeds a shell, directly (`bash <<EOF`), through a pipe (`cat <<EOF | bash`) or through a group, or that `cat`, `tee`, `sed` or `envsubst` prints into the code of `-c` or `eval` (`bash -c "$(cat <<EOF …)"`), but not in quotes inside that code (`bash -c "git commit -m '$(cat <<EOF …)'"`);
- paths inside an argument: `--file=P`, `-iP`, `@P`, `-v P:/mnt`.

Any other heredoc is text, so a file written with `cat > f <<EOF` or `docker exec app sh -c 'cat > f' <<EOF` is not read as code. In these cases the floor cannot tell, and reads the text as code:

- a shell's name is a word of the heredoc's command or of a later part of its pipe: `gh issue create --label bash --body-file - <<EOF`, `tee bin/watch <<EOF`, `cat <<EOF | grep bash`;
- `exec` without a command: `exec 3<<EOF`;
- a `$(…)` later on the same line spans lines: `cat > n.md <<E && git commit -m "$(cat <<M …)"`. Two separate commands pass;
- the code after `-c` uses `source`, `.`, `xargs`, or a value only the shell knows in a command that might run it (`sh -c 'sudo $0'`). `sh -c 'mkdir -p "$1" && cat > "$1/f"'` is text.

Such text blocks only when it names a protected path or critical delete, or has about 30 or more `if (…) {` lines, which the reader takes for nested shell blocks.

For `rm`, any recursive spelling of a critical path blocks, in any flag order and behind any wrapper: `rm -r` without `-f` too, since it does not prompt when there is no terminal. `git rm`, `echo rm …` and searches for the word `rm` do not count here, but the raw-text check still blocks an unquoted `rm -rf /etc` in such commands (`echo rm -rf /etc`), and often inside quoted text too (not when a quote follows the path, as in `echo "rm -rf /etc"`). Emptying a critical directory (`/etc/*`, `~/*`) blocks as well, except `/tmp/*`, and so does deleting a parent of one (`~/..`). A command that nests more than about 30 levels deep, brace-expands past 256 KB of text, leaves more than 32 different heredocs unclosed, makes the reader re-read it many times (nested unterminated quotes), or has too many words to check in every folder it could be in, is blocked as too complex to check; the message names the cause. Each `cd a || true`, or `cd a && npm test && cd ..` on its own line, doubles the possible folders, so about 14 such lines in one command reach the last limit (fewer with long arguments, globs or very long folder paths). With no protected path, block pattern or critical path configured, nothing is too complex.

A relative path counts only where the command would open it. The pattern of `grep`, `rg`, `sed`, `awk`, `jq` and `git grep` (not `yq`, which opens its first argument when that is a file), `--exclude`, `fd -E`, `eza -I`, `tree -I`, `zip -x` and `find -name` values, `git` and `gh` messages, the sides of `=`, `==` and `!=` in `[ … ]` and `[[ … ]]`, the regex after `=~`, `echo` text (but not a glob: `echo ~/.*` and `printf '%s\n' ~/.zsh*` block, because `cat $(echo ~/.netr*)` opens the file) and remote paths (`scp k host:.ssh/x`) pass, also behind `rtk`, `rtk proxy` and `mise exec --`. Other text that is exactly a protected name (`fd .ssh`, `sudo grep .ssh f`) still blocks when the cwd is home. `ls`, `du` and `stat` may sweep up a protected path with a glob (`ls -d ~/.*`), but not name one. If a protected file is a symlink, such as `~/.zshrc` linking to `~/dotfiles/zshrc`, the file it links to is protected too, as it already is for Read and Edit: `git add zshrc` in `~/dotfiles` blocks.

Still **not** covered, because it needs shell evaluation or knowledge of another program:

- values only the shell knows: other variables (`X=/etc; rm -rf $X`), command output (`rm -rf $(echo /etc)`), `${…}` edits, `{a..z}` sequences, extended globs, `cd -`, `CDPATH`;
- a `cd` to a value only the shell knows, when that value is empty. `cd "$(git rev-parse --show-toplevel)"` and `cd "$X"` then stay where they are in bash 3.2, the macOS default. Unquoted, `cd $(…)` and `cd $X` go to your **home** folder, in bash 3.2 and 5.3 alike and from any folder. Both count as success, so neither `&& rm -rf *` nor `|| exit 1` stops the next command. These are ordinary commands: check the value first (`[ -n "$X" ] || exit 1`);
- a `cd` that fails: a plain `cd x; …` (also `mkdir x && cd x; …`) is assumed to work, so its failure is followed only where the command asks (`cd x || …`, `if cd x`). The same goes for a `cd` in a group whose redirect fails, which skips the whole group: `{ cd build && make; } > logs/build.log; rm -rf *`. Where several folders are possible, each later command is checked from all of them: `cd x || true; rm -rf *` started in home blocks. `cd x || exit` does not, because the shell stops when the `cd` fails; that holds for a folder written out, not for `cd $X` (see above);
- a function or script of yours that exits: after `cd x && die; rm -rf *`, a failed `cd` is not followed;
- a second round of a loop in a folder the first one moved to, and a `trap` or function that runs later in another folder;
- a heredoc that reaches a shell another way: from a function (`f() { cat <<EOF …; }; f | bash`), through a script file it writes (`cat > x.sh <<EOF …` and then `bash x.sh` or `./x.sh`, in `sh -c '…'` too), through a variable (`S=$(cat <<EOF …); eval "$S"`), in quotes inside the code (`bash -c "bash -c '$(cat <<EOF …)'"`), through `bash < <(cat <<EOF …)`, from another program (`bash -c "$(python3 - <<EOF …)"`), or to a shell without a shell's name: `. /dev/stdin <<EOF`, `sudo -s <<EOF`, `newgrp docker <<EOF`, `$SHELL <<EOF`, and a loop that runs each line (`while read -r c; do $c; done <<EOF`);
- a here-string that reaches a shell through a pipe, a group or a loop: `cat <<< '…' | bash`, `{ bash; } <<< '…'`;
- what follows a heredoc in `$(…)` that is closed with more than blanks between the delimiter and the `)`, such as `EOF | tr a b)`, when a later heredoc has the same delimiter. Bash 3.2, the macOS default, runs the commands in between; the floor reads them as text. Put the delimiter on its own line;
- a heredoc in `$(…)` whose text has a `)` without its `(`, such as a list with `1)`. Bash 3.2 ends the `$(…)` at that `)`. In `"$(cat <<'EOF' …)"` it then runs the backticks and `$(…)` in the rest of the text, and without the double quotes it runs the rest as commands. The floor reads it all as text, as bash 5 does. For a message, use `git commit -F - <<'EOF'` or `gh pr create --body-file - <<'EOF'`;
- links the same command makes (`ln -s ~ h && cat h/.netrc`), and shell options (`shopt -s dotglob`);
- code in other places: a script file, `source`d input, text piped to a shell (`printf … | sh`), code in another program's argument (`python -c`, `ssh host '…'`, `git rebase -x '…'`, `env -S '…'`), aliases and functions defined earlier;
- targets from stdin or another tool: `… | xargs rm -rf`, `find / -delete`, `rsync --delete`;
- programs that change folder themselves: `tar -C ~ -c .ssh`, `git -C ~ …`, `env -C ~ …`;
- recursive reads of a parent directory (`grep -r x ~`, `cp -r ~ /x`);
- a glob that matches a symlink (`cat k*/id_rsa` where `keys` links to `~/.ssh`, or `rm -rf */` where `build` links to `..`): only the folders before the first glob are resolved;
- an `exit`, `return`, `break` or `continue` that is redefined or skipped in a disguised way, such as through `eval "$X"` ([#43](https://github.com/javapacr/pi-permissions/issues/43));
- a few rare forms tracked in [#43](https://github.com/javapacr/pi-permissions/issues/43), such as a `cd` inside `<(…)` inside `[[ … ]]`;
- block patterns written another way: `dd of=/dev/sda if=x`, `tee /dev/sda`, a renamed fork bomb.

`exit`, `return`, `break` and `continue` end the reading only when they are sure to run: the plain command, with a number at most, without a redirect on it or on a group around it, and not redefined as a function in the same command. None is trusted when the command uses `enable` with one of those names or an unknown value, or when its text holds one of these anywhere, also in a quoted message, a comment or the text of a heredoc: the word `alias` (`git commit -m 'add path alias'`, `"alias":` in JSON), `BASH_ALIASES`, `BASH_FUNC_`, a `trap` with `DEBUG`, a carriage return, a non-breaking space, an ideographic space (U+3000) or a similar character, or a word split over two lines with `\`. `--enable-shared`, `corepack enable`, `--alias`, `alias.co` and `alias:` don't matter. After any other form, such as `cd x || { echo no; exit 1; } >&2` or `cd x || exit $?`, later commands are checked from both folders. Started in home, `rm -rf *` after it blocks even though the command would have stopped. The same can happen in a project directly below home after a later `cd ..`. The message names the folder it assumed (`if the command runs in ~`). Put the redirect on the `echo` (`cd x || { echo no >&2; exit 1; }`) or write a plain number, and it passes.

A `cd` inside a function counts as maybe run, even after the function was called, so after `setup() { cd /work/app; }; setup` later commands are also checked from the folder before it. Started in home, `rm -rf *` then blocks. Write the `cd` outside the function: `setup && cd /work/app`.

This second check is for the `bash` tool only. Commands of the `powershell` tool get the raw-text check, as before, because PowerShell has other quoting and other commands.

`tests/fix-18-bash-floor.test.ts` has cases for both lists. On macOS, bash words under the automounter roots (`/home`, `/net`, `/Network`) are compared as text, without following symlinks, because each lookup there is slow.

The floor is add-only: entries from any pi scope (user, project, local) are merged into the bundled lists by union (strings dedupe by value, pattern entries by `pattern`) and can never remove a default or another scope's entry. A malformed entry in a pi file is a ⚠ issue and is skipped; the bundled file is validated strictly and a bad entry fails extension load. A floor key that is missing from the bundled file, or empty there, also fails extension load. The `useDefaults.floor` switch in the pi-user file turns the bundled lists off. Known limitations (parking lot): protected-path matching is exact/prefix (no glob patterns — an explicit entry per agent dir is required); a hard link to a protected file made outside the protected dir is not matched; a link that leads to a path over the system limit (1024 bytes on macOS) is always blocked, in bash where the command names it, because the floor cannot see where it ends; if a protected path is itself a link that passes through such a folder, its real location is not protected when it is used directly (the protected path itself still blocks). For bash, see the list above.

### macOS alias paths

macOS opens the same file through a few other paths. Path tools (`read`, `edit`, `write`, `grep`, `find`, `ls`) and bash handle them like this:

- `/System/Volumes/Data/…`, in any case: treated as the normal path (`/System/Volumes/Data/Users/me` is `/Users/me`), so protected paths block and other files stay free. `grep` and `find` on `/System` or `/System/Volumes` block too when a protected path exists on that volume.
- `/.vol/…`, `/.nofollow/…`, `/.resolve/…`: always blocked, protected file or not, because the path does not show which file it opens. Use the normal path. In bash this covers every word the command would open, not the text listed above, such as a search pattern or a `git commit -m` message.

What stays uncovered:

- **Deny and ask path rules** compare the path as written. A rule for `~/notes/**` does not match `/System/Volumes/Data/Users/me/notes/…`. The other three forms never get that far, because the floor blocks them.
- **Bash** has the limits listed above: `python -c "open('/.vol/…')"` is not caught.
- **`protectedPaths` entries** should use the normal path. The `/System/Volumes/Data` form guards both path tools and bash. An entry written as `/.vol/…`, `/.nofollow/…` or `/.resolve/…` does not guard the file's normal path.

### Dropping one floor entry

Set the pi-user floor opt-out (`{ "useDefaults": { "floor": false } }`) and re-list in the pi-user file every entry you want to keep; they add the same way. For example, to keep only `sudo` blocked:

```json
{ "useDefaults": { "floor": false }, "safety": { "blockPatterns": [{ "pattern": "sudo", "description": "sudo" }] } }
```

## Install

```sh
# per profile (install auto-adds the settings entry — never add it by hand):
PI_CODING_AGENT_DIR=~/.pi/personal pi install git:github.com/javapacr/pi-permissions
PI_CODING_AGENT_DIR=~/.pi/work     pi install git:github.com/javapacr/pi-permissions
```

Uninstall = remove the `git:github.com/javapacr/pi-permissions` entry from that profile's `packages`. Do **not** run alongside `@zackify/pi-claude-permissions` or `pi-claude-permissions-bridge` — retire them in the same sitting (this extension replaces both; see `proposes/rollout.md`).

## Dev

```sh
npm install
npm test          # node:test, native TS type-stripping — node >= 22.6 (developed on 26)
npm run typecheck # tsc --noEmit
```

Runtime imports are `import type`-only from `@earendil-works/pi-coding-agent` plus `node:*` builtins; deps are dev-only. Relative specifiers carry explicit `.ts` extensions.

Attribution: seed fork of `@zackify/pi-claude-permissions` v1.0.6 (MIT, © 2026 Zach) with the `pi-claude-permissions-bridge` engine grafted in — see NOTICE and LICENSE. `reference/` preserves the bridge originals (excluded from tsc, never imported).

## Sandbox original-command contract (pi-claude-sandbox)

pi-claude-sandbox stamps the user's original bash command under
`Symbol.for("pi-claude-sandbox.original-command")` on the tool input BEFORE overwriting
`input.command` with the sandbox wrap; the canonicalizer prefers that stamp so rules and
the always-on safety floor judge the user's command regardless of tool_call listener
timing (the two listeners race). RTK and pi-mise also rewrite commands and do not set the
stamp, so rules and the floor may see their text. With RTK this is the normal case: pi loads
`<agentDir>/extensions`, where RTK installs itself, before packages (#51). Ask and deny rules
read past `rtk` and `mise exec --` (see [Bundled defaults](#bundled-defaults)), but miss a
command that RTK renames (#53). Allow rules see `rtk git status` as it is, so `Bash(git status *)`
does not allow it. Neither extension adds protected-path text, and the floor's bash checks
read past a leading `rtk`, `rtk proxy` or `mise exec --`, so `rtk grep .env src` passes as
`grep .env src` does. One difference remains: pi-mise puts
`eval "$(mise activate bash …)" … || true && ` before the command, and the floor does not
know that `true` cannot fail. A first line `cd ~/app` then counts as a `cd` that may not
have run, so `cd ~/app` and `rm -rf *` on the next line, started in home, block (#43).
