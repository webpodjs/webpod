/**
 * A terminal on the page for host processes (docs/design/host-terminal.md, section 3): Linux's line discipline as far as
 * its programs use it. The app's keys come in (`keys`), what the process reads goes out on demand (`take`), its output
 * is post-processed for the screen (`output`), and the special characters make signals for the foreground group.
 *
 * Cooked mode (ICANON, the default): a line is edited here (erase, kill, word erase, literal next), echoed, and handed
 * to the reader once it ends (a newline, or ^D with something on it); ^D on an empty line is one end of file. Raw mode
 * is node's (libuv's uv_tty_set_mode RAW: no ICANON, ECHO, ISIG, IEXTEN or ICRNL; OPOST kept), which `setRawMode` and
 * a WASI program's `tty_set` ask for.
 */

/** Signals the terminal sends. */
export const SIGHUP = 1, SIGINT = 2, SIGQUIT = 3, SIGTSTP = 20, SIGWINCH = 28;

const VINTR = 0x03, VQUIT = 0x1c, VERASE = 0x7f, VERASE2 = 0x08, VKILL = 0x15, VEOF = 0x04, VSUSP = 0x1a, VWERASE = 0x17, VLNEXT = 0x16, VREPRINT = 0x12;
const CR = 0x0d, NL = 0x0a, TAB = 0x09;

/** An end of file the reader takes once (^D on an empty line). */
export const EOF = Symbol("eof");
export type Readable = Uint8Array | typeof EOF;

export interface TerminalModes {
  icanon: boolean;
  echo: boolean;
  isig: boolean;
  icrnl: boolean;
  iexten: boolean;
  opost: boolean;
}

const COOKED: TerminalModes = { icanon: true, echo: true, isig: true, icrnl: true, iexten: true, opost: true };
const RAW: TerminalModes = { icanon: false, echo: false, isig: false, icrnl: false, iexten: false, opost: true };

export interface LineDisciplineHooks {
  /** Bytes for the screen (echo). */
  echo(bytes: Uint8Array): void;
  /** A signal for the foreground process group. */
  signal(signum: number): void;
  /** Something became readable (a line ended, raw bytes came, an end of file). */
  readable(): void;
}

/** UTF-8 continuation byte. */
const cont = (b: number) => (b & 0xc0) === 0x80;

export class LineDiscipline {
  modes: TerminalModes = { ...COOKED };
  readonly #h: LineDisciplineHooks;
  /** The line being edited (cooked mode). */
  #line: number[] = [];
  /** What the reader can take, in order. */
  readonly #ready: Readable[] = [];
  #lnext = false;

  constructor(hooks: LineDisciplineHooks) {
    this.#h = hooks;
  }

  /** node's raw mode on (true) or off: cooked again, with what was typed in raw mode left for the reader. */
  setRaw(raw: boolean): void {
    this.modes = raw ? { ...RAW } : { ...COOKED };
    if (raw && this.#line.length) this.#flushLine();
  }

  /** Bytes or an end of file waiting for the reader. */
  pending(): number {
    return this.#ready.reduce((n, x) => n + (x === EOF ? 0 : x.length), 0) + (this.#ready.includes(EOF) ? 1 : 0);
  }

  /** What the reader takes now: at most max bytes, an end of file, or null when nothing is ready. */
  take(max: number): Readable | null {
    const head = this.#ready[0];
    if (head === undefined) return null;
    if (head === EOF) {
      this.#ready.shift();
      return EOF;
    }
    if (head.length <= max) {
      this.#ready.shift();
      return head;
    }
    this.#ready[0] = head.subarray(max);
    return head.subarray(0, max);
  }

  /** The app's keys. */
  keys(data: Uint8Array): void {
    const m = this.modes;
    if (!m.icanon && !m.isig && !m.echo && !m.icrnl) {
      if (data.length) {
        this.#ready.push(data.slice());
        this.#h.readable();
      }
      return;
    }
    let raw: number[] = [];
    const flushRaw = () => {
      if (raw.length) {
        this.#ready.push(Uint8Array.from(raw));
        raw = [];
        this.#h.readable();
      }
    };
    const echo: number[] = [];
    const flushEcho = () => {
      if (echo.length) {
        this.#h.echo(Uint8Array.from(echo));
        echo.length = 0;
      }
    };
    for (let b of data) {
      if (this.#lnext) {
        this.#lnext = false;
        if (m.echo) this.#echoChar(b, echo);
        if (m.icanon) this.#line.push(b);
        else raw.push(b);
        continue;
      }
      if (m.isig && (b === VINTR || b === VQUIT || b === VSUSP)) {
        // The line and what was ready go (no NOFLSH), the character is echoed as ^C, the group gets the signal.
        this.#line = [];
        this.#ready.length = 0;
        raw = [];
        if (m.echo) echo.push(0x5e, b + 0x40);
        flushEcho();
        this.#h.signal(b === VINTR ? SIGINT : b === VQUIT ? SIGQUIT : SIGTSTP);
        continue;
      }
      if (b === CR && m.icrnl) b = NL;
      if (!m.icanon) {
        if (m.iexten && b === VLNEXT) {
          this.#lnext = true;
          continue;
        }
        if (m.echo) this.#echoChar(b, echo);
        raw.push(b);
        continue;
      }
      if (m.iexten && b === VLNEXT) {
        this.#lnext = true;
        if (m.echo) echo.push(0x5e, 0x08);
        continue;
      }
      if (b === VERASE || b === VERASE2) {
        this.#erase(1, echo);
        continue;
      }
      if (b === VKILL) {
        this.#erase(Infinity, echo);
        continue;
      }
      if (m.iexten && b === VWERASE) {
        this.#eraseWord(echo);
        continue;
      }
      if (m.iexten && b === VREPRINT) {
        if (m.echo) echo.push(0x5e, 0x52, CR, NL, ...this.#line);
        continue;
      }
      if (b === VEOF) {
        if (this.#line.length) this.#flushLine();
        else {
          this.#ready.push(EOF);
          this.#h.readable();
        }
        continue;
      }
      this.#line.push(b);
      if (m.echo) b === NL ? echo.push(CR, NL) : this.#echoChar(b, echo);
      if (b === NL) this.#flushLine();
    }
    flushEcho();
    flushRaw();
  }

  /** The input ended: the line typed so far, then an end of file. */
  end(): void {
    if (this.#line.length) this.#flushLine();
    this.#ready.push(EOF);
    this.#h.readable();
  }

  /** The process's output for the screen: \n as \r\n (OPOST, ONLCR). */
  output(data: Uint8Array): Uint8Array {
    if (!this.modes.opost) return data;
    let n = 0;
    for (const b of data) if (b === NL) n++;
    if (n === 0) return data;
    const out = new Uint8Array(data.length + n);
    let o = 0;
    for (const b of data) {
      if (b === NL) out[o++] = CR;
      out[o++] = b;
    }
    return out;
  }

  #flushLine(): void {
    this.#ready.push(Uint8Array.from(this.#line));
    this.#line = [];
    this.#h.readable();
  }

  /** Echo of a character: a control character as ^X (ECHOCTL), but tab and newline. */
  #echoChar(b: number, echo: number[]): void {
    if (b < 0x20 && b !== TAB && b !== NL) echo.push(0x5e, b + 0x40);
    else if (b === 0x7f) echo.push(0x5e, 0x3f);
    else echo.push(b);
  }

  /** Erases up to n characters of the line (a UTF-8 sequence is one; ECHOE: \b \b, two for a ^X). */
  #erase(n: number, echo: number[]): void {
    const line = this.#line;
    for (let k = 0; k < n && line.length; k++) {
      let b = line.pop()!;
      while (cont(b) && line.length) b = line.pop()!;
      if (!this.modes.echo) continue;
      const width = b < 0x20 && b !== TAB ? 2 : b === 0x7f ? 2 : 1;
      for (let i = 0; i < width; i++) echo.push(0x08, 0x20, 0x08);
    }
  }

  /** ^W: the blanks before the cursor, then the word before them. */
  #eraseWord(echo: number[]): void {
    const line = this.#line;
    const blank = (b: number) => b === 0x20 || b === TAB;
    while (line.length && blank(line[line.length - 1]!)) this.#erase(1, echo);
    while (line.length && !blank(line[line.length - 1]!)) this.#erase(1, echo);
  }
}
