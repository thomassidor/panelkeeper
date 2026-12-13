import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { schemaFiles, serializeSchema } from '../src/schema-files.ts';

const schemaDir = join(import.meta.dirname, '..', 'schemas');

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)],
  );
}

describe('committed JSON Schema files', () => {
  const expected = schemaFiles();

  it('match the TypeBox definitions (run `pnpm gen:schemas` if this fails)', () => {
    const onDisk = listFiles(schemaDir).map((f) => relative(schemaDir, f).replaceAll('\\', '/'));
    expect(onDisk.sort()).toEqual(Object.keys(expected).sort());
    for (const [name, schema] of Object.entries(expected)) {
      const content = readFileSync(join(schemaDir, name), 'utf8').replaceAll('\r\n', '\n');
      expect(content, name).toBe(serializeSchema(schema));
    }
  });
});
