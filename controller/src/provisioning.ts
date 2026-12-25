import { lookup } from 'node:dns/promises';
import { BlockList, isIPv6 } from 'node:net';
import QRCode from 'qrcode';
import type { NewEnrollmentToken } from './devices.ts';
import type { Settings } from './settings.ts';

const ANDROID_PACKAGE = 'com.thomassidor.panelkeeper';
const ANDROID_ADMIN_COMPONENT = `${ANDROID_PACKAGE}/.admin.AdminReceiver`;

/** docs/05-agent-android.md Decision 30. */
const ANDROID_17 =
  'Android 17 on the tablet? Then set it up over USB instead, below. Android 17 can’t download the app from a controller on the same network: it waits 10 to 15 minutes, then gives up without saying why.';

export interface WifiInput {
  ssid?: string;
  password?: string;
  security?: string;
}

/** The QR code's Wi-Fi security type: WPA, WEP or NONE (from the password when not given). */
export function wifiSecurity(wifi: WifiInput): 'WPA' | 'WEP' | 'NONE' | null {
  const security = (wifi.security ?? (wifi.password ? 'WPA' : 'NONE')).toUpperCase();
  return security === 'WPA' || security === 'WEP' || security === 'NONE' ? security : null;
}

const HOME = new BlockList();
HOME.addSubnet('10.0.0.0', 8);
HOME.addSubnet('172.16.0.0', 12);
HOME.addSubnet('192.168.0.0', 16);
HOME.addSubnet('fc00::', 7, 'ipv6');

const resolve = async (host: string) =>
  (await lookup(host, { all: true })).map(({ address }) => address);

/** Whether the controller's address is one of a home network, as far as it can tell in `waitMs`. */
export async function isLocalAddress(url: string, find = resolve, waitMs = 2000): Promise<boolean> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  let timer: NodeJS.Timeout | undefined;
  const addresses = await Promise.race([
    find(host).catch(() => []),
    new Promise<string[]>((done) => (timer = setTimeout(done, waitMs, []))),
  ]);
  clearTimeout(timer);
  return addresses.some((a) => HOME.check(a, isIPv6(a) ? 'ipv6' : 'ipv4'));
}

/**
 * The Android Enterprise provisioning QR payload (docs/05-agent-android.md §1) and its PNG.
 * The Wi-Fi password is only put in the QR code, never stored.
 */
export async function androidProvisioningQr(
  settings: Settings,
  signatureChecksum: string,
  setupCode: Pick<NewEnrollmentToken, 'id' | 'token'>,
  name: string,
  wifi: WifiInput,
): Promise<{ payload: Record<string, unknown>; png: string; warnings: string[] }> {
  const warnings: string[] = [];
  const payload: Record<string, unknown> = {
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME': ANDROID_ADMIN_COMPONENT,
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION': `${settings.publicUrl}/agent/android/provision.apk?setup=${setupCode.id}`,
    'android.app.extra.PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM': signatureChecksum,
    'android.app.extra.PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED': false,
    'android.app.extra.PROVISIONING_SKIP_EDUCATION_SCREENS': true,
    'android.app.extra.PROVISIONING_ADMIN_EXTRAS_BUNDLE': {
      controllerUrl: settings.publicUrl,
      enrollmentToken: setupCode.token,
      name,
    },
  };
  if (wifi.ssid) {
    const security = wifiSecurity(wifi);
    if (!security) throw new Error('wifi.security must be WPA, WEP or NONE');
    payload['android.app.extra.PROVISIONING_WIFI_SSID'] = wifi.ssid;
    payload['android.app.extra.PROVISIONING_WIFI_SECURITY_TYPE'] = security;
    if (wifi.password) payload['android.app.extra.PROVISIONING_WIFI_PASSWORD'] = wifi.password;
  } else {
    warnings.push(
      'No Wi-Fi given: the tablet must already be on a network that reaches the controller.',
    );
  }
  if (!signatureChecksum) {
    warnings.push(
      'No Android app has been uploaded yet, so this code won’t work. Upload one on the Updates page, then make a new code.',
    );
  }
  if (!settings.publicUrl.startsWith('https://')) {
    warnings.push(
      'The controller URL is not HTTPS; Android provisioning will most likely fail to download the app.',
    );
  }
  if (await isLocalAddress(settings.publicUrl)) warnings.push(ANDROID_17);
  const png = await QRCode.toBuffer(JSON.stringify(payload), {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 640,
  });
  return { payload, png: png.toString('base64'), warnings };
}

/** The values the Linux USB installer's `.env` needs (docs/04-agent-linux.md Part A). */
export function linuxInstallerValues(settings: Settings, enrollmentToken: string, name: string) {
  return {
    PK_CONTROLLER_URL: settings.publicUrl,
    PK_ENROLLMENT_TOKEN: enrollmentToken,
    PK_DEVICE_NAME: name,
    PK_TIMEZONE: settings.defaultTimezone,
  };
}
