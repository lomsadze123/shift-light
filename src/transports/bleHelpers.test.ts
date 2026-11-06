import { describe, expect, it } from 'vitest';

import {
  base64ToText,
  type CharacteristicInfo,
  isLikelyAdapter,
  selectCharacteristics,
  shortUuid,
  sortDevices,
  splitForBle,
  textToBase64,
} from './bleHelpers';

const BASE = '-0000-1000-8000-00805f9b34fb';

function char(
  serviceUUID: string,
  uuid: string,
  props: Partial<Omit<CharacteristicInfo, 'serviceUUID' | 'uuid'>>,
): CharacteristicInfo {
  return {
    serviceUUID,
    uuid,
    isNotifiable: false,
    isIndicatable: false,
    isWritableWithResponse: false,
    isWritableWithoutResponse: false,
    ...props,
  };
}

describe('shortUuid', () => {
  it('shortens Bluetooth base UUIDs to 4 hex digits', () => {
    expect(shortUuid(`0000fff0${BASE}`)).toBe('FFF0');
    expect(shortUuid(`0000FFE1${BASE.toUpperCase()}`)).toBe('FFE1');
  });

  it('keeps custom 128-bit UUIDs, upper-cased', () => {
    expect(shortUuid('e7810a71-73ae-499d-8c15-faa9aef0c3f2')).toBe(
      'E7810A71-73AE-499D-8C15-FAA9AEF0C3F2',
    );
  });

  it('upper-cases short UUIDs', () => {
    expect(shortUuid('fff1')).toBe('FFF1');
  });
});

describe('selectCharacteristics', () => {
  it('picks notify + write in the same service (FFF0 layout)', () => {
    const result = selectCharacteristics([
      char(`0000fff0${BASE}`, `0000fff1${BASE}`, { isNotifiable: true }),
      char(`0000fff0${BASE}`, `0000fff2${BASE}`, { isWritableWithoutResponse: true }),
    ]);
    expect(result).toEqual({
      notify: { serviceUUID: `0000fff0${BASE}`, uuid: `0000fff1${BASE}` },
      write: { serviceUUID: `0000fff0${BASE}`, uuid: `0000fff2${BASE}` },
      withResponse: false,
    });
  });

  it('accepts one characteristic that does both (FFE0/FFE1 and vLinker layout)', () => {
    const result = selectCharacteristics([
      char(`0000ffe0${BASE}`, `0000ffe1${BASE}`, {
        isNotifiable: true,
        isWritableWithResponse: true,
        isWritableWithoutResponse: true,
      }),
    ]);
    expect(result?.notify.uuid).toBe(`0000ffe1${BASE}`);
    expect(result?.write.uuid).toBe(`0000ffe1${BASE}`);
    expect(result?.withResponse).toBe(false);
  });

  it('skips standard Bluetooth services (Generic Attribute, Device Information, Battery)', () => {
    const result = selectCharacteristics([
      char(`00001801${BASE}`, `00002a05${BASE}`, { isIndicatable: true }),
      char(`0000180a${BASE}`, `00002a29${BASE}`, { isWritableWithResponse: true }),
      char(`0000180f${BASE}`, `00002a19${BASE}`, { isNotifiable: true }),
      char(`0000fff0${BASE}`, `0000fff1${BASE}`, { isNotifiable: true }),
      char(`0000fff0${BASE}`, `0000fff2${BASE}`, { isWritableWithResponse: true }),
    ]);
    expect(result?.notify.uuid).toBe(`0000fff1${BASE}`);
    expect(result?.write.uuid).toBe(`0000fff2${BASE}`);
    expect(result?.withResponse).toBe(true);
  });

  it('prefers a service that has both over the first one with only half', () => {
    const result = selectCharacteristics([
      char(`0000aaa0${BASE}`, `0000aaa1${BASE}`, { isNotifiable: true }),
      char(`0000fff0${BASE}`, `0000fff1${BASE}`, { isNotifiable: true }),
      char(`0000fff0${BASE}`, `0000fff2${BASE}`, { isWritableWithoutResponse: true }),
    ]);
    expect(result?.notify.serviceUUID).toBe(`0000fff0${BASE}`);
  });

  it('prefers notify over indicate and write-without-response over write-with-response', () => {
    const result = selectCharacteristics([
      char(`0000fff0${BASE}`, `0000fff3${BASE}`, { isIndicatable: true }),
      char(`0000fff0${BASE}`, `0000fff1${BASE}`, { isNotifiable: true }),
      char(`0000fff0${BASE}`, `0000fff4${BASE}`, { isWritableWithResponse: true }),
      char(`0000fff0${BASE}`, `0000fff2${BASE}`, { isWritableWithoutResponse: true }),
    ]);
    expect(result?.notify.uuid).toBe(`0000fff1${BASE}`);
    expect(result?.write.uuid).toBe(`0000fff2${BASE}`);
  });

  it('falls back to indicate when nothing notifies', () => {
    const result = selectCharacteristics([
      char(`0000fff0${BASE}`, `0000fff1${BASE}`, { isIndicatable: true }),
      char(`0000fff0${BASE}`, `0000fff2${BASE}`, { isWritableWithResponse: true }),
    ]);
    expect(result?.notify.uuid).toBe(`0000fff1${BASE}`);
  });

  it('combines services when no single service has both', () => {
    const result = selectCharacteristics([
      char(`0000aaa0${BASE}`, `0000aaa1${BASE}`, { isNotifiable: true }),
      char(`0000bbb0${BASE}`, `0000bbb1${BASE}`, { isWritableWithResponse: true }),
    ]);
    expect(result?.notify.uuid).toBe(`0000aaa1${BASE}`);
    expect(result?.write.uuid).toBe(`0000bbb1${BASE}`);
  });

  it('returns null when there is nothing to write to or nothing to listen on', () => {
    expect(selectCharacteristics([])).toBeNull();
    expect(
      selectCharacteristics([char(`0000fff0${BASE}`, `0000fff1${BASE}`, { isNotifiable: true })]),
    ).toBeNull();
    expect(
      selectCharacteristics([
        char(`0000fff0${BASE}`, `0000fff2${BASE}`, { isWritableWithResponse: true }),
      ]),
    ).toBeNull();
  });
});

describe('base64', () => {
  it('round-trips ELM327 text', () => {
    const text = '010C1\r';
    expect(base64ToText(textToBase64(text))).toBe(text);
  });

  it('encodes ASCII the standard way', () => {
    expect(textToBase64('ATZ\r')).toBe('QVRaDQ==');
    expect(base64ToText('NDEgMEMgMEIgQjgNDT4=')).toBe('41 0C 0B B8\r\r>');
  });

  it('never throws on characters above 0xFF (keeps the low byte, like TCP)', () => {
    expect(() => textToBase64('A€B')).not.toThrow();
  });
});

describe('splitForBle', () => {
  it('leaves short commands alone', () => {
    expect(splitForBle('010C1\r')).toEqual(['010C1\r']);
  });

  it('splits long text into 20-byte pieces', () => {
    const text = 'x'.repeat(45);
    expect(splitForBle(text).map((part) => part.length)).toEqual([20, 20, 5]);
    expect(splitForBle(text).join('')).toBe(text);
  });

  it('returns nothing for empty text', () => {
    expect(splitForBle('')).toEqual([]);
  });
});

describe('isLikelyAdapter', () => {
  it.each(['vLinker MC-IOS', 'OBDII', 'IOS-Vlink', 'ELM327 v1.5', 'Vgate iCar', 'V-LINK'])(
    'recognizes %j',
    (name) => {
      expect(isLikelyAdapter(name)).toBe(true);
    },
  );

  it.each(['AirPods', 'Galaxy Watch', '', null])('ignores %j', (name) => {
    expect(isLikelyAdapter(name)).toBe(false);
  });
});

describe('sortDevices', () => {
  it('puts likely adapters first, then named before unnamed, then strongest signal', () => {
    const sorted = sortDevices([
      { id: 'a', name: 'AirPods', rssi: -40 },
      { id: 'b', name: null, rssi: -30 },
      { id: 'c', name: 'vLinker MC-IOS', rssi: -80 },
      { id: 'd', name: 'OBDII', rssi: -60 },
      { id: 'e', name: 'Watch', rssi: null },
    ]);
    expect(sorted.map((device) => device.id)).toEqual(['d', 'c', 'a', 'e', 'b']);
  });

  it('does not change the input array', () => {
    const devices = [
      { id: 'a', name: 'x', rssi: -90 },
      { id: 'b', name: 'OBD', rssi: -50 },
    ];
    sortDevices(devices);
    expect(devices[0].id).toBe('a');
  });
});
