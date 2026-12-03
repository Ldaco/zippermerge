import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { link, lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const unsupportedLinks = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV']);

async function exists(file) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// chat.sh holds log-publication. Every writer of a delivery filename uses
// that gate, and the prepared record is complete before publication starts.
export async function publishLogRecord(prepared, destination, canAppend) {
  if (canAppend && !await canAppend()) return false;
  try {
    await link(prepared, destination);
    return true;
  } catch (error) {
    if (!unsupportedLinks.has(error.code)) throw error;
  }

  const directory = path.dirname(destination);
  const name = path.basename(destination);
  if (path.basename(prepared) !== name) throw new Error('prepared log record has a different name');
  const collision = Object.assign(new Error(`log receipt already exists: ${name}`), { code: 'EEXIST' });
  if (await exists(destination) || await exists(path.join(directory, 'archive', name))) throw collision;
  const [source, target] = await Promise.all([stat(prepared), stat(directory)]);
  if (source.dev !== target.dev) {
    throw Object.assign(new Error('log publication requires same-filesystem staging'), { code: 'EXDEV' });
  }
  // The directory operand fixes the final basename even if a conflicting
  // directory appears. Some mv versions report success on a no-clobber skip.
  if (canAppend && !await canAppend()) return false;
  await run('mv', ['-n', '--', prepared, directory], { windowsHide: true });
  if (await exists(prepared)) throw collision;
  return true;
}

if (process.argv[1] && path.isAbsolute(process.argv[1]) && (import.meta.url === pathToFileURL(process.argv[1]).href
  || import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)) {
  try {
    await publishLogRecord(...process.argv.slice(2));
  } catch (error) {
    console.error(`log publication: ${error.message}`);
    process.exitCode = 1;
  }
}
