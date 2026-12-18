import { randomBytes } from 'node:crypto';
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
import { hashSecret, newToken, tokenHash } from './crypto.ts';
import { HttpError } from './errors.ts';
import { isPlainObject, mergePatch } from './merge-patch.ts';
import type { Settings } from './settings.ts';
import type { Store } from './store.ts';

const usedUp = () =>
  new HttpError(
    410,
    EnrollErrorCode.TokenExpiredOrUsed,
    'Enrollment token has expired or been used',
  );

/** Fills every field missing in `value` from `defaults`, recursively (arrays are values). */
export function withDefaults<T>(value: unknown, defaults: T): T {
  if (!isPlainObject(defaults))
    return (value === undefined ? structuredClone(defaults) : value) as T;
  const src = isPlainObject(value) ? value : {};
  const out: Record<string, unknown> = { ...src };
  for (const [key, def] of Object.entries(defaults)) out[key] = withDefaults(src[key], def);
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

export interface NewEnrollmentToken {
  /** The token's SHA-256 hash: identifies it in the API without revealing it. */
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
    const ttl = opts.ttlHours ?? 24;
    if (!(ttl > 0 && ttl <= 24 * 30))
      throw new HttpError(400, 'invalid_request', 'ttlHours must be 1–720');
    const maxUses = opts.maxUses ?? 1;
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100) {
      throw new HttpError(400, 'invalid_request', 'maxUses must be 1–100');
    }
    const token = newToken('pk_enr_');
    const id = tokenHash(token);
    const expiresAt = new Date(Date.now() + ttl * 3_600_000).toISOString();
    this.store.insertEnrollmentToken({
      tokenHash: id,
      expiresAt,
      maxUses,
      label: opts.label,
      platform: opts.platform,
    });
    return { id, token, expiresAt };
  }

  /** Exchanges an enrollment token for device credentials (docs/02-protocol.md §1.1). */
  async enroll(req: EnrollRequest): Promise<{ deviceId: string; deviceSecret: string }> {
    const hash = tokenHash(req.enrollmentToken);
    const token = this.store.getEnrollmentToken(hash);
    if (!token) throw new HttpError(401, EnrollErrorCode.InvalidToken, 'Unknown enrollment token');
    if (token.platform !== req.platform) {
      throw new HttpError(
        401,
        EnrollErrorCode.InvalidToken,
        `This token is for ${token.platform} devices`,
      );
    }
    if (Date.parse(token.expiresAt) < Date.now() || token.useCount >= token.maxUses) {
      throw usedUp();
    }
    const deviceId = `dev_${ulid()}`;
    const deviceSecret = randomBytes(32).toString('base64');
    const secretHash = await hashSecret(deviceSecret);
    const name = req.name ?? token.label ?? deviceId;
    const config = withDefaults<DeviceConfig>(
      {
        name,
        timezone: this.settings.defaultTimezone,
        location: this.settings.defaultLocation,
        kiosk: { url: `${this.settings.publicUrl}/welcome` },
      },
      DEFAULT_CONFIG,
    );
    this.store.transaction(() => {
      // Re-check inside the transaction so two devices can't both use the last use.
      const fresh = this.store.getEnrollmentToken(hash)!;
      if (fresh.useCount >= fresh.maxUses) {
        throw usedUp();
      }
      this.store.insertDevice({
        id: deviceId,
        name,
        platform: req.platform,
        model: req.hardware.model,
        serial: req.hardware.serial,
        secretHash,
        agentVersion: req.agentVersion,
      });
      this.store.putConfig(deviceId, 1, config);
      this.store.useEnrollmentToken(hash, deviceId);
    });
    this.store.audit({
      actor: 'enrollment',
      deviceId,
      action: 'device.enroll',
      params: { label: token.label, platform: req.platform, hardware: req.hardware },
    });
    return { deviceId, deviceSecret };
  }

  createApiToken(name: string): { id: string; token: string } {
    if (!name.trim()) throw new HttpError(400, 'invalid_request', 'name is required');
    const id = `tok_${ulid()}`;
    const token = newToken('pk_api_');
    this.store.insertApiToken(id, name.trim(), tokenHash(token));
    return { id, token };
  }
}
