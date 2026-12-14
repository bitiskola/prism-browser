'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseWorkdirArg, resolveWorkdir, applyWorkdirPaths } = require('../electron/workdir.cjs');

test('parseWorkdirArg supports equals, space-separated, quoted, tilde and relative paths', () => {
  const cwd = '/tmp/current';
  const homedir = '/home/tester';

  assert.deepEqual(
    parseWorkdirArg(['prism-browser', '--workdir=/var/tmp/prism-wd'], { cwd, homedir, env: {} }),
    { specified: true, path: path.resolve('/var/tmp/prism-wd') }
  );
  assert.deepEqual(
    parseWorkdirArg(['prism-browser', '--workdir="/var/tmp/quoted dir"'], { cwd, homedir, env: {} }),
    { specified: true, path: path.resolve('/var/tmp/quoted dir') }
  );
  assert.deepEqual(
    parseWorkdirArg(['prism-browser', '--workdir', '"/var/tmp/space quoted"'], { cwd, homedir, env: {} }),
    { specified: true, path: path.resolve('/var/tmp/space quoted') }
  );
  assert.deepEqual(
    parseWorkdirArg(['prism-browser', '--workdir=~/prism-profile'], { cwd, homedir, env: {} }),
    { specified: true, path: path.join(homedir, 'prism-profile') }
  );
  assert.deepEqual(
    parseWorkdirArg(['prism-browser', '--workdir=./local-data'], { cwd, homedir, env: {} }),
    { specified: true, path: path.resolve(cwd, 'local-data') }
  );
  assert.deepEqual(
    parseWorkdirArg(['prism-browser', '--workdir=/first', '--workdir=/second'], { cwd, homedir, env: {} }),
    { specified: true, path: path.resolve('/second') }
  );
  assert.deepEqual(
    parseWorkdirArg(['prism-browser', '--other=1'], { cwd, homedir, env: {} }),
    { specified: false, path: '' }
  );
});

test('parseWorkdirArg uses AppImage OWD for relative paths when running in an AppImage', () => {
  const result = parseWorkdirArg(['prism-browser', '--workdir=./portable-profile'], {
    cwd: '/tmp/.mount_Prism123',
    homedir: '/home/tester',
    env: { APPIMAGE: '/home/tester/Prism.AppImage', OWD: '/home/tester/launch-dir' },
  });
  assert.deepEqual(result, {
    specified: true,
    path: path.resolve('/home/tester/launch-dir', 'portable-profile'),
  });
});

test('parseWorkdirArg rejects empty or missing --workdir values', () => {
  for (const argv of [
    ['prism-browser', '--workdir='],
    ['prism-browser', '--workdir=""'],
    ['prism-browser', '--workdir=   '],
    ['prism-browser', '--workdir'],
    ['prism-browser', '--workdir', ''],
    ['prism-browser', '--workdir=/tmp/bad\0dir'],
  ]) {
    assert.throws(() => parseWorkdirArg(argv, { cwd: '/tmp', homedir: '/home/tester', env: {} }));
  }
});

test('resolveWorkdir prefers --workdir over PRISM_PROFILE and falls back cleanly', () => {
  assert.deepEqual(
    resolveWorkdir({
      argv: ['prism-browser', '--workdir=/tmp/arg-wd'],
      env: { PRISM_PROFILE: '/tmp/env-wd' },
      cwd: '/tmp',
      homedir: '/home/tester',
    }),
    { source: 'arg', path: path.resolve('/tmp/arg-wd') }
  );

  assert.deepEqual(
    resolveWorkdir({
      argv: ['prism-browser'],
      env: { PRISM_PROFILE: 'rel-profile', APPIMAGE: '/a.AppImage', OWD: '/opt/owd' },
      cwd: '/tmp/.mount_x',
      homedir: '/home/tester',
    }),
    { source: 'env', path: path.resolve('/opt/owd', 'rel-profile') }
  );

  assert.deepEqual(
    resolveWorkdir({ argv: ['prism-browser'], env: {}, cwd: '/tmp', homedir: '/home/tester' }),
    { source: 'default', path: '' }
  );
});

test('applyWorkdirPaths creates directory and redirects all Electron storage paths into workdir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-workdir-unit-'));
  const target = path.join(root, 'nested', 'wd');
  const assigned = new Map();
  const fakeApp = {
    setPath(key, value) {
      assigned.set(key, value);
    },
  };
  try {
    applyWorkdirPaths(fakeApp, target);
    assert.equal(fs.existsSync(target), true);
    assert.equal(assigned.get('userData'), target);
    assert.equal(assigned.get('sessionData'), target);
    assert.equal(assigned.get('userCache'), path.join(target, 'Cache'));
    assert.equal(assigned.get('logs'), path.join(target, 'logs'));
    assert.equal(assigned.get('crashDumps'), path.join(target, 'Crashpad'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
