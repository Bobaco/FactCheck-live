// Relaunch the installed Debug app once per device or after rotating the local token.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const device = process.argv[2];
if (!device || device.startsWith('-') || process.argv.length !== 3) {
  throw new Error('Usage: node apps/ios/pair.mjs <simulator|device-name-or-id>');
}

const config = readFileSync(new URL('../backend/.env', import.meta.url), 'utf8');
const { AUDIO_STREAM_TOKEN: token, AZURE_SPEECH_KEY: providerKey } = parseEnv(config);
if (!token || !/^[0-9a-f]{32}$/.test(token) || token === providerKey) {
  throw new Error('Invalid AUDIO_STREAM_TOKEN in apps/backend/.env');
}

// Keep the credential out of command arguments, Xcode run logs and the app bundle.
const bundle = 'com.borisfelix.factchecklive';
const simulator = device === 'simulator';
const args = simulator
  ? ['simctl', 'launch', '--terminate-running-process', 'booted', bundle]
  : ['devicectl', 'device', 'process', 'launch', '--device', device, '--terminate-existing', '--timeout', '30', bundle];
const prefix = simulator ? 'SIMCTL' : 'DEVICECTL';
// A Mac with only Command Line Tools selected may have Xcode installed elsewhere.
if (!process.env.DEVELOPER_DIR && spawnSync('/usr/bin/xcrun', ['--find', args[0]]).status !== 0) {
  process.env.DEVELOPER_DIR = execFileSync('/usr/bin/osascript', [
    '-e', 'POSIX path of (path to application id "com.apple.dt.Xcode")',
  ], { encoding: 'utf8' }).trim();
}
const result = spawnSync('/usr/bin/xcrun', args, {
  env: { ...process.env, [`${prefix}_CHILD_AUDIO_STREAM_TOKEN`]: token },
  encoding: 'utf8',
});
if (result.status !== 0) {
  console.error(result.stderr?.replaceAll(token, '[redacted]'));
  throw new Error('Check the Xcode developer directory, unlock the device and install the Debug app first.');
}
console.log('Launched FactCheck Live. Check the app for pairing errors.');
