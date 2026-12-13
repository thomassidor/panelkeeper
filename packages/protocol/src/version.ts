/** Current wire protocol version. Bump only on breaking changes (see docs/02-protocol.md §8). */
export const PROTOCOL_VERSION = 1;

/** The protocol versions the controller accepts. Only the current one exists so far (§8). */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [PROTOCOL_VERSION];
