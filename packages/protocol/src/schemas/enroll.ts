import { Type, type Static } from '@sinclair/typebox';
import { ErrorBody, Nullable, Platform } from './common.ts';

/** `POST /agent/enroll` request body (docs/02-protocol.md §1.1). */
export const EnrollRequest = Type.Object(
  {
    enrollmentToken: Type.String({ minLength: 1 }),
    platform: Platform,
    hardware: Type.Object({
      manufacturer: Nullable(Type.String()),
      model: Nullable(Type.String()),
      serial: Nullable(Type.String()),
    }),
    agentVersion: Type.String({ minLength: 1 }),
    name: Type.Optional(Type.String({ minLength: 1 })),
  },
  { $id: 'EnrollRequest', title: 'EnrollRequest' },
);
export type EnrollRequest = Static<typeof EnrollRequest>;

/** `201` response body. */
export const EnrollResponse = Type.Object(
  {
    deviceId: Type.String({ minLength: 1 }),
    deviceSecret: Type.String({ minLength: 1 }),
    artifactPublicKey: Type.String({ pattern: '^ed25519:[A-Za-z0-9+/]+={0,2}$' }),
    wsUrl: Type.String({ pattern: '^wss?://' }),
  },
  { $id: 'EnrollResponse', title: 'EnrollResponse' },
);
export type EnrollResponse = Static<typeof EnrollResponse>;

/** Error body for every non-2xx HTTP response from the controller. */
export const HttpError = Type.Object(
  { error: ErrorBody },
  { $id: 'HttpError', title: 'HttpError' },
);
export type HttpError = Static<typeof HttpError>;

export const EnrollErrorCode = {
  InvalidToken: 'invalid_token',
  TokenExpiredOrUsed: 'token_expired_or_used',
} as const;
