// Minimal ambient Node.js built-in declarations for offline test typechecking.

declare class Buffer extends Uint8Array {
  static from(input: string, encoding?: string): Buffer;
  static from(input: Uint8Array | ArrayBuffer | readonly number[]): Buffer;
  static concat(list: readonly Uint8Array[]): Buffer;
  toString(encoding?: string): string;
}

declare module "node:http" {
  export interface IncomingHttpHeaders {
    [key: string]: string | string[] | undefined;
  }
  export interface IncomingMessage extends AsyncIterable<Buffer> {
    method?: string;
    url?: string;
    headers: IncomingHttpHeaders;
  }
  export interface ServerResponse {
    statusCode: number;
    setHeader(name: string, value: string | number | readonly string[]): this;
    writeHead(
      statusCode: number,
      headers?: Record<string, string | number | readonly string[]>,
    ): this;
    end(chunk?: string | Uint8Array): this;
  }
  export interface AddressInfo {
    address: string;
    family: string;
    port: number;
  }
  export interface Server {
    listen(port: number, host?: string, callback?: () => void): this;
    address(): AddressInfo | string | null;
    close(callback?: (err?: Error) => void): this;
  }
  export function createServer(
    listener: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  ): Server;
}

declare module "node:test" {
  export interface TestContext {
    name: string;
  }
  export function describe(name: string, fn: () => void | Promise<void>): void;
  export function it(
    name: string,
    fn: (t: TestContext) => void | Promise<void>,
  ): void;
  export function test(
    name: string,
    fn: (t: TestContext) => void | Promise<void>,
  ): void;
}

declare module "node:assert/strict" {
  export function equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T;
  export function notEqual(actual: unknown, expected: unknown, message?: string): void;
  export function deepEqual<T>(actual: unknown, expected: T, message?: string): void;
  export function ok(value: unknown, message?: string): asserts value;
  export function match(value: string, regExp: RegExp, message?: string): void;
  export function rejects(
    block: (() => Promise<unknown>) | Promise<unknown>,
    error?: unknown,
    message?: string,
  ): Promise<void>;
  export function throws(block: () => unknown, error?: unknown, message?: string): void;
  const assertDefault: {
    equal: typeof equal;
    notEqual: typeof notEqual;
    deepEqual: typeof deepEqual;
    ok: typeof ok;
    match: typeof match;
    rejects: typeof rejects;
    throws: typeof throws;
  };
  export default assertDefault;
}
