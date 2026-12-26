// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * What the status bar item, its tooltip and the four lamps show, as plain data. extension.js
 * copies these models onto the VS Code items; nothing here requires the `vscode` module.
 */

const { num, int, credits, percent, usd, periodUsd, periodPercent, incompleteMonth, pricingNote, tokens, escapeMd, localTime, untilTime } = require('./format');
const { FOREVER_CREDITS, noOverrides } = require('./hook-state');
const { LIVE_WINDOW_MS } = require('./usage');

/** @typedef {import('./usage').Summary} Summary */
/** @typedef {import('./usage').Status} Status */
/** @typedef {import('./hook-lifecycle').HookStatus} HookStatus */
/** @typedef {import('./hook-state').HookOverrides} HookOverrides */
/** @typedef {'ok' | 'warning' | 'error' | 'live' | 'off' | ''} LampColor '' is the default foreground. */

/**
 * @typedef {Object} LampModel
 * @property {string} icon Codicon or contributed icon id, without $( ).
 * @property {LampColor} color
 * @property {string} tooltip
 * @property {string} label Screen reader text.
 * @property {string} command
 */

/**
 * @typedef {Object} HookProblem
 * @property {'error' | 'warning'} level
 * @property {string} text
 * @property {'install' | 'update' | ''} fix
 */

/**
 * The hook's state as the details view shows it.
 * @typedef {Object} HookView
 * @property {boolean} installed
 * @property {'install' | 'update' | ''} fix
 * @property {'ok' | 'warning' | 'error'} level
 * @property {string} text
 */

const PERIOD_WORDS = {
  month: 'this month',
  week: 'in the last 7 days',
  day: 'today',
  hour: 'in the last hour',
  session: 'in the live session',
};

/**
 * Whether the latest session is live.
 * @param {Summary} summary
 * @param {number} [now] Epoch milliseconds.
 */
function isLive(summary, now = Date.now()) {
  const last = summary.lastSession;
  if (!last) return false;
  const at = new Date(String(last.lastAt)).getTime();
  // A call dated in the future (a clock that was wrong) is not one that is running.
  return at <= now && now - at < LIVE_WINDOW_MS;
}

/**
 * The live sessions, latest first; empty when `live` is false.
 * @param {Summary} summary
 * @param {boolean} live From isLive.
 * @returns {import('./usage').LastSession[]}
 */
function liveSessions(summary, live) {
  if (!live || !summary.lastSession) return [];
  const { lastSession } = summary;
  return [lastSession, ...(summary.liveSessions || []).filter((l) => l.id !== lastSession.id)];
}

/** Cost and calls of several sessions together. @param {import('./usage').LastSession[]} list */
const together = (list) => ({ credits: list.some((l) => l.credits != null) ? list.reduce((a, l) => a + num(l.credits), 0) : null, calls: list.reduce((a, l) => a + num(l.calls), 0), pricedCalls: list.reduce((a, l) => a + num(l.pricedCalls ?? l.calls), 0) });

/**
 * What makes the live sessions expensive, in words.
 * @param {import('./usage').LastSession[]} list
 * @param {Record<string, any>} cfg
 */
function costlySettings(list, cfg) {
  const limit = num(cfg.warnContextTokens);
  const max = list.filter((l) => l.effort === 'max').length;
  const large = limit > 0 ? list.filter((l) => num(l.contextTokens) >= limit) : [];
  const where = (/** @type {number} */ n) => (list.length > 1 ? ` in ${n} of ${list.length} sessions` : '');
  const out = [];
  if (max) out.push(`reasoning effort is max${where(max)}, the most expensive setting`);
  if (large.length) out.push(`context is ${large.length > 1 ? 'up to ' : ''}${tokens(Math.max(...large.map((l) => num(l.contextTokens))))} tokens per call${where(large.length)}`);
  return out;
}

/**
 * Credits per status-bar period.
 * @param {Summary} summary
 * @param {boolean} live
 * @returns {Record<string, number>}
 */
function periodCredits(summary, live) {
  return {
    month: num(summary.monthCredits),
    week: num(summary.weekCredits),
    day: num(summary.dayCredits),
    hour: num(summary.hourCredits),
    session: live && summary.lastSession ? num(summary.lastSession.credits) : 0,
  };
}

/**
 * The amount of a status-bar period; "(partial)" when some of its calls have no recorded price.
 * @param {Summary} summary
 * @param {Record<string, any>} cfg
 * @param {boolean} live
 * @param {string} period
 * @param {boolean} [compact]
 */
function periodAmount(summary, cfg, live, period, compact = false) {
  if (period !== 'session') return periodUsd(summary, period in PERIOD_WORDS ? period : 'month', cfg, compact);
  const last = live ? summary.lastSession : null;
  return last ? `${usd(last.credits, cfg, compact)}${pricingNote(last) ? ' (partial)' : ''}` : usd(0, cfg, compact);
}

/**
 * @param {Record<string, any>} cfg
 * @returns {string} The second period, or '' when none is shown.
 */
function secondPeriod(cfg) {
  return cfg.statusBarSecondPeriod !== 'none' && cfg.statusBarSecondPeriod !== cfg.statusBarPeriod ? String(cfg.statusBarSecondPeriod) : '';
}

/**
 * Text of the main status bar item.
 * @param {Summary} summary
 * @param {Record<string, any>} cfg
 * @param {boolean} live
 */
function statusText(summary, cfg, live) {
  const second = secondPeriod(cfg);
  const pulse = live && !cfg.statusBarLamps ? '$(pulse) ' : '';
  return `${pulse}${second ? `${periodAmount(summary, cfg, live, second, true)} · ` : ''}${periodAmount(summary, cfg, live, cfg.statusBarPeriod, true)}`;
}

/**
 * Theme colour id of the item's background for a budget level.
 * @param {Status} status
 * @returns {string | undefined}
 */
function statusBackground(status) {
  if (status.level === 'error') return 'statusBarItem.errorBackground';
  if (status.level === 'warning') return 'statusBarItem.warningBackground';
  return undefined;
}

/**
 * Screen reader text of the main item.
 * @param {Summary} summary
 * @param {Status} status
 * @param {Record<string, any>} cfg
 * @param {boolean} live
 */
function statusLabel(summary, status, cfg, live) {
  const main = String(cfg.statusBarPeriod in PERIOD_WORDS ? cfg.statusBarPeriod : 'month');
  const second = secondPeriod(cfg);
  const amounts = [`${periodAmount(summary, cfg, live, main)} ${PERIOD_WORDS[/** @type {keyof typeof PERIOD_WORDS} */ (main)]}`];
  if (second) amounts.unshift(`${periodAmount(summary, cfg, live, second)} ${PERIOD_WORDS[/** @type {keyof typeof PERIOD_WORDS} */ (second)]}`);
  const level = status.level === 'error' ? ', over the red limit' : status.level === 'warning' ? ', above the yellow limit' : '';
  return `Copilot Meter: ${amounts.join(', ')}. ${summary.pricing?.month === 'unknown' ? 'No prices are recorded for this month' : `${summary.pricing?.month === 'partial' ? 'At least ' : ''}${percent(status.monthPct)} percent of the monthly budget used`}${level}.${live ? ' A Copilot CLI session is running.' : ''}`;
}

/**
 * Markdown of the main item's tooltip (rendered with theme icons, untrusted).
 * @param {Summary} summary
 * @param {Status} status
 * @param {Record<string, any>} cfg
 * @param {boolean} live
 */
function tooltipMarkdown(summary, status, cfg, live) {
  const last = summary.lastSession;
  const budget = num(cfg.monthlyBudget);
  const month = num(summary.monthCredits);
  let md = `**Copilot Meter** · budget ${escapeMd(usd(budget, cfg))}/month (${credits(budget)} credits) · ${escapeMd(usd(1, cfg))}/credit\n\n`;
  md += '| | Cost | Credits | |\n|---|---:|---:|---|\n';
  /** @param {string} label @param {'hour' | 'day' | 'week' | 'month'} period @param {string} note */
  const row = (label, period, note) => {
    const unknown = summary.pricing?.[period] === 'unknown';
    md += `| ${label} | ${periodUsd(summary, period, cfg)} | ${unknown ? '—' : credits(num(summary[`${period}Credits`]))} | ${unknown ? 'no recorded prices' : note} |\n`;
  };
  row('Last hour', 'hour', 'burn rate per hour');
  row('Today', 'day', `${periodPercent(summary, 'day', status.dayPct)} of ${credits(status.dayBudget)}/day`);
  row('Last 7 days', 'week', '');
  row('This month', 'month', `${periodPercent(summary, 'month', status.monthPct)} of ${credits(budget)}`);
  const incomplete = incompleteMonth(summary);
  const chat = num(/** @type {any} */ (summary).chatMonthCredits);
  if (chat > 0) md += `| of it Local chat | ${usd(chat, cfg)} | ${credits(chat)} | where VS Code recorded a cost |\n`;
  if (status.overBudgetCredits > 0) {
    md += `| Over budget | ${usd(status.overBudgetCredits, cfg)} | ${credits(status.overBudgetCredits)} | ${incomplete ? 'or more, ' : ''}above your monthly budget |\n`;
  } else if (incomplete) {
    md += '| Remaining | — | — | some calls have no recorded price |\n';
  } else {
    md += `| Remaining | ${usd(budget - month, cfg)} | ${credits(budget - month)} | this month |\n`;
  }
  if (incomplete) md += '| Forecast | — | — | some calls have no recorded price |\n';
  else md += status.forecastInsufficientData
    ? '| Forecast | — | — | not enough data yet |\n'
    : `| Forecast | ${usd(status.forecastCredits, cfg)} | ${int(status.forecastCredits)} | at month end, range ${usd(status.forecastLowCredits, cfg)} to ${usd(status.forecastHighCredits, cfg)} |\n`;
  const running = liveSessions(summary, live);
  if (last) {
    if (running.length > 1) {
      const all = together(running);
      md += `| $(pulse) ${running.length} live sessions | ${usd(all.credits, cfg)} | ${credits(all.credits)} | ${int(all.calls)} calls${pricingNote(all)} |\n`;
    }
    md += `| ${running.length > 1 ? 'of it the latest' : live ? '$(pulse) Live session' : 'Last session'} | ${usd(last.credits, cfg)} | ${credits(last.credits)} | ${int(last.calls)} calls${pricingNote(last)} |\n`;
    md += `\n${escapeMd(last.model || '?')} · effort **${escapeMd(last.effort || '—')}** · context ${tokens(last.contextTokens)} · ${escapeMd(localTime(last.lastAt))}`;
    if (running.length > 1) md += costlySettings(running, cfg).map((s) => `\n\n$(warning) Live sessions: ${s}.`).join('');
    else if (last.effort === 'max') md += '\n\n$(warning) Max reasoning effort is the most expensive setting.';
    const limit = num(cfg.warnContextTokens);
    if (running.length < 2 && limit > 0 && num(last.contextTokens) >= limit) {
      md += `\n\n$(warning) Context of ${tokens(last.contextTokens)} tokens is above your ${tokens(limit)} warning: every call in this session is expensive.`;
    }
  }
  md += '\n\n_Click for actions and all metrics_';
  return md;
}

/**
 * What stands between the hard-stop settings and a hook that enforces them, or null when nothing.
 * @param {HookStatus | null} hook
 * @param {string[]} otherHomes Other Copilot CLI homes with the hook installed.
 * @param {string} copilotHome The home config.env is written to.
 * @returns {HookProblem | null}
 */
function hookProblem(hook, otherHomes, copilotHome) {
  if (!hook) return { level: 'error', text: 'The Copilot CLI hook could not be checked.', fix: '' };
  if (hook.state === 'missing') {
    const elsewhere = otherHomes.length
      ? ` It is installed in ${otherHomes.join(', ')}, but settings are written to ${copilotHome} (copilotMeter.dbPath or COPILOT_HOME), so that copy runs on its defaults.`
      : '';
    return { level: 'error', text: `${hook.reason}${elsewhere}`, fix: 'install' };
  }
  if (hook.state === 'outdated') return { level: 'warning', text: hook.reason, fix: 'update' };
  // A registration that cannot start makes Copilot CLI deny every tool call: installing again fixes it.
  if (hook.state === 'failing') return { level: 'error', text: hook.reason, fix: hook.blocking ? 'install' : '' };
  if (otherHomes.length) {
    return { level: 'warning', text: `The hook is also installed in ${otherHomes.join(', ')}, which gets no settings from VS Code (they are written to ${copilotHome}). Copilot CLI sessions that use that folder run on the hook's defaults.`, fix: '' };
  }
  return null;
}

/**
 * @param {HookStatus | null} hook
 * @param {HookProblem | null} problem
 * @returns {HookView}
 */
function hookView(hook, problem) {
  return {
    installed: !!hook && hook.state !== 'missing',
    fix: problem ? problem.fix : '',
    level: problem ? problem.level : 'ok',
    text: problem ? problem.text : hook ? hook.reason : '',
  };
}

/**
 * @typedef {Object} HardStopState
 * @property {'off' | 'paused' | 'stopped' | 'reached' | 'allowed' | 'unset' | 'armed'} state unset: on, but without any limit.
 * @property {string[]} blocking Limits reached and not lifted: the hook blocks or asks.
 * @property {string[]} allowed Limits reached but lifted by "Allow", with how far.
 * @property {string} text
 */

/**
 * The hard-stop state as the hook would decide it for the live sessions: every limit on its own,
 * each lifted only by its own override, a Stop held only while a limit still blocks.
 * @param {{ cfg: Record<string, any>, summary: Summary, live: boolean, now?: number, pausedUntil?: number,
 *   overrides?: HookOverrides, overridesFor?: (id: string) => HookOverrides, hookVersion?: number | string }} o now in epoch ms,
 *   pausedUntil in epoch seconds. overrides are those of the latest session; overridesFor reads another live session's,
 *   and without it only the latest session is checked.
 * @returns {HardStopState}
 */
function hardStopState(o) {
  const { cfg, summary } = o;
  const now = o.now ?? Date.now();
  const ov = o.overrides || noOverrides();
  if (!cfg.hardStopEnabled) return { state: 'off', blocking: [], allowed: [], text: 'Hard stops are off' };
  const pausedUntil = num(o.pausedUntil);
  if (pausedUntil * 1000 > now) {
    return { state: 'paused', blocking: [], allowed: [], text: `Hard stops paused until ${untilTime(pausedUntil)}` };
  }
  // A stopped session makes no more model calls, so it soon stops counting as live; it is still blocked.
  const last = summary.lastSession && (o.live || ov.stopped) ? summary.lastSession : null;
  /** @type {string[]} */
  const blocking = [];
  /** @type {string[]} */
  const allowed = [];
  /**
   * @param {string} name
   * @param {boolean} reached
   * @param {boolean} lifted
   * @param {string} how
   */
  const check = (name, reached, lifted, how) => {
    if (!reached) return;
    const [list, text] = lifted ? [allowed, `${name}, allowed ${how}`] : [blocking, name];
    if (!list.includes(text)) list.push(text);
  };
  /** @param {number | null} until @param {string} where @param {string} rest */
  const until = (until, where, rest) => (until !== null && until >= FOREVER_CREDITS ? rest : `until ${usd(until, cfg)} ${where}`);

  // The hook records a prompt over its limit; the store alone does not tell.
  const overPrompt = (/** @type {HookOverrides} */ x) => num(cfg.hardStopPromptCredits) > 0 && x.promptOver !== null;
  const promptLifted = (/** @type {HookOverrides} */ x) => x.prompt !== null && num(x.promptOver) < x.prompt;
  if (last) {
    const credits = num(last.credits);
    const limit = num(cfg.hardStopSessionCredits);
    check('session', limit > 0 && credits >= limit, ov.session !== null && credits < ov.session, ov.sessionAll ? until(ov.session, 'in every session today', 'in every session for the rest of today') : until(ov.session, 'in this session', 'for the rest of the session'));
  }
  const day = num(summary.dayCredits);
  const dayLimit = num(cfg.hardStopDailyCredits);
  check('daily', dayLimit > 0 && day >= dayLimit, ov.day !== null && day < ov.day, until(ov.day, 'today', 'for the rest of today') + (ov.dayOnlyHere ? ', in this session only' : ''));
  const month = num(summary.monthCredits);
  const monthLimit = num(cfg.hardStopMonthlyCredits);
  check('monthly', monthLimit > 0 && month >= monthLimit, ov.month !== null && month < ov.month, until(ov.month, 'this billing month', 'for the rest of this billing month') + (ov.monthOnlyHere ? ', in this session only' : ''));
  if (last) check('prompt', overPrompt(ov), promptLifted(ov), until(ov.prompt, 'for this prompt', 'for the rest of this prompt'));
  if (last) check('max effort', !!cfg.hardStopMaxEffort && last.effort === 'max', ov.effort, 'in this session');
  // The other live sessions have limits and lifts of their own.
  for (const l of o.overridesFor ? liveSessions(summary, o.live).slice(1) : []) {
    const own = /** @type {NonNullable<typeof o.overridesFor>} */ (o.overridesFor)(l.id);
    const credits = num(l.credits);
    const limit = num(cfg.hardStopSessionCredits);
    check('another session', limit > 0 && credits >= limit, own.session !== null && credits < own.session, 'by Continue');
    check('prompt in another session', overPrompt(own), promptLifted(own), 'by Continue');
    check('max effort in another session', !!cfg.hardStopMaxEffort && l.effort === 'max', own.effort, 'by Continue');
  }

  const allowedText = allowed.length ? `Hard stop reached (${allowed.join('; ')})` : '';
  if (blocking.length) {
    // The next prompt starts from zero, so only tool calls are held.
    const promptOnly = blocking.length === 1 && blocking[0] === 'prompt';
    const action = ov.stopped
      ? promptOnly ? 'you chose Stop or did not answer in time, so Copilot CLI blocks tool calls until you send this session a new prompt' : 'you chose Stop or did not answer in time, so Copilot CLI blocks tool calls in this session; send it a new prompt to be asked again'
      : `Copilot CLI ${cfg.hardStopAskToContinue ? 'asks before' : 'blocks'} the next ${promptOnly ? '' : 'prompt or '}tool call`;
    return {
      state: ov.stopped ? 'stopped' : 'reached',
      blocking,
      allowed,
      text: `Hard stop ${ov.stopped ? 'stopped the session' : 'reached'} (${blocking.join(', ')}): ${action}${allowed.length ? `. Lifted: ${allowed.join('; ')}` : ''}`,
    };
  }
  if (allowed.length) return { state: 'allowed', blocking, allowed, text: allowedText };
  if (!cfg.hardStopMaxEffort && ![cfg.hardStopPromptCredits, cfg.hardStopSessionCredits, cfg.hardStopDailyCredits, cfg.hardStopMonthlyCredits].some((v) => num(v) > 0)) {
    return { state: 'unset', blocking, allowed, text: 'Hard stops are on, but no limit is set' };
  }
  return { state: 'armed', blocking, allowed, text: `Hard stops are armed (Copilot CLI hook version ${o.hookVersion ?? '?'})` };
}

/** Several refreshes without a successful read of the chat files. */
const CHAT_STALE_MS = 10 * 60 * 1000;

/**
 * The four lamps left of the amount.
 * @param {{ summary: Summary, status: Status, cfg: Record<string, any>, live: boolean, now?: number, pausedUntil?: number,
 *   hook: HookStatus | null, problem: HookProblem | null, overrides?: HookOverrides, overridesFor?: (id: string) => HookOverrides, chatAt?: number }} o
 *   chatAt: epoch ms of the last read of the VS Code Chat cost, 0 when it is not read.
 * @returns {{ budget: LampModel, effort: LampModel, stop: LampModel, live: LampModel }}
 */
function lampStates(o) {
  const { summary, status, cfg, live, problem } = o;
  const running = liveSessions(summary, live);
  const details = 'copilotMeter.showDetails';

  /** @type {LampColor} */
  const budgetColor = status.level === 'error' ? 'error' : status.level === 'warning' ? 'warning' : 'ok';
  const missing = [summary.pricing?.month, summary.pricing?.day].some((c) => c === 'partial' || c === 'unknown');
  const budgetTip = `Budget: ${periodPercent(summary, 'month', status.monthPct)} of the month used (${periodUsd(summary, 'month', cfg)}), ${periodPercent(summary, 'day', status.dayPct)} of today's share${missing ? '. Some calls have no recorded price; the limits count recorded costs only' : ''}`;
  const budgetWord = budgetColor === 'error' ? 'over the red limit' : budgetColor === 'warning' ? 'above the yellow limit' : 'within budget';

  const costly = costlySettings(running, cfg);
  const effortTip = costly.length ? `${running.length > 1 ? 'Live sessions' : 'Live session'}: ${costly.join('; ')}` : 'No expensive settings in the live session';

  const hs = hardStopState({ cfg, summary, live, now: o.now, pausedUntil: o.pausedUntil, overrides: o.overrides, overridesFor: o.overridesFor, hookVersion: o.hook ? o.hook.installedVersion : '?' });
  // "Armed" only when a current, healthy hook is installed where config.env is written.
  const stopProblem = cfg.hardStopEnabled ? problem : null;
  const fixHint = stopProblem && stopProblem.fix ? ` Click to ${stopProblem.fix} the hook.` : '';
  /** @type {LampColor} */
  let stopColor;
  let stopTip;
  if (hs.state === 'off') {
    stopColor = 'off';
    stopTip = hs.text;
  } else if (stopProblem && stopProblem.level === 'error') {
    stopColor = 'error';
    stopTip = `Hard stops are not enforced: ${stopProblem.text}${fixHint}`;
  } else {
    stopColor = hs.state === 'reached' || hs.state === 'stopped' ? 'error'
      : stopProblem || hs.state === 'paused' || hs.state === 'allowed' ? 'warning' : hs.state === 'unset' ? 'off' : '';
    stopTip = stopProblem ? `${hs.text}. Warning: ${stopProblem.text}${fixHint}` : hs.text;
  }
  // The hook compares chat amounts this extension last read; say how old they are (HS-1).
  if (cfg.hardStopEnabled && num(o.chatAt) > 0) {
    const old = (o.now ?? Date.now()) - num(o.chatAt) > CHAT_STALE_MS;
    if (old && stopColor === '') stopColor = 'warning';
    stopTip += `${/[.!?]$/.test(stopTip) ? '' : '.'} Local chat cost ${old ? 'could not be read since' : 'as of'} ${new Date(num(o.chatAt)).toLocaleTimeString()}; a running chat request counts only once VS Code records its cost`;
  }
  const stopWord = stopProblem && stopProblem.level === 'error' && hs.state !== 'off' ? 'not enforced' : hs.state;

  const all = together(running);
  const liveTip = running.length ? `${running.length > 1 ? `${running.length} live sessions` : 'Live session'}: ${usd(all.credits, cfg)} · ${int(all.calls)} calls${pricingNote(all)}` : 'No Copilot CLI session running';

  return {
    budget: { icon: 'spend-guard-dollar', color: budgetColor, tooltip: budgetTip, label: `Copilot Meter budget lamp, ${budgetWord}. ${budgetTip}`, command: details },
    effort: { icon: 'spend-guard-warning', color: costly.length ? 'warning' : 'off', tooltip: effortTip, label: `Copilot Meter expensive settings lamp, ${costly.length ? 'on' : 'off'}. ${effortTip}`, command: details },
    stop: {
      icon: hs.state === 'paused' ? 'debug-pause' : 'spend-guard-stop',
      color: stopColor,
      tooltip: stopTip,
      label: `Copilot Meter hard stop lamp, ${stopWord}. ${stopTip}`,
      command: stopProblem && stopProblem.fix ? 'copilotMeter.installHook' : details,
    },
    live: { icon: 'spend-guard-clock', color: running.length ? 'live' : 'off', tooltip: liveTip, label: `Copilot Meter live session lamp, ${running.length ? 'on' : 'off'}. ${liveTip}`, command: details },
  };
}

/**
 * @typedef {Object} ItemModel
 * @property {string} text
 * @property {string} tooltip Markdown.
 * @property {string} label Screen reader text.
 * @property {string | undefined} background Theme colour id.
 */

/**
 * The item when the Copilot CLI session store does not exist (yet).
 * @param {string} dbPath
 * @returns {ItemModel}
 */
function noStoreItem(dbPath) {
  const tip = `Copilot Meter has no Copilot CLI data yet. It reads ${dbPath}, which appears after your first Copilot CLI session. If your Copilot CLI home is elsewhere, set copilotMeter.dbPath.`;
  return { text: '$(spend-guard-dollar) Set up', tooltip: escapeMd(tip), label: `Copilot Meter: ${tip}`, background: undefined };
}

/**
 * A short, actionable sentence for a failed read of the usage data.
 * @param {unknown} err
 */
function explainError(err) {
  const raw = String(err instanceof Error ? err.message : err ?? '');
  if (/no such (table|column)/i.test(raw)) return 'The Copilot CLI session store has a layout this version does not know; a Copilot CLI update may have changed it.';
  if (/database is locked|SQLITE_BUSY/i.test(raw)) return 'The Copilot CLI session store is busy; the next refresh tries again.';
  if (/not a database|malformed|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(raw)) return 'The Copilot CLI session store is not a readable SQLite database.';
  // Only the first line: sqlite errors can quote the statement that failed.
  return raw.split('\n')[0].slice(0, 200) || 'Unknown error.';
}

/**
 * The item after a failed refresh: the last good values stay, marked as stale.
 * @param {(ItemModel & { at: number }) | null} lastGood
 * @param {string} message From explainError.
 * @param {number} [now] Epoch ms.
 * @returns {ItemModel}
 */
function failedItem(lastGood, message, now = Date.now()) {
  const when = new Date(now).toLocaleTimeString();
  const head = `$(warning) **Could not read the usage data** at ${escapeMd(when)}: ${escapeMd(message)}`;
  const log = '[Show log](command:copilotMeter.showLog)';
  if (!lastGood) {
    return { text: '$(warning) Copilot Meter', tooltip: `${head}\n\n${log}`, label: `Copilot Meter could not read the usage data: ${message}`, background: undefined };
  }
  const since = new Date(lastGood.at).toLocaleTimeString();
  return {
    text: `${lastGood.text} $(warning)`,
    tooltip: `${head}\n\nShowing the values from ${escapeMd(since)}. ${log}\n\n---\n\n${lastGood.tooltip}`,
    label: `${lastGood.label} These values are from ${since}; the last refresh failed: ${message}`,
    background: lastGood.background,
  };
}

module.exports = {
  LIVE_WINDOW_MS,
  isLive,
  liveSessions,
  periodCredits,
  statusText,
  statusBackground,
  statusLabel,
  tooltipMarkdown,
  hookProblem,
  hookView,
  hardStopState,
  lampStates,
  noStoreItem,
  explainError,
  failedItem,
};
