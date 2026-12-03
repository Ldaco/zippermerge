import { lstatSync, statSync } from 'node:fs';
import path from 'node:path';

// An optional state file, or the state directory on a new board, can be absent.
// A dangling link or junction also reports ENOENT when its target is read.
export function isMissingStateFile(file, error) {
  if (error.code !== 'ENOENT' || lstatSync(file, { throwIfNoEntry: false })) return false;
  const dir = path.dirname(file);
  const parent = lstatSync(dir, { throwIfNoEntry: false }) ? dir : path.dirname(dir);
  return statSync(parent, { throwIfNoEntry: false })?.isDirectory() === true;
}
