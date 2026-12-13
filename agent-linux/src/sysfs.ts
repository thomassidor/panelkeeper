import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Reads a sysfs/procfs attribute, trimmed; `null` if it doesn't exist or can't be read. */
export async function readAttr(...parts: string[]): Promise<string | null> {
  try {
    return (await readFile(join(...parts), 'utf8')).trim();
  } catch {
    return null;
  }
}

export async function readNumber(...parts: string[]): Promise<number | null> {
  const v = await readAttr(...parts);
  if (v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export async function writeAttr(value: string | number, ...parts: string[]): Promise<void> {
  await writeFile(join(...parts), String(value));
}

/** Directory entries, sorted; empty if the directory doesn't exist. */
export async function list(...parts: string[]): Promise<string[]> {
  try {
    return (await readdir(join(...parts))).sort();
  } catch {
    return [];
  }
}
