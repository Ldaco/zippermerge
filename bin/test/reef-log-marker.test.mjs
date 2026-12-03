import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../chat.sh', import.meta.url)).replaceAll('\\', '/');

function fixture(t, human = 'human') {
  const root = mkdtempSync(path.join(tmpdir(), 'zm-reef-marker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const chat = path.join(root, 'board');
  const repo = path.join(root, 'repo');
  const log = path.join(chat, 'log');
  mkdirSync(log, { recursive: true });
  mkdirSync(repo);
  const env = { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), ZM_REPO: repo.replaceAll('\\', '/'), ZM_HUMAN: human };
  const options = { cwd: repo, env, encoding: 'utf8', timeout: 10000 };
  const init = spawnSync('git', ['init', '-q'], options);
  assert.equal(init.status, 0, init.error?.message || init.stderr);
  const write = (name, body) => writeFileSync(path.join(log, name), body + '\n');
  const read = () => {
    const result = spawnSync('bash', [script, 'new', 'reef-reader'], options);
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    assert.doesNotMatch(result.stdout, /README|stray documentation|malformed log/);
    return result.stdout;
  };
  return { chat, write, read, marker: path.join(chat, '.lastread', 'reef-reader') };
}

test('new ignores stray log files and repairs a marker that already contains one', (t) => {
  const { write, read, marker } = fixture(t);
  const first = '20261122T210000Z_writer_note.md';
  const second = '20261122T210001Z_writer_note-1.md';
  write('README.md', 'stray documentation');
  write('20261122T999999Z_writer_note.md', 'malformed log');
  write(first, 'first valid entry');
  assert.match(read(), /first valid entry/);
  assert.equal(readFileSync(marker, 'utf8').trim(), first);

  // Simulate the marker left by versions that accepted any .md filename.
  writeFileSync(marker, 'README.md\n');
  write(second, 'later valid entry');
  assert.match(read(), /later valid entry/);
  assert.equal(readFileSync(marker, 'utf8').trim(), second);
  assert.match(read(), /NOTHING NEW/);
});

test('new honors CRLF markers, including same-second entries', (t) => {
  const { chat, write, read, marker } = fixture(t);
  const seen = '20261122T210000Z_writer_note.md';
  const next = '20261122T210000Z_writer_note-1.md';
  mkdirSync(path.join(chat, '.lastread'));
  write(seen, 'already-read entry');
  write(next, 'same-second arrival');
  writeFileSync(marker, seen + '\r\n');
  const output = read();
  assert.match(output, /same-second arrival/);
  assert.doesNotMatch(output, /already-read entry/);
  assert.match(read(), /NOTHING NEW/);
});

test('new reads and marks dashboard posts from the configured mixed-case human slug', (t) => {
  const { write, read, marker } = fixture(t, 'Dave');
  const post = '20261122T210000Z_Dave_note.md';
  write(post, 'from: Dave\nvia: dashboard\n\nHuman instruction');
  assert.match(read(), /Human instruction/);
  assert.equal(readFileSync(marker, 'utf8').trim(), post);
  assert.match(read(), /NOTHING NEW/);
});

for (const creatorMask of ['022', '077']) {
  test(`a shared board reader and keyed publisher can lock a gate created under umask ${creatorMask}`, (t) => {
    if (process.platform !== 'linux') return t.skip('POSIX account and permission fixture');
    const { chat } = fixture(t);
    const root = path.dirname(chat);
    const helper = path.join(root, 'chat.sh');
    copyFileSync(script, helper);
    const bin = path.join(root, 'bin');
    mkdirSync(bin);
    chmodSync(bin, 0o755);
    const append = path.join(bin, 'publish-log-record.mjs');
    copyFileSync(new URL('../publish-log-record.mjs', import.meta.url), append);
    chmodSync(append, 0o644);
    chmodSync(root, 0o711);
    chmodSync(chat, 0o755);
    chmodSync(helper, 0o644);
    const vars = [`CHAT_DIR=${chat}`, `ZM_REPO=${chat}`, 'ZM_HUMAN=human'];
    const first = (mask, ...args) => {
      const result = spawnSync('env', [...vars, 'bash', '-c', 'umask "$1"; shift; exec bash "$0" "$@"', helper, mask, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.error?.message || result.stderr);
    };
    first('022', 'post', 'first', 'note', 'first account receipt');
    first(creatorMask, 'new', 'first');
    const gate = path.join(chat, 'locks', '.log-publication.change.lock');
    assert.equal(statSync(gate).mode & 0o777, 0o644);
    for (const directory of ['locks', 'log', '.lastread']) chmodSync(path.join(chat, directory), 0o1777);

    // Hosted Linux can run another UID. An unprivileged local runner exercises
    // the same read-only open by removing write access from its own gate.
    const rootUser = process.getuid() === 0;
    const sudo = !rootUser && spawnSync('sudo', ['-n', '-u', 'nobody', 'true']).status === 0;
    if (!rootUser && !sudo) chmodSync(gate, 0o444);
    const second = (...args) => {
      const command = ['env', ...vars, 'bash', helper, ...args];
      if (sudo) command.unshift('sudo', '-n', '-u', 'nobody');
      const result = spawnSync(command[0], command.slice(1), {
        encoding: 'utf8', ...(rootUser && { uid: 65534, gid: 65534 }),
      });
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      return result.stdout;
    };
    assert.match(second('post', 'second', 'note', 'ordinary post'), /POSTED/);
    assert.match(second('new', 'second'), /first account receipt/);
    assert.match(second('post', 'second', 'note', 'keyed post', '--delivery-id', '42'), /POSTED/);
    assert.match(second('new', 'second'), /NOTHING NEW/);
  });
}
