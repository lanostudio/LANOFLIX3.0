import net from 'node:net';

interface ReadWaiter {
  need: number;
  readAll: boolean;
  resolve: (buf: Buffer) => void;
  reject: (err: Error) => void;
}

const CLOSE_ERROR = new Error('NetSocket was closed');
const CONNECT_TIMEOUT_MS = 12_000;

/**
 * High-throughput, zero-mutex TCP socket drop-in replacement for GramJS's
 * PromisedNetSockets. Eliminates O(N^2) Buffer.concat churn (~95 MB garbage per
 * 512 KB Telegram chunk), detects half-closed FINs immediately, and guards
 * against hung TCP handshakes.
 */
export class FastNetSocket {
  public client: net.Socket | undefined = undefined;
  public closed = true;

  private chunks: Buffer[] = [];
  private headOffset = 0;
  private bufferedBytes = 0;
  private waiter: ReadWaiter | null = null;

  constructor(_proxy?: unknown) {
    // Direct TCP connection (no proxy required in server runtime)
  }

  public async connect(port: number, ip: string): Promise<this> {
    this.resetBuffers();
    const socket = new net.Socket();
    this.client = socket;
    this.closed = false;

    return await new Promise<this>((resolve, reject) => {
      let settled = false;

      const failConnect = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        this.closed = true;
        try {
          socket.destroy();
        } catch {
          // ignore
        }
        if (this.client === socket) {
          this.client = undefined;
        }
        reject(err);
      };

      const connectTimer = setTimeout(() => {
        failConnect(new Error(`TCP connect timeout (${ip}:${port})`));
      }, CONNECT_TIMEOUT_MS);

      socket.once('error', failConnect);

      socket.connect(port, ip, () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        socket.removeListener('error', failConnect);
        socket.setTimeout(0);
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 15_000);

        socket.on('data', (chunk: Buffer) => {
          if (chunk.length === 0) return;
          this.chunks.push(chunk);
          this.bufferedBytes += chunk.length;
          this.flushWaiter();
        });

        socket.on('end', () => {
          this.handleSocketClosed();
        });

        socket.on('error', () => {
          this.handleSocketClosed();
        });

        socket.on('close', () => {
          this.handleSocketClosed();
        });

        resolve(this);
      });
    });
  }

  public write(data: Buffer): void {
    if (this.closed || !this.client || this.client.destroyed) {
      throw CLOSE_ERROR;
    }
    this.client.write(data);
  }

  public async close(): Promise<void> {
    this.closed = true;
    const sock = this.client;
    this.client = undefined;
    if (sock) {
      try {
        sock.removeAllListeners();
        sock.destroy();
        sock.unref();
      } catch {
        // ignore close errors
      }
    }
    this.rejectWaiter(CLOSE_ERROR);
    this.resetBuffers();
  }

  /**
   * Reads exact `number` bytes (compatible with both TCPAbridged.read and TCPFull.readExactly).
   */
  public read(number: number): Promise<Buffer> {
    return this.readExactly(number);
  }

  public readExactly(number: number): Promise<Buffer> {
    if (number <= 0) return Promise.resolve(Buffer.alloc(0));
    if (this.bufferedBytes >= number) {
      return Promise.resolve(this.consumeExact(number));
    }
    if (this.closed) {
      return Promise.reject(CLOSE_ERROR);
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.waiter = { need: number, readAll: false, resolve, reject };
    });
  }

  public readAll(): Promise<Buffer> {
    if (this.bufferedBytes > 0) {
      return Promise.resolve(this.consumeExact(this.bufferedBytes));
    }
    if (this.closed) {
      return Promise.reject(CLOSE_ERROR);
    }
    return new Promise<Buffer>((resolve, reject) => {
      this.waiter = { need: 1, readAll: true, resolve, reject };
    });
  }

  public toString(): string {
    return 'FastNetSocket';
  }

  private resetBuffers(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.bufferedBytes = 0;
  }

  private handleSocketClosed(): void {
    this.closed = true;
    this.rejectWaiter(CLOSE_ERROR);
  }

  private rejectWaiter(err: Error): void {
    const w = this.waiter;
    if (!w) return;
    this.waiter = null;
    w.reject(err);
  }

  private flushWaiter(): void {
    const w = this.waiter;
    if (!w) return;
    if (w.readAll) {
      if (this.bufferedBytes > 0) {
        this.waiter = null;
        w.resolve(this.consumeExact(this.bufferedBytes));
      }
      return;
    }
    if (this.bufferedBytes >= w.need) {
      this.waiter = null;
      w.resolve(this.consumeExact(w.need));
    }
  }

  private consumeExact(need: number): Buffer {
    if (this.chunks.length === 0 || need <= 0) {
      return Buffer.alloc(0);
    }

    // Fast zero-copy path when head chunk alone satisfies `need`
    const first = this.chunks[0];
    const firstAvail = first.length - this.headOffset;
    if (firstAvail >= need) {
      const out = first.subarray(this.headOffset, this.headOffset + need);
      this.headOffset += need;
      this.bufferedBytes -= need;
      if (this.headOffset >= first.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      return out;
    }

    // Single allocation for multi-packet payloads (1 copy instead of ~360 Buffer.concats)
    const out = Buffer.allocUnsafe(need);
    let written = 0;
    while (written < need && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.headOffset;
      const take = Math.min(avail, need - written);
      head.copy(out, written, this.headOffset, this.headOffset + take);
      written += take;
      this.headOffset += take;
      this.bufferedBytes -= take;
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
    }
    return written === need ? out : out.subarray(0, written);
  }
}
