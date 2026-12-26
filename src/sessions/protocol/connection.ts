// The message layer of the Agent Client Protocol: JSON-RPC 2.0, one message
// per line. Everything that arrives is another program's output, so a line is
// read only up to a size, and one that is not a message is counted and
// dropped, never stored.

/** The agent answered a request with an error. */
export class AgentError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

/** The connection cannot be used any further. */
export class ConnectionError extends Error {}

export interface ConnectionHandlers {
  write(line: string): void;
  notification(method: string, params: Record<string, any>): void;
  /** Answers the agent's request, or returns undefined when acp does not offer the method. */
  request(method: string, params: Record<string, any>): Promise<object | undefined>;
  /** Called once, when the output cannot be read any further. */
  broken(error: ConnectionError): void;
}

const MAX_UNREADABLE_LINES = 1000;

const isObject = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);

export class Connection {
  private pending = '';
  private unreadable = 0;
  private nextId = 0;
  private failure?: ConnectionError;
  private readonly waiting = new Map<number, { resolve(value: Record<string, any>): void; reject(error: Error): void }>();

  constructor(private readonly handlers: ConnectionHandlers, private readonly lineBytes: number) {}

  request(method: string, params: object): Promise<Record<string, any>> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: object): void {
    this.send({ method, params });
  }

  /** Fails every request still waiting, and every later one. */
  close(error: ConnectionError): void {
    if (this.failure) return;
    this.failure = error;
    for (const { reject } of this.waiting.values()) reject(error);
    this.waiting.clear();
  }

  receive(chunk: string): void {
    if (this.failure) return;
    const lines = (this.pending + chunk).split('\n');
    this.pending = lines.pop()!;
    for (const line of lines) {
      if (this.failure) return;
      if (line.length > this.lineBytes) return this.break('a message was too large');
      this.read(line);
    }
    if (this.pending.length > this.lineBytes) this.break('a message was too large');
  }

  private break(why: string): void {
    this.pending = '';
    const error = new ConnectionError(`its output could not be read: ${why}`);
    this.close(error);
    this.handlers.broken(error);
  }

  private send(message: object): void {
    this.handlers.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  private read(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try { message = JSON.parse(line); } catch { /* counted below */ }
    if (!isObject(message) || (typeof message.method !== 'string' && message.id === undefined)) {
      if (++this.unreadable > MAX_UNREADABLE_LINES) this.break('too many lines were not messages');
      return;
    }
    const params = isObject(message.params) ? message.params : {};
    if (typeof message.method !== 'string') return this.settle(message);
    if (message.id === undefined || message.id === null) return this.handlers.notification(message.method, params);
    const { id } = message;
    // Reading goes on while an answer is decided. It is not sent once the connection has ended.
    this.handlers.request(message.method, params).then(
      result => { if (!this.failure) this.send(result ? { id, result } : { id, error: { code: -32601, message: 'Method not found' } }); },
      () => { if (!this.failure) this.send({ id, error: { code: -32603, message: 'Internal error' } }); },
    );
  }

  private settle(message: Record<string, any>): void {
    const waiter = this.waiting.get(message.id);
    if (!waiter) return;
    this.waiting.delete(message.id);
    if (isObject(message.error)) waiter.reject(new AgentError(Number(message.error.code), typeof message.error.message === 'string' ? message.error.message : 'unknown error'));
    else waiter.resolve(isObject(message.result) ? message.result : {});
  }
}
