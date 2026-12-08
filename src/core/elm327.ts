import { type DebugLog, showControlChars } from './debugLog';
import {
  AdapterError,
  BusInitError,
  CanError,
  DisconnectedError,
  ElmError,
  ForbiddenCommandError,
  NoDataError,
  StoppedError,
  TimeoutError,
  UnableToConnectError,
  UnsupportedCommandError,
} from './elm327Errors';
import { parseRpm } from './rpm';
import type { Transport } from './transport';

// ---------------------------------------------------------------------------------------------
// Safety allowlist (PLAN.md, Section 7). The app is read-only: anything not listed here is
// rejected BEFORE it reaches the adapter. Do not weaken this.
// ---------------------------------------------------------------------------------------------

const ALLOWED_AT_COMMANDS = new Set([
  'ATZ', // reset
  'ATWS', // warm start
  'ATI', // version
  'ATE0', // echo off / on
  'ATE1',
  'ATL0', // linefeeds off / on
  'ATL1',
  'ATS0', // spaces off / on
  'ATS1',
  'ATH0', // headers off / on
  'ATH1',
  'ATSP0', // automatic protocol
  'ATAT0', // adaptive timing off / normal / aggressive
  'ATAT1',
  'ATAT2',
  'ATRV', // battery voltage
  'ATDPN', // protocol number
]);

const ALLOWED_PATTERNS = [
  /^ATST[0-9A-F]{2}$/, // response timeout
  /^01[0-9A-F]{2}[1-9A-F]?$/, // mode 01 (live data), optional expected-response count
  /^09[0-9A-F]{2}$/, // mode 09 (vehicle info, e.g. VIN)
];

/**
 * Canonical form of a command: surrounding spaces removed, uppercase. Returns null if it
 * contains anything other than letters and digits, including \r or \n anywhere. That blocks
 * "010C\r04" (two commands in one string) and any other trick to smuggle a second command
 * past the allowlist.
 */
export function normalizeCommand(command: string): string | null {
  const normalized = command.replace(/^[ \t]+|[ \t]+$/g, '').toUpperCase();
  return /^[A-Z0-9]+$/.test(normalized) ? normalized : null;
}

export function isAllowedCommand(command: string): boolean {
  const normalized = normalizeCommand(command);
  if (normalized === null) return false;
  return (
    ALLOWED_AT_COMMANDS.has(normalized) ||
    ALLOWED_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

// ---------------------------------------------------------------------------------------------
// Answer cleanup and error mapping
// ---------------------------------------------------------------------------------------------

type ElmErrorClass = new (message: string, command: string, lines?: readonly string[]) => ElmError;

/** Matched against each answer line with spaces removed and uppercased. */
const ERROR_PATTERNS: [RegExp, ElmErrorClass][] = [
  [/^NODATA$/, NoDataError],
  [/^\?$/, UnsupportedCommandError],
  [/UNABLETOCONNECT/, UnableToConnectError],
  [/CANERROR/, CanError],
  [/BUSINIT.*ERROR/, BusInitError],
  [/^STOPPED$/, StoppedError],
  [/BUSERROR|BUSBUSY|BUFFERFULL|DATAERROR|<RXERROR|FBERROR|LVRESET|^ERR\d+$/, AdapterError],
];

function compact(line: string): string {
  return line.replace(/\s+/g, '').toUpperCase();
}

/**
 * Remove control characters except CR, LF and tab. Some clones send NUL bytes, which would
 * hide "NO DATA" or "STOPPED" from the error patterns.
 */
function stripControlChars(text: string): string {
  let result = '';
  for (const ch of text) {
    if (ch >= ' ' ? ch !== '\u007f' : ch === '\r' || ch === '\n' || ch === '\t') result += ch;
  }
  return result;
}

/** Split into lines and drop empty lines, SEARCHING... and the echoed command. */
function cleanLines(raw: string, command: string): string[] {
  return raw
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => {
      const c = compact(line);
      // Some clones keep echoing even after ATE0, so the echo is removed from every answer.
      return c !== '' && c !== 'SEARCHING...' && c !== command;
    });
}

function mapError(lines: readonly string[], command: string): ElmError | null {
  for (const line of lines) {
    const c = compact(line);
    for (const [pattern, ErrorClass] of ERROR_PATTERNS) {
      if (pattern.test(c)) return new ErrorClass(`${command}: ${line}`, command, lines);
    }
  }
  return null;
}

/**
 * Does the answer belong to this request? An OBD request is answered with its positive response
 * (41 + PID for mode 01, 49 + PID for mode 09), unless an error text came back (handled before).
 * Anything else, e.g. "ELM327 v1.5" for 010C1, means the link may be out of step.
 */
function answersRequest(lines: readonly string[], command: string): boolean {
  const obd = /^0([19])([0-9A-F]{2})/.exec(command);
  if (!obd) return true; // AT commands: OK, versions, voltages, ...
  const expected = `4${obd[1]}${obd[2]}`;
  return lines.some((line) => compact(line).includes(expected));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------

export const DEFAULT_TIMEOUT_MS = 1000;

/** A protocol search prints one of these first; it can take several seconds. */
const SEARCH_PATTERN = /SEARCHING|BUSINIT/;

/**
 * Used to get back in step with the adapter (see resync()). It is allowlisted, and if it
 * interrupts a busy adapter, the leftover "TI" is not a valid command and only gives "?".
 */
const RESYNC_COMMAND = 'ATI';
/** Its answer, e.g. "ELM327 v1.5". No OBD answer contains this. */
const RESYNC_ANSWER = /ELM327/i;
const MAX_RESYNC_WRITES = 3;

export interface SendOptions {
  timeoutMs?: number;
  /**
   * Called right before the command is actually written. A command can wait in the queue
   * (or for a late answer to drain) first, so this is the true start of the round trip.
   */
  onSent?: () => void;
}

export interface Elm327Options {
  /** After a timeout, how long to wait for the late answer's `>` before resyncing. */
  drainMs?: number;
  /** How long a resync may take before the adapter counts as gone (DisconnectedError). */
  resyncMs?: number;
  /** During a resync, how long the line must stay quiet before ATI is written again. */
  settleMs?: number;
  /** While the adapter prints SEARCHING... (protocol search), wait at least this long. */
  searchTimeoutMs?: number;
}

export type RpmCommand = '010C1' | '010C';

interface PendingRequest {
  command: string;
  /** Text received since the last `>`. */
  buffer: string;
  /** Called after a chunk that did not complete an answer. */
  onChunk: () => void;
  /** Called with each complete answer: the text before a `>`. */
  onAnswer: (raw: string) => void;
  reject: (error: Error) => void;
}

/**
 * ELM327 driver on top of any Transport.
 *
 * - One command at a time: commands queue up and the next is written only after the
 *   previous answer's `>` prompt arrived. This also holds after a timeout: writing into a busy
 *   adapter interrupts it and mixes up which answer belongs to which command.
 * - Answers are collected across chunks until `>`, cleaned, and mapped to typed errors.
 * - Every command passes the safety allowlist before anything is written.
 */
export class Elm327 {
  /** Version line from ATZ, e.g. "ELM327 v1.5". Set by init(). */
  version: string | null = null;
  /** RPM request in use. `010C1` is faster; set by detectFastRpm(). */
  rpmCommand: RpmCommand = '010C';

  private tail: Promise<unknown> = Promise.resolve();
  private pending: PendingRequest | null = null;
  /** A command timed out and its `>` has not arrived yet: the adapter may still be busy. */
  private awaitingPrompt = false;
  private promptWaiter: (() => void) | null = null;
  /** Set by dispose(), or when the adapter stopped answering. Every later command fails. */
  private closedReason: string | null = null;
  private readonly unsubscribers: (() => void)[];
  private readonly drainMs: number;
  private readonly resyncMs: number;
  private readonly settleMs: number;
  private readonly searchTimeoutMs: number;

  constructor(
    private readonly transport: Transport,
    private readonly log?: DebugLog,
    options: Elm327Options = {},
  ) {
    this.drainMs = options.drainMs ?? 500;
    this.resyncMs = options.resyncMs ?? 2500;
    this.settleMs = options.settleMs ?? 500;
    this.searchTimeoutMs = options.searchTimeoutMs ?? 10_000;
    this.unsubscribers = [
      transport.onData((chunk) => this.handleData(chunk)),
      transport.onClose((error) => this.handleClose(error)),
    ];
  }

  /**
   * Stop using the transport: stop listening, fail the command in flight and every queued or
   * later one with DisconnectedError, and never write again. Used to cancel a connect.
   */
  dispose(): void {
    this.closedReason ??= 'driver closed';
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers.length = 0;
    const request = this.pending;
    this.pending = null;
    if (request) {
      request.reject(new DisconnectedError(`${request.command}: cancelled`, request.command));
    }
    this.promptWaiter?.();
  }

  /** Send one command and resolve with its cleaned answer lines. */
  send(command: string, options: SendOptions = {}): Promise<string[]> {
    const normalized = normalizeCommand(command);
    if (normalized === null || !isAllowedCommand(normalized)) {
      const error = new ForbiddenCommandError(
        `Command not allowed: ${JSON.stringify(command)}`,
        command,
      );
      this.log?.add('error', error.message);
      return Promise.reject(error);
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // Promise-chain queue: each command starts only after the previous one settled.
    const run = this.tail.then(() => this.execute(normalized, timeoutMs, options.onSent));
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Reset and configure the adapter, then trigger the OBD protocol search. */
  async init(): Promise<void> {
    const reset = await this.reset();
    this.version = reset.find((line) => /ELM327/i.test(line)) ?? null;

    for (const command of ['ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATSP0']) {
      await this.send(command);
    }

    try {
      await this.send('ATAT2');
    } catch (error) {
      if (!(error instanceof UnsupportedCommandError)) throw error;
      this.log?.add('info', 'ATAT2 not supported, keeping default timing');
    }

    // The first OBD request starts the protocol search, which can take several seconds.
    await this.send('0100', { timeoutMs: 10000 });
  }

  /** Use `010C1` (returns after the first ECU answers) if it works, else plain `010C`. */
  async detectFastRpm(): Promise<RpmCommand> {
    try {
      const lines = await this.send('010C1');
      if (parseRpm(lines) !== null) {
        this.rpmCommand = '010C1';
        this.log?.add('info', 'Using fast RPM request 010C1');
        return this.rpmCommand;
      }
      this.log?.add('info', '010C1 gave no valid RPM, falling back to 010C');
    } catch (error) {
      if (error instanceof DisconnectedError || !(error instanceof ElmError)) throw error;
      this.log?.add('info', `010C1 failed (${error.name}), falling back to 010C`);
    }
    this.rpmCommand = '010C';
    return this.rpmCommand;
  }

  /** Request RPM once. Resolves null if the answer has no valid RPM. */
  async readRpm(options: SendOptions = {}): Promise<number | null> {
    return parseRpm(await this.send(this.rpmCommand, options));
  }

  /**
   * ATZ. PLAN.md says its answer is ignored: STOPPED, ? or LV RESET only mean it reached a busy
   * or confused adapter (e.g. one still searching from an earlier attempt). The adapter has
   * printed its prompt by then, so it is idle and one more ATZ works.
   */
  private async reset(): Promise<string[]> {
    try {
      return await this.send('ATZ', { timeoutMs: 2000 });
    } catch (error) {
      if (
        !(error instanceof ElmError) ||
        error instanceof DisconnectedError ||
        error instanceof TimeoutError
      ) {
        throw error;
      }
      this.log?.add('info', `ATZ answered ${error.name}, resetting once more`);
      // The leftover of the interrupted ATZ may still be answered ("?"): wait for that prompt
      // (or resync) before writing again.
      this.awaitingPrompt = true;
      return this.send('ATZ', { timeoutMs: 2000 });
    }
  }

  private async execute(
    command: string,
    timeoutMs: number,
    onSent?: () => void,
  ): Promise<string[]> {
    this.throwIfClosed(command);
    if (this.awaitingPrompt) {
      // Never write before the previous `>`: see the class comment.
      const arrived = await this.waitForPrompt();
      this.throwIfClosed(command);
      if (!arrived && this.transport.isConnected) await this.resync();
    }
    if (!this.transport.isConnected) {
      throw new DisconnectedError(`${command}: not connected`, command);
    }

    const raw = await this.exchange(command, timeoutMs, onSent);
    const lines = cleanLines(raw, command);
    const error = mapError(lines, command);
    if (error) {
      this.log?.add('error', `${error.name}: ${error.message}`);
      throw error;
    }
    if (!answersRequest(lines, command)) {
      // Maybe the late answer to something else: the link may be out of step. Check it (wait
      // for a `>`, else resync) before the next write, so a mix-up cannot carry on.
      this.awaitingPrompt = true;
      this.log?.add('info', `${command}: unexpected answer, checking the link before going on`);
    }
    return lines;
  }

  private throwIfClosed(command: string): void {
    if (this.closedReason !== null) {
      throw new DisconnectedError(`${command}: ${this.closedReason}`, command);
    }
  }

  /** The only place that writes to the transport. Checks the allowlist once more. */
  private writeCommand(command: string): Promise<void> {
    if (!isAllowedCommand(command)) {
      return Promise.reject(
        new ForbiddenCommandError(`Command not allowed: ${JSON.stringify(command)}`, command),
      );
    }
    return this.transport.write(`${command}\r`);
  }

  /** Write the command and resolve with the raw text before the `>` prompt. */
  private exchange(command: string, timeoutMs: number, onSent?: () => void): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const searchTimeoutMs = Math.max(timeoutMs, this.searchTimeoutMs);
      let searching = false;
      const onTimeout = () => {
        if (this.pending !== request) return;
        this.pending = null;
        // The adapter may still be busy and answer later. Until its `>` arrives nothing may
        // be written, or that late answer would be taken as the next command's answer.
        this.awaitingPrompt = true;
        this.logPartial(request);
        const waited = searching ? searchTimeoutMs : timeoutMs;
        const error = new TimeoutError(`${command}: no answer within ${waited} ms`, command);
        this.log?.add('error', error.message);
        reject(error);
      };
      let timer = setTimeout(onTimeout, timeoutMs);

      const request: PendingRequest = {
        command,
        buffer: '',
        onChunk: () => {
          // A protocol search takes seconds. Interrupting it would only restart it.
          if (searching || !SEARCH_PATTERN.test(compact(request.buffer))) return;
          searching = true;
          clearTimeout(timer);
          timer = setTimeout(onTimeout, searchTimeoutMs);
          this.log?.add(
            'info',
            `${command}: adapter is searching for the protocol, waiting up to ${searchTimeoutMs} ms`,
          );
        },
        onAnswer: (raw) => {
          clearTimeout(timer);
          this.pending = null;
          resolve(raw);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this.pending = request;

      this.log?.add('tx', command);
      onSent?.();
      this.writeCommand(command).catch((error: unknown) => {
        if (this.pending !== request) return;
        this.pending = null;
        const connected = this.transport.isConnected;
        // The command may have arrived anyway (e.g. only the BLE write confirmation got lost):
        // like after a timeout, wait for a possible answer before writing again.
        if (connected) this.awaitingPrompt = true;
        request.reject(
          connected
            ? new ElmError(`${command}: write failed: ${describe(error)}`, command)
            : new DisconnectedError(`${command}: ${describe(error)}`, command),
        );
      });
    });
  }

  /** Wait for the late `>` of a timed-out command. Resolves false if it does not come in time. */
  private waitForPrompt(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const done = (arrived: boolean) => {
        clearTimeout(timer);
        this.promptWaiter = null;
        resolve(arrived);
      };
      const timer = setTimeout(() => done(false), this.drainMs);
      this.promptWaiter = () => done(true);
    });
  }

  /**
   * Get back in step after a command's `>` never came (a lost write, or an adapter busy for too
   * long). Writes ATI and ignores every answer until the one to our ATI ("ELM327 ..."): then the
   * adapter is idle and the next answer belongs to the next command.
   *
   * If ATI hits a busy adapter it only interrupts it (STOPPED, maybe "?" for the leftover "TI")
   * and gets no answer of its own. Then, once the line has been quiet for settleMs, ATI is
   * written again. Never while an earlier ATI may still be answered: that answer would arrive
   * after we finished and be taken as the next command's answer.
   *
   * If the adapter does not get back in step within resyncMs, it counts as gone: the driver
   * closes and throws DisconnectedError, which ends the session (fail safe).
   */
  private resync(): Promise<void> {
    this.awaitingPrompt = false;
    this.log?.add(
      'info',
      `No answer within ${this.drainMs} ms after a timeout, resyncing with ${RESYNC_COMMAND}`,
    );
    return new Promise<void>((resolve, reject) => {
      let finished = false;
      let writes = 0;
      /** ATI writes that may still get an answer. */
      let unanswered = 0;
      /** Saw STOPPED: an ATI interrupted the adapter and won't be answered (maybe a "?" comes). */
      let interrupted = false;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;

      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        clearTimeout(settleTimer);
        if (this.pending === request) this.pending = null;
        if (error) {
          reject(error);
        } else {
          this.log?.add('info', 'Back in step with the adapter');
          resolve();
        }
      };

      const write = () => {
        writes++;
        unanswered++;
        this.log?.add('tx', RESYNC_COMMAND);
        this.writeCommand(RESYNC_COMMAND).catch((error: unknown) => {
          finish(new DisconnectedError(`${RESYNC_COMMAND}: ${describe(error)}`, RESYNC_COMMAND));
        });
      };

      const markAnswered = () => {
        unanswered = Math.max(0, unanswered - 1);
      };

      // The line has been quiet for settleMs.
      const onQuiet = () => {
        // STOPPED and no "?" after it: this firmware drops the whole interrupting line.
        if (interrupted) {
          interrupted = false;
          markAnswered();
        }
        if (unanswered === 0 && writes < MAX_RESYNC_WRITES) write();
      };

      const armSettle = () => {
        clearTimeout(settleTimer);
        if (unanswered > 0 && !interrupted) return; // an ATI answer may still be on its way
        settleTimer = setTimeout(onQuiet, this.settleMs);
      };

      const request: PendingRequest = {
        command: RESYNC_COMMAND,
        buffer: '',
        onChunk: armSettle,
        onAnswer: (raw) => {
          const lines = cleanLines(raw, RESYNC_COMMAND).map(compact);
          if (RESYNC_ANSWER.test(raw)) {
            interrupted = false;
            markAnswered();
            if (unanswered === 0) {
              finish();
              return;
            }
          } else if (lines.includes('STOPPED')) {
            if (unanswered > 0) interrupted = true;
          } else if (lines.includes('?')) {
            // The leftover "TI" of an ATI that interrupted the adapter.
            interrupted = false;
            markAnswered();
          }
          // Anything else is the late answer of the command that timed out.
          armSettle();
        },
        reject: (error) => finish(error),
      };

      const deadline = setTimeout(() => {
        this.closedReason ??= 'adapter stopped answering';
        const error = new DisconnectedError(
          `Adapter stopped answering: no reply to ${RESYNC_COMMAND} within ${this.resyncMs} ms`,
          RESYNC_COMMAND,
        );
        this.log?.add('error', error.message);
        finish(error);
      }, this.resyncMs);

      this.pending = request;
      write();
    });
  }

  private handleData(chunk: string): void {
    let data = stripControlChars(chunk);
    while (data !== '') {
      const end = data.indexOf('>');
      const request = this.pending;

      if (!request) {
        // Nobody is waiting for an answer: a stray prompt at connect, the late answer of a
        // command that timed out, or unexpected text after an answer.
        const text = end === -1 ? data : data.slice(0, end + 1);
        if (text.trim() !== '') {
          const kind = this.awaitingPrompt ? 'late' : 'discarded';
          this.log?.add('rx', `(${kind}) ${showControlChars(text)}`);
        }
        if (end === -1) {
          // Text without its `>` yet: the adapter is busy answering something. Wait for that
          // prompt before writing again.
          if (text.trim() !== '') this.awaitingPrompt = true;
          return;
        }
        data = data.slice(end + 1);
        if (this.awaitingPrompt) {
          this.awaitingPrompt = false;
          this.promptWaiter?.();
        }
        continue;
      }

      if (end === -1) {
        request.buffer += data;
        request.onChunk();
        return;
      }

      const raw = request.buffer + data.slice(0, end);
      request.buffer = '';
      data = data.slice(end + 1);
      for (const line of raw.split(/[\r\n]+/)) {
        const trimmed = line.trim();
        if (trimmed !== '') this.log?.add('rx', trimmed);
      }
      request.onAnswer(raw);
    }
  }

  private handleClose(error?: Error): void {
    const reason = error ? describe(error) : 'connection closed';
    this.log?.add(error ? 'error' : 'info', error ? `Connection closed: ${reason}` : reason);
    const request = this.pending;
    this.pending = null;
    if (request) {
      this.logPartial(request);
      request.reject(new DisconnectedError(`${request.command}: ${reason}`, request.command));
    }
    this.awaitingPrompt = false;
    this.promptWaiter?.();
  }

  /** Show text that arrived for a request that never completed (timeout or close). */
  private logPartial(request: PendingRequest): void {
    if (request.buffer.trim() !== '') {
      this.log?.add('rx', `(partial) ${showControlChars(request.buffer)}`);
    }
  }
}
