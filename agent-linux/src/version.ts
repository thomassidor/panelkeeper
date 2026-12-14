/** Replaced by the build with the full version, e.g. `0.3.0-ba3c5ad` (scripts/bundle.ts). */
declare const __PK_AGENT_VERSION__: string | undefined;

export const BASE_VERSION = '0.3.0';

/** The Linux agent's version, reported in `hello`. */
export const AGENT_VERSION =
  typeof __PK_AGENT_VERSION__ === 'string' ? __PK_AGENT_VERSION__ : `${BASE_VERSION}-dev`;
