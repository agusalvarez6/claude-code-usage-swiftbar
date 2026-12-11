#!/bin/sh
':' //; for n in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node; do [ -x "$n" ] && exec "$n" "$0" "$@"; done; echo "Claude ⚠ (node not found)"; exit 0
/*
 * SwiftBar plugin: Claude Code usage in the menu bar.
 *
 * Lines 1 and 2 form a shell and Node.js polyglot. SwiftBar launches plugins
 * with a minimal GUI PATH. The shell locates Node.js and executes this file.
 * Node.js treats line 2 as a string literal followed by a comment.
 *
 * The plugin reads rolling 5-hour and 7-day plan usage from Anthropic's
 * /api/oauth/usage endpoint. It authenticates with the access token that Claude
 * Code stores in the macOS Keychain. The plugin reads but never refreshes it.
 *
 * A second account that Orca manages (a folder under Orca's claude-profiles/)
 * appears as account B. The title then reads "A 11/60 · B 0/37": each account's
 * 5-hour and 7-day percent. The menu shows one block per account.
 *
 * The crab reflects the highest-usage window. The 5-hour row estimates when the
 * measured pace will reach the limit. SwiftBar sends one notification each time
 * a window crosses 90%.
 *
 * The filename sets SwiftBar's refresh interval to two minutes. After a failed
 * request, the plugin shows the last successful value from a temporary cache.
 * It labels the value as cached once it is older than STALE_AFTER_MS.
 *
 * The plugin uses Node.js built-ins and no background service.
 *
 * SwiftBar reads the following metadata from the raw file for its About entry.
 * The block keeps the tags valid JavaScript.
 *
 * <xbar.title>Claude Code Usage</xbar.title>
 * <xbar.version>v1.0.0</xbar.version>
 * <xbar.author>Agustin Alvarez</xbar.author>
 * <xbar.author.github>agusalvarez6</xbar.author.github>
 * <xbar.desc>Claude Code 5-hour and 7-day usage limits in the menu bar.</xbar.desc>
 * <xbar.image>https://raw.githubusercontent.com/agusalvarez6/claude-code-usage-swiftbar/main/docs/menubar.png</xbar.image>
 * <xbar.dependencies>node</xbar.dependencies>
 * <xbar.abouturl>https://github.com/agusalvarez6/claude-code-usage-swiftbar</xbar.abouturl>
 */

const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const OAUTH_BETA = "oauth-2025-04-20";
const KEYCHAIN_SERVICE = "Claude Code-credentials";
const ORCA_PROFILES = path.join(os.homedir(), "Library", "Application Support", "orca", "claude-profiles");
const CACHE = path.join(os.tmpdir(), "cc-usage-swiftbar.json");
const STALE_AFTER_MS = 10 * 60 * 1000; // flag cached data only once it is this old
const ALERT_AT = 90; // notify once when a window crosses this percent
const FETCH_TIMEOUT_MS = 10 * 1000; // abort the usage call so a hung socket cannot stall the run
const MIN_ELAPSED_MIN = 10; // project a pace only once a window holds this much history

// The Claude Code pixel pet as small embedded PNGs (22x18) so the plugin stays a
// single self-contained file. Three expressions, picked by the worst window.
const PET_CALM =
  "iVBORw0KGgoAAAANSUhEUgAAABYAAAASCAYAAABfJS4tAAAAPUlEQVR42mNggIKb5eH/qYEZ0MGowTgN1laQAGNcBuCSHzUY02BqRRqGBaMG0yysR8sK3AajW0Aun+YGAwA7BjtuIudVLwAAAABJRU5ErkJggg==";
const PET_WORRIED =
  "iVBORw0KGgoAAAANSUhEUgAAABYAAAASCAYAAABfJS4tAAAASElEQVR42mNggIKb5eH/qYEZ0MGowTgN1laQAGNcBuCSHzoG55/4Csa0N5hakQYzGB4kg95gjEikmcGjWZp+BqNbQC6f5gYDACO8P5a6BKXCAAAAAElFTkSuQmCC";
const PET_ALARMED =
  "iVBORw0KGgoAAAANSUhEUgAAABYAAAASCAYAAABfJS4tAAAARUlEQVR42mNggIKnHr7/qYEZ0MGowRgGaytIoGBcBuBSR3+D0TUSMpjkMKbYYGpFGoYFowbTLKxHywrcBqNbQC6f5gYDAKyH/TfWteLeAAAAAElFTkSuQmCC";

function petFor(percent, severity) {
  if (severity === "critical" || severity === "exceeded" || percent >= 90) return PET_ALARMED;
  if (severity === "warning" || percent >= 75) return PET_WORRIED;
  return PET_CALM;
}

// Accounts
// Account A is the default login. Each Orca-managed account adds the next letter,
// oldest folder first. Claude Code names a login's Keychain item after its config
// folder: the default name, a hyphen, and the first 8 hex digits of the SHA-256
// of the folder path.
function emailFrom(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")).oauthAccount.emailAddress || "";
  } catch {
    return "";
  }
}

function listAccounts() {
  const accounts = [{ service: KEYCHAIN_SERVICE, email: emailFrom(path.join(os.homedir(), ".claude.json")) }];
  let homes = [];
  try {
    homes = fs
      .readdirSync(ORCA_PROFILES, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(ORCA_PROFILES, d.name, "home"))
      .filter((home) => fs.existsSync(home))
      .sort((a, b) => fs.statSync(a).birthtimeMs - fs.statSync(b).birthtimeMs);
  } catch {}
  for (const home of homes) {
    const hash = crypto.createHash("sha256").update(home).digest("hex").slice(0, 8);
    accounts.push({ service: `${KEYCHAIN_SERVICE}-${hash}`, email: emailFrom(path.join(home, ".claude.json")) });
  }
  return accounts.map((a, i) => ({ ...a, letter: String.fromCharCode(65 + i) }));
}

// Token
// Read the access token that Claude Code stores in the Keychain. Refreshing would
// rotate the token without persisting the result because each run is a separate
// process. Claude Code owns token renewal. An expired or rejected login carries
// the code "expired".
function expired(message) {
  return Object.assign(new Error(message), { code: "expired" });
}

function readToken(service) {
  return new Promise((resolve, reject) => {
    execFile("security", ["find-generic-password", "-s", service, "-w"], { timeout: 5000 }, (err, out) => {
      if (err) return reject(new Error("Not logged in to Claude Code"));
      try {
        const parsed = JSON.parse(out.trim());
        const creds = parsed.claudeAiOauth || parsed;
        if (!creds.accessToken) return reject(new Error("Not logged in to Claude Code"));
        if (creds.expiresAt && creds.expiresAt <= Date.now()) {
          return reject(expired("Token expired. Open Claude Code"));
        }
        resolve(creds.accessToken);
      } catch {
        reject(new Error("Couldn't read the Keychain credentials"));
      }
    });
  });
}

async function fetchUsage(service) {
  const token = await readToken(service);
  const res = await fetch(USAGE_URL, {
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": OAUTH_BETA },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 401) throw expired("Token rejected. Open Claude Code");
  if (!res.ok) throw new Error("Usage request failed with HTTP " + res.status);
  return res.json();
}

// Normalize
// Read each window from the `limits` array or its legacy top-level object.
function windowFrom(raw, kind, fallbackKey) {
  const limit = Array.isArray(raw.limits) ? raw.limits.find((x) => x.kind === kind) : null;
  if (limit) return { percent: Math.round(limit.percent ?? 0), resetsAt: limit.resets_at || null, severity: limit.severity || "normal" };
  const fallback = raw[fallbackKey];
  if (fallback) return { percent: Math.round(fallback.utilization ?? 0), resetsAt: fallback.resets_at || null, severity: "normal" };
  return { percent: 0, resetsAt: null, severity: "normal" };
}

// Convert extra usage credits to dollars. The legacy response enables extra usage
// when it reports a nonzero amount.
function spendFrom(raw) {
  const eu = raw.extra_usage;
  if (eu) return { dollars: (typeof eu.used_credits === "number" ? eu.used_credits : 0) / 100, enabled: !!eu.is_enabled };
  const minor = raw.spend && raw.spend.used && typeof raw.spend.used.amount_minor === "number" ? raw.spend.used.amount_minor : 0;
  return { dollars: minor / 100, enabled: minor > 0 };
}

// A cached window whose reset time has passed holds no usage.
function rollOver(win) {
  if (!win || !win.resetsAt || new Date(win.resetsAt).getTime() > Date.now()) return win;
  return { percent: 0, resetsAt: null, severity: "normal" };
}

// Presentation
// Usage-level color as basic ANSI SGR codes (31 red, 33 yellow, 32 green).
// SwiftBar maps them to dynamic system colors. Basic ANSI has no orange, so the
// scale uses three levels.
function ansiFor(win) {
  const p = win.percent;
  if (win.severity === "critical" || win.severity === "exceeded" || p >= 90) return 31; // red
  if (win.severity === "warning" || p >= 50) return 33; // yellow
  return 32; // green
}

// Text progress bar, for example "███████░░░░".
function bar(pct, width = 11) {
  const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function fmtDur(hours) {
  const mins = Math.max(1, Math.round(hours * 60));
  const h = Math.floor(mins / 60), m = mins % 60;
  return h > 0 ? `${h}h${m > 0 ? m + "m" : ""}` : `${m}m`;
}

// Estimate when the measured average pace will reach 100%. Suppress the estimate
// until enough history exists to limit distortion from short bursts. The same
// guard covers clock skew and windows longer than expected.
function timeToCap(win, windowMinutes) {
  if (!win.resetsAt || win.percent <= 0 || win.percent >= 100) return null;
  const timeLeftMin = (new Date(win.resetsAt).getTime() - Date.now()) / 60000;
  if (timeLeftMin <= 0) return null;
  const elapsedMin = windowMinutes - timeLeftMin;
  if (elapsedMin < MIN_ELAPSED_MIN) return null;
  const minsToCap = (elapsedMin * (100 - win.percent)) / win.percent;
  const resetsFirst = minsToCap >= timeLeftMin;
  return {
    text: `At this pace, limit in ${fmtDur(minsToCap / 60)}${resetsFirst ? " (resets first)" : ""}`,
    icon: resetsFirst ? "checkmark.circle" : "flame",
  };
}

// Compact two-unit countdown, such as "5d20h", "3h21m", or "21m".
function timeLeft(iso) {
  if (!iso) return "?";
  const diff = new Date(iso).getTime() - Date.now();
  if (diff <= 0) return "now";
  const m = Math.floor(diff / 60000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${m % 60}m`;
  return `${m}m`;
}

// Color one segment and let the rest inherit the menu's default text color.
// ANSI white is static and appears grey through the translucent menu.
const ESC = String.fromCharCode(27);
function tint(code, text) {
  return `${ESC}[${code}m${text}${ESC}[0m`;
}

// Emit one SwiftBar line: "text" or "text | key=value ...".
function print(text, params) {
  if (!params) return console.log(text);
  console.log(`${text} | ` + Object.entries(params).map(([k, v]) => `${k}=${v}`).join(" "));
}

// All dropdown lines share one font size so the text reads as one block.
const SIZE = 13;

// Render a window with the menu's dynamic text color. The refresh action keeps
// the row enabled. A window without a reset time appears as "Idle."
function row(label, icon, win) {
  const reset = win.resetsAt ? `Resets in ${timeLeft(win.resetsAt)}` : "Idle";
  const text = `${label.padEnd(8)}${bar(win.percent)}  ${String(win.percent).padStart(3)}%   ${reset}`;
  print(text, { refresh: "true", sfimage: icon, font: "Menlo", size: SIZE });
}

// The pet for the worst of several windows: the highest percent and the most
// severe server-reported severity.
function petForWindows(wins) {
  const rank = (s) => (s === "exceeded" ? 4 : s === "critical" ? 3 : s === "warning" ? 2 : 1);
  const worstPercent = Math.max(...wins.map((w) => w.percent));
  const worstSeverity = wins.reduce((s, w) => (rank(w.severity) > rank(s) ? w.severity : s), "normal");
  return petFor(worstPercent, worstSeverity);
}

function clock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function render(data, stale) {
  const { five, seven, spend, fetchedAt } = data;
  const pet = petForWindows([five, seven]);

  print(`5h ${tint(ansiFor(five), `${five.percent}%`)} · 7d ${tint(ansiFor(seven), `${seven.percent}%`)}`, { image: pet, ansi: "true", size: SIZE });
  print("---");

  const when = fetchedAt ? new Date(fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  print(`Claude Code${when ? `  ·  updated ${when}` : ""}`, { image: pet, refresh: "true", size: SIZE });
  print("---");

  row("5 Hours", "clock", five);
  const cap = timeToCap(five, 5 * 60); // the 5-hour window is 300 minutes
  if (cap) print(cap.text, { refresh: "true", sfimage: cap.icon, size: SIZE });
  row("7 Days", "calendar", seven);

  if (spend && spend.enabled && spend.dollars > 0) {
    print("---");
    print(`Extra usage   $${spend.dollars.toFixed(2)}`, { refresh: "true", sfimage: "creditcard", size: SIZE });
  }

  print("---");
  if (stale) print("Showing cached data after a failed request", { refresh: "true", sfimage: "exclamationmark.triangle", size: SIZE });
  print("Refresh", { refresh: "true", sfimage: "arrow.clockwise", size: SIZE });
}

// Two or more accounts: the title reads "A 11/60 · B 0/37", each account's 5-hour
// and 7-day percent, and the menu holds one block per account. An account with
// no data shows a red warning sign in the title and its error in its block.
function renderAccounts(results) {
  const wins = results.flatMap((r) => (r.data ? [r.data.five, r.data.seven] : []));
  const pet = wins.length ? petForWindows(wins) : PET_ALARMED;
  const pct = (win) => tint(ansiFor(win), String(win.percent));
  const title = results
    .map((r) => `${r.acct.letter} ${r.data ? `${pct(r.data.five)}/${pct(r.data.seven)}` : tint(31, "⚠")}`)
    .join(" · ");
  print(title, { image: pet, ansi: "true", size: SIZE });
  print("---");

  const fetched = Math.max(0, ...results.filter((r) => r.data && !r.error).map((r) => r.data.fetchedAt));
  print(`Claude Code${fetched ? `  ·  updated ${clock(fetched)}` : ""}`, { image: pet, refresh: "true", size: SIZE });

  for (const r of results) {
    const { acct, data, error } = r;
    print("---");
    // Letter colors follow the statusline: magenta for A, blue for the others.
    const letter = tint(acct.letter === "A" ? 35 : 34, acct.letter);
    print(`${letter}  ${acct.email || `Account ${acct.letter}`}`, { ansi: "true", refresh: "true", sfimage: "person.crop.circle", size: SIZE });

    if (!data) {
      print(tint(31, `Error: ${error.message}`), { ansi: "true", refresh: "true", sfimage: "exclamationmark.triangle", size: SIZE });
      continue;
    }
    row("5 Hours", "clock", data.five);
    const cap = timeToCap(data.five, 5 * 60);
    if (cap) print(cap.text, { refresh: "true", sfimage: cap.icon, size: SIZE });
    row("7 Days", "calendar", data.seven);
    if (data.spend && data.spend.enabled && data.spend.dollars > 0) {
      print(`Extra usage   $${data.spend.dollars.toFixed(2)}`, { refresh: "true", sfimage: "creditcard", size: SIZE });
    }

    const when = data.fetchedAt ? clock(data.fetchedAt) : "an earlier run";
    if (error && error.code === "expired") {
      print(`Login expired. Numbers from ${when}.`, { refresh: "true", sfimage: "exclamationmark.triangle", size: SIZE });
      print(`Start a Claude session on ${acct.letter} to update them.`, { refresh: "true", size: SIZE });
    } else if (error && (!data.fetchedAt || Date.now() - data.fetchedAt > STALE_AFTER_MS)) {
      print(`Numbers from ${when}. The last request failed.`, { refresh: "true", sfimage: "exclamationmark.triangle", size: SIZE });
    }
  }

  print("---");
  print("Refresh", { refresh: "true", sfimage: "arrow.clockwise", size: SIZE });
}

function renderError(msg) {
  print(tint(31, "⚠"), { image: PET_ALARMED, ansi: "true", size: SIZE });
  print("---");
  print(tint(31, `Error: ${msg}`), { ansi: "true", sfimage: "exclamationmark.triangle", size: SIZE });
  print("Check Claude Code and your network, then refresh.", { refresh: "true", size: SIZE });
  print("---");
  print("Refresh", { refresh: "true", sfimage: "arrow.clockwise", size: SIZE });
}

// Notify once when a window crosses ALERT_AT. A reset below the threshold arms
// the next notification. SwiftBar requires macOS notification permission.
function notify(title, body) {
  const name = path.basename(__filename);
  const url = `swiftbar://notify?plugin=${encodeURIComponent(name)}&title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
  execFile("open", [url], () => {});
}
function crossed(prev, cur) {
  return typeof prev === "number" && prev < ALERT_AT && cur >= ALERT_AT;
}

// The cache maps each account's Keychain item to its last successful result.
// A cache from the single-account version holds one result, which belongs to A.
// Entries missing either window are dropped.
function readCache() {
  let entries = {};
  try {
    const cache = JSON.parse(fs.readFileSync(CACHE, "utf8"));
    entries = cache.accounts || { [KEYCHAIN_SERVICE]: cache };
  } catch {}
  return Object.fromEntries(Object.entries(entries).filter(([, e]) => e && e.five && e.seven));
}

// Fetch one account. On failure, return its cached result with expired windows
// rolled over, or no data when nothing is cached.
async function load(acct, before, multi) {
  try {
    const raw = await fetchUsage(acct.service);
    const five = windowFrom(raw, "session", "five_hour");
    const seven = windowFrom(raw, "weekly_all", "seven_day");
    const data = { five, seven, spend: spendFrom(raw), fetchedAt: Date.now() };

    const tag = multi ? `${acct.letter} · ` : "";
    if (before && crossed(rollOver(before.five).percent, five.percent)) notify(`${tag}5-hour limit almost reached`, `Usage is ${five.percent}%. Resets in ${timeLeft(five.resetsAt)}.`);
    if (before && crossed(rollOver(before.seven).percent, seven.percent)) notify(`${tag}Weekly limit almost reached`, `Usage is ${seven.percent}% of your 7-day limit.`);

    return { acct, data, error: null };
  } catch (error) {
    if (before) return { acct, data: { ...before, five: rollOver(before.five), seven: rollOver(before.seven) }, error };
    return { acct, data: null, error };
  }
}

async function main() {
  const accounts = listAccounts();
  const prior = readCache();
  const multi = accounts.length > 1;
  const results = await Promise.all(accounts.map((acct) => load(acct, prior[acct.service], multi)));

  // Keep each account's newest successful result. A failed account keeps its old entry.
  const next = {};
  for (const r of results) {
    const keep = r.error ? prior[r.acct.service] : r.data;
    if (keep) next[r.acct.service] = keep;
  }
  // Write a temporary file and rename it, so an overlapping run never reads half a cache.
  try {
    fs.writeFileSync(CACHE + ".tmp", JSON.stringify({ accounts: next }));
    fs.renameSync(CACHE + ".tmp", CACHE);
  } catch {}

  if (multi) return renderAccounts(results);
  const [only] = results;
  if (!only.error) return render(only.data, false);
  if (only.data) return render(only.data, !only.data.fetchedAt || Date.now() - only.data.fetchedAt > STALE_AFTER_MS);
  renderError(only.error.message);
}

main();
