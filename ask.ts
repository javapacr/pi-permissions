/**
 * Single ask dialog (FS3, D5 revised): `Allow now / Allow for this session /
 * Allow in project directory / Allow in global directory / Deny`, with a
 * session cache (a matched non-ask rule shares one approval across all
 * its inputs — `git push origin main` and `origin dev` share
 * `Bash(git push *)`) and fail-closed headless behavior (fixes the bridge's
 * unguarded ui.select).
 *
 * The two scoped options persist an allow rule (D5, revised 2026-08-30 by
 * user decision) via persist.ts and report it back so the caller can add it
 * to the live rule set: project writes the committed `.pi/permissions.json`,
 * global writes `<PI_CODING_AGENT_DIR|~/.pi/agent>/permissions.json` (the
 * loader's own pi-user path, via getPiAgentDir()).
 */

import { homedir } from "node:os";
import { resolve } from "node:path";
import type { CanonicalTarget, ParsedRule } from "./types.ts";
import { parseRuleSpec } from "./rules/parse.ts";
import { describeBashRisk, type Pattern } from "./safety.ts";
import { persistAllowRule } from "./persist.ts";
import { BUNDLED_DEFAULTS_FILE } from "./defaults.ts";

export type AskDecision = "once" | "session" | "project" | "global" | "deny";

export const ASK_OPTIONS = [
  "Allow now",
  "Allow for this session",
  "Allow in project directory",
  "Allow in global directory",
  "Deny",
] as const;

/**
 * Dialog options for a prompt. A matched ask rule hides the two persisted
 * options: a persisted allow cannot beat an ask rule (D13).
 */
export function askOptions(matchedRule?: ParsedRule): string[] {
  if (matchedRule?.action === "ask") return ["Allow now", "Allow for this session", "Deny"];
  return [...ASK_OPTIONS];
}

/** The prompt for a self-edit: one answer for one call. */
const ONCE_OPTIONS = ["Allow now", "Deny"] as const;

/** Session-scoped allow memory, keyed on askKey(). */
export class AskCache {
  private readonly allowed = new Set<string>();

  allow(key: string): void {
    this.allowed.add(key);
  }

  isAllowed(key: string): boolean {
    return this.allowed.has(key);
  }

  clear(): void {
    this.allowed.clear();
  }
}

export type AskUiContext = {
  ui: {
    select: (title: string, options: string[]) => Promise<string | undefined>;
    notify: (message: string, type?: "info" | "warning" | "error") => void;
  };
  hasUI?: boolean;
  cwd?: string;
};

export type AskResult = { allow: true } | { allow: false; reason: string };

/** Config-sourced lists the dialog title needs for 🚫/⚠️ labels. */
export type RiskLists = { blockPatterns: Pattern[]; dangerLabels: Pattern[] };

export type ResolveAskOptions = {
  target: CanonicalTarget;
  /** The ask rule that matched (undefined when a mode baseline prompted). */
  matchedRule?: ParsedRule;
  ctx: AskUiContext;
  mode: string;
  cache: AskCache;
  home?: string;
  riskLists?: RiskLists;
  /** Notified after a scoped persist; receives (spec, file). */
  onPersist?: (spec: string, file: string) => void;
  /** Called when a dialog was shown and closed; files may have changed while it was open. */
  onDialogClosed?: () => void;
  /** Ask about this one call only, and why. No earlier approval counts and none is kept. */
  once?: string | undefined;
};

/**
 * Cache key: the exact target for an ask-rule match (one approval must not
 * cover every command the rule matches), else the matched rule's spec, else
 * the exact target.
 */
export function askKey(target: CanonicalTarget, matchedRule?: ParsedRule): string {
  if (matchedRule?.action === "ask") return target.spec;
  return matchedRule?.spec ?? target.spec;
}

/** Resolve one ask decision point. Never throws. */
export async function resolveAsk(opts: ResolveAskOptions): Promise<AskResult> {
  if (opts.once !== undefined) return askOnce(opts, opts.once);
  const key = askKey(opts.target, opts.matchedRule);
  if (opts.cache.isAllowed(key)) return { allow: true };

  const persistable = persistableSpec(opts.target, {
    home: opts.home ?? homedir(),
    cwd: resolve(opts.ctx.cwd ?? process.cwd()),
  });

  if (!opts.ctx.hasUI) {
    return { allow: false, reason: headlessReason(opts.target, opts.mode, persistable, opts.matchedRule) };
  }

  const choice = await opts.ctx.ui.select(dialogTitle(opts.target, {
    cwd: opts.ctx.cwd,
    home: opts.home,
    ...opts.riskLists,
  }), askOptions(opts.matchedRule));
  opts.onDialogClosed?.();

  switch (choice) {
    case "Allow now":
      return { allow: true };

    case "Allow for this session":
      opts.cache.allow(key);
      return { allow: true };

    // Both persist options share one path: session allow first, then persist
    // an allow rule to the chosen scope (D5 revised — see file header). An
    // unpersistable target (persistableSpec refused) or a write failure
    // degrades to the session allow with a warning.
    case "Allow in project directory":
    case "Allow in global directory": {
      const scope = choice === "Allow in project directory" ? "project" : "global";
      opts.cache.allow(key);
      if (persistable === undefined) {
        opts.ctx.ui.notify(
          `Could not persist an allow rule for ${opts.target.spec} — session allow still applies.`,
          "warning",
        );
      } else {
        try {
          const file = persistAllowRule(persistable, {
            cwd: resolve(opts.ctx.cwd ?? process.cwd()),
            scope,
          });
          opts.onPersist?.(persistable, file);
        } catch (err) {
          opts.ctx.ui.notify(
            `Could not persist an allow rule (${err instanceof Error ? err.message : String(err)}). Session allow still applies.`,
            "warning",
          );
        }
      }
      return { allow: true };
    }

    // "Deny", undefined (esc), and anything unexpected: deny this call only.
    default:
      return { allow: false, reason: `User denied ${opts.target.spec}` };
  }
}

async function askOnce({ target, ctx, home, riskLists, onDialogClosed }: ResolveAskOptions, why: string): Promise<AskResult> {
  if (!ctx.hasUI) return { allow: false, reason: onceReason(target, why) };
  const title = dialogTitle(target, { cwd: ctx.cwd, home, ...riskLists });
  const choice = await ctx.ui.select(`${title}\n   ⚠️  ${why}`, [...ONCE_OPTIONS]);
  onDialogClosed?.();
  return choice === "Allow now" ? { allow: true } : { allow: false, reason: `User denied ${target.spec}` };
}

/** Block reason where nobody can answer the prompt for one call. No rule or mode helps, so it names none. */
export function onceReason(target: CanonicalTarget, why: string): string {
  return `Permission required: ${target.spec}. ${why}. The user has to approve this each time, `
    + `and nobody can be asked here (headless and subagent sessions cannot prompt). Do not try another way: `
    + `surface this request to the user or the parent session in your final result.`;
}

/** Dialog title: icon + canonical spec (+ bash risk annotation). */
export function dialogTitle(
  target: CanonicalTarget,
  opts?: { cwd?: string; home?: string } & Partial<RiskLists>,
): string {
  if (target.family === "bash") {
    const risk = describeBashRisk(target.command ?? "", { ...opts, blockPatterns: opts?.blockPatterns ?? [], dangerLabels: opts?.dangerLabels ?? [] });
    return risk.note ? `${risk.icon} ${target.spec}\n   ${risk.note}` : `${risk.icon} ${target.spec}`;
  }
  return `🔒 ${target.spec}`;
}

/**
 * The spec to persist for the scoped options, or undefined when no sound
 * rule exists:
 * - path targets: `Read|Edit(//<abs>)` — fs-root anchored so the rule
 *   re-matches the approved target from any scope (single-`/` patterns
 *   anchor at each source scope's anchor dir, per FS1 paths semantics);
 *   Write targets persist as Edit (Edit governs Edit+Write; Write(path)
 *   specs are invalid).
 * - webfetch without a hostname: no narrower form than whole-tool — skip
 *   (persisting WebFetch would allow every fetch).
 * - everything else: target.spec as-is (validated below).
 */
export function persistableSpec(
  target: CanonicalTarget,
  ctx: { home: string; cwd: string },
): string | undefined {
  // R4 (review): whole-gateway `mcp` and registry-unresolved server fallbacks
  // have no sound narrower rule — persisting would blanket-allow every future
  // gateway call (or a whole server) from one approval. Session allow still applies.
  if (target.spec === "mcp" || target.unresolved === true) return undefined;
  let candidate: string | undefined;
  if (target.family === "path" && target.path !== undefined) {
    const tool = target.tool === "Write" ? "Edit" : target.tool;
    candidate = `${tool}(//${target.path.replace(/^\/+/, "")})`;
  } else if (target.family === "webfetch" && target.hostname === undefined) {
    return undefined;
  } else {
    candidate = target.spec;
  }

  const outcome = parseRuleSpec(candidate, "allow", { home: ctx.home, anchorDir: ctx.cwd, cwd: ctx.cwd });
  return outcome.ok ? candidate : undefined;
}

/** Fail-closed headless reason (fixes the bridge's unguarded ui.select). */
export function headlessReason(
  target: CanonicalTarget,
  mode: string,
  hintSpec?: string,
  matchedRule?: ParsedRule,
): string {
  if (matchedRule?.action === "ask") return askRuleReason(target, matchedRule);
  const spec = hintSpec ?? target.spec;
  return `Permission required: ${target.spec} (mode ${mode}, no UI available to ask). `
    + `To proceed: ask the user to approve, add an allow rule — e.g. `
    + `{"permissions":{"allow":["${spec}"]}} in .pi/permissions.json (project) `
    + `or permissions.json in the agent dir (PI_CODING_AGENT_DIR, default ~/.pi/agent) — `
    + `or run with --permission-mode bypassPermissions.`;
}

/**
 * Fail-closed reason when an ask rule matched but nothing can prompt
 * (headless parent or subagent child). Names the rule and its source file;
 * for a bundled-defaults rule it also names the user's opt-out. Never
 * suggests an allow rule or bypass mode — neither beats an ask rule (D13).
 */
export function askRuleReason(target: CanonicalTarget, rule: ParsedRule): string {
  const source = rule.sources[0] ?? "unknown source";
  const optOut = rule.sources.length === 1 && rule.sources[0] === BUNDLED_DEFAULTS_FILE
    ? ` This is a bundled default; the user can turn it off with {"useDefaults":{"rules":false}} `
      + `in the pi-user permissions.json (agent dir: PI_CODING_AGENT_DIR, default ~/.pi/agent); `
      + `only the user can change this; do not edit permission config yourself.`
    : "";
  return `Permission required: ${target.spec} (ask rule ${rule.spec} from ${source}; `
    + `no UI available to ask — headless and subagent sessions cannot prompt).${optOut} `
    + `Surface this request to the parent session in your final result, or ask the user to approve.`;
}
