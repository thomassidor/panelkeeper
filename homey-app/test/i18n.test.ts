// Every text people see is in English, Dutch, German and Danish, with the same __tags__.
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const LANGS = ['nl', 'de', 'da'];
const read = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const tags = (text: string) => (text.match(/__\w+__|\[\[\w+\]\]|!\{\{/g) ?? []).sort();

/** Every translation object ({ en, nl, … }) in a compose file, with where it is. */
function texts(value: unknown, at: string, out: [string, Record<string, unknown>][] = []) {
  if (Array.isArray(value)) value.forEach((v, i) => texts(v, `${at}[${i}]`, out));
  else if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if ('en' in o && Object.keys(o).every((k) => k === 'en' || LANGS.includes(k)))
      out.push([at, o]);
    else for (const [k, v] of Object.entries(o)) texts(v, `${at}.${k}`, out);
  }
  return out;
}

describe('translations', () => {
  const compose = [
    '.homeycompose/app.json',
    ...readdirSync(new URL('../.homeycompose/capabilities', import.meta.url)).map(
      (f) => `.homeycompose/capabilities/${f}`,
    ),
    ...['driver.compose.json', 'driver.flow.compose.json', 'driver.settings.compose.json'].map(
      (f) => `drivers/panel/${f}`,
    ),
    'widgets/panels/widget.compose.json',
  ];

  it.each(compose)('%s has every text in every language', (file) => {
    for (const [at, text] of texts(read(file), file)) {
      for (const lang of LANGS) {
        expect(text[lang], `${at}.${lang}`).toBeDefined();
        if (typeof text.en === 'string')
          expect(tags(text[lang] as string), `${at}.${lang}`).toEqual(tags(text.en));
      }
    }
  });

  it.each(LANGS)('locales/%s.json has every text of en.json', (lang) => {
    const en = read('locales/en.json') as Record<string, Record<string, string>>;
    const other = read(`locales/${lang}.json`) as Record<string, Record<string, string>>;
    for (const [group, keys] of Object.entries(en))
      for (const [key, text] of Object.entries(keys))
        expect(tags(other[group]?.[key] ?? ''), `${group}.${key}`).toEqual(tags(text));
    for (const [group, keys] of Object.entries(en))
      for (const key of Object.keys(keys))
        expect(other[group]?.[key], `${group}.${key}`).toBeTruthy();
  });
});
