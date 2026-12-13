/** Current wire protocol version. Bump only on breaking changes (see docs/02-protocol.md §8). */
export const PROTOCOL_VERSION = 1;

/** The controller accepts agents speaking the current and the previous protocol version. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [PROTOCOL_VERSION];
