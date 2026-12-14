'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function stripOuterQuotes(value) {
  if (typeof value !== 'string' || value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
    return value.slice(1, -1);
  }
  return value;
}

function expandHome(rawPath, homedir) {
  if (rawPath === '~') return homedir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homedir, rawPath.slice(2));
  }
  return rawPath;
}

function resolveUserPath(rawValue, { env = process.env, cwd = process.cwd(), homedir = os.homedir() } = {}) {
  const unquoted = stripOuterQuotes(rawValue);
  if (typeof unquoted !== 'string' || !unquoted.trim()) {
    throw new Error('--workdir requires a non-empty directory path.');
  }
  if (unquoted.includes('\0')) {
    throw new Error('--workdir path cannot contain null bytes.');
  }
  const expanded = expandHome(unquoted, homedir);
  // AppImage mounts a read-only directory and may change cwd; OWD holds the caller's cwd.
  const baseDir = env.APPIMAGE && env.OWD ? env.OWD : cwd;
  return path.resolve(baseDir, expanded);
}

function parseWorkdirArg(argv = process.argv, options = {}) {
  const args = Array.isArray(argv) ? argv.slice(1) : [];
  let found = '';
  let specified = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string') continue;
    if (arg === '--workdir') {
      if (i + 1 >= args.length) {
        throw new Error('--workdir requires a non-empty directory path.');
      }
      found = resolveUserPath(args[++i], options);
      specified = true;
    } else if (arg.startsWith('--workdir=')) {
      found = resolveUserPath(arg.slice('--workdir='.length), options);
      specified = true;
    }
  }

  return { specified, path: found };
}

function resolveWorkdir({ argv = process.argv, env = process.env, cwd = process.cwd(), homedir = os.homedir() } = {}) {
  const argResult = parseWorkdirArg(argv, { env, cwd, homedir });
  if (argResult.specified) {
    return { source: 'arg', path: argResult.path };
  }
  if (typeof env.PRISM_PROFILE === 'string' && env.PRISM_PROFILE.trim()) {
    const baseDir = env.APPIMAGE && env.OWD ? env.OWD : cwd;
    return { source: 'env', path: path.resolve(baseDir, expandHome(env.PRISM_PROFILE, homedir)) };
  }
  return { source: 'default', path: '' };
}

function applyWorkdirPaths(app, workdirPath, { fsModule = fs, pathModule = path } = {}) {
  fsModule.mkdirSync(workdirPath, { recursive: true });
  app.setPath('userData', workdirPath);
  app.setPath('sessionData', workdirPath);
  app.setPath('userCache', pathModule.join(workdirPath, 'Cache'));
  app.setPath('logs', pathModule.join(workdirPath, 'logs'));
  app.setPath('crashDumps', pathModule.join(workdirPath, 'Crashpad'));
  return workdirPath;
}

module.exports = {
  stripOuterQuotes,
  parseWorkdirArg,
  resolveWorkdir,
  applyWorkdirPaths,
};
