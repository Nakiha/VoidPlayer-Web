import { captureDecodeConfiguration } from '../media/policy/color-mode.ts';
import { captureColorOutput, defaultColorOutput, type ColorOutput } from '../../shared/color/color-output.ts';
import type { DecodeConfiguration } from '../../shared/color/decode-policy-types.ts';
import type { ChannelMode } from '../../shared/presentation/viewport.ts';

export type Configuration = DecodeConfiguration & { readonly colorOutput: ColorOutput };

export function captureConfiguration(value: Configuration): Configuration {
  return Object.freeze({ ...captureDecodeConfiguration(value), colorOutput: captureColorOutput(value.colorOutput) });
}

/** A session owns its immutable decode/display snapshots. The presenter observes its
 * channel live so geometry-only redraws can reuse the already uploaded planes. */
export class SessionConfiguration {
  private active?: Promise<void>;
  private previous?: Configuration;
  private current: Configuration;
  private currentChannel: ChannelMode = 'rgb';

  constructor(decode = captureDecodeConfiguration(), colorOutput = defaultColorOutput()) {
    this.current = captureConfiguration({ ...decode, colorOutput });
  }
  get colorMode() { return this.current.colorMode; }
  get colorOutput() { return this.current.colorOutput; }
  get channel() { return this.currentChannel; }
  setChannel(value: ChannelMode) {
    if (!['rgb', 'y', 'u', 'v'].includes(value)) throw new Error('通道模式必须是 rgb、y、u 或 v。');
    this.currentChannel = value;
  }
  get pending() { return !!this.active; }
  defaults() { return this.previous ?? this.current; }
  snapshot() { return this.current; }
  apply(value: Configuration) { this.current = captureConfiguration(value); }
  settled() { return this.active ?? Promise.resolve(); }

  /** A new source intent can cancel immediately, but must wait for rollback
   * before capturing the conditions of its own open. */
  async run<T>(work: (previous: Configuration) => Promise<T>): Promise<T> {
    if (this.active) throw Error('Session configuration transactions must be serialized');
    let release!: () => void;
    const active = new Promise<void>(resolve => release = resolve);
    const previous = this.current;
    this.active = active;
    this.previous = previous;
    try { return await work(previous); }
    finally {
      if (this.active === active) {
        this.active = undefined;
        this.previous = undefined;
      }
      release();
    }
  }
}
