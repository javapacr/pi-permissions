/**
 * Launch tool (I12): open a pi session in a herdr pane that starts directly
 * in a given mode, its restrictions passed as native pi flags so the first
 * system message is already restricted (cache-clean, D12).
 *
 * Sequence mirrors the isolate skill (the sanctioned herdr path):
 *   [branch] wt -C <repo> switch -c <branch> [--base <base>] --no-cd
 *            herdr worktree open --branch <branch> --cwd <repo> --no-focus
 *            (idle-shell check → split when the root pane is busy)
 *   [cwd]    herdr pane split [--current] --direction right --cwd <cwd> --no-focus
 *   herdr pane run <pane> "<pi command>"
 * The brief travels as a file (`@file`) so the typed command stays short.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export type ExecFn = (
  command: string,
  args: string[],
  options?: { cwd?: string; timeout?: number },
) => Promise<{ stdout: string; stderr: string; code: number }>;

export interface PaneLaunchRequest {
  /** Launch directory when no branch is given. */
  cwd: string;
  /** Repo root for worktree creation (defaults to cwd). */
  repo?: string;
  /** Branch to cut/reuse a worktree for. */
  branch?: string;
  /** Base ref for a new branch. */
  base?: string;
  /** Full pi command line to run in the pane. */
  command: string;
}

export interface PaneLaunchResult {
  paneId: string;
  cwd: string;
  worktree?: string;
}

function parseJson(stdout: string): any {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
}

async function run(exec: ExecFn, command: string, args: string[], cwd?: string) {
  const result = await exec(command, args, { cwd, timeout: 60_000 });
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
  }
  return result.stdout;
}

/** Main checkout of the repo containing `cwd` (parent of the common git dir); falls back to cwd. */
async function mainCheckout(exec: ExecFn, cwd: string): Promise<string> {
  const out = await exec("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 15_000 });
  const common = out.code === 0 ? out.stdout.trim() : "";
  return common.endsWith("/.git") ? common.slice(0, -"/.git".length) : cwd;
}

/** Worktree path for `branch` from `git worktree list --porcelain`. */
async function findWorktree(exec: ExecFn, repo: string, branch: string): Promise<string | undefined> {
  const out = await exec("git", ["-C", repo, "worktree", "list", "--porcelain"], { timeout: 15_000 });
  if (out.code !== 0) return undefined;
  let current: string | undefined;
  for (const line of out.stdout.split("\n")) {
    if (line.startsWith("worktree ")) current = line.slice("worktree ".length).trim();
    else if (line.trim() === `branch refs/heads/${branch}`) return current;
  }
  return undefined;
}

export async function launchInPane(exec: ExecFn, req: PaneLaunchRequest): Promise<PaneLaunchResult> {
  if (process.env.HERDR_ENV !== "1") {
    throw new Error("open_session needs herdr (HERDR_ENV=1): run pi inside a herdr pane.");
  }

  let paneId: string | undefined;
  let launchCwd = resolve(req.cwd);
  let worktree: string | undefined;

  if (req.branch) {
    // herdr opens new worktrees only from the repo's PARENT workspace
    // (`linked_worktree_source`), so a cwd inside a linked worktree must
    // resolve to the main checkout (parent of the common .git dir).
    const repo = resolve(req.repo ?? (await mainCheckout(exec, req.cwd)));
    const wtArgs = ["-C", repo, "switch", "-c", req.branch, "--no-cd"];
    if (req.base) wtArgs.push("--base", req.base);
    const wt = await exec("wt", wtArgs, { timeout: 120_000 });
    // wt warns (non-zero on some versions) when the branch already exists and reuses it.
    worktree = await findWorktree(exec, repo, req.branch);
    if (!worktree) {
      throw new Error(`wt did not produce a worktree for ${req.branch}: ${(wt.stderr || wt.stdout).trim().slice(0, 500)}`);
    }
    launchCwd = worktree;
    const opened = parseJson(await run(exec, "herdr", ["worktree", "open", "--branch", req.branch, "--cwd", repo, "--no-focus"]));
    paneId = opened?.result?.root_pane?.pane_id;
    if (paneId) {
      const info = parseJson(
        (await exec("herdr", ["pane", "process-info", "--pane", paneId], { timeout: 15_000 })).stdout,
      );
      const pi = info?.result?.process_info;
      const idleShell = pi && pi.foreground_process_group_id === pi.shell_pid;
      if (!idleShell) {
        const split = parseJson(await run(exec, "herdr", ["pane", "split", "--pane", paneId, "--direction", "right", "--no-focus"]));
        paneId = split?.result?.pane?.pane_id;
      }
    }
  } else {
    const args = ["pane", "split"];
    if (process.env.HERDR_PANE_ID) args.push("--current");
    args.push("--direction", "right", "--cwd", launchCwd, "--no-focus");
    const split = parseJson(await run(exec, "herdr", args));
    paneId = split?.result?.pane?.pane_id;
  }

  if (!paneId) throw new Error("herdr returned no pane id");
  // The pane's input path truncates long typed commands (~1K chars; the
  // restriction flags easily exceed that) — run a short script instead.
  const script = writeLaunchScript(req.command, launchCwd);
  await run(exec, "herdr", ["pane", "run", paneId, `bash ${script}`]);
  return { paneId, cwd: launchCwd, worktree };
}

function launchDir(): string {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const dir = join(agentDir, "tmp", "launch-briefs");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Write the full pi command to an executable script (cd + exec); returns its path. */
function writeLaunchScript(command: string, cwd: string): string {
  const file = join(launchDir(), `launch-${basename(cwd)}-${Date.now()}.sh`);
  const quotedCwd = `'${cwd.replace(/'/g, `'\\''`)}'`;
  writeFileSync(file, `#!/usr/bin/env bash\ncd ${quotedCwd} || exit 1\n${command}\n`, { encoding: "utf-8", mode: 0o755 });
  return file;
}

/** Write the launch brief to the profile's tmp dir; returns the file path. */
export function writeBrief(name: string, cwd: string, prompt: string): string {
  const file = join(launchDir(), `${name}-${basename(cwd)}-${Date.now()}.md`);
  writeFileSync(file, prompt.endsWith("\n") ? prompt : `${prompt}\n`, "utf-8");
  return file;
}

/** Session name derived from mode + branch/cwd (`feat/x` → `feat-x`). */
export function sessionName(mode: string, branch: string | undefined, cwd: string): string {
  const base = branch ? branch.replace(/\//g, "-") : basename(resolve(cwd));
  return `${mode}-${base}`.replace(/[^A-Za-z0-9_.-]/g, "-");
}
