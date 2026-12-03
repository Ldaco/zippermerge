import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const script = fileURLToPath(new URL('../../chat.sh', import.meta.url)).replaceAll('\\', '/');

function scratchBoard(t) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'zippermerge-chat-test-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const chat = path.join(scratch, 'chat');
  const repo = path.join(scratch, 'repo');
  const env = {
    ...process.env,
    CHAT_DIR: chat.replaceAll('\\', '/'),
    ZM_REPO: repo.replaceAll('\\', '/'),
    ZM_MIG_DIR: 'migs/',
    ZM_HUMAN: 'human',
  };
  function git(...args) {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  }
  mkdirSync(repo);
  mkdirSync(path.join(chat, 'log'), { recursive: true });
  git('init', '-q', '-b', 'main');
  function run(...args) {
    // Pass arguments through stdin so Git Bash preserves CR and LF on Windows.
    const command = 'args=(); while IFS= read -r -d "" arg; do args+=("$arg"); done; source "$0" "${args[@]}"';
    const result = spawnSync('bash', ['-c', command, script], {
      cwd: repo, env, encoding: 'utf8', input: args.join('\0') + '\0',
    });
    assert.ifError(result.error);
    return result;
  }
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  function addMigration() {
    const migration = 'migs/001_existing.sql';
    mkdirSync(path.join(repo, 'migs'));
    writeFileSync(path.join(repo, migration), 'select 1;\n');
    git('add', migration);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Initial migration');
    git('remote', 'add', 'origin', '.');
  }
  return { chat, run, ok, addMigration };
}

test('both claim commands reject migration names outside snake_case', (t) => {
  const { chat, run } = scratchBoard(t);
  for (const command of [['migration', 'writer'], ['claim-number', 'writer', '42']]) {
    for (const name of ['two words', 'two\nlines', 'two/parts', '42_items', 'Uppercase', '']) {
      const result = run(...command, name, 'ref');
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /snake_case/);
    }
  }
  assert.deepEqual(readdirSync(path.join(chat, 'claims')), []);
});

test('claims have single-line refs and the migration hint has one path separator', (t) => {
  const { chat, ok, addMigration } = scratchBoard(t);
  addMigration();
  const ref = 'topic\r\nbranch\nreview';
  assert.match(ok('migration', 'writer', 'add_items2', ref), /create migs\/002_add_items2\.sql/);
  assert.match(ok('claim-number', 'writer', '3', 'add_orders', ref), /CLAIMED 003/);
  for (const file of ['migration-002.md', 'migration-003.md']) {
    const record = readFileSync(path.join(chat, 'claims', file), 'utf8');
    assert.match(record, /^ref: topic branch review$/m);
    assert.equal(record.trimEnd().split('\n').length, 6);
  }
});

test('reservations reject multi-line patterns and keep reasons on one line', (t) => {
  const { chat, run, ok } = scratchBoard(t);
  for (const pattern of ['src/**\nmore', 'src/**\rmore']) {
    const result = run('reserve', 'writer', pattern, 'editing');
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /single line/);
  }
  assert.deepEqual(readdirSync(path.join(chat, 'reservations')), ['released']);
  const result = ok('reserve', 'writer', 'src dir/**', 'editing\r\nfiles', '--ttl', '720');
  const id = result.trim().split(' ')[1];
  const record = readFileSync(path.join(chat, 'reservations', id + '.md'), 'utf8');
  assert.match(record, /^pattern: src dir\/\*\*$/m);
  assert.match(record, /^why: editing files$/m);
  assert.equal(record.trimEnd().split('\n').length, 8);
  assert.match(ok('reservations'), /left=480 min why=editing files/);
});

test('a lock reason stays on one line and the fresh lock remains held', (t) => {
  const { chat, run, ok } = scratchBoard(t);
  ok('lock', 'full-test-suite', 'writer', 'running\r\ntests\nlocally');
  const record = readFileSync(path.join(chat, 'locks', 'full-test-suite.md'), 'utf8');
  assert.match(record, /^why: running tests locally$/m);
  assert.equal(record.trimEnd().split('\n').length, 5);
  const result = run('break', 'full-test-suite', 'reader');
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /only \d+ min old/);
});

test('new shows later same-second posts and collision suffixes just once', (t) => {
  const { chat, ok } = scratchBoard(t);
  const stamp = '20261122T210000Z';
  const add = (suffix, body) => writeFileSync(path.join(chat, 'log', stamp + suffix), body + '\n');
  add('_zeta_note.md', 'first post');
  assert.match(ok('new', 'reader'), /first post/);
  add('_alpha_ask.md', 'lower slug');
  let output = ok('new', 'reader');
  assert.match(output, /lower slug/);
  assert.doesNotMatch(output, /first post/);
  add('_zeta_note-1.md', 'collision suffix');
  output = ok('new', 'reader');
  assert.match(output, /collision suffix/);
  assert.doesNotMatch(output, /first post|lower slug/);
  assert.match(ok('new', 'reader'), /NOTHING NEW/);
});

test('new accepts a legacy filename-only marker', (t) => {
  const { chat, ok } = scratchBoard(t);
  mkdirSync(path.join(chat, '.lastread'));
  const prior = '20261122T210000Z_zeta_note.md';
  writeFileSync(path.join(chat, '.lastread', 'reader'), prior + '\n');
  writeFileSync(path.join(chat, 'log', prior), 'already read\n');
  writeFileSync(path.join(chat, 'log', '20261122T210000Z_alpha_ask.md'), 'same second\n');
  writeFileSync(path.join(chat, 'log', '20261122T205959Z_zeta_note.md'), 'older second\n');
  const output = ok('new', 'reader');
  assert.match(output, /same second/);
  assert.doesNotMatch(output, /already read|older second/);
  assert.match(ok('new', 'reader'), /NOTHING NEW/);
});

test('new prints a long post in full before marking it read', (t) => {
  const { ok } = scratchBoard(t);
  const body = Array.from({ length: 40 }, (_, i) => 'line ' + (i + 1)).join('\n');
  ok('post', 'writer', 'ask', body + '\n@reader last line');
  assert.match(ok('new', 'reader'), /line 40\r?\n@reader last line/);
  assert.match(ok('new', 'reader'), /NOTHING NEW/);
});

test('a paused new reader allows a backoff checkpoint and archive before committing its marker', async (t) => {
  const { chat, ok } = scratchBoard(t);
  const log = path.join(chat, 'log');
  const marker = path.join(chat, '.lastread', 'reader');
  const prior = '20000101T000000Z_writer_note.md';
  writeFileSync(path.join(log, prior), 'previously read\n');
  ok('new', 'reader');
  const large = '20000101T000001Z_writer_note.md';
  const last = '20000101T000002Z_writer_note.md';
  writeFileSync(path.join(log, large), 'padding line\n'.repeat(600000) + 'end of large post\n');
  writeFileSync(path.join(log, last), 'selected before archive\n');

  const read = () => promisify(execFile)('bash', [script, 'new', 'reader'], {
    env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), ZM_HUMAN: 'human' },
    timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  const first = read();
  const paused = new Promise((resolve) => first.child.stdout.once('data', () => {
    first.child.stdout.pause();
    resolve();
  }));
  let output, next;
  try {
    await Promise.race([paused, first.then(() => { throw new Error('reader exited before producing output'); })]);
    assert.equal(readFileSync(marker, 'utf8').trim(), prior);
    const revision = randomUUID();
    const rateLimitUntil = Date.now() + 20 * 60 * 1000;
    const temporary = `coordinator-tick.json.${revision}.tmp`;
    const stateDir = path.join(chat, 'state');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, temporary), JSON.stringify({ revision, rateLimitUntil, notices: {} }));
    ok('coordinator-checkpoint', temporary, 'initial');
    assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'coordinator-tick.json'), 'utf8')).rateLimitUntil, rateLimitUntil);

    ok('post', 'writer', 'note', 'published during output', '--delivery-id', '732');
    next = read();
    assert.match(ok('archive'), /ARCHIVED 3 entries/);
    assert.equal(readFileSync(marker, 'utf8').trim(), prior);
  } finally {
    first.child.stdout.resume();
    output = (await first).stdout;
    if (next) next = (await next).stdout;
  }
  assert.match(output, /end of large post/);
  assert.match(output, /selected before archive/);
  assert.doesNotMatch(output, /published during output/);
  assert.match(next, /published during output/);
  assert.doesNotMatch(next, /end of large post|selected before archive/);
  assert.match(ok('new', 'reader'), /NOTHING NEW/);
});

test('new preserves its marker if the final output line fails', (t) => {
  const { chat, ok } = scratchBoard(t);
  const marker = path.join(chat, '.lastread', 'reader');
  const prior = '20000101T000000Z_writer_note.md';
  writeFileSync(path.join(chat, 'log', prior), 'previously read\n');
  ok('new', 'reader');
  writeFileSync(path.join(chat, 'log', '20000101T000001Z_writer_note.md'), 'retry this body\n');
  const bashEnv = path.join(chat, 'fail-output.sh').replaceAll('\\', '/');
  writeFileSync(bashEnv, 'echo() { if [[ "${1-}" == "--- read up to log/"* ]]; then builtin echo "footer failed" >&2; return 1; fi; builtin echo "$@"; }\n');
  const failed = spawnSync('bash', [script, 'new', 'reader'], {
    env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), BASH_ENV: bashEnv }, encoding: 'utf8',
  });
  assert.ifError(failed.error);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /footer failed/);
  assert.match(failed.stdout, /retry this body/);
  assert.equal(readFileSync(marker, 'utf8').trim(), prior);
  assert.match(ok('new', 'reader'), /retry this body/);
  assert.match(ok('new', 'reader'), /NOTHING NEW/);
});

for (const fault of ['pause', 'I/O error']) {
  test(`a cross-device reader handles a record transfer ${fault} without losing its marker`, async (t) => {
    const { chat, ok } = scratchBoard(t);
    const log = path.join(chat, 'log');
    const earlier = '20000101T000000Z_writer_note.md';
    const later = '20000101T000001Z_writer_note.md';
    writeFileSync(path.join(log, earlier), 'already read\n');
    ok('new', 'reader');
    writeFileSync(path.join(log, later), 'selected before archive\n');
    const extra = fault !== 'pause' ? 0 : process.platform === 'linux' ? 70 : 2;
    for (let i = 0; i < extra; i++) {
      writeFileSync(path.join(log, `20000101T000001Z_writer_note-${i}.md`), `batch record ${i}\n`);
    }
    const marker = path.join(chat, '.lastread', 'reader');
    const bashEnv = path.join(chat, 'cross-device.sh').replaceAll('\\', '/');
    writeFileSync(bashEnv, [
      'exec 7<&0 8>&1',
      'if [[ "$OSTYPE" == linux* ]]; then ulimit -Sn 64; fi',
      'ln() { return 1; }', // EXDEV for the snapshot-directory link.
      'transfer() {',
      '  if [[ "$TRANSFER_FAULT" == "I/O error" ]]; then return 1; fi',
      '  if [[ ! -e "$CHAT_DIR/transferring" ]]; then',
      '    : > "$CHAT_DIR/transferring"; echo "transfer paused" >&8; IFS= read -r resume <&7',
      '  fi',
      '}',
      'cp() { transfer && command cp "$@"; }',
      'cat() { transfer && command cat "$@"; }',
      'awk() { transfer && command awk "$@"; }',
    ].join('\n'));
    const reading = promisify(execFile)('bash', [script, 'new', 'reader'], {
      env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), BASH_ENV: bashEnv, TRANSFER_FAULT: fault },
      timeout: 30000, windowsHide: true,
    });
    if (fault === 'I/O error') {
      await assert.rejects(reading);
      assert.equal(readFileSync(marker, 'utf8').trim(), earlier);
      assert.match(ok('new', 'reader'), /selected before archive/);
      return;
    }
    const paused = new Promise((resolve) => {
      let output = '';
      reading.child.stdout.on('data', (chunk) => { output += chunk; if (output.includes('transfer paused')) resolve(); });
    });
    let output;
    try {
      await Promise.race([paused, reading.then(() => { throw new Error('transfer never paused'); })]);
      const stateDir = path.join(chat, 'state');
      mkdirSync(stateDir, { recursive: true });
      const revision = randomUUID();
      const rateLimitUntil = Date.now() + 3600 * 1000;
      const temporary = `coordinator-tick.json.${revision}.tmp`;
      writeFileSync(path.join(stateDir, temporary), JSON.stringify({ revision, rateLimitUntil, notices: {} }));
      ok('coordinator-checkpoint', temporary, 'initial');
      assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'coordinator-tick.json'), 'utf8')).rateLimitUntil, rateLimitUntil);
      assert.match(ok('archive'), new RegExp(`ARCHIVED ${extra + 2} entries`));
      assert.equal(readFileSync(marker, 'utf8').trim(), earlier);
    } finally {
      reading.child.stdin.end('\n');
      output = (await reading).stdout;
    }
    assert.match(output, /selected before archive/);
    const lines = output.split(/\r?\n/);
    for (let i = 0; i < extra; i++) assert.ok(lines.includes(`batch record ${i}`));
    assert.ok(readFileSync(marker, 'utf8').trim().split(/\r?\n/).includes(later));
  });
}

test('new reaps its own abandoned snapshot and retries hard links after an oversized command', (t) => {
  const { chat, ok } = scratchBoard(t);
  ok('new', 'reader');
  const markers = path.join(chat, '.lastread');
  const abandoned = '.reader.A1b2C3d4E5';
  const other = '.another.A1b2C3d4E5';
  for (const name of [abandoned, other]) {
    mkdirSync(path.join(markers, name));
    writeFileSync(path.join(markers, name, 'marker'), 'unfinished snapshot');
  }
  for (const suffix of ['a', 'b', 'c']) {
    writeFileSync(path.join(chat, 'log', `20000101T000000Z_writer_${suffix}.md`), `selected ${suffix}\n`);
  }
  const bashEnv = path.join(chat, 'limited-link-command.sh').replaceAll('\\', '/');
  writeFileSync(bashEnv, [
    'ln() { [ "$#" -le 3 ] || return 1; command ln "$@"; }',
    'cp() { builtin echo "individual hard links work" >&2; return 1; }',
  ].join('\n'));
  const result = spawnSync('bash', [script, 'new', 'reader'], {
    env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), BASH_ENV: bashEnv }, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  for (const suffix of ['a', 'b', 'c']) assert.ok(result.stdout.includes(`selected ${suffix}`));
  assert.deepEqual(readdirSync(markers).sort(), [other, 'reader']);
});

test('a delivery ID publishes one log record and survives archival', (t) => {
  const { chat, ok, run } = scratchBoard(t);
  const post = ['post', 'writer', 'note', 'notice text', '--delivery-id', '20000101T000000Z-42'];
  const first = ok(...post).trim();
  const name = /^POSTED log\/(\d{8}T\d{6}Z_writer_note-delivery-42\.md)$/.exec(first)?.[1];
  assert.ok(name, first);
  assert.ok(!name.startsWith('20000101T000000Z'));
  assert.equal(ok(...post).trim(), first);
  const record = readFileSync(path.join(chat, 'log', name), 'utf8');
  assert.match(record, /^from: writer\nkind: note\nat: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\n\nnotice text\n$/);
  assert.deepEqual(readdirSync(path.join(chat, 'log')).sort(), [name, 'archive']);

  renameSync(path.join(chat, 'log', name), path.join(chat, 'log', 'archive', name));
  ok(...post);
  const conflicting = [...post];
  conflicting[3] = 'different text';
  assert.equal(run(...conflicting).status, 1);
  assert.deepEqual(readdirSync(path.join(chat, 'log')), ['archive']);
  assert.equal(readFileSync(path.join(chat, 'log', 'archive', name), 'utf8'), record);
});

for (const [policy, mask] of [['standard', '022'], ['private', '077'], ['group writable', '002'], ['POSIX default ACL', '077'], ['Windows inherited ACL', '077']]) {
  test(`keyed and coordinator posts inherit ordinary record permissions under ${policy} policy`, (t) => {
    if (policy === 'POSIX default ACL' && process.platform === 'win32') return t.skip('Windows uses native DACLs, covered by the Windows inherited ACL row');
    if (policy === 'Windows inherited ACL' && process.platform !== 'win32') return t.skip('Windows inherited ACLs require a Windows filesystem');
    const { chat } = scratchBoard(t);
    const log = path.join(chat, 'log');
    const windowsAcl = policy === 'Windows inherited ACL';
    if (windowsAcl) {
      // Grant Local Service inherited read access only within this scratch log.
      const acl = spawnSync('icacls.exe', [log, '/grant', '*S-1-5-19:(OI)(CI)(IO)R'], { encoding: 'utf8' });
      assert.ifError(acl.error);
      assert.equal(acl.status, 0, acl.stderr || acl.stdout);
    } else if (policy === 'POSIX default ACL') {
      const entries = 'u::rwx,g::r-x,g:12345:rw-,m::rwx,o::---';
      const acl = process.platform === 'linux' ? spawnSync('python3', ['-c', `
import ctypes as c, errno, os, sys
try:
    acl = c.CDLL('libacl.so.1', use_errno=True)
except OSError:
    sys.exit(77)
acl.acl_from_text.restype = c.c_void_p
value = acl.acl_from_text(os.fsencode(sys.argv[2]))
if not value:
    raise OSError(c.get_errno(), 'acl_from_text')
if acl.acl_set_file(os.fsencode(sys.argv[1]), 0x4000, c.c_void_p(value)):  # ACL_TYPE_DEFAULT
    error = c.get_errno()
    if error in (errno.ENOTSUP, errno.ENOSYS):
        sys.exit(77)
    raise OSError(error, os.strerror(error))
`, log, entries], { encoding: 'utf8' }) : spawnSync('setfacl', ['-d', '-m', entries, log], { encoding: 'utf8' });
      if (acl.error?.code === 'ENOENT' || acl.status === 77 || /(?:operation|ACLs?) not supported/i.test(acl.stderr ?? '')) {
        return t.skip('POSIX default ACLs are unavailable');
      }
      assert.ifError(acl.error);
      assert.equal(acl.status, 0, acl.stderr);
    }
    const delivery = { id: '42', slug: 'coordinator', kind: 'note', text: 'completed notice' };
    mkdirSync(path.join(chat, 'state'));
    writeFileSync(path.join(chat, 'state', 'coordinator-tick.json'), JSON.stringify({ deliveries: { queue: delivery } }));
    const records = [
      ['writer'], ['writer', '--delivery-id', '41'], ['coordinator', '--delivery-id', delivery.id, '--coordinator-key', 'queue'],
    ].map(([slug, ...options]) => {
      const post = spawnSync('bash', ['-c', 'umask "$1"; shift; exec bash "$0" "$@"', script,
        mask, 'post', slug, 'note', delivery.text, ...options], {
        env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), ZM_HUMAN: 'human' }, encoding: 'utf8',
      });
      assert.ifError(post.error);
      assert.equal(post.status, 0, post.stderr);
      const filename = /^POSTED log\/([^/\r\n]+\.md)$/.exec(post.stdout.trim())?.[1];
      assert.ok(filename, post.stdout);
      return path.join(log, filename);
    });
    const modes = records.map((file) => statSync(file).mode & 0o777);
    assert.deepEqual(modes, modes.map(() => modes[0]), 'keyed and coordinator records must match the ordinary post');
    if (windowsAcl) {
      const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        foreach ($file in $env:ZM_TEST_ACL_RECORDS.Split([char]10)) {
          $acl = [System.IO.File]::GetAccessControl($file, [System.Security.AccessControl.AccessControlSections]::Access)
          $inherited = $acl.GetAccessRules($false, $true, [System.Security.Principal.SecurityIdentifier])
          $readGrant = $false
          foreach ($rule in $inherited) {
            if ($rule.IdentityReference.Value -eq 'S-1-5-19' -and $rule.AccessControlType -eq 'Allow' -and
                $rule.FileSystemRights.HasFlag([System.Security.AccessControl.FileSystemRights]::ReadData)) {
              $readGrant = $true
              break
            }
          }
          if (-not $readGrant) { throw "Local Service did not inherit read access to $file" }
          [Console]::WriteLine($acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access))
        }
      `], { env: { ...process.env, ZM_TEST_ACL_RECORDS: records.join('\n') }, encoding: 'utf8' });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const acls = result.stdout.trim().split(/\r?\n/);
      assert.equal(acls.length, records.length);
      assert.deepEqual(acls, acls.map(() => acls[0]));
    } else if (policy === 'POSIX default ACL') {
      const acls = records.map((file) => {
        const result = process.platform === 'linux' ? spawnSync('python3', ['-c',
          "import os, sys; print(os.getxattr(sys.argv[1], 'system.posix_acl_access').hex())", file], { encoding: 'utf8' })
          : spawnSync('getfacl', ['-c', '-n', file], { encoding: 'utf8' });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      });
      assert.ok(acls[0].trim());
      assert.deepEqual(acls, acls.map(() => acls[0]));
    }
  });
}

test('a failed keyed link cleans its prepared record and preserves unrelated files', (t) => {
  const { chat } = scratchBoard(t);
  const log = path.join(chat, 'log');
  const unrelated = path.join(log, '.post.unrelated');
  writeFileSync(unrelated, 'keep this file\n');
  const mock = path.join(chat, 'fail-link.mjs');
  writeFileSync(mock, `
    import fs from 'node:fs/promises';
    import { existsSync } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    fs.link = async (source, dest) => {
      if (existsSync(dest) || !(await fs.readFile(source, 'utf8')).endsWith('completed notice\\n')) throw new Error('incomplete record');
      throw Object.assign(new Error('injected link failure'), { code: 'EIO' });
    };
    syncBuiltinESMExports();
  `);
  const failed = spawnSync('bash', [script, 'post', 'writer', 'note', 'completed notice', '--delivery-id', '42'], {
    env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), NODE_OPTIONS: '--import=' + pathToFileURL(mock).href, ZM_HUMAN: 'human' }, encoding: 'utf8',
  });
  assert.ifError(failed.error);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /injected link failure/);
  assert.deepEqual(readdirSync(log).sort(), ['.post.unrelated', 'archive']);
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep this file\n');
});

function unsupportedLinks(t, sender, fault = 'ENOTSUP') {
  const { chat } = scratchBoard(t);
  mkdirSync(path.join(chat, 'status'), { recursive: true });
  writeFileSync(path.join(chat, 'status', 'reader.md'), '# reader\nPRs: example/repo#7\n');
  const log = path.join(chat, 'log');
  const id = '71';
  const slug = sender === 'nudge' ? 'chat' : 'writer';
  const body = '@reader board notice';
  const live = { number: 7, owner: 'reader', sha: 'a'.repeat(40), draft: false, baseRef: 'main', hold: '', updatedAt: '2026-01-01T00:00:00Z',
    checks: { conclusion: 'success', checkRuns: 'success', commitStatus: 'none', total: 1 } };
  const evidence = [{ number: 7, owner: 'reader', head: live.sha, draft: false, baseRef: 'main', hold: '',
    ready: false, ci: 'success', ciBlocker: null, reviewUpdatedAt: live.updatedAt, reviewDecision: 'APPROVED', unanswered: 0 }];
  const stateDir = path.join(chat, 'state');
  mkdirSync(stateDir);
  writeFileSync(path.join(stateDir, 'coordinator-tick.json'), JSON.stringify({
    deliveries: { queue: { id, slug, kind: 'note', text: body } },
  }));
  const mock = path.join(chat, 'unsupported-links.mjs');
  writeFileSync(mock, `
    import cp from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import path from 'node:path';
    const live = JSON.parse(process.env.TEST_LIVE_PR);
    globalThis.fetch = async () => {
      const pr = { ...live, inventoryObservedAt: Date.now() };
      return Response.json({ inventoryStatus: 200, rateLimitUntil: 0, pr, prs: [pr] });
    };
    const fault = process.env.TEST_LINK_FAULT;
    let target;
    const stat = fs.stat;
    fs.stat = async (file, ...args) => {
      const info = await stat(file, ...args);
      if (fault === 'different device' && target && file === path.dirname(target)) info.dev++;
      return info;
    };
    fs.link = async (source, destination) => {
      target = destination;
      if (fault === 'collision') await fs.writeFile(destination, 'unrelated record', { flag: 'wx' });
      if (fault === 'lost source') await fs.unlink(source);
      throw Object.assign(new Error('injected ' + fault), { code: fault === 'EIO' ? 'EIO' : 'ENOTSUP' });
    };
    const execFile = cp.execFile;
    cp.execFile = (command, args, opts, callback) => {
      if (command === 'mv' && fault === 'late collision') writeFileSync(target, 'unrelated record', { flag: 'wx' });
      if (command === 'mv' && fault === 'move EIO') {
        return queueMicrotask(() => callback(Object.assign(new Error('injected move EIO'), { code: 'EIO' }), '', ''));
      }
      return execFile(command, args, opts, callback);
    };
    syncBuiltinESMExports();
  `);
  const args = [script, 'post', slug, 'note', body, '--delivery-id', id];
  if (sender === 'coordinator') args.push('--coordinator-key', 'queue');
  if (sender === 'nudge') args.push('--nudge');
  const env = { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), ZM_PR_REPO: 'example/repo', ZM_HUMAN: 'human',
    TEST_LIVE_PR: JSON.stringify(live), NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(mock).href}`.trim() };
  const post = (injected = fault) => {
    const child = promisify(execFile)('bash', args, { env: { ...env, TEST_LINK_FAULT: injected }, windowsHide: true, timeout: 20000 });
    child.child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });
    child.child.stdin.end(JSON.stringify(evidence));
    return child;
  };
  return { log, body, post };
}

for (const sender of ['coordinator', 'nudge', 'keyed']) {
  test(`unsupported hard links publish one complete ${sender} receipt across concurrent retries`, async (t) => {
    const { log, body, post } = unsupportedLinks(t, sender);
    const attempts = await Promise.allSettled([post(), post()]);
    for (const attempt of attempts) assert.equal(attempt.status, 'fulfilled', attempt.reason?.stderr ?? attempt.reason?.message);
    const [first, second] = attempts.map((attempt) => attempt.value);
    assert.equal(first.stdout, second.stdout);
    const name = /^POSTED log\/([^/\r\n]+\.md)$/.exec(first.stdout.trim())?.[1];
    assert.ok(name, first.stdout);
    assert.deepEqual(readdirSync(log).sort(), [name, 'archive'].sort());
    assert.ok(readFileSync(path.join(log, name), 'utf8').endsWith('\n\n' + body + '\n'));
    renameSync(path.join(log, name), path.join(log, 'archive', name));
    assert.equal((await post()).stdout, first.stdout);
    assert.deepEqual(readdirSync(log), ['archive']);
  });
}

for (const fault of ['collision', 'late collision', 'different device', 'lost source', 'EIO', 'move EIO']) {
  test(`unsupported hard link publication handles ${fault} without a partial receipt`, async (t) => {
    const { log, body, post } = unsupportedLinks(t, 'coordinator', fault);
    await assert.rejects(post(), fault === 'different device' ? /same-filesystem/ : undefined);
    const entries = readdirSync(log).filter((name) => name !== 'archive');
    if (fault.endsWith('collision')) {
      assert.equal(entries.length, 1);
      assert.equal(readFileSync(path.join(log, entries[0]), 'utf8'), 'unrelated record');
    } else {
      assert.deepEqual(entries, []);
      const retried = await post('ENOTSUP');
      const name = retried.stdout.trim().replace(/^POSTED log\//, '');
      assert.ok(readFileSync(path.join(log, name), 'utf8').endsWith('\n\n' + body + '\n'));
    }
  });
}

test('a stalled archive allows a backoff checkpoint and the next coordinator tick', async (t) => {
  const { chat, ok } = scratchBoard(t);
  const log = path.join(chat, 'log');
  const name = '20000101T000000Z_writer_note-42.md';
  const record = 'from: writer\nkind: note\nat: 2000-01-01T00:00:00Z\n\nold delivery\n';
  writeFileSync(path.join(log, name), record);
  const bashEnv = path.join(chat, 'pause-archive.sh').replaceAll('\\', '/');
  writeFileSync(bashEnv, 'mv() { echo "archive move paused"; IFS= read -r release; command mv "$@"; }\n');
  const env = { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), ZM_HUMAN: 'human' };
  const mock = path.join(chat, 'rate-limit.mjs');
  writeFileSync(mock, [
    "import childProcess from 'node:child_process';",
    "import { appendFileSync } from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "import path from 'node:path';",
    "Date.now = () => Number(process.env.TICK_NOW);",
    "globalThis.fetch = async (url, { method = 'GET' } = {}) => method === 'HEAD' ? new Response(null) :",
    "  Response.json({ prs: { fetchedAt: new Date().toISOString(), items: [{ number: 123, owner: 'writer', draft: false }] } });",
    "const execFile = childProcess.execFile;",
    "childProcess.execFile = (command, args, opts, callback) => {",
    "  if (command !== 'gh') return execFile(command, args, opts, callback);",
    "  appendFileSync(path.join(process.env.CHAT_DIR, 'gh-calls'), args.slice(0, 2).join(' ') + '\\n');",
    "  queueMicrotask(() => callback(new Error('HTTP 429'), 'HTTP/2 429\\r\\nRetry-After: 3600\\r\\n\\r\\n{}', ''));",
    "};",
    "syncBuiltinESMExports();",
  ].join('\n'));
  const tick = fileURLToPath(new URL('../coordinator-tick.mjs', import.meta.url));
  const runTick = (now) => spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, tick, 'coordinator'], {
    env: { ...env, TICK_NOW: String(now), ZM_PR_REPO: 'example/repo', BOARD_URL: 'http://127.0.0.1:1', ZM_COORDINATOR_DRAIN_SCRIPT: '' },
    encoding: 'utf8', timeout: 15000, windowsHide: true,
  });
  const archiving = promisify(execFile)('bash', [script, 'archive'], {
    env: { ...env, BASH_ENV: bashEnv }, timeout: 30000, windowsHide: true,
  });
  const paused = new Promise((resolve) => archiving.child.stdout.once('data', resolve));
  try {
    const signal = await Promise.race([paused, archiving.then(() => { throw new Error('archive did not pause'); })]);
    assert.match(String(signal), /archive move paused/);
    const now = Date.now();
    const deadline = now + 3600 * 1000;
    const state = () => JSON.parse(readFileSync(path.join(chat, 'state', 'coordinator-tick.json'), 'utf8'));
    const limited = runTick(now);
    assert.ifError(limited.error);
    assert.equal(limited.status, 0, limited.stderr);
    assert.equal(state().rateLimitUntil, deadline);
    const next = runTick(deadline - 1);
    assert.ifError(next.error);
    assert.equal(next.status, 0, next.stderr);
    assert.match(next.stdout, /skipping during GitHub rate-limit backoff/);
    assert.equal(state().rateLimitUntil, deadline);
    assert.equal(readFileSync(path.join(chat, 'gh-calls'), 'utf8'), 'api graphql\n');
  } finally {
    archiving.child.stdin.end('\n');
    await archiving;
  }
  assert.equal(readFileSync(path.join(log, 'archive', name), 'utf8'), record);
  assert.equal(ok('post', 'writer', 'note', 'old delivery', '--delivery-id', '42').trim(), `POSTED log/${name}`);
  assert.deepEqual(readdirSync(log).filter((entry) => entry.includes('_writer_')), []);
});

test('a keyed delivery has a distinct filename from ordinary collision suffixes', (t) => {
  const { chat, ok, run } = scratchBoard(t);
  const log = path.join(chat, 'log');
  mkdirSync(path.join(log, 'archive'));
  for (const [nonce, directory, previous] of [['1', log, 'ordinary text'], ['2', path.join(log, 'archive'), 'keyed text']]) {
    const old = `20000101T000000Z_writer_note-${nonce}.md`;
    const record = `from: writer\nkind: note\nat: 2000-01-01T00:00:00Z\n\n${previous}\n`;
    writeFileSync(path.join(directory, old), record);
    const post = ['post', 'writer', 'note', 'keyed text', '--delivery-id', nonce];
    const delivered = ok(...post).trim();
    const [name] = readdirSync(log).filter((entry) => entry.endsWith(`_writer_note-delivery-${nonce}.md`));
    assert.ok(name, delivered);
    assert.equal(delivered, `POSTED log/${name}`);
    assert.equal(ok(...post).trim(), delivered);
    assert.equal(run('post', 'writer', 'note', 'changed keyed text', '--delivery-id', nonce).status, 1);
    assert.equal(readFileSync(path.join(directory, old), 'utf8'), record);
  }
  assert.match(ok('new', 'reader'), /keyed text/);
});

test('a reader can pin a selected record moved to archive before the link', (t) => {
  const { chat, ok } = scratchBoard(t);
  const name = '20000101T000000Z_writer_note.md';
  writeFileSync(path.join(chat, 'log', name), 'selected before move\n');
  const bashEnv = path.join(chat, 'move-during-link.sh').replaceAll('\\', '/');
  writeFileSync(bashEnv, [
    'ln() {',
    '  if [ -f "$CHAT_DIR/log/$OLD_RECORD" ]; then command mv "$CHAT_DIR/log/$OLD_RECORD" "$CHAT_DIR/log/archive/"; fi',
    '  command ln "$@"',
    '}',
  ].join('\n'));
  const result = spawnSync('bash', [script, 'new', 'reader'], {
    env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), BASH_ENV: bashEnv, OLD_RECORD: name }, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /selected before move/);
  assert.equal(readFileSync(path.join(chat, '.lastread', 'reader'), 'utf8').trim(), name);
  assert.match(ok('new', 'reader'), /NOTHING NEW/);
});

test('a moving legacy receipt remains idempotent and a receipt I/O error fails closed', (t) => {
  const { chat } = scratchBoard(t);
  const name = '20000101T000000Z_writer_note-42.md';
  const log = path.join(chat, 'log');
  writeFileSync(path.join(log, name), 'from: writer\nkind: note\nat: 2000-01-01T00:00:00Z\n\nlegacy receipt\n');
  const bashEnv = path.join(chat, 'move-before-compare.sh').replaceAll('\\', '/');
  writeFileSync(bashEnv, [
    'cmp() {',
    '  if [ "$RECEIPT_EIO" = 1 ]; then echo "receipt I/O error" >&2; return 2; fi',
    '  if [ -f "$CHAT_DIR/log/$OLD_RECORD" ]; then command mv "$CHAT_DIR/log/$OLD_RECORD" "$CHAT_DIR/log/archive/"; fi',
    '  command cmp "$@"',
    '}',
  ].join('\n'));
  const retry = (eio) => spawnSync('bash', [script, 'post', 'writer', 'note', 'legacy receipt', '--delivery-id', '42'], {
    env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), BASH_ENV: bashEnv, OLD_RECORD: name, RECEIPT_EIO: eio },
    encoding: 'utf8',
  });
  const moved = retry('0');
  assert.ifError(moved.error);
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(moved.stdout.trim(), `POSTED log/${name}`);
  const failed = retry('1');
  assert.ifError(failed.error);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /receipt I\/O error/);
  assert.deepEqual(readdirSync(log), ['archive']);
  assert.deepEqual(readdirSync(path.join(log, 'archive')), [name]);
});

test('archive preserves both records when an archived name has different content', (t) => {
  const { chat, run } = scratchBoard(t);
  const log = path.join(chat, 'log');
  const name = '20000101T000000Z_writer_note-delivery-42.md';
  mkdirSync(path.join(log, 'archive'));
  writeFileSync(path.join(log, name), 'live receipt\n');
  writeFileSync(path.join(log, 'archive', name), 'archived receipt\n');
  const result = run('archive');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /conflicting archive record/);
  assert.equal(readFileSync(path.join(log, name), 'utf8'), 'live receipt\n');
  assert.equal(readFileSync(path.join(log, 'archive', name), 'utf8'), 'archived receipt\n');
});

test('concurrent publishers with different clocks append only one record for an ID', async (t) => {
  const { chat, ok } = scratchBoard(t);
  const bashEnv = path.join(chat, 'publisher.sh').replaceAll('\\', '/');
  writeFileSync(bashEnv, [
    'date() {',
    '  if [ "$*" = "-u +%Y%m%dT%H%M%SZ" ]; then printf "%s\\n" "$TEST_STAMP"; else command date "$@"; fi',
    '}',
  ].join('\n'));
  const delayed = path.join(chat, 'delayed-link.mjs');
  writeFileSync(delayed, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    import { setTimeout } from 'node:timers/promises';
    const link = fs.link;
    fs.link = async (...args) => { await setTimeout(250); return link(...args); };
    syncBuiltinESMExports();
  `);
  const run = promisify(execFile);
  const publish = (stamp) => run('bash', [script, 'post', 'writer', 'note', 'shared notice', '--delivery-id', '123456789'], {
    timeout: 15000, windowsHide: true,
    env: { ...process.env, CHAT_DIR: chat.replaceAll('\\', '/'), ZM_HUMAN: 'human', BASH_ENV: bashEnv, TEST_STAMP: stamp,
      NODE_OPTIONS: '--import=' + pathToFileURL(delayed).href },
  });
  const [first, second] = await Promise.all([publish('20261201T000000Z'), publish('20261201T000001Z')]);
  assert.equal(first.stdout, second.stdout);
  assert.match(first.stdout, /POSTED log\/20261201T00000[01]Z_writer_note-delivery-123456789\.md/);
  assert.equal(readdirSync(path.join(chat, 'log')).filter((name) => name.endsWith('.md')).length, 1);
  assert.match(ok('new', 'reader'), /shared notice/);
  assert.match(ok('new', 'reader'), /NOTHING NEW/);
});
