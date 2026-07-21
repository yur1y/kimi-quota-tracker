import * as vscode from "vscode";
import * as https from "https";

// ── Types ─────────────────────────────────────────────────────────────────────

interface KimiUsagesResponse {
  usage?: {
    limit?: string;
    used?: string;
    remaining?: string;
    resetTime?: string;
  };
  limits?: Array<{
    detail?: {
      limit?: string;
      used?: string;
      remaining?: string;
      resetTime?: string;
    };
  }>;
  parallel?: { limit?: string };
}

interface QuotaState {
  weeklyLimit: number;
  weeklyUsed: number;
  weeklyUsedPct: number | null;
  weeklyResetHours: number | null;
  weeklyResetAt: number | null;
  sessionInputTokens: number;
  sessionOutputTokens: number;
  sessionRequests: number;
  windowLimit: number | null;
  windowUsed: number | null;
  windowRemaining: number | null;
  windowResetAt: number | null;
  parallelLimit: number | null;
  lastUpdated: number | null;
  error: string | null;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const USAGES_URL = "https://api.kimi.com/coding/v1/usages";
const CONSOLE_URL = "https://www.kimi.com/code/console";

/** Floor on the refresh interval so a bad/zero user setting can't spam the API. */
const MIN_REFRESH_INTERVAL_MINUTES = 1;

// ── State ─────────────────────────────────────────────────────────────────────

let statusBarItem: vscode.StatusBarItem;
let refreshTimer: NodeJS.Timeout | undefined;
let secretStorage: vscode.SecretStorage;
let state: QuotaState = {
  weeklyLimit: 0,
  weeklyUsed: 0,
  weeklyUsedPct: null,
  weeklyResetHours: null,
  weeklyResetAt: null,
  sessionInputTokens: 0,
  sessionOutputTokens: 0,
  sessionRequests: 0,
  windowLimit: null,
  windowUsed: null,
  windowRemaining: null,
  windowResetAt: null,
  parallelLimit: null,
  lastUpdated: null,
  error: null,
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function getConfig() {
  const cfg = vscode.workspace.getConfiguration("kimiQuota");
  const requested = cfg.get<number>("refreshIntervalMinutes", 5);
  return {
    refreshIntervalMinutes: Math.max(MIN_REFRESH_INTERVAL_MINUTES, requested),
  };
}

async function getApiKey(): Promise<string> {
  try {
    const secretKey = await secretStorage.get("kimi.apiKey");
    if (secretKey) {
      return secretKey;
    }
  } catch {
    // ignore
  }

  // Fall back to plaintext settings.json. Less secure than SecretStorage,
  // so we only use it if the user never ran "Set API Key".
  const cfg = vscode.workspace.getConfiguration("kimiQuota");
  return cfg.get<string>("apiKey", "");
}

function int(s: string | undefined): number {
  const n = parseInt(s ?? "", 10);
  return isNaN(n) ? 0 : n;
}

function fmtHours(h: number): string {
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 24) return `${Math.round(h)}h`;
  return `${Math.floor(h / 24)}d ${Math.round(h % 24)}h`;
}

// ── Pace status ───────────────────────────────────────────────────────────────
//
// Compares "% of quota used" against "% of the reset window elapsed" to tell
// the user whether they're burning quota faster or slower than time passes.
// Status and presentation (emoji) are kept separate so the status can also
// drive tooltip copy without duplicating the thresholds.

type PaceStatus = "idle" | "on-track" | "ahead" | "critical" | "complete";

const PACE_EMOJI: Record<PaceStatus, string> = {
  idle: "⚪",
  "on-track": "🟢",
  ahead: "🟡",
  critical: "🔴",
  complete: "⛔",
};

const PACE_DESCRIPTION: Record<PaceStatus, string> = {
  idle: "No quota used yet",
  "on-track": "Usage is tracking with time elapsed",
  ahead: "Using quota faster than time is passing",
  critical: "Well ahead of pace — likely to hit the limit early",
  complete: "Quota limit reached",
};

/**
 * Determine burn-rate status. `usedPct`/`elapsedPct` are 0-100 (elapsedPct
 * can exceed 100 briefly around reset boundaries; usedPct can exceed 100 if
 * the API reports overage — both are clamped defensively).
 */
function paceStatus(usedPct: number, elapsedPct: number): PaceStatus {
  const used = Number.isFinite(usedPct) ? usedPct : 0;
  const elapsed = Number.isFinite(elapsedPct) ? elapsedPct : 0;

  if (used >= 100) return "complete";
  if (used <= 0) return "idle";

  const delta = used - elapsed;
  if (delta > 15) return "critical";
  if (delta > 5) return "ahead";
  return "on-track";
}

function paceEmoji(usedPct: number, elapsedPct: number): string {
  return PACE_EMOJI[paceStatus(usedPct, elapsedPct)];
}

// ── API ───────────────────────────────────────────────────────────────────────

function fetchUsages(apiKey: string): Promise<void> {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: "api.kimi.com",
        path: "/coding/v1/usages",
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "User-Agent": "kimi-quota-tracker-vscode/0.1.0",
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 400) {
            state.error = `HTTP ${res.statusCode}`;
            state.lastUpdated = Date.now();
            resolve();
            return;
          }

          let data: KimiUsagesResponse = {};
          try {
            data = JSON.parse(body) as KimiUsagesResponse;
          } catch {
            state.error = "Invalid response from API";
            state.lastUpdated = Date.now();
            resolve();
            return;
          }

          state.error = null;

          // Weekly
          const u = data.usage;
          state.weeklyLimit = int(u?.limit);
          state.weeklyUsed = int(u?.used);
          state.weeklyUsedPct = state.weeklyLimit > 0
            ? Math.round((state.weeklyUsed / state.weeklyLimit) * 100)
            : null;

          if (u?.resetTime) {
            const ms = new Date(u.resetTime).getTime();
            state.weeklyResetAt = ms;
            state.weeklyResetHours = (ms - Date.now()) / 3_600_000;
          }

          // Rolling window
          const win = data.limits?.[0]?.detail;
          if (win) {
            state.windowLimit = int(win.limit);
            state.windowUsed = int(win.used);
            state.windowRemaining = int(win.remaining);
            state.windowResetAt = win.resetTime
              ? new Date(win.resetTime).getTime()
              : null;
          }

          state.parallelLimit = int(data.parallel?.limit);
          state.lastUpdated = Date.now();
          resolve();
        });
      }
    );

    req.on("error", (err) => {
      state.error = err.message;
      state.lastUpdated = Date.now();
      resolve();
    });

    req.setTimeout(8000, () => {
      state.error = "Request timed out";
      state.lastUpdated = Date.now();
      req.destroy();
      resolve();
    });

    req.end();
  });
}

// ── Status bar ────────────────────────────────────────────────────────────────

async function updateStatusBar() {
  if (!statusBarItem) {
    return;
  }

  const apiKey = await getApiKey();

  if (!apiKey) {
    statusBarItem.text = "$(key) Kimi";
    statusBarItem.tooltip = "Click to set your Kimi API key";
    statusBarItem.command = "kimiQuota.setApiKey";
    statusBarItem.color = new vscode.ThemeColor("statusBarItem.warningForeground");
    statusBarItem.show();
    return;
  }

  if (state.error) {
    statusBarItem.text = `$(warning) Kimi`;
    statusBarItem.tooltip = `Error: ${state.error}\nClick to retry`;
    statusBarItem.command = "kimiQuota.refresh";
    statusBarItem.color = new vscode.ThemeColor("statusBarItem.errorForeground");
    statusBarItem.show();
    return;
  }

  // Weekly
  let weeklyText = "…";
  let paceIcon = "$(graph)";
  let weeklyTooltip = "Weekly quota: loading…";
  let elapsedPct = 0;

  if (state.weeklyUsedPct !== null && state.weeklyResetHours !== null) {
    const usedPct = state.weeklyUsedPct;
    const remainHours = Math.max(0, state.weeklyResetHours);
    const elapsedHours = 168 - remainHours;
    elapsedPct = Math.round((elapsedHours / 168) * 100);

    const status = paceStatus(usedPct, elapsedPct);
    paceIcon = PACE_EMOJI[status];

    weeklyText = `${usedPct}%`;
    weeklyTooltip = `Weekly: ${state.weeklyUsed}/${state.weeklyLimit} (${usedPct}%) — resets in ${fmtHours(remainHours)}\n${PACE_DESCRIPTION[status]}`;
  }

  // Rolling window
  let windowText = "…";
  let windowTooltip = "";
  if (state.windowRemaining !== null && state.windowLimit !== null) {
    const winUsedPct = state.windowLimit > 0
      ? Math.round(((state.windowLimit - state.windowRemaining) / state.windowLimit) * 100)
      : 0;
    const winReset = state.windowResetAt
      ? fmtHours((state.windowResetAt - Date.now()) / 3_600_000)
      : "?";
    windowText = `${winUsedPct}%`;
    windowTooltip = `\n\nRate window: ${state.windowUsed}/${state.windowLimit} (${winUsedPct}%) — resets in ${winReset}`;
  }

  const updatedTooltip = state.lastUpdated
    ? (() => {
      const d = new Date(state.lastUpdated);
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      return `\n\nUpdated at ${hh}:${mm}; Week:${elapsedPct}%`;
    })()
    : "";

  // Status bar text: "🔴Kimi 15|30%"  (weekly|ratewindow)
  statusBarItem.text = `${paceIcon}Kimi ${weeklyText}|${windowText}`;
  statusBarItem.tooltip = new vscode.MarkdownString(
    [weeklyTooltip, windowTooltip, updatedTooltip].join("")
  );
  statusBarItem.command = "kimiQuota.openConsole";
  statusBarItem.color = undefined;
  statusBarItem.show();
}

// ── Refresh ───────────────────────────────────────────────────────────────────

async function refresh() {
  const apiKey = await getApiKey();
  if (!apiKey) {
    updateStatusBar();
    return;
  }

  statusBarItem.text = "$(sync~spin) Kimi…";
  await fetchUsages(apiKey);
  await updateStatusBar();
}

function scheduleRefresh() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
  const { refreshIntervalMinutes } = getConfig();
  refreshTimer = setInterval(() => {
    refresh().catch(() => { });
  }, refreshIntervalMinutes * 60 * 1000);
}

// ── Activation ────────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {
  // Initialize SecretStorage
  secretStorage = context.secrets;

  // Load session state
  state.sessionInputTokens = context.workspaceState.get<number>("kimi.sessionInputTokens", 0);
  state.sessionOutputTokens = context.workspaceState.get<number>("kimi.sessionOutputTokens", 0);
  state.sessionRequests = context.workspaceState.get<number>("kimi.sessionRequests", 0);

  // Create status bar item
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  context.subscriptions.push(statusBarItem);

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand("kimiQuota.refresh", async () => {
      await refresh();
    }),

    vscode.commands.registerCommand("kimiQuota.setApiKey", async () => {
      const key = await vscode.window.showInputBox({
        prompt: "Enter your Kimi Code API key",
        password: true,
        ignoreFocusOut: true,
      });

      if (key !== undefined) {
        try {
          await secretStorage.store("kimi.apiKey", key);
          vscode.window.showInformationMessage("Kimi API key stored securely.");
          await refresh();
        } catch {
          vscode.window.showErrorMessage("Failed to store API key.");
        }
      }
    }),

    vscode.commands.registerCommand("kimiQuota.clearApiKey", async () => {
      try {
        await secretStorage.delete("kimi.apiKey");
        vscode.window.showInformationMessage("Kimi API key removed.");
      } catch {
        // ignore
      }
      updateStatusBar();
    }),

    vscode.commands.registerCommand("kimiQuota.resetSession", () => {
      state.sessionInputTokens = 0;
      state.sessionOutputTokens = 0;
      state.sessionRequests = 0;
      context.workspaceState.update("kimi.sessionInputTokens", 0);
      context.workspaceState.update("kimi.sessionOutputTokens", 0);
      context.workspaceState.update("kimi.sessionRequests", 0);
      updateStatusBar();
      vscode.window.showInformationMessage("Kimi session counter reset.");
    }),

    vscode.commands.registerCommand("kimiQuota.openConsole", () => {
      vscode.env.openExternal(vscode.Uri.parse(CONSOLE_URL));
    }),

    vscode.commands.registerCommand(
      "kimiQuota.recordUsage",
      (opts: { inputTokens?: number; outputTokens?: number }) => {
        state.sessionInputTokens += opts.inputTokens ?? 0;
        state.sessionOutputTokens += opts.outputTokens ?? 0;
        state.sessionRequests += 1;
        context.workspaceState.update("kimi.sessionInputTokens", state.sessionInputTokens);
        context.workspaceState.update("kimi.sessionOutputTokens", state.sessionOutputTokens);
        context.workspaceState.update("kimi.sessionRequests", state.sessionRequests);
        updateStatusBar();
      }
    ),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("kimiQuota")) {
        scheduleRefresh();
        refresh().catch(() => { });
      }
    })
  );

  // Show initial status immediately without blocking
  updateStatusBar();

  // Defer all network operations to avoid blocking VS Code startup
  setTimeout(() => {
    scheduleRefresh();
    refresh().catch(() => { });
  }, 3000);
}

export function deactivate() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
}
