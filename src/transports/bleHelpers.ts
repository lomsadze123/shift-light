/**
 * Pure helpers for the BLE transport: choosing characteristics, base64, write chunking and
 * sorting scan results. Kept out of ble.ts so they run (and are tested) in Node.
 */

/** The parts of a discovered GATT characteristic that matter for choosing one. */
export interface CharacteristicInfo {
  serviceUUID: string;
  uuid: string;
  isNotifiable: boolean;
  isIndicatable: boolean;
  isWritableWithResponse: boolean;
  isWritableWithoutResponse: boolean;
}

export interface CharacteristicRef {
  serviceUUID: string;
  uuid: string;
}

export interface CharacteristicChoice {
  /** Where the adapter's answers arrive (notifications or indications). */
  notify: CharacteristicRef;
  /** Where commands are written. */
  write: CharacteristicRef;
  /** true if `write` only supports write-with-response. */
  withResponse: boolean;
}

// 16-bit UUIDs are shorthand for 0000xxxx-0000-1000-8000-00805F9B34FB (the Bluetooth base UUID).
const BASE_UUID = /^0000([0-9A-F]{4})-0000-1000-8000-00805F9B34FB$/;

/** `0000fff1-0000-1000-8000-00805f9b34fb` → `FFF1`; custom 128-bit UUIDs stay full length. */
export function shortUuid(uuid: string): string {
  const upper = uuid.toUpperCase();
  return BASE_UUID.exec(upper)?.[1] ?? upper;
}

/**
 * Standard services defined by the Bluetooth SIG (0x18xx: Generic Access, Generic Attribute,
 * Device Information, Battery, ...). They never carry ELM327 traffic.
 */
function isStandardService(serviceUUID: string): boolean {
  return /^18[0-9A-F]{2}$/.test(shortUuid(serviceUUID));
}

function pickNotify(chars: CharacteristicInfo[]): CharacteristicInfo | undefined {
  return chars.find((c) => c.isNotifiable) ?? chars.find((c) => c.isIndicatable);
}

function pickWrite(chars: CharacteristicInfo[]): CharacteristicInfo | undefined {
  return (
    chars.find((c) => c.isWritableWithoutResponse) ?? chars.find((c) => c.isWritableWithResponse)
  );
}

function ref(c: CharacteristicInfo): CharacteristicRef {
  return { serviceUUID: c.serviceUUID, uuid: c.uuid };
}

/**
 * Choose the characteristic to listen on and the one to write to, without hard-coding UUIDs.
 * Adapters differ: FFF0 (FFF1 notify, FFF2 write), FFE0 (FFE1 does both), or a custom 128-bit
 * service. Preference order:
 *   1. the first service (in discovery order) that has both a notify and a write characteristic;
 *   2. otherwise notify and write taken from different services.
 * Within those, notify beats indicate and write-without-response beats write-with-response.
 * Returns null if the device has no usable pair.
 */
export function selectCharacteristics(chars: CharacteristicInfo[]): CharacteristicChoice | null {
  const usable = chars.filter((c) => !isStandardService(c.serviceUUID));

  const services: string[] = [];
  for (const c of usable) {
    if (!services.includes(c.serviceUUID)) services.push(c.serviceUUID);
  }

  let notify: CharacteristicInfo | undefined;
  let write: CharacteristicInfo | undefined;
  for (const service of services) {
    const inService = usable.filter((c) => c.serviceUUID === service);
    const n = pickNotify(inService);
    const w = pickWrite(inService);
    if (n && w) {
      notify = n;
      write = w;
      break;
    }
  }

  notify ??= pickNotify(usable);
  write ??= pickWrite(usable);
  if (!notify || !write) return null;

  return { notify: ref(notify), write: ref(write), withResponse: !write.isWritableWithoutResponse };
}

/**
 * BLE values travel as base64. ELM327 text is ASCII; like TCP we treat it as Latin-1 (one byte
 * per char) so a stray byte can never make the conversion throw. `btoa`/`atob` exist in Hermes
 * and in Node.
 */
export function textToBase64(text: string): string {
  let bytes = '';
  for (let i = 0; i < text.length; i++) {
    bytes += String.fromCharCode(text.charCodeAt(i) & 0xff);
  }
  return btoa(bytes);
}

export function base64ToText(base64: string): string {
  return atob(base64);
}

/**
 * Without a larger negotiated MTU, one BLE write carries at most 20 bytes. ELM327 commands are
 * ~6 bytes, so this almost never splits, but it keeps a long command from being cut off.
 */
export function splitForBle(text: string, maxBytes = 20): string[] {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += maxBytes) {
    parts.push(text.slice(i, i + maxBytes));
  }
  return parts;
}

export interface ScannedDevice {
  id: string;
  name: string | null;
  rssi: number | null;
}

/** Names that OBD-II adapters commonly advertise (vLinker, Vgate, OBDII, ELM327, V-LINK). */
export function isLikelyAdapter(name: string | null): boolean {
  return name !== null && /v-?link|vgate|obd|elm/i.test(name);
}

/**
 * Order for the device list: likely adapters first, then named devices before unnamed ones
 * (phones see many anonymous BLE devices), then by signal strength (closest first).
 */
export function sortDevices<T extends ScannedDevice>(devices: readonly T[]): T[] {
  const rank = (d: T) => [isLikelyAdapter(d.name) ? 0 : 1, d.name ? 0 : 1, -(d.rssi ?? -999)];
  return [...devices].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i] !== rb[i]) return ra[i] - rb[i];
    }
    return 0;
  });
}
