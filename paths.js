// SPDX-License-Identifier: GPL-3.0-only
// @ts-check
'use strict';

/**
 * Where Copilot CLI and VS Code keep their files on each platform. Every function takes the
 * platform, environment and home directory as arguments, so the Windows and Linux rules can be
 * tested on any machine. Results use the separator of the target platform, not of the host.
 */

const os = require('os');
const path = require('path');
const url = require('url');

/**
 * The path module for a platform.
 * @param {NodeJS.Platform} platform
 */
function pathFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * Expands a leading "~" (followed by / or, on Windows, \) to the home directory.
 * @param {string} p
 * @param {string} [home]
 * @param {NodeJS.Platform} [platform]
 */
function expandHome(p, home = os.homedir(), platform = process.platform) {
  if (p === '~') return home;
  const sep = platform === 'win32' ? /^~[\\/]/ : /^~\//;
  return sep.test(p) ? pathFor(platform).join(home, p.slice(2)) : p;
}

/**
 * Copilot CLI's data directory: $COPILOT_HOME, or .copilot in the home directory (on Windows
 * %USERPROFILE%\.copilot).
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 * @param {NodeJS.Platform} [platform]
 */
function copilotDir(env = process.env, home = os.homedir(), platform = process.platform) {
  const p = pathFor(platform);
  const fromEnv = env.COPILOT_HOME ? expandHome(env.COPILOT_HOME, home, platform) : '';
  return fromEnv && p.isAbsolute(fromEnv) ? p.normalize(fromEnv) : p.join(home, '.copilot');
}

/**
 * Whether two paths name the same file or folder, by their text: both are resolved, and on Windows
 * compared without regard to case ("c:\Users\me" and "C:/Users/Me/" are the same folder).
 * @param {string} a
 * @param {string} b
 * @param {string} [platform]
 */
function samePath(a, b, platform = process.platform) {
  const key = (/** @type {string} */ v) => {
    const r = pathFor(/** @type {NodeJS.Platform} */ (platform)).resolve(v);
    return platform === 'win32' ? r.toLowerCase() : r;
  };
  return key(a) === key(b);
}

/**
 * Whether a Windows path lies inside a WSL distribution (\\wsl$\<distro>\..., \\wsl.localhost\...).
 * @param {string} p
 */
function isWslPath(p) {
  return /^\\\\(\?\\UNC\\)?wsl(\$|\.localhost)(\\|$)/i.test(p.replace(/\//g, '\\'));
}

/**
 * Path of the Copilot CLI session store.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 * @param {NodeJS.Platform} [platform]
 */
function storePath(env = process.env, home = os.homedir(), platform = process.platform) {
  return pathFor(platform).join(copilotDir(env, home, platform), 'session-store.db');
}

/**
 * The session store to read: the configured path when it is absolute (after "~" expansion),
 * otherwise the default. A relative path would resolve against whatever folder VS Code was
 * started in, so it is not used.
 * @param {unknown} configured The dbPath setting ('' = default).
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 * @param {NodeJS.Platform} [platform]
 */
function resolveDbPath(configured, env = process.env, home = os.homedir(), platform = process.platform) {
  const p = pathFor(platform);
  const fallback = storePath(env, home, platform);
  if (typeof configured !== 'string' || !configured.trim()) return fallback;
  const expanded = expandHome(configured.trim(), home, platform);
  return p.isAbsolute(expanded) ? p.normalize(expanded) : fallback;
}

/**
 * Directory that holds the per-product VS Code folders ("Code", "Code - Insiders", ...):
 * %APPDATA% on Windows, ~/Library/Application Support on macOS, $XDG_CONFIG_HOME or ~/.config on Linux.
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 */
function appDataDir(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    return env.APPDATA && path.win32.isAbsolute(env.APPDATA) ? env.APPDATA : path.win32.join(home, 'AppData', 'Roaming');
  }
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support');
  // The XDG spec says a relative value is invalid and must be ignored.
  return env.XDG_CONFIG_HOME && path.posix.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.posix.join(home, '.config');
}

/**
 * The "User" directory of an installed VS Code product, e.g. %APPDATA%\Code\User. Used only when
 * the running product's directory is not known (outside the extension host).
 * @param {string} [product] Folder name of the product: "Code", "Code - Insiders", "VSCodium", "Cursor".
 * @param {NodeJS.Platform} [platform]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 */
function vscodeUserDir(product = 'Code', platform = process.platform, env = process.env, home = os.homedir()) {
  const p = pathFor(platform);
  // Portable mode keeps everything next to the executable.
  if (env.VSCODE_PORTABLE && p.isAbsolute(env.VSCODE_PORTABLE)) return p.join(env.VSCODE_PORTABLE, 'user-data', 'User');
  return p.join(appDataDir(platform, env, home), product, 'User');
}

/**
 * The "User" directory of the running VS Code product, from the extension's global storage path
 * (context.globalStorageUri.fsPath). That is <User>/globalStorage/<extension id>, or
 * <User>/profiles/<profile>/globalStorage/<extension id> in a non-default profile. This is right
 * for Insiders, VSCodium, Cursor, portable installs and --user-data-dir (EXT-9).
 * @param {string} globalStoragePath
 * @param {NodeJS.Platform} [platform]
 */
function userDirFromGlobalStorage(globalStoragePath, platform = process.platform) {
  const p = pathFor(platform);
  let dir = p.dirname(p.dirname(p.normalize(globalStoragePath)));
  // Chat sessions (workspaceStorage) are kept per installation, not per profile.
  if (p.basename(p.dirname(dir)) === 'profiles') dir = p.dirname(p.dirname(dir));
  return dir;
}

/**
 * A workspace location from VS Code's workspace.json ("file:///c%3A/src/app") as a local path
 * ("c:\src\app" on Windows, "/src/app" elsewhere). Non-file URIs (remote, virtual workspaces) are
 * returned decoded, as a label.
 * @param {unknown} uri
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
function uriToPath(uri, platform = process.platform) {
  const s = typeof uri === 'string' ? uri.trim() : '';
  if (!s) return '';
  if (/^file:/i.test(s)) {
    try {
      // The windows option needs Node 22.1; older runtimes use the host's rules, which is the same here.
      return /** @type {any} */ (url.fileURLToPath)(s, { windows: platform === 'win32' });
    } catch {
      // Fall through: a malformed URI is shown as text.
    }
  }
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

module.exports = {
  pathFor, expandHome, copilotDir, samePath, isWslPath, storePath, resolveDbPath, appDataDir, vscodeUserDir, userDirFromGlobalStorage, uriToPath,
};
