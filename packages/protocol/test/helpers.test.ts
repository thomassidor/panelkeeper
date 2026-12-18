import { describe, expect, it } from 'vitest';
import {
  cameraRotation,
  COMMAND_NAMES,
  Commands,
  DEFAULT_CONFIG,
  INTERLEAVING_COMMANDS,
  KNOWN_CAPABILITIES,
  MEDIA_ID_PATTERN,
  applyStatePatch,
  backoffDelayMs,
  diffState,
  emptyState,
  mediaId,
  parseAgentMessage,
  parseControllerMessage,
  ulid,
  validate,
  validateCommandParams,
  validateCommandResult,
  validateConfig,
  DeviceState,
} from '@panelkeeper/protocol';

describe('backoff', () => {
  it('doubles from 1 s and caps at 60 s', () => {
    const mid = () => 0.5; // no jitter
    expect([0, 1, 2, 3, 5, 6, 7, 20].map((a) => backoffDelayMs(a, mid))).toEqual([
      1000, 2000, 4000, 8000, 32000, 60000, 60000, 60000,
    ]);
  });
  it('applies ±20 % jitter', () => {
    expect(backoffDelayMs(0, () => 0)).toBe(800);
    expect(backoffDelayMs(6, () => 0.999999)).toBe(72000);
  });
});

describe('ids', () => {
  it('makes 26-char sortable ULIDs', () => {
    const a = ulid(1_000);
    const b = ulid(2_000);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).toBe(true);
  });
  it('makes 16-char media ids', () => {
    const id = mediaId();
    expect(id).toHaveLength(16);
    expect(id).toMatch(new RegExp(MEDIA_ID_PATTERN));
  });
});

describe('defaults and catalogue', () => {
  it('DEFAULT_CONFIG is a valid config', () => {
    const res = validateConfig(DEFAULT_CONFIG);
    expect(res.ok ? [] : res.errors).toEqual([]);
  });
  it('accepts a config from a controller that predates android.rotation', () => {
    const old = { ...DEFAULT_CONFIG, android: { ...DEFAULT_CONFIG.android } };
    delete old.android.rotation;
    expect(validateConfig(old).ok).toBe(true);
    const msg = { v: 1, ts: '2026-12-12T13:00:00Z', type: 'config', configVersion: 1, config: old };
    expect(parseControllerMessage(JSON.stringify(msg)).ok).toBe(true);
  });
  it('turns cameras by id, and accepts a config without the section', () => {
    const turned = { ...DEFAULT_CONFIG, cameras: { video0: { rotation: '180' as const } } };
    expect(validateConfig(turned).ok).toBe(true);
    const bad = { ...DEFAULT_CONFIG, cameras: { video0: { rotation: 'auto' } } };
    expect(validateConfig(bad).ok).toBe(false);
    const old: Partial<typeof DEFAULT_CONFIG> = { ...DEFAULT_CONFIG };
    delete old.cameras;
    expect(validateConfig(old).ok).toBe(true);
  });
  it('emptyState() is a valid full state', () => {
    expect(validate(DeviceState, emptyState()).ok).toBe(true);
  });
  it('every command capability is a known capability', () => {
    for (const name of COMMAND_NAMES) {
      const cap = Commands[name].capability;
      if (cap !== null) expect(KNOWN_CAPABILITIES).toContain(cap);
    }
  });

  it('every stream command and agent.update skip the queue, and nothing else does', () => {
    const expected = COMMAND_NAMES.filter((n) => /\.stream\./.test(n) || n === 'agent.update');
    expect([...INTERLEAVING_COMMANDS].sort()).toEqual(expected.sort());
  });
});

describe('input commands', () => {
  const valid = (name: string, params: unknown) => validateCommandParams(name, params).ok;
  it('takes a touch as a fraction of the screen', () => {
    expect(valid('input.touch', { action: 'down', x: 0, y: 1 })).toBe(true);
    expect(valid('input.touch', { action: 'move', x: 0.5, y: 0.25 })).toBe(true);
    expect(valid('input.touch', { action: 'up', x: 1.2, y: 0.5 })).toBe(false);
    expect(valid('input.touch', { action: 'tap', x: 0.5, y: 0.5 })).toBe(false);
    expect(valid('input.touch', { action: 'down', x: 0.5 })).toBe(false);
  });
  it('takes either a named key or text, not both', () => {
    expect(valid('input.key', { key: 'Enter' })).toBe(true);
    expect(valid('input.key', { text: 'Hej æøå' })).toBe(true);
    expect(valid('input.key', { key: 'F13' })).toBe(false);
    expect(valid('input.key', { text: '' })).toBe(false);
    expect(valid('input.key', { text: 'x'.repeat(1001) })).toBe(false);
    expect(valid('input.key', { key: 'Enter', text: 'a' })).toBe(false);
    expect(valid('input.key', {})).toBe(false);
  });
});

describe('command validation', () => {
  it('rejects unknown commands as not_supported', () => {
    expect(validateCommandParams('display.explode', {})).toMatchObject({
      ok: false,
      code: 'not_supported',
    });
  });
  it('rejects bad params as invalid_params', () => {
    expect(validateCommandParams('display.setBrightness', { value: 101 })).toMatchObject({
      ok: false,
      code: 'invalid_params',
    });
    expect(
      validateCommandParams('screen.stream.start', { streamId: 'x'.repeat(17), fps: 5 }),
    ).toMatchObject({
      ok: false,
      code: 'invalid_params',
    });
  });
  it('accepts only IANA time zones', () => {
    const withZone = (timezone: string) => validateConfig({ ...DEFAULT_CONFIG, timezone }).ok;
    expect(withZone('Europe/Berlin')).toBe(true);
    expect(withZone('UTC')).toBe(true);
    expect(withZone('Europe/Berln')).toBe(false);
  });
  it('accepts only http, https and about:blank as kiosk addresses', () => {
    for (const url of [
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,x',
      'chrome://gpu',
    ]) {
      expect(validateCommandParams('kiosk.loadUrl', { url })).toMatchObject({
        ok: false,
        code: 'invalid_params',
      });
      expect(
        validateConfig({ ...DEFAULT_CONFIG, kiosk: { ...DEFAULT_CONFIG.kiosk, url } }).ok,
      ).toBe(false);
    }
    for (const url of ['https://dash.example/x', 'HTTP://10.0.0.2:8123/', 'about:blank']) {
      expect(validateCommandParams('kiosk.loadUrl', { url })).toEqual({ ok: true });
      expect(
        validateConfig({ ...DEFAULT_CONFIG, kiosk: { ...DEFAULT_CONFIG.kiosk, url } }).ok,
      ).toBe(true);
    }
  });
  it('accepts good params and results', () => {
    expect(validateCommandParams('display.setBrightness', { value: 40, persist: true })).toEqual({
      ok: true,
    });
    expect(validateCommandResult('screen.capture', { mediaId: mediaId() }).ok).toBe(true);
    expect(validateCommandResult('screen.capture', { mediaId: ulid() }).ok).toBe(false);
  });
});

describe('message parsing', () => {
  it('rejects invalid JSON, unknown types and missing envelope fields', () => {
    expect(parseAgentMessage('{').ok).toBe(false);
    expect(parseAgentMessage('{"v":1,"ts":"2026-12-07T19:45:00Z","type":"nope"}').ok).toBe(false);
    expect(
      parseAgentMessage('{"type":"config.applied","configVersion":1,"ok":true,"errors":[]}').ok,
    ).toBe(false);
    expect(
      parseControllerMessage('{"v":1,"ts":"not a date","type":"stream.keepalive","streamId":"a"}')
        .ok,
    ).toBe(false);
  });
  it('requires an id on cmd and result', () => {
    const cmd = {
      v: 1,
      ts: '2026-12-07T19:45:00Z',
      type: 'cmd',
      name: 'kiosk.reload',
      params: {},
      timeoutMs: 1,
    };
    expect(parseControllerMessage(JSON.stringify(cmd)).ok).toBe(false);
    expect(parseControllerMessage(JSON.stringify({ ...cmd, id: ulid() })).ok).toBe(true);
  });
  it('tolerates unknown fields, events and capabilities', () => {
    const msg = {
      v: 1,
      ts: '2026-12-07T19:45:00Z',
      type: 'event',
      event: 'future.thing',
      data: { x: 1 },
      extra: true,
    };
    expect(parseAgentMessage(JSON.stringify(msg)).ok).toBe(true);
  });
});

describe('state patches', () => {
  it('applies and diffs', () => {
    const a = emptyState();
    const b = applyStatePatch(a, { screen: { on: true }, configVersion: 3 });
    expect(b.screen).toEqual({ on: true, brightness: null, lightLux: null });
    expect(b.configVersion).toBe(3);
    expect(a.screen.on).toBeNull(); // not mutated
    expect(diffState(a, b)).toEqual({ screen: { on: true }, configVersion: 3 });
    expect(diffState(b, b)).toBeNull();
    const c = applyStatePatch(b, { screen: { on: null } });
    expect(c.screen.on).toBeNull();
  });
});

describe('cameraRotation', () => {
  it('reads degrees per camera, 0 when unset', () => {
    const cfg = { ...DEFAULT_CONFIG, cameras: { video0: { rotation: '270' as const } } };
    expect(cameraRotation(cfg, 'video0')).toBe(270);
    expect(cameraRotation(cfg, 'video2')).toBe(0);
    expect(cameraRotation(null, 'video0')).toBe(0);
  });
});
