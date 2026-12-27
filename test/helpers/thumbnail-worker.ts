import { EventEmitter } from 'node:events';
import type { CoverInput } from '../../server/thumbnail-decode.ts';

/** Explicitly separate terminate() acknowledgement from the actual exit event. */
export class ControlledThumbnailWorker extends EventEmitter {
  sent: { serial: number; input: CoverInput }[] = [];
  stops = 0;
  postMessage(message: { serial: number; input: CoverInput }) { this.sent.push(message); }
  async terminate() { this.stops++; return 0; }
  reply(result: object, serial = this.sent.at(-1)?.serial) { this.emit('message', { serial, ...result }); }
  exit() { this.emit('exit', 0); }
}
