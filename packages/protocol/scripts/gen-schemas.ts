// Regenerates packages/protocol/schemas/*.json from the TypeBox definitions.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { schemaFiles, serializeSchema } from '../src/schema-files.ts';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'schemas');
rmSync(outDir, { recursive: true, force: true });
const files = schemaFiles();
for (const [name, schema] of Object.entries(files)) {
  const path = join(outDir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, serializeSchema(schema));
}
console.log(`wrote ${Object.keys(files).length} schema files to ${outDir}`);
