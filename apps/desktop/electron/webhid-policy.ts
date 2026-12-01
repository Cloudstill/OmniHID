interface HidIdentity {
  vendorId: number;
  productId: number;
  serialNumber?: string;
}

export interface WebHidTarget {
  vid: number;
  pid: number;
  serial?: string;
}

export function httpsOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

export function isAllowedWebHidOrigin(value: string, allowedOrigins: ReadonlySet<string>): boolean {
  const origin = httpsOrigin(value);
  return origin !== null && allowedOrigins.has(origin);
}

function normalizedSerial(serial?: string): string {
  return serial?.trim().toLowerCase() ?? '';
}

export function matchesWebHidDevice(device: HidIdentity, target: WebHidTarget | null): boolean {
  if (!target || device.vendorId !== target.vid || device.productId !== target.pid) return false;
  const expected = normalizedSerial(target.serial);
  return !expected || normalizedSerial(device.serialNumber) === expected;
}

export function pickWebHidDeviceId(
  candidates: ReadonlyArray<HidIdentity & { deviceId: string }>,
  target: WebHidTarget | null,
): string | undefined {
  const ids = new Set(candidates.filter((device) => matchesWebHidDevice(device, target))
    .map((device) => device.deviceId));
  return ids.size === 1 ? ids.values().next().value : undefined;
}
