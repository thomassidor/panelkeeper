import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { FrameKind, type MediaFrame } from '@panelkeeper/protocol';
import type { AgentHub, Logger } from '../src/hub.ts';
import { MediaRelay } from '../src/media.ts';
import type { Settings } from '../src/settings.ts';

const settings = { timing: { snapshotCacheMs: 0 } } as unknown as Settings;
const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

const frame = (id: string, bytes = 4): MediaFrame => ({
  kind: FrameKind.Screen,
  id,
  capturedAt: 1,
  payload: new Uint8Array(bytes),
});

/** A hub whose `command` waits until the test answers it. */
function fakeHub() {
  const hub = new EventEmitter() as EventEmitter & {
    answer?: (data: Record<string, unknown>) => void;
  };
  Object.assign(hub, {
    command: () =>
      new Promise((resolve) => {
        hub.answer = (data) => resolve({ ok: true, data });
      }),
  });
  return hub;
}

const held = (relay: MediaRelay) =>
  (relay as unknown as { oneShot: Map<string, unknown> }).oneShot.size;

describe('media relay one-shot frames', () => {
  it('drops frames a device sends while no capture is waiting for one', () => {
    const hub = fakeHub();
    const relay = new MediaRelay(hub as unknown as AgentHub, settings, log);
    for (let i = 0; i < 50; i++) hub.emit('frame', 'dev1', frame(`f${i}`));
    expect(held(relay)).toBe(0);
  });

  it('keeps only a few frames per device while a capture waits', async () => {
    const hub = fakeHub();
    const relay = new MediaRelay(hub as unknown as AgentHub, settings, log);
    const shot = relay.snapshot('dev1', 'screen', {}, 'test');
    for (let i = 0; i < 50; i++) hub.emit('frame', 'dev1', frame(`f${i}`));
    expect(held(relay)).toBeLessThanOrEqual(4);
    hub.emit('frame', 'dev1', frame('real', 8));
    hub.answer!({ mediaId: 'real' });
    expect((await shot).jpeg.length).toBe(8);
  });
});

describe('media relay streams', () => {
  it('ends a camera stream that brings no pictures any more, but not a still screen', async () => {
    const sent: string[] = [];
    const hub = Object.assign(new EventEmitter(), {
      command: (_id: string, name: string) => (sent.push(name), Promise.resolve({ ok: true })),
      sendKeepalive: () => undefined,
      isOnline: () => true,
    });
    const timing = { streamKeepaliveIntervalMs: 10, cameraStallMs: 100, streamIdleStopMs: 10 };
    const relay = new MediaRelay(hub as unknown as AgentHub, { timing } as Settings, log);
    const ended: string[] = [];
    for (const source of ['camera', 'screen'] as const)
      await relay.watch(
        'dev1',
        source,
        {},
        () => undefined,
        () => ended.push(source),
        'test',
      );
    const id = relay.activeStreams().find((s) => s.source === 'camera')!.streamId;
    for (let i = 0; i < 10; i++) {
      hub.emit('frame', 'dev1', { ...frame(id), kind: FrameKind.Camera });
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(ended).toEqual([]); // as long as they come
    await new Promise((r) => setTimeout(r, 250));
    expect(ended).toEqual(['camera']);
    expect(sent).toContain('camera.stream.stop');
    expect(relay.activeStreams().map((s) => s.source)).toEqual(['screen']);
    relay.close();
  });
});

describe('media relay snapshot cache', () => {
  it('keeps no picture past its expiry', async () => {
    const hub = fakeHub();
    const relay = new MediaRelay(hub as unknown as AgentHub, settings, log);
    for (let width = 100; width < 110; width++) {
      const shot = relay.snapshot('dev1', 'screen', { maxWidth: width }, 'test');
      hub.emit('frame', 'dev1', frame(`w${width}`));
      hub.answer!({ mediaId: `w${width}` });
      await shot;
    }
    // snapshotCacheMs is 0 here, so only the newest can still be in the cache.
    expect((relay as unknown as { cache: Map<string, unknown> }).cache.size).toBeLessThanOrEqual(1);
  });
});
