import {
  DEFAULT_CONFIG,
  EnrollErrorCode,
  formatIssues,
  ulid,
  validateConfig,
  type DeviceConfig,
  type EnrollRequest,
  type Platform,
} from '@panelkeeper/protocol';
import { newDeviceSecret, secretDigest } from './crypto.ts';
import { HttpError } from './errors.ts';
import { isPlainObject, mergePatch } from './merge-patch.ts';
import type { Settings } from './settings.ts';
import type { Store } from './store.ts';

/**
 * Fills every field missing in `value` from `defaults`, recursively (arrays are values). Something
 * else where an object belongs stays, for the validation to refuse.
 */
export function withDefaults<T>(value: unknown, defaults: T): T {
  if (value === undefined) return structuredClone(defaults);
  if (!isPlainObject(defaults) || !isPlainObject(value)) return value as T;
  const out: Record<string, unknown> = { ...value };
  for (const [key, def] of Object.entries(defaults)) out[key] = withDefaults(value[key], def);
  return out as T;
}

/**
 * Applies a JSON merge patch to a full config. `null` resets a field to its default; the result is
 * always a complete, valid config or an `invalid_config` error.
 */
export function patchConfig(current: DeviceConfig, patch: unknown): DeviceConfig {
  if (!isPlainObject(patch))
    throw new HttpError(400, 'invalid_request', 'config patch must be a JSON object');
  const merged = withDefaults(mergePatch(current, patch), DEFAULT_CONFIG);
  const res = validateConfig(merged);
  if (!res.ok) throw new HttpError(400, 'invalid_config', formatIssues(res.errors));
  return res.value;
}

/** How long a setup code works and for how many tablets, checked: a day and one by default. */
export function setupCodeLimits(opts: { ttlHours?: unknown; maxUses?: unknown }): {
  ttlHours: number;
  maxUses: number;
} {
  const num = (v: unknown, otherwise: number) =>
    v === undefined || v === null || v === '' ? otherwise : Number(v);
  const ttlHours = num(opts.ttlHours, 24);
  if (!(ttlHours > 0 && ttlHours <= 24 * 30))
    throw new HttpError(400, 'invalid_request', 'ttlHours must be 1–720');
  const maxUses = num(opts.maxUses, 1);
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100)
    throw new HttpError(400, 'invalid_request', 'maxUses must be 1–100');
  return { ttlHours, maxUses };
}

export interface NewEnrollmentToken {
  /** Identifies the token in the API without revealing it. */
  id: string;
  token: string;
  expiresAt: string;
}

export class DeviceService {
  private readonly store: Store;
  private readonly settings: Settings;

  constructor(store: Store, settings: Settings) {
    this.store = store;
    this.settings = settings;
  }

  createEnrollmentToken(opts: {
    label: string;
    platform: Platform;
    ttlHours?: number;
    maxUses?: number;
  }): NewEnrollmentToken {
    const { ttlHours, maxUses } = setupCodeLimits(opts);
    const { token, info } = this.store.tokens.create({
      kind: 'enroll',
      name: opts.label,
      scope: opts.platform,
      hours: ttlHours,
      maxUses,
    });
    return { id: String(info.id), token, expiresAt: info.expiresAt! };
  }

  /** Exchanges an enrollment token for device credentials (docs/02-protocol.md §1.1). */
  enroll(req: EnrollRequest): { deviceId: string; deviceSecret: string } {
    const deviceId = `dev_${ulid()}`;
    const deviceSecret = newDeviceSecret();
    const label = this.store.transaction(() => {
      // One use of the token, in the same transaction as the device, so a refused device uses none.
      const token = this.store.tokens.consume(req.enrollmentToken, {
        kind: 'enroll',
        scope: req.platform,
      });
      if (!token) throw this.refusal(req);
      const name = req.name ?? token.name;
      this.store.insertDevice({
        id: deviceId,
        name,
        platform: req.platform,
        model: req.hardware.model,
        serial: req.hardware.serial,
        secretHash: secretDigest(deviceSecret),
        agentVersion: req.agentVersion,
      });
      this.store.putConfig(
        deviceId,
        1,
        withDefaults<DeviceConfig>(
          {
            name,
            timezone: this.settings.defaultTimezone,
            location: this.settings.defaultLocation,
            kiosk: { url: `${this.settings.publicUrl}/welcome` },
          },
          DEFAULT_CONFIG,
        ),
      );
      this.store.setEnrolledDevice(token.id, deviceId);
      return token.name;
    });
    this.store.audit({
      actor: 'enrollment',
      deviceId,
      action: 'device.enroll',
      params: { label, platform: req.platform, hardware: req.hardware },
    });
    return { deviceId, deviceSecret };
  }

  /** Why an enrollment token was refused: unknown (or deleted), for another platform, or used up. */
  private refusal(req: EnrollRequest): HttpError {
    const known = this.store.enrollmentTokenByHash(this.store.tokens.hashOf(req.enrollmentToken));
    if (!known || known.revoked)
      return new HttpError(401, EnrollErrorCode.InvalidToken, 'Unknown enrollment token');
    if (known.platform !== req.platform) {
      return new HttpError(
        401,
        EnrollErrorCode.InvalidToken,
        `This token is for ${known.platform} devices`,
      );
    }
    return new HttpError(
      410,
      EnrollErrorCode.TokenExpiredOrUsed,
      'Enrollment token has expired or been used',
    );
  }

  createApiToken(name: string): { id: string; token: string } {
    const n = name.trim();
    if (!n) throw new HttpError(400, 'invalid_request', 'name is required');
    if (n.length > 80)
      throw new HttpError(400, 'invalid_request', 'name must be at most 80 characters');
    const { token, info } = this.store.tokens.create({ kind: 'api', name: n }, 'admin');
    return { id: String(info.id), token };
  }
}
