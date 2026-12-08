import { afterEach, describe, expect, it, vi } from 'vitest';

import { DebugLog } from './debugLog';
import { Elm327, isAllowedCommand, normalizeCommand } from './elm327';
import {
  AdapterError,
  BusInitError,
  CanError,
  DisconnectedError,
  ForbiddenCommandError,
  NoDataError,
  StoppedError,
  TimeoutError,
  UnableToConnectError,
  UnsupportedCommandError,
} from './elm327Errors';
import { mulberry32 } from './random';
import type { Transport } from './transport';

/**
 * A fake adapter. `responder` decides the answer to each command (null = stay silent).
 * Answers are split into random 1–5 character chunks, each delivered in its own microtask,
 * like data trickling in over BLE or TCP.
 */
class FakeTransport implements Transport {
  isConnected = true;
  readonly written: string[] = [];
  responder: (command: string) => string | null = () => null;
  private readonly dataListeners = new Set<(chunk: string) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();

  constructor(private readonly random: () => number = mulberry32(1)) {}

  async connect(): Promise<void> {
    this.isConnected = true;
  }

  async disconnect(): Promise<void> {
    this.close();
  }

  async write(text: string): Promise<void> {
    if (!this.isConnected) throw new Error('Not connected');
    this.written.push(text);
    const answer = this.responder(text.replace(/\r$/, ''));
    if (answer !== null) this.deliverChunked(answer);
  }

  /** Commands written so far, without the trailing \r. */
  commands(): string[] {
    return this.written.map((text) => text.replace(/\r$/, ''));
  }

  deliverChunked(text: string): void {
    let delivery = Promise.resolve();
    let i = 0;
    while (i < text.length) {
      const size = 1 + Math.floor(this.random() * 5);
      const chunk = text.slice(i, i + size);
      delivery = delivery.then(() => this.emit(chunk));
      i += size;
    }
  }

  emit(chunk: string): void {
    for (const listener of [...this.dataListeners]) listener(chunk);
  }

  close(error?: Error): void {
    this.isConnected = false;
    for (const listener of [...this.closeListeners]) listener(error);
  }

  onData(listener: (chunk: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
}

/** Let pending microtasks and zero-delay work run. */
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('allowlist', () => {
  it.each([
    'ATZ',
    'ATWS',
    'ATI',
    'ATE0',
    'ATE1',
    'ATL0',
    'ATS0',
    'ATH1',
    'ATSP0',
    'ATAT0',
    'ATAT2',
    'ATST32',
    'ATRV',
    'ATDPN',
    '0100',
    '010C',
    '010C1',
    '0105',
    '0902',
    'atz',
    ' 010c ',
  ])('allows %j', (command) => {
    expect(isAllowedCommand(command)).toBe(true);
  });

  it.each([
    '04', // clear trouble codes
    '0400',
    '2E1234AA', // write data by identifier
    '2F123403', // actuator control
    '3101FF00', // routine control
    '2701', // security access
    'ATPP0CSV23', // write adapter settings memory
    'ATPPS',
    'ATMA', // monitor all (floods the bus output)
    'ATSP6', // only automatic protocol is allowed
    'ATSTZZ',
    '03', // read stored codes: not needed, not allowed
    '010C11', // count is a single digit
    '010C0', // count 0 is meaningless
    '090', // incomplete
    '',
    '010C\r04', // second command smuggled in
    '010C\r',
    '01 0C', // spaces not accepted
    '010C;04',
  ])('rejects %j', (command) => {
    expect(isAllowedCommand(command)).toBe(false);
  });

  it('normalizes case and surrounding whitespace', () => {
    expect(normalizeCommand('  atz ')).toBe('ATZ');
    expect(normalizeCommand('01 0C')).toBeNull();
  });

  it('never writes a forbidden command', async () => {
    const transport = new FakeTransport();
    const log = new DebugLog();
    const elm = new Elm327(transport, log);

    for (const command of ['04', '2E1234AA', 'ATPP0CSV23', '010C\r04']) {
      await expect(elm.send(command)).rejects.toBeInstanceOf(ForbiddenCommandError);
    }

    expect(transport.written).toEqual([]);
    expect(log.entries().filter((e) => e.dir === 'error')).toHaveLength(4);
  });

  it('sends the normalized command', async () => {
    const transport = new FakeTransport();
    transport.responder = () => 'OK\r\r>';
    const elm = new Elm327(transport);
    await elm.send(' ate0 ');
    expect(transport.written).toEqual(['ATE0\r']);
  });
});

describe('send', () => {
  it('reassembles answers no matter how they are chunked', async () => {
    for (let seed = 1; seed <= 50; seed++) {
      const transport = new FakeTransport(mulberry32(seed));
      transport.responder = () => '410C1AF8\r410C09B0\r\r>';
      const elm = new Elm327(transport);
      await expect(elm.send('010C')).resolves.toEqual(['410C1AF8', '410C09B0']);
    }
  });

  it('strips the echo and SEARCHING...', async () => {
    const transport = new FakeTransport();
    transport.responder = (command) => `${command}\rSEARCHING...\r41 00 BE 3E B8 11\r\r>`;
    const elm = new Elm327(transport);
    await expect(elm.send('0100')).resolves.toEqual(['41 00 BE 3E B8 11']);
  });

  it('handles CR+LF line endings', async () => {
    const transport = new FakeTransport();
    transport.responder = () => 'OK\r\n\r\n>';
    const elm = new Elm327(transport);
    await expect(elm.send('ATE0')).resolves.toEqual(['OK']);
  });

  it('keeps only one command in flight and matches answers to callers', async () => {
    const transport = new FakeTransport();
    const elm = new Elm327(transport);

    const first = elm.send('ATE0');
    const second = elm.send('010C');
    await flush();
    expect(transport.commands()).toEqual(['ATE0']); // second waits for the first '>'

    transport.emit('O');
    transport.emit('K\r');
    await flush();
    expect(transport.commands()).toEqual(['ATE0']); // still no prompt

    transport.emit('\r>');
    await expect(first).resolves.toEqual(['OK']);
    await flush();
    expect(transport.commands()).toEqual(['ATE0', '010C']);

    transport.emit('410C1AF8\r\r>');
    await expect(second).resolves.toEqual(['410C1AF8']);
  });

  it('continues the queue after a failed command', async () => {
    const transport = new FakeTransport();
    transport.responder = (command) => (command === '0105' ? 'NO DATA\r\r>' : 'OK\r\r>');
    const elm = new Elm327(transport);

    const failing = elm.send('0105');
    const next = elm.send('ATE0');
    await expect(failing).rejects.toBeInstanceOf(NoDataError);
    await expect(next).resolves.toEqual(['OK']);
  });

  it.each([
    ['NO DATA', NoDataError],
    ['?', UnsupportedCommandError],
    ['UNABLE TO CONNECT', UnableToConnectError],
    ['CAN ERROR', CanError],
    ['BUS INIT: ...ERROR', BusInitError],
    ['STOPPED', StoppedError],
    ['BUFFER FULL', AdapterError],
    ['BUS ERROR', AdapterError],
    ['ERR94', AdapterError],
  ])('maps %j to a typed error', async (answer, ErrorClass) => {
    const transport = new FakeTransport();
    transport.responder = () => `SEARCHING...\r${answer}\r\r>`;
    const elm = new Elm327(transport);

    const error = await elm.send('010C').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ErrorClass);
    expect(error).toMatchObject({ command: '010C' });
  });

  it('times out and then ignores the late answer', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const elm = new Elm327(transport, undefined, { drainMs: 500 });

    const first = elm.send('010C', { timeoutMs: 100 });
    const firstRejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await firstRejected;

    const second = elm.send('0100');
    await vi.advanceTimersByTimeAsync(10);
    expect(transport.commands()).toEqual(['010C']); // waiting for the late answer

    transport.emit('410C1AF8\r\r>'); // the late answer to 010C
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.commands()).toEqual(['010C', '0100']);

    transport.emit('4100BE3EB811\r\r>');
    await expect(second).resolves.toEqual(['4100BE3EB811']);
  });

  it('calls onSent when the command is really written, after the late answer', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const elm = new Elm327(transport, undefined, { drainMs: 500 });

    const first = elm.send('010C', { timeoutMs: 100 });
    const firstRejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await firstRejected;

    const writtenWhenSent: number[] = [];
    const second = elm.send('ATE0', { onSent: () => writtenWhenSent.push(Date.now()) });
    const askedAt = Date.now();
    await vi.advanceTimersByTimeAsync(300);
    expect(writtenWhenSent).toEqual([]); // still waiting for the late answer
    transport.emit('410C1AF8\r\r>');
    await vi.advanceTimersByTimeAsync(0);
    expect(writtenWhenSent).toEqual([askedAt + 300]);

    transport.emit('OK\r\r>');
    await second;
  });

  it('resyncs with ATI when the late answer never comes', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const elm = new Elm327(transport, undefined, { drainMs: 500 });

    const first = elm.send('010C', { timeoutMs: 100 });
    const firstRejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await firstRejected;

    const second = elm.send('ATE0');
    await vi.advanceTimersByTimeAsync(499);
    expect(transport.commands()).toEqual(['010C']);
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.commands()).toEqual(['010C', 'ATI']); // not ATE0: first get back in step

    transport.emit('ELM327 v1.5\r\r>');
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.commands()).toEqual(['010C', 'ATI', 'ATE0']);

    transport.emit('OK\r\r>');
    await expect(second).resolves.toEqual(['OK']);
  });

  it('rejects the in-flight command when the connection closes', async () => {
    const transport = new FakeTransport();
    const elm = new Elm327(transport);

    const pending = elm.send('010C');
    await flush();
    transport.close(new Error('ECONNRESET'));

    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DisconnectedError);
    expect((error as Error).message).toContain('ECONNRESET');
  });

  it('rejects commands while disconnected without writing', async () => {
    const transport = new FakeTransport();
    transport.isConnected = false;
    const elm = new Elm327(transport);
    await expect(elm.send('010C')).rejects.toBeInstanceOf(DisconnectedError);
    expect(transport.written).toEqual([]);
  });

  it('discards data that arrives with no command in flight', async () => {
    const transport = new FakeTransport();
    const elm = new Elm327(transport);
    transport.emit('\r>'); // stray prompt at connect
    transport.responder = () => 'OK\r\r>';
    await expect(elm.send('ATE0')).resolves.toEqual(['OK']);
  });

  it('logs TX and RX lines', async () => {
    const transport = new FakeTransport();
    transport.responder = () => '410C1AF8\r\r>';
    const log = new DebugLog();
    const elm = new Elm327(transport, log);
    await elm.send('010C');
    expect(log.entries().map(({ dir, text }) => ({ dir, text }))).toEqual([
      { dir: 'tx', text: '010C' },
      { dir: 'rx', text: '410C1AF8' },
    ]);
  });

  it('stops listening after dispose()', async () => {
    const transport = new FakeTransport();
    const log = new DebugLog();
    const elm = new Elm327(transport, log);
    elm.dispose();
    transport.emit('junk>');
    expect(log.entries()).toEqual([]);
  });

  it('dispose() fails the command in flight and the queue without writing more', async () => {
    const transport = new FakeTransport();
    const elm = new Elm327(transport);

    const sends = [elm.send('010C'), elm.send('ATE0'), elm.send('0100')];
    const results = Promise.allSettled(sends);
    await flush();
    elm.dispose();

    for (const result of await results) {
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(DisconnectedError);
    }
    await expect(elm.send('ATE0')).rejects.toBeInstanceOf(DisconnectedError);
    expect(transport.commands()).toEqual(['010C']);
  });

  it.each([
    ['\u0000NO DATA', NoDataError],
    ['\u0000?', UnsupportedCommandError],
    ['\u0000STOPPED', StoppedError],
  ])('NUL bytes do not hide %j', async (answer, ErrorClass) => {
    const transport = new FakeTransport();
    transport.responder = () => `${answer}\r\r>`;
    const elm = new Elm327(transport);
    await expect(elm.send('010C')).rejects.toBeInstanceOf(ErrorClass);
  });

  it('logs a partial answer when a command times out', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.responder = () => '41 0C 1A';
    const log = new DebugLog();
    const elm = new Elm327(transport, log);

    const pending = elm.send('010C', { timeoutMs: 100 });
    const rejected = expect(pending).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(log.entries().map((e) => e.text)).toContain('(partial) 41 0C 1A');
  });
});

describe('staying in step with the adapter', () => {
  it('never takes a late answer as the answer to the next request', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const elm = new Elm327(transport);
    elm.rpmCommand = '010C1';

    const first = elm.readRpm({ timeoutMs: 100 });
    const firstRejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await firstRejected;

    const second = elm.readRpm({ timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(500); // no late `>` within drainMs
    expect(transport.commands()).toEqual(['010C1', 'ATI']);

    transport.emit('410C5C30\r\r>'); // the late 5900 RPM of the first request
    await vi.advanceTimersByTimeAsync(10);
    expect(transport.commands()).toEqual(['010C1', 'ATI']); // ignored, still resyncing

    transport.emit('ELM327 v1.5\r\r>'); // the answer to our ATI: back in step
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.commands()).toEqual(['010C1', 'ATI', '010C1']);

    transport.emit('410C3CF0\r\r>'); // 3900 RPM, the real answer
    await expect(second).resolves.toBe(3900);
  });

  it('gives up and closes when the adapter stops answering', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport(); // never answers
    const elm = new Elm327(transport, undefined, { drainMs: 500, resyncMs: 2000 });

    const first = elm.send('010C', { timeoutMs: 100 });
    const firstRejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await firstRejected;

    const second = elm.send('010C');
    const secondRejected = expect(second).rejects.toBeInstanceOf(DisconnectedError);
    await vi.advanceTimersByTimeAsync(500 + 2000);
    await secondRejected;
    // One ATI: no second one while the first may still be answered, and no OBD request.
    expect(transport.commands()).toEqual(['010C', 'ATI']);

    await expect(elm.send('ATE0')).rejects.toBeInstanceOf(DisconnectedError);
    expect(transport.commands()).toHaveLength(2);
  });

  it('does not finish the resync while an ATI answer is still on its way', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const elm = new Elm327(transport, undefined, { drainMs: 500, settleMs: 500 });

    const first = elm.send('010C', { timeoutMs: 100 });
    const firstRejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await firstRejected;

    const second = elm.readRpm();
    await vi.advanceTimersByTimeAsync(500);
    expect(transport.commands()).toEqual(['010C', 'ATI']);
    transport.emit('410C5C30\r\r>'); // the late answer arrives, our ATI answer is still slow
    await vi.advanceTimersByTimeAsync(1500);
    expect(transport.commands()).toEqual(['010C', 'ATI']); // no second ATI while it may come

    transport.emit('ELM327 v1.5\r\r>');
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.commands()).toEqual(['010C', 'ATI', '010C']);
    transport.emit('410C3CF0\r\r>');
    await expect(second).resolves.toBe(3900);
  });

  it('writes ATI again only after an interrupted one is used up', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const elm = new Elm327(transport, undefined, { drainMs: 500, settleMs: 500 });

    const first = elm.send('010C', { timeoutMs: 100 });
    const firstRejected = expect(first).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await firstRejected;

    const second = elm.readRpm();
    await vi.advanceTimersByTimeAsync(500);
    transport.emit('STOPPED\r\r>'); // our ATI interrupted the busy adapter
    transport.emit('?\r\r>'); // and its leftover "TI" was rejected
    await vi.advanceTimersByTimeAsync(499);
    expect(transport.commands()).toEqual(['010C', 'ATI']); // waits for a quiet line
    await vi.advanceTimersByTimeAsync(1);
    expect(transport.commands()).toEqual(['010C', 'ATI', 'ATI']);

    transport.emit('ELM327 v1.5\r\r>');
    await vi.advanceTimersByTimeAsync(0);
    transport.emit('410C1AF8\r\r>');
    await expect(second).resolves.toBe(1726);
  });

  it('treats a failed write like a timeout: no blind write afterwards', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const write = transport.write.bind(transport);
    let failNext = true;
    transport.write = async (text: string) => {
      await write(text); // the bytes arrive...
      if (failNext) {
        failNext = false;
        throw new Error('GATT write timed out'); // ...but the confirmation got lost
      }
    };
    const elm = new Elm327(transport);

    const first = elm.send('010C');
    await expect(first).rejects.toThrow('write failed');
    const second = elm.readRpm();
    await vi.advanceTimersByTimeAsync(10);
    expect(transport.commands()).toEqual(['010C']); // waits: the adapter may be answering

    transport.emit('410C1AF8\r\r>'); // the answer to the "failed" write
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.commands()).toEqual(['010C', '010C']);
    transport.emit('410C3CF0\r\r>');
    await expect(second).resolves.toBe(3900); // its own answer, not the first one's
  });

  it('checks the link after an answer that does not belong to the request', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const log = new DebugLog();
    const elm = new Elm327(transport, log);
    elm.rpmCommand = '010C1';

    transport.responder = () => 'ELM327 v1.5\r\r>'; // a stray answer to an earlier ATI
    const first = elm.readRpm();
    await expect(first).resolves.toBeNull();
    transport.responder = () => null;

    const second = elm.readRpm();
    await vi.advanceTimersByTimeAsync(10);
    expect(transport.commands()).toEqual(['010C1']); // waits for the real answer's prompt
    transport.emit('410C1AF8\r\r>'); // the real answer to the first request: discarded
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.commands()).toEqual(['010C1', '010C1']);
    transport.emit('410C3CF0\r\r>');
    await expect(second).resolves.toBe(3900);
    expect(log.entries().map((e) => e.text)).toContain(
      '010C1: unexpected answer, checking the link before going on',
    );
  });

  it('waits through a protocol search instead of timing out', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.responder = () => 'SEARCHING...\r';
    const elm = new Elm327(transport);
    elm.rpmCommand = '010C1';

    const rpm = elm.readRpm({ timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(3000);
    transport.emit('410C1AF8\r\r>');
    await expect(rpm).resolves.toBe(1726);
    expect(transport.commands()).toEqual(['010C1']);
  });

  it('still times out when a protocol search never ends', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.responder = () => 'SEARCHING...\r';
    const elm = new Elm327(transport, undefined, { searchTimeoutMs: 10_000 });

    const pending = elm.send('010C', { timeoutMs: 500 });
    const rejected = expect(pending).rejects.toThrow('no answer within 10000 ms');
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
  });

  it('waits for the prompt of unexpected text that follows an answer', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    transport.responder = () => '410C1AF8\r\r>410C';
    const elm = new Elm327(transport);

    await expect(elm.send('010C')).resolves.toEqual(['410C1AF8']);
    transport.responder = () => null;
    const next = elm.send('ATE0');
    await vi.advanceTimersByTimeAsync(100);
    expect(transport.commands()).toEqual(['010C']); // the adapter is still talking

    transport.emit('09B0\r\r>');
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.commands()).toEqual(['010C', 'ATE0']);
    transport.emit('OK\r\r>');
    await expect(next).resolves.toEqual(['OK']);
  });

  it.each(['run', 'drop'] as const)(
    'never writes an OBD request into a busy adapter and never mixes up answers (leftover: %s)',
    async (leftover) => {
      vi.useFakeTimers();
      for (let seed = 1; seed <= 20; seed++) {
        const random = mulberry32(seed);
        const adapter = new TimedAdapter(
          () => {
            const r = random();
            if (r < 0.07) return { kind: 'answer', delayMs: 600 + random() * 2000 }; // BLE stall
            if (r < 0.12) return { kind: 'lost', delayMs: 0 }; // the write never arrived
            if (r < 0.15) return { kind: 'nodata', delayMs: 50 };
            return { kind: 'answer', delayMs: 40 + random() * 80 };
          },
          {
            leftover,
            // ATI answers are sometimes slower than settleMs (the stall goes on).
            atiDelayMs: () => (random() < 0.3 ? 600 + random() * 600 : 20),
          },
        );
        const elm = new Elm327(adapter);
        elm.rpmCommand = '010C1';

        let samples = 0;
        const wrong: string[] = [];
        let gaveUp = false;
        const run = (async () => {
          for (let i = 0; i < 200 && !gaveUp; i++) {
            let expected = 0;
            try {
              const rpm = await elm.readRpm({
                timeoutMs: 500,
                onSent: () => {
                  expected = 1000 + adapter.seq + 1; // the adapter answers 1000 + its sequence no.
                },
              });
              if (rpm !== null) {
                samples++;
                if (rpm !== expected) wrong.push(`got ${rpm}, expected ${expected}`);
              }
            } catch (error) {
              if (error instanceof DisconnectedError) gaveUp = true;
            }
          }
        })();
        await vi.advanceTimersByTimeAsync(200 * 3000);
        await run;

        expect(adapter.obdWritesWhileBusy).toEqual([]);
        expect(adapter.leftoversRun).toEqual([]);
        expect(wrong).toEqual([]);
        expect(gaveUp).toBe(false);
        expect(samples).toBeGreaterThan(150);
      }
    },
  );
});

type AdapterPlan = { kind: 'answer' | 'lost' | 'nodata'; delayMs: number };

/**
 * An adapter with timing, for the property test above. Like a real ELM327 it is busy from
 * receiving a command until it prints `>`. Text written while busy interrupts it: it prints
 * STOPPED and, worst case (some firmware may do this), runs the rest of the line as a new
 * command. It records every OBD request written while busy and every leftover that would have
 * reached the car. Each RPM answer is 1000 + the request's sequence number, so a late answer
 * taken for the next request is detectable.
 */
class TimedAdapter implements Transport {
  isConnected = true;
  readonly written: string[] = [];
  readonly obdWritesWhileBusy: string[] = [];
  readonly leftoversRun: string[] = [];
  /** Sequence number of the last RPM request received (lost ones included). */
  seq = 0;
  private busy = false;
  private answerTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly dataListeners = new Set<(chunk: string) => void>();
  private readonly closeListeners = new Set<(error?: Error) => void>();

  constructor(
    private readonly plan: (seq: number) => AdapterPlan,
    private readonly options: {
      /** What the firmware does with the rest of an interrupting line: run it, or drop it. */
      leftover: 'run' | 'drop';
      atiDelayMs: () => number;
    } = { leftover: 'run', atiDelayMs: () => 20 },
  ) {}

  async connect(): Promise<void> {}

  async disconnect(): Promise<void> {
    this.isConnected = false;
    for (const listener of [...this.closeListeners]) listener(undefined);
  }

  async write(text: string): Promise<void> {
    const command = text.replace(/\r$/, '');
    this.written.push(command);

    if (this.busy) {
      if (/^0[19]/.test(command)) this.obdWritesWhileBusy.push(command);
      if (this.answerTimer) clearTimeout(this.answerTimer);
      this.answerTimer = null;
      this.busy = false;
      setTimeout(() => this.emit('STOPPED\r\r>'), 5);
      if (this.options.leftover === 'drop') return;
      // The interrupting character is lost; the rest runs as a command of its own.
      const leftover = command.slice(1);
      if (/^[0-9A-F]+$/.test(leftover) && leftover.length % 2 === 0) {
        this.leftoversRun.push(leftover);
      } else if (leftover !== '') {
        setTimeout(() => this.emit('?\r\r>'), 10);
      }
      return;
    }

    if (command === 'ATI') {
      this.respond(this.options.atiDelayMs(), 'ELM327 v1.5\r\r>');
    } else if (/^010C1?$/.test(command)) {
      const seq = ++this.seq;
      const { kind, delayMs } = this.plan(seq);
      if (kind === 'lost') return; // never received: the adapter stays idle
      const value = ((1000 + seq) * 4).toString(16).toUpperCase().padStart(4, '0');
      this.respond(delayMs, kind === 'nodata' ? 'NO DATA\r\r>' : `410C${value}\r\r>`);
    } else {
      this.respond(20, 'OK\r\r>');
    }
  }

  onData(listener: (chunk: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  private respond(delayMs: number, answer: string): void {
    this.busy = true;
    this.answerTimer = setTimeout(() => {
      this.answerTimer = null;
      this.busy = false;
      this.emit(answer);
    }, delayMs);
  }

  private emit(chunk: string): void {
    for (const listener of [...this.dataListeners]) listener(chunk);
  }
}

/** A responder that behaves like a typical adapter during init. */
function adapter(options: { fastRpm: boolean; adaptiveTiming: boolean }) {
  return (command: string): string => {
    if (command === 'ATZ') return 'ATZ\r\r\rELM327 v1.5\r\r>'; // echo is on right after reset
    if (command === 'ATI') return 'ELM327 v1.5\r\r>';
    if (command === 'ATAT2' && !options.adaptiveTiming) return '?\r\r>';
    if (command.startsWith('AT')) return 'OK\r\r>';
    if (command === '0100') return 'SEARCHING...\r4100BE3EB811\r\r>';
    if (command === '010C1') return options.fastRpm ? '410C1AF8\r\r>' : '?\r\r>';
    if (command === '010C') return '410C09B0\r410C09B0\r\r>';
    return 'NO DATA\r\r>';
  };
}

describe('init', () => {
  it('runs the init sequence in order and captures the version', async () => {
    const transport = new FakeTransport();
    transport.responder = adapter({ fastRpm: true, adaptiveTiming: true });
    const elm = new Elm327(transport);

    await elm.init();

    expect(transport.commands()).toEqual([
      'ATZ',
      'ATE0',
      'ATL0',
      'ATS0',
      'ATH0',
      'ATSP0',
      'ATAT2',
      '0100',
    ]);
    expect(elm.version).toBe('ELM327 v1.5');
  });

  it('treats an unsupported ATAT2 as non-fatal', async () => {
    const transport = new FakeTransport();
    transport.responder = adapter({ fastRpm: true, adaptiveTiming: false });
    const elm = new Elm327(transport);
    await expect(elm.init()).resolves.toBeUndefined();
    expect(transport.commands().at(-1)).toBe('0100');
  });

  it.each([
    ['STOPPED only (the firmware drops the rest of the line)', 'STOPPED\r\r>'],
    ['STOPPED, then ? for the leftover "TZ"', 'STOPPED\r\r>?\r\r>'],
  ])('resets once more when ATZ hits a busy adapter: %s', async (_, interrupted) => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const normal = adapter({ fastRpm: true, adaptiveTiming: true });
    let resets = 0;
    transport.responder = (command) =>
      command === 'ATZ' && ++resets === 1 ? interrupted : normal(command);
    const elm = new Elm327(transport);

    const init = elm.init();
    await vi.advanceTimersByTimeAsync(5000);
    await init;
    const commands = transport.commands();
    expect(commands[0]).toBe('ATZ');
    expect(commands.filter((c) => c === 'ATZ')).toHaveLength(2);
    expect(commands.at(-1)).toBe('0100');
    expect(elm.version).toBe('ELM327 v1.5');
  });

  it('fails when ATZ gets no answer at all', async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport(); // silent
    const elm = new Elm327(transport);
    const init = elm.init();
    const rejected = expect(init).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(2000);
    await rejected;
    expect(transport.commands()).toEqual(['ATZ']);
  });

  it('fails when the car does not answer 0100', async () => {
    const transport = new FakeTransport();
    transport.responder = (command) =>
      command === '0100' ? 'SEARCHING...\rUNABLE TO CONNECT\r\r>' : 'OK\r\r>';
    const elm = new Elm327(transport);
    await expect(elm.init()).rejects.toBeInstanceOf(UnableToConnectError);
  });
});

describe('RPM', () => {
  it('uses 010C1 when the adapter supports it', async () => {
    const transport = new FakeTransport();
    transport.responder = adapter({ fastRpm: true, adaptiveTiming: true });
    const elm = new Elm327(transport);

    await expect(elm.detectFastRpm()).resolves.toBe('010C1');
    await expect(elm.readRpm()).resolves.toBe(1726);
    expect(transport.commands()).toEqual(['010C1', '010C1']);
  });

  it('falls back to 010C when 010C1 is rejected', async () => {
    const transport = new FakeTransport();
    transport.responder = adapter({ fastRpm: false, adaptiveTiming: true });
    const elm = new Elm327(transport);

    await expect(elm.detectFastRpm()).resolves.toBe('010C');
    await expect(elm.readRpm()).resolves.toBe(620);
    expect(transport.commands()).toEqual(['010C1', '010C']);
  });

  it('falls back to 010C when 010C1 answers without RPM', async () => {
    const transport = new FakeTransport();
    transport.responder = (command) => (command === '010C1' ? 'OK\r\r>' : '410C09B0\r\r>');
    const elm = new Elm327(transport);
    await expect(elm.detectFastRpm()).resolves.toBe('010C');
  });

  it('does not hide a disconnect during detection', async () => {
    const transport = new FakeTransport();
    transport.isConnected = false;
    const elm = new Elm327(transport);
    await expect(elm.detectFastRpm()).rejects.toBeInstanceOf(DisconnectedError);
  });

  it('readRpm returns null when the answer has no RPM', async () => {
    const transport = new FakeTransport();
    transport.responder = () => '4100BE3EB811\r\r>';
    const elm = new Elm327(transport);
    await expect(elm.readRpm()).resolves.toBeNull();
  });
});
