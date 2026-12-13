import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TSchema } from '@sinclair/typebox';
import { Ajv } from 'ajv';
import addFormatsModule from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import {
  AgentMessage,
  ControllerMessage,
  EnrollRequest,
  EnrollResponse,
  HttpError,
  PROTOCOL_VERSION,
  validate,
  validateCommandParams,
  validateEventData,
} from '@panelkeeper/protocol';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const schemaDir = join(import.meta.dirname, '..', 'schemas');

const kinds: Record<string, { schema: TSchema; file: string; envelope: boolean }> = {
  'enroll-request': { schema: EnrollRequest, file: 'enroll-request', envelope: false },
  'enroll-response': { schema: EnrollResponse, file: 'enroll-response', envelope: false },
  'http-error': { schema: HttpError, file: 'http-error', envelope: false },
  'agent-message': { schema: AgentMessage, file: 'agent-message', envelope: true },
  'controller-message': { schema: ControllerMessage, file: 'controller-message', envelope: true },
};

interface Example {
  kind: string | undefined;
  line: number;
  values: unknown[];
}

/** Extracts every ```json block from a markdown file, with its `<!-- example: … -->` tag. */
function extractExamples(markdown: string): Example[] {
  const examples: Example[] = [];
  const re = /(?:<!-- example: ([\w-]+) -->\s*\n)?```json\n([\s\S]*?)```/g;
  for (const m of markdown.matchAll(re)) {
    const body = m[2]!;
    const line = markdown.slice(0, m.index).split('\n').length;
    let values: unknown[];
    try {
      values = [JSON.parse(body)];
    } catch {
      // One JSON value per line (e.g. the two `result` examples).
      values = body
        .split('\n')
        .filter((l) => l.trim() !== '')
        .map((l) => JSON.parse(l) as unknown);
    }
    examples.push({ kind: m[1], line, values });
  }
  return examples;
}

// ajv-formats is CJS; its default export lands on `.default` under NodeNext.
const addFormats = (addFormatsModule as unknown as { default: (ajv: Ajv) => Ajv }).default;
const ajv = new Ajv({ strict: true, allErrors: true });
addFormats(ajv);

function ajvValidator(file: string) {
  const json = JSON.parse(readFileSync(join(schemaDir, `${file}.schema.json`), 'utf8')) as object;
  return (
    ajv.getSchema(`https://panelkeeper.local/schemas/${file}.schema.json`) ?? ajv.compile(json)
  );
}

const markdown = readFileSync(join(repoRoot, 'docs', '02-protocol.md'), 'utf8');
const examples = extractExamples(markdown);

describe('docs/02-protocol.md examples', () => {
  it('has examples', () => {
    expect(examples.length).toBeGreaterThanOrEqual(10);
  });

  for (const ex of examples) {
    describe(`block at line ${ex.line} (${ex.kind ?? 'untagged'})`, () => {
      it('is tagged with a known schema', () => {
        expect(ex.kind, 'add <!-- example: <schema> --> above the block').toBeDefined();
        expect(Object.keys(kinds)).toContain(ex.kind);
      });

      const kind = ex.kind ? kinds[ex.kind] : undefined;
      if (!kind) return;

      ex.values.forEach((raw, i) => {
        const value = kind.envelope
          ? { v: PROTOCOL_VERSION, ts: '2026-12-07T19:45:00.000Z', ...(raw as object) }
          : raw;

        it(`value ${i} validates (TypeBox)`, () => {
          const res = validate(kind.schema, value);
          expect(res.ok ? [] : res.errors).toEqual([]);
        });

        it(`value ${i} validates (generated JSON Schema, Ajv)`, () => {
          const check = ajvValidator(kind.file);
          const valid = check(value) as boolean;
          expect(check.errors ?? []).toEqual([]);
          expect(valid).toBe(true);
        });

        const msg = value as {
          type?: string;
          name?: string;
          params?: unknown;
          event?: string;
          data?: unknown;
        };
        if (msg.type === 'cmd') {
          it(`value ${i} has valid command params`, () => {
            expect(validateCommandParams(msg.name!, msg.params)).toEqual({ ok: true });
          });
        }
        if (msg.type === 'event') {
          it(`value ${i} has valid event data`, () => {
            expect(validateEventData(msg.event!, msg.data).ok).toBe(true);
          });
        }
      });
    });
  }
});
