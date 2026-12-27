import type { MediaLoadStatus } from '../media/progress.ts';

/** Only the operation that published a status may revoke its cancellation
 * hook. An external abort or pause can finish before the queued finally. */
export class IncomingMedia {
  status: MediaLoadStatus | null = null;
  private stop?: () => void;

  register(status: MediaLoadStatus, signal: AbortSignal, stop: () => void) {
    this.status = status;
    this.stop = stop;
    const detach = () => {
      signal.removeEventListener('abort', aborted);
      if (this.status === status && this.stop === stop) this.stop = undefined;
    };
    const aborted = () => {
      detach();
      if (this.status === status && status.state === 'loading') {
        status.state = 'cancelled';
        status.finishedAt = Date.now();
      }
    };
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
    return detach;
  }

  cancel() { this.stop?.(); }
}
