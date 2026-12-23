import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  DEFAULT_CONFIG,
  ulid,
  type DeviceConfig,
  type DeviceState,
  type HelloMessage,
  type Platform,
} from '@panelkeeper/protocol';
import { createTokens, type Tokens } from 'keeperkit/auth';
import { withDefaults } from './devices.ts';

/** One migration per schema version. Append only; never edit a shipped migration. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    model TEXT,
    serial TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    secret_hash TEXT NOT NULL,
    agent_version TEXT,
    protocol INTEGER,
    capabilities TEXT NOT NULL DEFAULT '[]',
    hello TEXT
  );
  CREATE TABLE device_state (
    device_id TEXT PRIMARY KEY REFERENCES devices(id),
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE device_config (
    device_id TEXT PRIMARY KEY REFERENCES devices(id),
    version INTEGER NOT NULL,
    config TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    applied_version INTEGER,
    apply_errors TEXT
  );
  CREATE TABLE enrollment_tokens (
    token_hash TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    max_uses INTEGER NOT NULL DEFAULT 1,
    use_count INTEGER NOT NULL DEFAULT 0,
    used_at TEXT,
    used_by_device_id TEXT,
    label TEXT NOT NULL,
    platform TEXT NOT NULL
  );
  CREATE TABLE api_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  );
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    version TEXT NOT NULL,
    filename TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    signature TEXT NOT NULL,
    size INTEGER NOT NULL,
    uploaded_at TEXT NOT NULL
  );
  CREATE TABLE deployments (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id),
    device_id TEXT NOT NULL REFERENCES devices(id),
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    finished_at TEXT,
    error TEXT
  );
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    actor TEXT NOT NULL,
    device_id TEXT,
    action TEXT NOT NULL,
    params TEXT,
    result TEXT
  );
  CREATE INDEX audit_device ON audit_log(device_id, id);
  `,
  // Deleting an artifact removes its file; the row stays, because deployments refer to it.
  `
  ALTER TABLE artifacts ADD COLUMN deleted_at TEXT;
  CREATE INDEX deployment_device ON deployments(device_id);
  `,
  // What is set on the admin page for the controller as a whole.
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  // API and enrollment tokens move to keeperkit's tokens table (createTokens); their hashes are the
  // same SHA-256, so every token keeps working. A deleted enrollment token is a revoked one now.
  `
  CREATE TABLE tokens (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, scope TEXT, subject TEXT,
    token_hash TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT, expires_at TEXT,
    max_uses INTEGER, use_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT, revoked_at TEXT,
    used_by_device_id TEXT
  );
  CREATE UNIQUE INDEX tokens_hash ON tokens(token_hash);
  CREATE INDEX tokens_kind ON tokens(kind, subject);
  INSERT INTO tokens (kind, name, token_hash, created_at, created_by, last_used_at, revoked_at)
    SELECT 'api', name, token_hash, created_at, 'admin', last_used_at, revoked_at
    FROM api_tokens ORDER BY created_at;
  INSERT INTO tokens (kind, name, scope, token_hash, created_at, expires_at, max_uses, use_count,
      last_used_at, used_by_device_id)
    SELECT 'enroll', label, platform, token_hash, created_at, expires_at, max_uses, use_count,
      used_at, used_by_device_id
    FROM enrollment_tokens ORDER BY created_at;
  DROP TABLE api_tokens;
  DROP TABLE enrollment_tokens;
  `,
];

/**
 * The kinds of keeperkit tokens: API tokens, the setup codes (enrollment tokens) panels enroll with,
 * and the one-time codes of the tablet tool (Decision 41), whose subject is its job as JSON.
 */
const TOKEN_KINDS = {
  api: { prefix: 'pk_api_' },
  enroll: { prefix: 'pk_enr_', scopes: ['linux', 'android'] },
  tool: { prefix: 'pk_tool_', hours: 24, maxUses: 1 },
};

export const CLOCKS = ['auto', '12h', '24h'] as const;
export type Clock = (typeof CLOCKS)[number];

export interface DeviceRow {
  id: string;
  name: string;
  platform: Platform;
  model: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  secretHash: string;
  agentVersion: string | null;
  protocol: number | null;
  capabilities: string[];
  hello: HelloMessage | null;
}

export interface ConfigRow {
  version: number;
  config: DeviceConfig;
  updatedAt: string;
  appliedVersion: number | null;
  applyErrors: { path: string; message: string }[] | null;
}

export interface EnrollmentTokenRow {
  id: string;
  label: string;
  platform: Platform;
  createdAt: string;
  expiresAt: string;
  maxUses: number;
  useCount: number;
  usedAt: string | null;
  usedByDeviceId: string | null;
  active: boolean;
}

export interface ApiTokenRow {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ArtifactRow {
  id: string;
  platform: Platform;
  version: string;
  filename: string;
  /** Hex. */
  sha256: string;
  /** Base64. */
  signature: string;
  size: number;
  uploadedAt: string;
}

export type DeploymentStatus = 'pending' | 'sent' | 'done' | 'failed' | 'cancelled';
/** A deployment that has not ended yet: waiting for the tablet, or sent to it. */
export const isOpen = (status: DeploymentStatus) => status === 'pending' || status === 'sent';

export interface DeploymentRow {
  id: string;
  artifactId: string;
  /** The artifact's version. */
  version: string;
  deviceId: string;
  status: DeploymentStatus;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
}

export interface AuditEntry {
  id: number;
  ts: string;
  actor: string;
  deviceId: string | null;
  action: string;
  params: unknown;
  result: unknown;
}

type Row = Record<string, SQLInputValue>;
const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
/** Columns are declared TEXT; node:sqlite's types include blobs, which we never store. */
const str = (v: SQLInputValue | undefined): string => v as string;
const parse = <T>(v: SQLInputValue | undefined): T =>
  (v === null || v === undefined ? null : JSON.parse(str(v))) as T;
const now = () => new Date().toISOString();
const DEPLOYMENTS =
  'SELECT d.*, a.version FROM deployments d JOIN artifacts a ON a.id = d.artifact_id';

/** The audit log keeps at most this many entries, none older than a year (Decision 35). */
const AUDIT_KEEP_ENTRIES = 200_000;
const AUDIT_KEEP_DAYS = 365;
const AUDIT_PRUNE_EVERY = 1000;

/** All persistent state, in one SQLite file (`<dataDir>/panelkeeper.db`). */
export class Store {
  readonly db: DatabaseSync;
  /** API and enrollment tokens (keeperkit's `createTokens`, kinds in `TOKEN_KINDS`). */
  readonly tokens: Tokens;
  private auditsSincePrune = 0;

  constructor(dataDir: string) {
    if (dataDir === ':memory:') {
      this.db = new DatabaseSync(':memory:');
    } else {
      mkdirSync(dataDir, { recursive: true });
      this.db = new DatabaseSync(join(dataDir, 'panelkeeper.db'));
      this.db.exec('PRAGMA journal_mode = WAL');
    }
    this.db.exec('PRAGMA foreign_keys = ON');
    this.migrate();
    this.tokens = createTokens(this.db, { kinds: TOKEN_KINDS });
    this.pruneAudit();
  }

  close(): void {
    this.db.close();
  }

  /**
   * Writes a consistent copy of the database to `<dir>/panelkeeper-<date>.db` and keeps the newest
   * `keep` copies. File-level backups of a live WAL database can be torn; these can't.
   */
  backup(dir: string, keep = 7, date = new Date()): string {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `panelkeeper-${date.toISOString().slice(0, 10)}.db`);
    rmSync(file, { force: true });
    this.db.prepare('VACUUM INTO ?').run(file);
    const old = readdirSync(dir)
      .filter((f) => /^panelkeeper-\d{4}-\d{2}-\d{2}\.db$/.test(f))
      .sort()
      .reverse()
      .slice(keep);
    for (const f of old) rmSync(join(dir, f), { force: true });
    return file;
  }

  private migrate(): void {
    const current = Number((this.db.prepare('PRAGMA user_version').get() as Row).user_version);
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.transaction(() => {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ------------------------------------------------------------------ devices

  insertDevice(d: {
    id: string;
    name: string;
    platform: Platform;
    model: string | null;
    serial: string | null;
    secretHash: string;
    agentVersion: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO devices (id, name, platform, model, serial, created_at, secret_hash, agent_version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(d.id, d.name, d.platform, d.model, d.serial, now(), d.secretHash, d.agentVersion);
  }

  private toDevice(r: Row): DeviceRow {
    return {
      id: str(r.id),
      name: str(r.name),
      platform: r.platform as Platform,
      model: r.model as string | null,
      lastSeenAt: r.last_seen_at as string | null,
      revokedAt: r.revoked_at as string | null,
      secretHash: str(r.secret_hash),
      agentVersion: r.agent_version as string | null,
      protocol: r.protocol === null ? null : Number(r.protocol),
      capabilities: parse<string[]>(r.capabilities) ?? [],
      hello: parse<HelloMessage | null>(r.hello),
    };
  }

  /** Replaces a device's stored secret hash (an argon2 one, by its SHA-256: Decision 30). */
  setDeviceSecretHash(id: string, secretHash: string): void {
    this.db.prepare('UPDATE devices SET secret_hash = ? WHERE id = ?').run(secretHash, id);
  }

  getDevice(id: string): DeviceRow | null {
    const r = this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toDevice(r) : null;
  }

  /** Every device that is not revoked, by name. */
  listDevices(): DeviceRow[] {
    const sql = 'SELECT * FROM devices WHERE revoked_at IS NULL ORDER BY name';
    return (this.db.prepare(sql).all() as Row[]).map((r) => this.toDevice(r));
  }

  recordHello(id: string, hello: HelloMessage): void {
    this.db
      .prepare(
        `UPDATE devices SET agent_version = ?, protocol = ?, capabilities = ?, hello = ?, last_seen_at = ?
         WHERE id = ?`,
      )
      .run(hello.agentVersion, hello.protocol, json(hello.capabilities), json(hello), now(), id);
  }

  touchDevice(id: string): void {
    this.db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now(), id);
  }

  renameDevice(id: string, name: string): void {
    this.db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(name, id);
  }

  revokeDevice(id: string): void {
    this.db
      .prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(now(), id);
  }

  // ------------------------------------------------------------------ state & config

  getState(id: string): DeviceState | null {
    const r = this.db.prepare('SELECT state FROM device_state WHERE device_id = ?').get(id) as
      Row | undefined;
    return r ? parse<DeviceState>(r.state) : null;
  }

  putState(id: string, state: DeviceState): void {
    this.db
      .prepare(
        `INSERT INTO device_state (device_id, state, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      )
      .run(id, json(state), now());
  }

  getConfig(id: string): ConfigRow | null {
    const r = this.db.prepare('SELECT * FROM device_config WHERE device_id = ?').get(id) as
      Row | undefined;
    if (!r) return null;
    return {
      version: Number(r.version),
      // It may be from before a field existed.
      config: withDefaults(parse<DeviceConfig>(r.config), DEFAULT_CONFIG),
      updatedAt: str(r.updated_at),
      appliedVersion: r.applied_version === null ? null : Number(r.applied_version),
      applyErrors: parse(r.apply_errors),
    };
  }

  putConfig(id: string, version: number, config: DeviceConfig): void {
    this.db
      .prepare(
        `INSERT INTO device_config (device_id, version, config, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET version = excluded.version, config = excluded.config,
           updated_at = excluded.updated_at`,
      )
      .run(id, version, json(config), now());
  }

  recordConfigApplied(
    id: string,
    version: number,
    errors: { path: string; message: string }[],
  ): void {
    this.db
      .prepare('UPDATE device_config SET applied_version = ?, apply_errors = ? WHERE device_id = ?')
      .run(version, errors.length ? json(errors) : null, id);
  }

  // ------------------------------------------------------------------ enrollment tokens

  /** Enrollment tokens not deleted, newest first. */
  listEnrollmentTokens(): EnrollmentTokenRow[] {
    return this.tokens.list({ kind: 'enroll' }).map((t) => ({
      id: String(t.id),
      label: t.name,
      platform: t.scope as Platform,
      createdAt: t.createdAt,
      expiresAt: t.expiresAt!,
      maxUses: t.maxUses!,
      useCount: t.useCount,
      usedAt: t.lastUsedAt,
      usedByDeviceId: (t.row.used_by_device_id as string | null) ?? null,
      active: t.active,
    }));
  }

  /** An enrollment token's row by the hash of its token, deleted or not: to say why one was refused. */
  enrollmentTokenByHash(hash: string): { platform: Platform; revoked: boolean } | null {
    const r = this.db
      .prepare("SELECT scope, revoked_at FROM tokens WHERE kind = 'enroll' AND token_hash = ?")
      .get(hash) as Row | undefined;
    return r ? { platform: r.scope as Platform, revoked: r.revoked_at !== null } : null;
  }

  /** Notes the device an enrollment token last enrolled. */
  setEnrolledDevice(tokenId: number, deviceId: string): void {
    this.db.prepare('UPDATE tokens SET used_by_device_id = ? WHERE id = ?').run(deviceId, tokenId);
  }

  /** Deletes a token so it can't enroll anything; returns what it was, or null if unknown. */
  deleteEnrollmentToken(id: string): EnrollmentTokenRow | null {
    const token = this.listEnrollmentTokens().find((t) => t.id === id) ?? null;
    if (token) this.tokens.revoke(Number(id));
    return token;
  }

  // ------------------------------------------------------------------ API tokens

  listApiTokens(): ApiTokenRow[] {
    return this.tokens.list({ kind: 'api', includeRevoked: true }).map((t) => ({
      id: String(t.id),
      name: t.name,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      revokedAt: t.revokedAt,
    }));
  }

  /** Stops an API token working; false if there is no such live token. */
  revokeApiToken(id: string): boolean {
    const t = /^\d+$/.test(id) ? this.tokens.get(Number(id)) : null;
    if (!t || t.kind !== 'api' || t.revokedAt) return false;
    this.tokens.revoke(t.id);
    return true;
  }

  // ------------------------------------------------------------------ updates

  insertArtifact(a: Omit<ArtifactRow, 'uploadedAt'>): void {
    this.db
      .prepare(
        `INSERT INTO artifacts (id, platform, version, filename, sha256, signature, size, uploaded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.id, a.platform, a.version, a.filename, a.sha256, a.signature, a.size, now());
  }

  getArtifact(id: string): ArtifactRow | null {
    const r = this.db
      .prepare('SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL')
      .get(id) as Row | undefined;
    return r ? this.toArtifact(r) : null;
  }

  /** Newest first. */
  listArtifacts(): ArtifactRow[] {
    return (
      this.db
        .prepare(
          'SELECT * FROM artifacts WHERE deleted_at IS NULL ORDER BY uploaded_at DESC, id DESC',
        )
        .all() as Row[]
    ).map((r) => this.toArtifact(r));
  }

  deleteArtifact(id: string): void {
    this.db.prepare('UPDATE artifacts SET deleted_at = ? WHERE id = ?').run(now(), id);
  }

  private toArtifact(r: Row): ArtifactRow {
    return {
      id: str(r.id),
      platform: r.platform as Platform,
      version: str(r.version),
      filename: str(r.filename),
      sha256: str(r.sha256),
      signature: str(r.signature),
      size: Number(r.size),
      uploadedAt: str(r.uploaded_at),
    };
  }

  insertDeployment(artifactId: string, deviceId: string): DeploymentRow {
    const id = ulid();
    this.db
      .prepare(
        `INSERT INTO deployments (id, artifact_id, device_id, status, created_at)
         VALUES (?, ?, ?, 'pending', ?)`,
      )
      .run(id, artifactId, deviceId, now());
    return this.getDeployment(id)!;
  }

  updateDeployment(id: string, status: DeploymentStatus, error: string | null): void {
    const finished = isOpen(status) ? null : now();
    this.db
      .prepare('UPDATE deployments SET status = ?, error = ?, finished_at = ? WHERE id = ?')
      .run(status, error, finished, id);
  }

  getDeployment(id: string): DeploymentRow | null {
    const r = this.db.prepare(`${DEPLOYMENTS} WHERE d.id = ?`).get(id) as Row | undefined;
    return r ? this.toDeployment(r) : null;
  }

  /** The most recent deployment to a device. */
  latestDeployment(deviceId: string): DeploymentRow | null {
    const r = this.db
      .prepare(`${DEPLOYMENTS} WHERE d.device_id = ? ORDER BY d.rowid DESC LIMIT 1`)
      .get(deviceId) as Row | undefined;
    return r ? this.toDeployment(r) : null;
  }

  /** The last 200, newest first. */
  listDeployments(): DeploymentRow[] {
    const rows = this.db.prepare(`${DEPLOYMENTS} ORDER BY d.rowid DESC LIMIT 200`).all();
    return (rows as Row[]).map((r) => this.toDeployment(r));
  }

  /** Every deployment that has not ended (see {@link isOpen}), however old. */
  openDeployments(): DeploymentRow[] {
    const rows = this.db
      .prepare(`${DEPLOYMENTS} WHERE d.status IN ('pending', 'sent') ORDER BY d.rowid`)
      .all();
    return (rows as Row[]).map((r) => this.toDeployment(r));
  }

  private toDeployment(r: Row): DeploymentRow {
    return {
      id: str(r.id),
      artifactId: str(r.artifact_id),
      version: str(r.version),
      deviceId: str(r.device_id),
      status: r.status as DeploymentStatus,
      createdAt: str(r.created_at),
      finishedAt: r.finished_at as string | null,
      error: r.error as string | null,
    };
  }

  // ------------------------------------------------------------------ settings

  private setting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      Row | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  }

  private saveSetting(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }

  /** How the admin page writes times; `auto` is as the browser does. */
  get clock(): Clock {
    const value = this.setting('clock');
    return CLOCKS.find((c) => c === value) ?? 'auto';
  }

  set clock(value: Clock) {
    this.saveSetting('clock', value);
  }

  /**
   * The certificate of the last Android app that was deleted (as `apkSignatureChecksum` gives it):
   * with no app left to compare with, tablets still take only updates signed with it.
   */
  get androidCertificate(): string | null {
    return this.setting('androidCertificate');
  }

  set androidCertificate(value: string) {
    this.saveSetting('androidCertificate', value);
  }

  /** The hash of the admin password chosen in the browser (Decision 40). */
  get adminPasswordHash(): string | null {
    return this.setting('adminPasswordHash');
  }

  /** null forgets it: the next start asks for a new one, with a one-time code. */
  set adminPasswordHash(value: string | null) {
    if (value === null) this.db.exec("DELETE FROM settings WHERE key = 'adminPasswordHash'");
    else this.saveSetting('adminPasswordHash', value);
  }

  /** The public key updates must be signed with, as the tablet tool sent it (Decision 20). */
  get updateKey(): string | null {
    return this.setting('updateKey');
  }

  set updateKey(value: string) {
    this.saveSetting('updateKey', value);
  }

  // ------------------------------------------------------------------ audit

  audit(e: {
    actor: string;
    deviceId?: string | null;
    action: string;
    params?: unknown;
    result?: unknown;
  }): void {
    this.db
      .prepare(
        'INSERT INTO audit_log (ts, actor, device_id, action, params, result) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(now(), e.actor, e.deviceId ?? null, e.action, json(e.params), json(e.result));
    if (++this.auditsSincePrune >= AUDIT_PRUNE_EVERY) this.pruneAudit();
  }

  /** Keeps the newest entries of the last year (Decision 35): remote touch adds one per tap. */
  pruneAudit(keep = AUDIT_KEEP_ENTRIES, maxAgeDays = AUDIT_KEEP_DAYS): void {
    this.auditsSincePrune = 0;
    const cutoff = new Date(Date.now() - maxAgeDays * 86_400_000).toISOString();
    this.db
      .prepare('DELETE FROM audit_log WHERE ts < ? OR id <= (SELECT MAX(id) FROM audit_log) - ?')
      .run(cutoff, keep);
  }

  listAudit(opts: { deviceId?: string; limit?: number } = {}): AuditEntry[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 1000);
    const rows = (
      opts.deviceId
        ? this.db
            .prepare('SELECT * FROM audit_log WHERE device_id = ? ORDER BY id DESC LIMIT ?')
            .all(opts.deviceId, limit)
        : this.db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit)
    ) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      ts: str(r.ts),
      actor: str(r.actor),
      deviceId: r.device_id as string | null,
      action: str(r.action),
      params: parse(r.params),
      result: parse(r.result),
    }));
  }
}
