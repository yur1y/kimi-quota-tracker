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
  weeklyLimit: number | null;
  weeklyUsed: number | null;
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

// ── State ─────────────────────────────────────────────────────────────────────

let statusBarItem: vscode.StatusBarItem;
let refreshTimer: NodeJS.Timeout | undefined;
let state: QuotaState = {
  weeklyLimit: null,
  weeklyUsed: null,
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
  return {
    apiKey: cfg.get<string>("apiKey", ""),
    refreshIntervalMinutes: cfg.get<number>("refreshIntervalMinutes", 5),
  };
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

function paceEmoji(usedPct: number, elapsedPct: number): string {
  const delta = usedPct - elapsedPct;
  if (delta > 10) return "🔴";
  if (delta > 0) return "🟡";
  return "🟢";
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
      resolve();
    });

    req.setTimeout(8000, () => {
      state.error = "Request timed out";
      req.destroy();
      resolve();
    });

    req.end();
  });
}

// ── Status bar ────────────────────────────────────────────────────────────────

function updateStatusBar() {
  if (!statusBarItem) return;

  const { apiKey } = getConfig();

  if (!apiKey) {
    statusBarItem.text = "$(key) Kimi: set API key";
    statusBarItem.tooltip = "Click to open settings and add kimiQuota.apiKey";
    statusBarItem.command = "workbench.action.openSettings";
    statusBarItem.color = new vscode.ThemeColor("statusBarItem.warningForeground");
    statusBarItem.show();
    return;
  }

  if (state.error) {
    statusBarItem.text = `$(warning) Kimi: ${state.error.slice(0, 40)}`;
    statusBarItem.tooltip = `Error: ${state.error}\nClick to retry`;
    statusBarItem.command = "kimiQuota.refresh";
    statusBarItem.color = new vscode.ThemeColor("statusBarItem.errorForeground");
    statusBarItem.show();
    return;
  }

  // Weekly pace
  let weeklyText = "…";
  let paceIcon = "$(graph)";
  let weeklyLine = "Weekly quota: loading…";

  if (state.weeklyUsedPct !== null && state.weeklyResetHours !== null) {
    const usedPct = state.weeklyUsedPct;
    const remainHours = Math.max(0, state.weeklyResetHours);
    const elapsedHours = 168 - remainHours;
    const elapsedPct = Math.round((elapsedHours / 168) * 100);
    const emoji = paceEmoji(usedPct, elapsedPct);

    weeklyText = `${usedPct}%`;
    paceIcon = emoji;
    weeklyLine =
      `Weekly: ${state.weeklyUsed}/${state.weeklyLimit} (${usedPct}%)  ${emoji}\n` +
      `Time elapsed: ${elapsedPct}% of week\n` +
      `Resets in ${fmtHours(remainHours)}`;
  }

  // Rolling window
  let windowLine = "";
  if (state.windowRemaining !== null && state.windowLimit !== null) {
    const winUsedPct = state.windowLimit > 0
      ? Math.round(((state.windowLimit - state.windowRemaining) / state.windowLimit) * 100)
      : 0;
    const winReset = state.windowResetAt
      ? fmtHours((state.windowResetAt - Date.now()) / 3_600_000)
      : "?";
    windowLine =
      `\n\nRate window: ${state.windowUsed}/${state.windowLimit} (${winUsedPct}%)\n` +
      `Resets in ${winReset}`;
  }

  // Session
  const sessionTok = state.sessionInputTokens + state.sessionOutputTokens;
  const sessionDisplayText = sessionTok > 0
    ? `${(sessionTok / 1000).toFixed(1)}k tok`
    : `${state.sessionRequests} req`;

  const sessionLine =
    `\n\nThis session: ${state.sessionRequests} requests\n` +
    `In: ${state.sessionInputTokens} · Out: ${state.sessionOutputTokens} tokens`;

  const parallelLine = state.parallelLimit
    ? `\nParallel limit: ${state.parallelLimit}` : "";

  const updatedLine = state.lastUpdated
    ? `\n\nUpdated ${new Date(state.lastUpdated).toLocaleTimeString()}` : "";

  statusBarItem.text = `${paceIcon} Kimi ${weeklyText} | ${sessionDisplayText}`;
  statusBarItem.tooltip = new vscode.MarkdownString(
    [weeklyLine, windowLine, sessionLine, parallelLine, updatedLine].join("")
  );
  statusBarItem.command = "kimiQuota.openConsole";
  statusBarItem.color = undefined;
  statusBarItem.show();
}

// ── Refresh ───────────────────────────────────────────────────────────────────

async function refresh() {
  const { apiKey } = getConfig();
  if (!apiKey) { updateStatusBar(); return; }
  statusBarItem.text = "$(sync~spin) Kimi…";
  await fetchUsages(apiKey);
  updateStatusBar();
}

function scheduleRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  const { refreshIntervalMinutes } = getConfig();
  refreshTimer = setInterval(refresh, refreshIntervalMinutes * 60 * 1000);
}

// ── Activation ────────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext) {
  state.sessionInputTokens = context.workspaceState.get<number>("kimi.sessionInputTokens", 0);
  state.sessionOutputTokens = context.workspaceState.get<number>("kimi.sessionOutputTokens", 0);
  state.sessionRequests = context.workspaceState.get<number>("kimi.sessionRequests", 0);

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand("kimiQuota.refresh", refresh),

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
        refresh();
      }
    })
  );

  scheduleRefresh();
  refresh();
}

export function deactivate() {
  if (refreshTimer) clearInterval(refreshTimer);
}