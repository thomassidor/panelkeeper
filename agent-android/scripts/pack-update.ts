import { writeUpdateFile } from '../../agent-linux/scripts/sign.ts';
const [artifact, version, keyFile, out] = process.argv.slice(2) as [string, string, string, string];
writeUpdateFile({ artifact, platform: 'android', version, keyFile, out });
