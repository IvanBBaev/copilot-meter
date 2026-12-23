'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// The hook relies on BSD date and the system SQLite CLI on macOS.
const options = { skip: process.platform !== 'darwin' };

/**
 * @param {import('node:test').TestContext} t
 * @param {number} nanoCredits
 * @param {string} monthly
 * @param {string} workdays
 * @param {string} [prefix]
 */
function fixture(t, nanoCredits, monthly, workdays, prefix = 'copilot-meter-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hook = path.join(dir, 'token-alert.sh');
  fs.copyFileSync(path.join(__dirname, '../hook/token-alert.sh'), hook);
  execFileSync('sqlite3', [path.join(dir, 'session-store.db'), `
    CREATE TABLE assistant_usage_events(id, session_id, created_at, total_nano_aiu, reasoning_effort);
    INSERT INTO assistant_usage_events VALUES (1, 'sample', strftime('%Y-%m-%dT%H:%M:%SZ','now'), ${nanoCredits}, 'low');
  `]);
  const env = {
    TZ: process.env.TZ, PATH: '/usr/bin:/bin', HOME: dir, COPILOT_HOME: dir, TOKEN_ALERT_POPUPS: '0',
    TOKEN_ALERT_MONTHLY_BUDGET: monthly, TOKEN_ALERT_WORKDAYS: workdays,
  };
  return {
    /** @param {string} scope */
    checkStop(scope, resume = false, allSessions = false, sessionId = 'sample') {
      const local = sessionId ? 'Continue this session' : 'Continue this call';
      const answer = allSessions ? 'Continue all sessions' : resume ? local : 'Stop';
      fs.writeFileSync(path.join(dir, 'osascript'), `#!/bin/sh\necho "${answer}"\n`, { mode: 0o755 });
      return execFileSync('bash', [hook, 'preToolUse'], {
        env: {
          ...env, PATH: dir + ':' + env.PATH, TOKEN_ALERT_HARD_STOP: '1', TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS: '1',
          [`TOKEN_ALERT_HARD_STOP_${scope}`]: '1',
        },
        input: JSON.stringify({ sessionId }), encoding: 'utf8',
      });
    },
    sessionOverride: path.join(dir, 'state', 'allow-sample'),
    /** @param {string} event */
    run: (event, input = '{}') => execFileSync('bash', [hook, event], { env, input, encoding: 'utf8' }),
    dbPath: path.join(dir, 'session-store.db'),
    log: path.join(dir, 'state', 'alerts.log'),
  };
}

test('a late write cannot replace the current session effort in the hook report', options, (t) => {
  const hook = fixture(t, 1000000000, '10', '1');
  execFileSync('sqlite3', [hook.dbPath, `
    INSERT INTO assistant_usage_events VALUES (2, 'sample', '2001-01-01T00:00:00Z', 1000000000, 'max');
  `]);
  assert.match(hook.run('report', JSON.stringify({ sessionId: 'sample' })), /effort low/);
});

for (const scope of ['SESSION', 'DAY', 'MONTH']) {
  test(`${scope} hard stop waits for the full credit`, options, (t) => {
    const below = fixture(t, 999999999, '1', '1');
    assert.equal(below.checkStop(scope), '');
    const exact = fixture(t, 1000000000, '1', '1');
    assert.equal(JSON.parse(exact.checkStop(scope)).permissionDecision, 'deny');
  });
}

test('continuing keeps the fractional spend in the next session limit', options, (t) => {
  const hook = fixture(t, 1000000001, '1', '1');
  assert.equal(hook.checkStop('SESSION', true), '');
  assert.equal(fs.readFileSync(hook.sessionOverride, 'utf8').trim().split('|').at(-1), '2.000000001');
});

test('ending a session named all preserves the monthly continuation', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1');
  fs.writeFileSync(path.join(path.dirname(hook.dbPath), 'config.env'), 'TOKEN_ALERT_SESSION_SUMMARY=0\n');
  assert.equal(hook.checkStop('MONTH', false, true), '');
  hook.run('sessionEnd', JSON.stringify({ sessionId: 'all' }));
  assert.equal(hook.checkStop('MONTH', false, false, 'another'), '');
});

for (const unavailable of ['missing', 'incompatible']) {
  test(`session end expires local decisions when the store is ${unavailable}`, options, (t) => {
    const hook = fixture(t, 1000000000, '10', '1');
    assert.equal(hook.checkStop('SESSION', true), '');
    assert.equal(fs.existsSync(hook.sessionOverride), true);
    const backup = hook.dbPath + '.saved';
    fs.renameSync(hook.dbPath, backup);
    if (unavailable !== 'missing') execFileSync('sqlite3', [hook.dbPath, 'CREATE TABLE unrelated(id);']);
    hook.run('sessionEnd', JSON.stringify({ sessionId: 'sample' }));
    assert.equal(fs.existsSync(hook.sessionOverride), false);
    fs.renameSync(backup, hook.dbPath);
    assert.equal(JSON.parse(hook.checkStop('SESSION')).permissionDecision, 'deny');
  });
}

test('a session named none cannot approve calls with missing or malformed IDs', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1');
  assert.equal(hook.checkStop('DAY', true, false, 'none'), '');
  for (const id of ['', 'bad/id', 'none\n']) {
    assert.equal(JSON.parse(hook.checkStop('DAY', false, false, id)).permissionDecision, 'deny');
  }
});

test('session approvals distinguish IDs that differ only by case', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1');
  assert.equal(hook.checkStop('DAY', true, false, 'Sample'), '');
  assert.equal(hook.checkStop('DAY', false, false, 'Sample'), '');
  assert.equal(JSON.parse(hook.checkStop('DAY')).permissionDecision, 'deny');
});

test('without a session ID a one-call continuation cannot be reused', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1');
  assert.equal(hook.checkStop('DAY', true, false, ''), '');
  assert.equal(JSON.parse(hook.checkStop('DAY', false, false, '')).permissionDecision, 'deny');
});

test('the daily budget can be less than one credit', options, (t) => {
  const hook = fixture(t, 50000000, '1', '20');
  assert.match(hook.run('report'), /Today: +0\.05 credits .*100% of daily budget 0\.05,/);
  hook.run('postToolUse');
  assert.match(fs.readFileSync(hook.log, 'utf8'), /day 100% reached/);
});

test('rounding must not trigger the daily warning early', options, (t) => {
  const hook = fixture(t, 90000000000, '1900', '21');
  hook.run('postToolUse');
  assert.equal(fs.existsSync(hook.log), false);
});

test('one nano-credit below the daily limit does not trigger an alert', options, (t) => {
  const hook = fixture(t, 49999999, '1', '20');
  hook.run('postToolUse');
  assert.equal(fs.existsSync(hook.log), false);
});

test('the first monthly warning starts at exactly half the budget', options, (t) => {
  const below = fixture(t, 499999999, '1', '1');
  below.run('postToolUse');
  assert.equal(fs.existsSync(below.log), false);
  const half = fixture(t, 500000000, '1', '1');
  half.run('postToolUse');
  assert.match(fs.readFileSync(half.log, 'utf8'), /month 50% reached/);
});

test('hook settings retain fractional repeat credits as decimal numbers', () => {
  const { hookConfigText } = require('../settings');
  /** @param {number} usd @param {number} price */
  function repeat(usd, price) {
    const config = hookConfigText({ hardStopRepeatUsd: usd, usdPerCredit: price }, 0);
    return /^TOKEN_ALERT_HARD_STOP_REPEAT_CREDITS=([0-9.]+)$/m.exec(config)?.[1];
  }
  assert.equal(repeat(0.001, 0.01), '0.1');
  assert.equal(repeat(1.07, 0.01), '107');
  assert.equal(repeat(1.0700000000000003, 0.01), '107.000000001');
  assert.equal(repeat(1e-12, 1), '0.000000001');
  assert.equal(repeat(1, 0.03), '33.333333334');
  assert.equal(repeat(1e-9, 1), '0.000000001');
  assert.equal(repeat(1000, 0.01), '100000');
  assert.equal(repeat(0, 1), '0');
  assert.equal(repeat(1, 0), '0');
});

test('monthly warning state follows the full cycle start date', options, (t) => {
  const hook = fixture(t, 500000000, '1', '1');
  const config = path.join(path.dirname(hook.dbPath), 'config.env');
  // At least two of these cycles always start in the same calendar month.
  for (const day of [2, 3, 4, 4]) {
    fs.writeFileSync(config, `TOKEN_ALERT_CYCLE_START_DAY=${day}\nTOKEN_ALERT_THROTTLE_SEC=0\n`);
    hook.run('postToolUse');
  }
  const alerts = fs.readFileSync(hook.log, 'utf8').match(/month 50% reached/g);
  assert.equal(alerts?.length, 3);
});

test('a continuation for all sessions is scoped to the configured cycle', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1');
  const root = path.dirname(hook.dbPath);
  const config = path.join(root, 'config.env');
  fs.writeFileSync(config, 'TOKEN_ALERT_CYCLE_START_DAY=2\n');
  assert.equal(hook.checkStop('MONTH', false, true), '');
  assert.equal(hook.checkStop('MONTH'), '');
  fs.writeFileSync(config, 'TOKEN_ALERT_CYCLE_START_DAY=3\n');
  assert.equal(JSON.parse(hook.checkStop('MONTH')).permissionDecision, 'deny');
});

test('a future CLI call cannot trigger a premature monthly hard stop', options, (t) => {
  const hook = fixture(t, 500000000, '1', '1');
  execFileSync('sqlite3', [hook.dbPath, `
    INSERT INTO assistant_usage_events VALUES (2, 'other', datetime('now', '+2 days'), 1000000000, 'low');
  `]);
  assert.equal(hook.checkStop('MONTH'), '');
});

test('a future call in the same session cannot trigger its hard stop', options, (t) => {
  const hook = fixture(t, 500000000, '1', '1');
  execFileSync('sqlite3', [hook.dbPath, `
    INSERT INTO assistant_usage_events VALUES (2, 'sample', datetime('now', '+1 day'), 1000000000, 'low');
  `]);
  assert.equal(hook.checkStop('SESSION'), '');
  assert.match(hook.run('report', JSON.stringify({ sessionId: 'sample' })), /Session: .*1 calls,/);
});

test('hard stops read the literal store path when COPILOT_HOME contains URI delimiters', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1', 'copilot #1?%20-');
  assert.equal(JSON.parse(hook.checkStop('MONTH')).permissionDecision, 'deny');
});

test('a limit change invalidates both cached approvals and denials', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1');
  const config = path.join(path.dirname(hook.dbPath), 'config.env');
  fs.writeFileSync(config, 'TOKEN_ALERT_HARD_STOP_SESSION=2\n');
  assert.equal(hook.checkStop('SESSION'), '');
  fs.writeFileSync(config, 'TOKEN_ALERT_HARD_STOP_SESSION=1\n');
  assert.equal(JSON.parse(hook.checkStop('SESSION')).permissionDecision, 'deny');
  fs.writeFileSync(config, 'TOKEN_ALERT_HARD_STOP_SESSION=2\n');
  assert.equal(hook.checkStop('SESSION'), '');
});

test('hard stops read CRLF settings and an unterminated final line', options, (t) => {
  for (const ending of ['\r\n', '']) {
    const hook = fixture(t, 1000000000, '1', '1');
    const config = path.join(path.dirname(hook.dbPath), 'config.env');
    fs.writeFileSync(config, 'TOKEN_ALERT_HARD_STOP_SESSION=2' + ending);
    assert.equal(hook.checkStop('SESSION'), '');
  }
});

test('daily stops include SQLite timestamps at local midnight', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1');
  execFileSync('sqlite3', [hook.dbPath, `
    UPDATE assistant_usage_events SET created_at = datetime('now', 'localtime', 'start of day', 'utc');
  `]);
  assert.equal(JSON.parse(hook.checkStop('DAY')).permissionDecision, 'deny');
});

test('zero-padded billing days use decimal calendar dates', options, (t) => {
  const hook = fixture(t, 1000000000, '1', '1');
  const root = path.dirname(hook.dbPath);
  fs.writeFileSync(path.join(root, 'config.env'), 'TOKEN_ALERT_CYCLE_START_DAY=010\n');
  hook.run('postToolUse');
  const marker = fs.readdirSync(path.join(root, 'state')).find((file) => file.startsWith('month-'));
  assert.match(marker ?? '', /-10$/);
});

test('a clock rollback invalidates a future cached approval', options, (t) => {
  const hook = fixture(t, 500000000, '1', '1');
  assert.equal(hook.checkStop('SESSION'), '');
  const cache = path.join(path.dirname(hook.log), 'hard-sample');
  const future = Math.floor(Date.now() / 1000) + 3600;
  fs.writeFileSync(cache, fs.readFileSync(cache, 'utf8').replace(/^\d+/, String(future)));
  execFileSync('sqlite3', [hook.dbPath, 'UPDATE assistant_usage_events SET total_nano_aiu = 1000000000']);
  assert.equal(JSON.parse(hook.checkStop('SESSION')).permissionDecision, 'deny');
  // A fresh user denial still holds when another call immediately asks to continue.
  assert.equal(JSON.parse(hook.checkStop('SESSION', true)).permissionDecision, 'deny');
});

test('decimal throttle settings skip recent checks and allow expired checks', options, (t) => {
  const hook = fixture(t, 500000000, '1', '1');
  const root = path.dirname(hook.dbPath);
  const stamp = path.join(root, 'state', 'last-check');
  fs.mkdirSync(path.dirname(stamp));
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(stamp, String(now));
  for (const seconds of ['5.5', '008']) {
    fs.writeFileSync(path.join(root, 'config.env'), 'TOKEN_ALERT_THROTTLE_SEC=' + seconds);
    hook.run('postToolUse');
    assert.equal(fs.existsSync(hook.log), false);
  }
  fs.writeFileSync(stamp, String(now - 60));
  hook.run('postToolUse');
  assert.match(fs.readFileSync(hook.log, 'utf8'), /month 50% reached/);
});

test('a future throttle marker cannot silence new budget warnings', options, (t) => {
  const hook = fixture(t, 500000000, '1', '1');
  const state = path.dirname(hook.log);
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'last-check'), String(Math.floor(Date.now() / 1000) + 3600));
  hook.run('postToolUse');
  assert.match(fs.readFileSync(hook.log, 'utf8'), /month 50% reached/);
});

test('the hook recognizes exact fractional thresholds without rounding up earlier spend', options, (t) => {
  const exact = fixture(t, 1070000000, '1.07', '1').run('report');
  assert.match(exact, /Today: .*100% of daily budget 1\.07,/);
  assert.match(exact, /Month: .*100%/);
  const below = fixture(t, 1069999999, '1.07', '1').run('report');
  assert.match(below, /Today: .*99% of daily budget/);
  assert.match(below, /Month: .*99%/);
  const hook = fixture(t, 535000000, '1.07', '2');
  const half = hook.run('report');
  hook.run('postToolUse');
  assert.match(fs.readFileSync(hook.log, 'utf8'), /month 50% reached/);
  assert.match(half, /Today: .*100% of daily budget/);
  assert.match(half, /Month: .*50%/);
});

test('hook reports keep spend below a nearby limit and show small daily budgets', options, (t) => {
  const below = fixture(t, 4999999999, '5', '1').run('report', JSON.stringify({ sessionId: 'sample' }));
  assert.match(below, /Today: +4\.999999999 credits .*99% of daily budget 5,/);
  assert.match(below, /Month: +4\.999999999 \/ 5 credits/);
  assert.match(below, /Session: +4\.999999999 credits/);
  const tiny = fixture(t, 1, '0.000000021', '21').run('report');
  assert.match(tiny, /100% of daily budget 0\.000000001,/);
});

for (const allSessions of [false, true]) {
  test(`changing the limit invalidates a persistent ${allSessions ? 'global' : 'session'} continuation`, options, (t) => {
    const hook = fixture(t, 1000000000, '10', '1');
    assert.equal(hook.checkStop('DAY', true, allSessions), '');
    const config = path.join(path.dirname(hook.dbPath), 'config.env');
    fs.writeFileSync(config, 'TOKEN_ALERT_HARD_STOP_DAY=0.5\n');
    const result = hook.checkStop('DAY', false, false, allSessions ? 'other' : 'sample');
    assert.equal(JSON.parse(result).permissionDecision, 'deny');
  });

  test(`disabling questions blocks calls despite an earlier ${allSessions ? 'global' : 'session'} continuation`, options, (t) => {
    const hook = fixture(t, 1000000000, '10', '1');
    assert.equal(hook.checkStop('DAY', true, allSessions), '');
    const config = path.join(path.dirname(hook.dbPath), 'config.env');
    fs.writeFileSync(config, 'TOKEN_ALERT_HARD_STOP_ASK=0\n');
    assert.equal(JSON.parse(hook.checkStop('DAY')).permissionDecision, 'deny');
  });
}

test('only a matching continuation survives the temporary decision cache', options, (t) => {
  const hook = fixture(t, 1000000000, '10', '1');
  fs.mkdirSync(path.dirname(hook.log), { recursive: true });
  fs.writeFileSync(hook.sessionOverride, '2.000000000\n');
  assert.equal(JSON.parse(hook.checkStop('DAY')).permissionDecision, 'deny');
  const cache = path.join(path.dirname(hook.log), 'hard-sample');
  fs.unlinkSync(cache);
  assert.equal(hook.checkStop('DAY', true), '');
  fs.unlinkSync(cache);
  assert.equal(hook.checkStop('DAY'), '');
});

test('continuing all sessions supersedes a cached denial in another session', options, (t) => {
  const hook = fixture(t, 1000000000, '10', '1');
  assert.equal(JSON.parse(hook.checkStop('DAY')).permissionDecision, 'deny');
  assert.equal(hook.checkStop('DAY', false, true, 'another'), '');
  assert.equal(hook.checkStop('DAY'), '');
});

test('a new global choice still checks the current repeat threshold', options, (t) => {
  const hook = fixture(t, 1000000000, '10', '1');
  assert.equal(JSON.parse(hook.checkStop('DAY')).permissionDecision, 'deny');
  assert.equal(hook.checkStop('DAY', false, true, 'another'), '');
  execFileSync('sqlite3', [hook.dbPath, 'UPDATE assistant_usage_events SET total_nano_aiu = 2000000000']);
  assert.equal(JSON.parse(hook.checkStop('DAY')).permissionDecision, 'deny');
});

test('a monthly hook warning cannot lower the daily warning already shown', options, (t) => {
  const hook = fixture(t, 20000000000, '100', '10');
  const config = path.join(path.dirname(hook.dbPath), 'config.env');
  hook.run('agentStop');
  assert.match(fs.readFileSync(hook.log, 'utf8'), /day 200% reached/);
  execFileSync('sqlite3', [hook.dbPath, 'UPDATE assistant_usage_events SET total_nano_aiu = 50000000000']);
  fs.writeFileSync(config, 'TOKEN_ALERT_WORKDAYS=2\n');
  hook.run('agentStop');
  const afterMonth = fs.readFileSync(hook.log, 'utf8');
  assert.match(afterMonth, /month 50% reached/);
  fs.writeFileSync(config, 'TOKEN_ALERT_WORKDAYS=4\n');
  hook.run('agentStop');
  assert.equal(fs.readFileSync(hook.log, 'utf8'), afterMonth);
  fs.writeFileSync(config, 'TOKEN_ALERT_WORKDAYS=6\n');
  hook.run('agentStop');
  assert.match(fs.readFileSync(hook.log, 'utf8'), /day 300% reached/);
});

test('the hook report includes the local date of a pause expiry', options, (t) => {
  const hook = fixture(t, 0, '10', '1');
  const until = Math.floor(Date.now() / 1000) + 86400;
  fs.writeFileSync(path.join(path.dirname(hook.dbPath), 'config.env'),
    'TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=' + until);
  const local = execFileSync('/bin/date', ['-r', String(until), '+%Y-%m-%d %H:%M'], { encoding: 'utf8' });
  assert.ok(hook.run('report').includes('Hard stops: paused until ' + local.trim()));
});

test('padded decimal pause times agree in reports and hard-stop decisions', options, (t) => {
  const hook = fixture(t, 1000000000, '10', '1');
  const config = path.join(path.dirname(hook.dbPath), 'config.env');
  const until = Math.floor(Date.now() / 60000) * 60 + 86400;
  const local = execFileSync('/bin/date', ['-r', String(until), '+%Y-%m-%d %H:%M'], { encoding: 'utf8' });
  for (const value of ['0' + until, until + '.0', '00' + until + '.00', (until - 1) + '.5']) {
    fs.writeFileSync(config, 'TOKEN_ALERT_HARD_STOP=1\nTOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=' + value);
    assert.equal(hook.checkStop('SESSION'), '');
    assert.ok(hook.run('report').includes('Hard stops: paused until ' + local.trim()));
  }
  fs.writeFileSync(config, 'TOKEN_ALERT_HARD_STOP_PAUSED_UNTIL=00008.0');
  assert.equal(JSON.parse(hook.checkStop('SESSION')).permissionDecision, 'deny');
});
