// pnpm stub [--port 8470]: a minimal controller for trying the simulator without M1.
import { parseArgs } from 'node:util';
import { StubController } from './stub-controller.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '8470' },
    host: { type: 'string', default: '127.0.0.1' },
    token: { type: 'string', default: 'pk_enr_dev' },
    uses: { type: 'string', default: '100' },
    'capture-every': { type: 'string', default: '30' },
  },
});

const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
const stub = new StubController({ port: Number(values.port), host: values.host, log });
stub.addToken(values.token, Number(values.uses));
const url = await stub.listen();
log(`stub controller on ${url}, enrollment token ${values.token} (${values.uses} uses)`);
log(`try: pnpm sim --count 3 --controller ${url} --enroll ${values.token}`);

stub.on(
  'message',
  ({ deviceId, message }: { deviceId: string; message: { type: string; event?: string } }) => {
    const name = stub.devices.get(deviceId)?.name ?? deviceId;
    if (message.type === 'event') log(`[${name}] event ${message.event}`);
    if (message.type === 'config.applied') log(`[${name}] config applied`);
  },
);

// Round-trip a screenshot from every online device now and then, to show commands work.
const every = Number(values['capture-every']) * 1000;
if (every > 0) {
  setInterval(() => {
    for (const dev of stub.devices.values()) {
      if (!dev.ws) continue;
      const started = Date.now();
      stub
        .command(dev.id, 'screen.capture', { maxWidth: 640 })
        .then((r) => {
          const frame = dev.frames.at(-1);
          log(
            `[${dev.name}] screen.capture ${r.ok ? 'ok' : 'failed'} in ${Date.now() - started}ms, ${frame?.payload.length ?? 0} bytes`,
          );
        })
        .catch((err: unknown) => log(`[${dev.name}] screen.capture: ${String(err)}`));
    }
  }, every);
}

process.on('SIGINT', () => void stub.close().then(() => process.exit(0)));
