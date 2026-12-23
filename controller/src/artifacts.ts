import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  UPDATE_HEADER_MAX_BYTES,
  decodeUpdateHeader,
  formatPublicKey,
  parsePublicKey,
  ulid,
  verifyUpdate,
  type UpdateHeader,
} from '@panelkeeper/protocol';
import { apkSignatureChecksum } from './apk.ts';
import { HttpError } from './errors.ts';
import type { Settings } from './settings.ts';
import type { ArtifactRow, Store } from './store.ts';

/** Before there is an update key: nothing can be installed, nor a tablet set up. */
export const NO_KEY =
  'there is no update key yet: make the tablet software first, with the command on the Updates page (or set PK_ARTIFACT_PUBLIC_KEY)';

const MAX_BYTES = 512 * 1024 * 1024;

const invalid = (message: string) => new HttpError(400, 'invalid_update', message);

/** Signed updates (docs/03-controller.md §3): checked on upload, kept in `<dataDir>/artifacts`. */
export class Artifacts {
  private readonly store: Store;
  private readonly settings: Settings;
  private readonly dir: string;
  private readonly temporary: boolean;

  constructor(store: Store, settings: Settings) {
    this.store = store;
    this.settings = settings;
    this.temporary = settings.dataDir === ':memory:';
    this.dir = this.temporary
      ? mkdtempSync(join(tmpdir(), 'panelkeeper-artifacts-'))
      : join(settings.dataDir, 'artifacts');
    mkdirSync(this.dir, { recursive: true });
  }

  close(): void {
    if (this.temporary) rmSync(this.dir, { recursive: true, force: true });
  }

  /** The public key updates must be signed with: the setting, else what the tool sent, else ''. */
  get updateKey(): string {
    return this.settings.artifactPublicKey || (this.store.updateKey ?? '');
  }

  /**
   * Trusts the key the tablet tool signs with. Only the first one: tablets keep the key they were
   * set up with, so another one would leave them without updates (Decision 20).
   */
  trustKey(key: string): void {
    const parsed = parsePublicKey(key);
    if (!parsed) throw new HttpError(400, 'invalid_request', 'not an ed25519:<base64> public key');
    const known = parsePublicKey(this.updateKey);
    if (!known) this.store.updateKey = formatPublicKey(parsed);
    else if (!known.equals(parsed))
      throw new HttpError(
        409,
        'other_key',
        'the controller already trusts another update key, and so do its tablets',
      );
  }

  path(a: ArtifactRow): string {
    return join(this.dir, a.id);
  }

  /** The Android app that new tablets install: the newest one. */
  androidApp(): ArtifactRow | undefined {
    return this.store.listArtifacts().find((a) => a.platform === 'android');
  }

  /** What a provisioning QR code must say about that app's signature; empty without an app. */
  async androidSignatureChecksum(): Promise<string> {
    const app = this.androidApp();
    return app ? apkSignatureChecksum(this.path(app)) : '';
  }

  /** Reads a `.pkupdate` file (header line + artifact) and stores it if its signature is good. */
  async upload(body: Readable): Promise<ArtifactRow> {
    const key = this.updateKey;
    if (!parsePublicKey(key)) {
      body.resume();
      throw new HttpError(409, 'no_signing_key', NO_KEY);
    }
    const id = ulid();
    const file = join(this.dir, id);
    const partial = `${file}.partial`;
    try {
      const header = await this.receive(body, partial);
      if (!verifyUpdate(header.sha256, header.signature, key)) {
        throw new HttpError(400, 'bad_signature', 'this update was not signed with your key');
      }
      if (header.platform === 'android') await this.checkApp(partial);
      const { platform, version, size, sha256, signature } = header;
      const ext = platform === 'linux' ? 'tar.gz' : 'apk';
      const filename = `panelkeeper-${platform}-${version}.${ext}`;
      // No await between this check and the insert, so two uploads can't both pass it.
      if (this.store.listArtifacts().some((a) => a.platform === platform && a.version === version))
        throw new HttpError(409, 'exists', `${platform} ${version} has already been uploaded`);
      const row = { id, platform, version, filename, sha256, signature, size };
      this.store.insertArtifact(row);
      try {
        await rename(partial, file);
      } catch (err) {
        this.store.deleteArtifact(id);
        throw err;
      }
      return this.store.getArtifact(id)!;
    } finally {
      await rm(partial, { force: true });
    }
  }

  /** The certificate an Android app must be signed with; empty while any will do. */
  async androidCertificate(): Promise<string> {
    return (await this.androidSignatureChecksum()) || (this.certificateOnPanels() ?? '');
  }

  /** Refuses an app that tablets would refuse, or that isn't one. */
  private async checkApp(file: string): Promise<void> {
    const checksum = await apkSignatureChecksum(file).catch(() => {
      throw invalid('the Android app in it is not signed');
    });
    const current = await this.androidCertificate();
    if (current && checksum !== current)
      throw new HttpError(
        409,
        'other_certificate',
        'this app is signed with another key than the last one, so no tablet would install it',
      );
  }

  /** What the Android panels' app was signed with, as far as is known once every app is deleted. */
  private certificateOnPanels(): string | null {
    const panels = this.store.listDevices().some((d) => d.platform === 'android');
    return panels ? this.store.androidCertificate : null;
  }

  async delete(a: ArtifactRow): Promise<void> {
    if (a.platform === 'android') {
      const certificate = await apkSignatureChecksum(this.path(a)).catch(() => null);
      if (certificate) this.store.androidCertificate = certificate;
    }
    this.store.deleteArtifact(a.id);
    await rm(this.path(a), { force: true });
  }

  private async receive(body: Readable, partial: string): Promise<UpdateHeader> {
    const out = await open(partial, 'wx');
    try {
      const hash = createHash('sha256');
      let size = 0;
      let header: UpdateHeader | null = null;
      let head: Buffer | null = Buffer.alloc(0); // the header line so far; null once read
      for await (const chunk of body as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BYTES) throw new HttpError(413, 'too_large', 'the file is too large');
        let data = chunk;
        if (head) {
          head = Buffer.concat([head, chunk]);
          const end = head.indexOf(10);
          if (end < 0 && head.length < UPDATE_HEADER_MAX_BYTES) continue;
          if (end >= 0 && end < UPDATE_HEADER_MAX_BYTES)
            header = decodeUpdateHeader(head.toString('utf8', 0, end));
          data = head.subarray(end + 1);
          size = data.length;
          head = null;
        }
        // Not an update: read the rest anyway, or the browser reports a network error instead.
        if (!header) continue;
        hash.update(data);
        await out.write(data);
      }
      if (!header) throw invalid('that is not a Panelkeeper update (.pkupdate)');
      if (size !== header.size || hash.digest('hex') !== header.sha256)
        throw invalid('the file is damaged or incomplete');
      return header;
    } finally {
      await out.close();
    }
  }
}
