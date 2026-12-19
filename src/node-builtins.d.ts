// Only the Node built-ins used internally. Public types need no @types/node.
declare module "node:crypto" {
  export function randomInt(max: number): number;
  export function randomBytes(size: number): { toString(encoding: "hex"): string };
  export function createHash(algorithm: "sha256"): {
    update(data: string): { digest(): { readUInt32BE(offset: number): number } };
  };
}

declare module "node:timers/promises" {
  export function setImmediate(): Promise<void>;
}
