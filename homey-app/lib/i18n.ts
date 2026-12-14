/** Homey's `__`: a text from locales/*.json in the user's language, with `__tag__`s filled in. */
export type Translate = (key: string, tags?: Record<string, string | number>) => string;

/**
 * The Translate for the `homey` of an app, driver, device or API request: Homey's `__`, looked up
 * when it is called, since an app gets its `homey` only after its fields are made.
 */
export function translator(owner: {
  homey: { __(key: string, tags?: object): string };
}): Translate {
  return (key, tags) => owner.homey.__(key, tags);
}

/** An error to show in Homey: `key` is its text in locales/*.json. */
export class Translatable extends Error {
  readonly key: string;
  readonly tags: Record<string, string | number>;

  constructor(key: string, tags: Record<string, string | number> = {}) {
    super(key);
    this.key = key;
    this.tags = tags;
  }
}

/** The error in the user's language, if it is a Translatable; otherwise as it is. */
export function translated(err: unknown, t: Translate): unknown {
  return err instanceof Translatable ? new Error(t(err.key, err.tags), { cause: err }) : err;
}
