import { readFile, rename } from 'node:fs/promises';

// chat.sh holds the publication gate for the comparison and the replacement.
const [destination, prepared, expected] = process.argv.slice(2);
let revision = 'initial';
try {
  const state = JSON.parse(await readFile(destination, 'utf8'));
  revision = state.revision ?? 'initial'; // Includes state from before revisions were recorded.
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

if (revision === expected) {
  await rename(prepared, destination);
} else {
  console.error('coordinator checkpoint superseded by a newer revision');
  process.exitCode = 75;
}
