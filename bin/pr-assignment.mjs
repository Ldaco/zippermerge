import { readFile, readdir } from 'node:fs/promises';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { isMissingStateFile } from './board-state.mjs';
import { parseHoldRules } from './pr-holds.mjs';

export async function readMdNames(dir) {
  const names = await readdir(dir, { withFileTypes: true });
  return names.filter((d) => d.isFile() && d.name.endsWith('.md')).map((d) => d.name).sort();
}

export function parseStatus(text) {
  const lines = text.split('\n');
  const result = { title: '', updated: '', state: '', fields: {}, order: [] };
  const first = lines[0] || '';
  const h = /^#\s*(\S+)(?:\s*\(([^)]*)\))?\s*(.*)$/.exec(first);
  if (h) {
    result.headSlug = h[1];
    result.title = h[2] || '';
    const rest = h[3] || '';
    const u = /updated:\s*(\S+)/.exec(rest);
    const s = /state:\s*(\S+)/.exec(rest);
    if (u) result.updated = u[1];
    if (s) result.state = s[1].toLowerCase();
  }
  let cur = null;
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && cur) {
      cur.items.push(item[1]);
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z0-9 /_-]*?):\s*(.*)$/.exec(line);
    if (kv) {
      const key = kv[1].trim();
      if (!result.fields[key]) {
        result.fields[key] = { value: kv[2].trim(), items: [] };
        result.order.push(key);
      } else if (key === 'PRs') {
        // Each explicit field starts a new list, even when the previous field ends in prose.
        result.fields[key].items.push(kv[2].trim());
      } else {
        result.fields[key].value += (result.fields[key].value ? ' ' : '') + kv[2].trim();
      }
      cur = result.fields[key];
    } else if (cur) {
      cur.items.push(line.trim());
    }
  }
  return result;
}

// A PRs line can list several references, each followed by a parenthesized status.
function* prRefsOutsideAnnotations(line) {
  let depth = 0;
  for (const token of line.match(/[()]|[^()\s,;]+/g) ?? []) {
    if (token === '(') depth++;
    else if (token === ')') {
      if (!depth) return;
      depth--;
    } else if (!depth) yield token;
  }
}

export function explicitPrOwners(claims, repo) {
  const owners = new Map();
  for (const [slug, field] of claims) {
    for (const line of [field.value, ...field.items]) {
      let afterRef = false;
      for (const ref of prRefsOutsideAnnotations(line)) {
        if (afterRef && /^and$/i.test(ref)) {
          afterRef = false;
          continue;
        }
        const shorthand = ref.replace(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i, '$1#$2');
        const match = /^(?:([\w.-]+\/[\w.-]+))?#([1-9]\d*)$/.exec(shorthand);
        if (!match) break;
        afterRef = true;
        if (match[1] && match[1].toLowerCase() !== repo.toLowerCase()) continue;
        const number = Number(match[2]);
        if (!owners.has(number)) owners.set(number, slug);
        else if (owners.get(number) !== slug) owners.set(number, null);
      }
    }
  }
  return owners;
}

export function prAssignment(owners, number, incomplete) {
  const owner = owners.get(number) ?? null;
  let state = owner ? 'assigned' : 'unassigned';
  if (incomplete) state = 'incomplete';
  else if (!owner && owners.has(number)) state = 'ambiguous';
  return { owner, ownershipState: state };
}

// Status writers may edit or replace their files without taking the publication
// gate. Check both the directory membership and each file version across the
// complete local read, including the optional hold file.
export function readPublicationPolicy(chatRoot, repo) {
  const directory = path.join(chatRoot, 'status');
  const holds = path.join(chatRoot, 'state', 'pr-holds.json');
  function version(file) {
    const st = statSync(file, { bigint: true, throwIfNoEntry: false });
    return st ? [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/') : null;
  }
  const versions = new Map([[directory, version(directory)], [holds, version(holds)]]);
  const claims = new Map();
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const file = path.join(directory, entry.name);
    versions.set(file, version(file));
    const field = parseStatus(readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).fields.PRs;
    if (field) claims.set(entry.name.slice(0, -3), field);
  }
  let rules = {};
  try { rules = parseHoldRules(readFileSync(holds, 'utf8')); }
  catch (error) { if (!isMissingStateFile(holds, error)) rules = null; }
  for (const [file, initial] of versions) {
    if (version(file) !== initial) throw new Error('publication policy changed while reading it');
  }
  return { owners: explicitPrOwners(claims, repo), rules };
}

// A standalone CLI can have a configured repository before any sessions exist.
export async function readPrOwners(chatRoot, repo) {
  const directory = path.join(chatRoot, 'status');
  try {
    const names = await readMdNames(directory).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const claims = new Map();
    for (const name of names) {
      const text = await readFile(path.join(directory, name), 'utf8');
      const field = parseStatus(text.replace(/\r\n/g, '\n')).fields.PRs;
      if (field) claims.set(name.slice(0, -3), field);
    }
    return explicitPrOwners(claims, repo);
  } catch (error) {
    throw new Error(`PR ownership is incomplete: ${error.message}`);
  }
}
