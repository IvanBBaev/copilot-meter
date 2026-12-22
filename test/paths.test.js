'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const paths = require('../paths');

const WIN_HOME = 'C:\\Users\\me';
const WIN_APPDATA = 'C:\\Users\\me\\AppData\\Roaming';

test('Windows: Copilot directory and store', () => {
  assert.equal(paths.copilotDir({}, WIN_HOME, 'win32'), 'C:\\Users\\me\\.copilot');
  assert.equal(paths.storePath({}, WIN_HOME, 'win32'), 'C:\\Users\\me\\.copilot\\session-store.db');
  assert.equal(paths.copilotDir({ COPILOT_HOME: 'D:\\tools\\copilot\\' }, WIN_HOME, 'win32'), 'D:\\tools\\copilot\\');
  assert.equal(paths.storePath({ COPILOT_HOME: 'D:/tools/copilot' }, WIN_HOME, 'win32'), 'D:\\tools\\copilot\\session-store.db');
  assert.equal(paths.copilotDir({ COPILOT_HOME: '~\\cop' }, WIN_HOME, 'win32'), 'C:\\Users\\me\\cop');
  assert.equal(paths.copilotDir({ COPILOT_HOME: 'relative\\dir' }, WIN_HOME, 'win32'), 'C:\\Users\\me\\.copilot', 'a relative value is ignored');
});

test('Windows: VS Code user directory', () => {
  assert.equal(paths.vscodeUserDir('Code', 'win32', { APPDATA: WIN_APPDATA }, WIN_HOME), 'C:\\Users\\me\\AppData\\Roaming\\Code\\User');
  assert.equal(paths.vscodeUserDir('Code - Insiders', 'win32', { APPDATA: WIN_APPDATA }, WIN_HOME), 'C:\\Users\\me\\AppData\\Roaming\\Code - Insiders\\User');
  assert.equal(paths.vscodeUserDir('Code', 'win32', {}, WIN_HOME), 'C:\\Users\\me\\AppData\\Roaming\\Code\\User', 'without %APPDATA%');
  assert.equal(paths.vscodeUserDir('Code', 'win32', { VSCODE_PORTABLE: 'E:\\VSCode\\data' }, WIN_HOME), 'E:\\VSCode\\data\\user-data\\User');
});

test('macOS: VS Code user directory and Copilot directory', () => {
  assert.equal(paths.vscodeUserDir('Code', 'darwin', {}, '/Users/me'), '/Users/me/Library/Application Support/Code/User');
  assert.equal(paths.vscodeUserDir('VSCodium', 'darwin', { XDG_CONFIG_HOME: '/x' }, '/Users/me'), '/Users/me/Library/Application Support/VSCodium/User');
  assert.equal(paths.storePath({}, '/Users/me', 'darwin'), '/Users/me/.copilot/session-store.db');
  assert.equal(paths.storePath({ COPILOT_HOME: '/opt/cop' }, '/Users/me', 'darwin'), '/opt/cop/session-store.db');
});

test('Linux: XDG_CONFIG_HOME or ~/.config', () => {
  assert.equal(paths.vscodeUserDir('Code', 'linux', {}, '/home/me'), '/home/me/.config/Code/User');
  assert.equal(paths.vscodeUserDir('Code', 'linux', { XDG_CONFIG_HOME: '/data/cfg' }, '/home/me'), '/data/cfg/Code/User');
  assert.equal(paths.vscodeUserDir('Code', 'linux', { XDG_CONFIG_HOME: 'cfg' }, '/home/me'), '/home/me/.config/Code/User', 'relative XDG_CONFIG_HOME is invalid');
  assert.equal(paths.storePath({ COPILOT_HOME: '~/c' }, '/home/me', 'linux'), '/home/me/c/session-store.db');
  assert.equal(paths.copilotDir({}, '/home/me', 'linux'), '/home/me/.copilot');
});

test('EXT-9: the running product\'s user directory from globalStorageUri', () => {
  assert.equal(
    paths.userDirFromGlobalStorage('C:\\Users\\me\\AppData\\Roaming\\Code - Insiders\\User\\globalStorage\\ivanbbaev.copilot-meter', 'win32'),
    'C:\\Users\\me\\AppData\\Roaming\\Code - Insiders\\User');
  assert.equal(
    paths.userDirFromGlobalStorage('/home/me/.config/VSCodium/User/globalStorage/ivanbbaev.copilot-meter', 'linux'),
    '/home/me/.config/VSCodium/User');
  assert.equal(
    paths.userDirFromGlobalStorage('/tmp/custom-data/User/globalStorage/ivanbbaev.copilot-meter/', 'linux'),
    '/tmp/custom-data/User', '--user-data-dir, trailing separator');
  assert.equal(
    paths.userDirFromGlobalStorage('/Users/me/Library/Application Support/Cursor/User/profiles/-5a1b2c/globalStorage/ivanbbaev.copilot-meter', 'darwin'),
    '/Users/me/Library/Application Support/Cursor/User', 'a non-default profile');
});

test('dbPath setting: "~", absolute paths and the default', () => {
  assert.equal(paths.resolveDbPath('', {}, '/Users/me', 'darwin'), '/Users/me/.copilot/session-store.db');
  assert.equal(paths.resolveDbPath(undefined, { COPILOT_HOME: '/c' }, '/Users/me', 'darwin'), '/c/session-store.db');
  assert.equal(paths.resolveDbPath('~/x/s.db', {}, '/Users/me', 'darwin'), '/Users/me/x/s.db');
  assert.equal(paths.resolveDbPath('relative.db', {}, '/Users/me', 'darwin'), '/Users/me/.copilot/session-store.db');
  assert.equal(paths.resolveDbPath('/a/../b/s.db', {}, '/Users/me', 'linux'), '/b/s.db');
  assert.equal(paths.resolveDbPath('~\\data\\s.db', {}, WIN_HOME, 'win32'), 'C:\\Users\\me\\data\\s.db');
  assert.equal(paths.resolveDbPath('D:/data/s.db', {}, WIN_HOME, 'win32'), 'D:\\data\\s.db');
  assert.equal(paths.resolveDbPath('data\\s.db', {}, WIN_HOME, 'win32'), 'C:\\Users\\me\\.copilot\\session-store.db');
  assert.equal(paths.expandHome('~foo', '/Users/me', 'darwin'), '~foo', 'only "~" and "~/" expand');
});

test('workspace URIs to local paths', () => {
  assert.equal(paths.uriToPath('file:///c%3A/src/my%20app', 'win32'), 'c:\\src\\my app');
  assert.equal(paths.uriToPath('file:///C:/Users/me/repo', 'win32'), 'C:\\Users\\me\\repo');
  assert.equal(paths.uriToPath('file://server/share/repo', 'win32'), '\\\\server\\share\\repo');
  assert.equal(paths.uriToPath('file:///home/me/my%20app', 'linux'), '/home/me/my app');
  assert.equal(paths.uriToPath('file:///Users/me/caf%C3%A9', 'darwin'), '/Users/me/café');
  assert.equal(paths.uriToPath('vscode-remote://ssh-remote%2Bhost/home/me', 'linux'), 'vscode-remote://ssh-remote+host/home/me');
  assert.equal(paths.uriToPath('file:///bad%E0%A4%A', 'linux'), 'file:///bad%E0%A4%A');
  assert.equal(paths.uriToPath(undefined), '');
  assert.equal(paths.uriToPath(42), '');
});

test('WIN-9: samePath ignores case, slashes and a trailing separator on Windows only', () => {
  assert.equal(paths.samePath('c:\\Users\\me\\.copilot', 'C:/Users/Me/.copilot/', 'win32'), true);
  assert.equal(paths.samePath('C:\\Users\\Иван', 'C:\\users\\иван', 'win32'), true);
  assert.equal(paths.samePath('C:\\Users\\me', 'D:\\Users\\me', 'win32'), false);
  assert.equal(paths.samePath('/home/me/x/..', '/home/me/', 'linux'), true);
  assert.equal(paths.samePath('/home/me', '/home/Me', 'linux'), false);
});

test('WIN-8: paths inside a WSL distribution', () => {
  for (const p of ['\\\\wsl$\\Ubuntu\\home\\me\\.copilot', '\\\\WSL.localhost\\Ubuntu\\home', '//wsl.localhost/Ubuntu/home', '\\\\?\\UNC\\wsl.localhost\\Ubuntu', '\\\\wsl$']) {
    assert.equal(paths.isWslPath(p), true, p);
  }
  for (const p of ['C:\\wsl$\\x', '\\\\server\\wsl$\\x', '\\\\wslserver\\x', '/home/me', '']) assert.equal(paths.isWslPath(p), false, p);
});
