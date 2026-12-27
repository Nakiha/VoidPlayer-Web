import {readTsPesUnit, tsPesUnits} from './ts-pes-payload.ts';
import {RecoveredHevcTsPacketSource} from './recovered-hevc-ts-packet-source.ts';
import { TsTransportScan, withTsHead } from './ts-transport.ts';
import {abortableWait} from '../io/media-abort.ts';
import {MediaOpenError} from '../io/media-errors.ts';
import {TsPacketSource,TsCombinationNotMigrated,TsSourceChangedError,extendTsPrefix} from './ts-packet-source.ts';
import type {TsPacketReader,TsPlaybackPrefix,PublishTsPrefix} from './ts-packet-source.ts';
import {TS_PACKET_BUILD,parseTsPacketIndex} from '../indexing/ts-packet-index.ts';
import type {TsPacketIndex,TsPacketRecord} from '../indexing/ts-packet-index.ts';
import {staticTsPsi} from './ts-static-psi.ts';
import {sealJsIndex,isSealedJsIndex} from '../indexing/js-index-proof.ts';

const error=(message:string):never=>{throw new MediaOpenError('container',`JS MPEG-2 TS: ${message}`);};
function startCodes(bytes:Uint8Array){const result:{at:number;type:number}[]=[];for(let at=0;at+3<bytes.length;at++)if(!bytes[at]&&!bytes[at+1]&&bytes[at+2]===1){result.push({at,type:bytes[at+3]});at+=2;}return result;}
function picture(bytes:Uint8Array, codes = startCodes(bytes)){
  const headers=codes.filter(s=>s.type===0);
  if(headers.length!==1||headers[0].at+6>bytes.length)throw new TsCombinationNotMigrated('MPEG-2 TS requires one complete picture per PES');
  for(const code of codes)if(code.type===0xb5&&bytes[code.at+4]>>4===8){if(code.at+9>bytes.length)error('truncated picture coding extension');if((bytes[code.at+6]&3)!==3)throw new TsCombinationNotMigrated('MPEG-2 field pictures require explicit output mapping');}
  const kind=bytes[headers[0].at+5]>>3&7;if(kind<1||kind>3)error('invalid picture coding type');return kind;
}
function sequence(bytes:Uint8Array, codes:ReturnType<typeof startCodes>){
  const parts:Uint8Array[]=[];
  for(let i=0;i<codes.length;i++){const c=codes[i];if(c.type===0)break;
    if(c.type===0xb3||c.type===0xb5&&[1,3].includes(bytes[c.at+4]>>4))parts.push(bytes.subarray(c.at,codes[i+1]?.at??bytes.length));
  }
  const length=parts.reduce((n,p)=>n+p.length,0),out=new Uint8Array(length);let at=0;for(const part of parts){out.set(part,at);at+=part.length;}return out;
}
/** MPEG-2 frame pictures with a single picture per PES. PSI and raw PES
 * clocks share the validators used by AVC/HEVC. Each payload read owns a cursor;
 * no FFmpeg container entry or retained compressed-file buffer is involved. */
export class Mpeg2TsPacketSource {
  index?:TsPacketIndex;nativeConfig:VideoDecoderConfig|undefined;bytesRead=0;packetsRead=0;indexReused=false;
  private closed=false;private checkPsi?:ReturnType<typeof staticTsPsi>;
  private abort=()=>this.close();
  private reader:TsPacketReader;private version:string;private signal:AbortSignal;
  constructor(reader:TsPacketReader,version:string,signal:AbortSignal){this.reader=reader;this.version=version;this.signal=signal;signal.throwIfAborted();signal.addEventListener('abort',this.abort,{once:true});}
  private async read(at:number,n:number){this.signal.throwIfAborted();if(this.closed)error('source closed');
    if(!Number.isSafeInteger(at)||at<0||n<0||n>32*1024*1024||at+n>this.reader.size)error('read bounds');
    const bytes=await abortableWait(this.reader.read(at,n),this.signal);this.signal.throwIfAborted();if(bytes.length!==n)error('short read');this.bytesRead+=n;return bytes;
  }
  private prefix?: TsPlaybackPrefix;
  finishServerPlayback(index: TsPacketIndex) {
    this.index = index;
    this.prefix = undefined;
  }
  async startServerPlayback(prefix: TsPlaybackPrefix) {
    const head = await this.read(0, Math.min(188 * 348, Math.floor(this.reader.size / 188) * 188));
    this.checkPsi = staticTsPsi(head);
    const streams = this.checkPsi.videoStreams;
    if (streams.length !== 1 || streams[0].type !== 2 || streams[0].pid !== prefix.pid) throw new TsSourceChangedError();
    this.prefix = prefix;
    const first = await this.readUnit(0), config = sequence(first, startCodes(first));
    if (config.length !== prefix.configuration.length || config.some((b, i) => b !== prefix.configuration[i])) throw new TsSourceChangedError();
    this.indexReused = true;
  }
  async open(cached?: unknown, progress?: Parameters<TsPacketSource['open']>[1], serverPlayback = false, publish?: PublishTsPrefix) {
    try {
      if (!this.version) error('missing source identity');
      const head = await this.read(0, Math.min(188 * 348, Math.floor(this.reader.size / 188) * 188));
      this.checkPsi = staticTsPsi(head);
      const streams = this.checkPsi.videoStreams;
      if(streams.length!==1||streams[0].type!==2)throw new TsCombinationNotMigrated('MPEG-2 adapter requires one declared MPEG-2 video track');const pid=streams[0].pid;
      const restored=parseTsPacketIndex(cached,this.version,this.reader.size);
      if(restored&&restored.codec==='mpeg2video'&&isSealedJsIndex(restored)){
        if(restored.pid!==pid)throw new TsSourceChangedError();this.index=restored;
        await this.readUnit(0);this.indexReused=true;return restored;
      }
      if (serverPlayback) throw new MediaOpenError('input', '服务端 TS 播放索引与媒体不一致。');
      const scan = new TsTransportScan(this.reader.size), packets: TsPacketRecord[] = [], times = new Set<number>();
      let configuration: Uint8Array | undefined, highPts = -Infinity, anchor = -1;
      let boundary: { count: number; high: number; next: number } | undefined;
      for await (const { start, end, clock, bytes } of tsPesUnits(scan, withTsHead((a, n) => this.read(a, n), head), pid, this.checkPsi)) {
        this.signal.throwIfAborted();
        if (clock.pts === null) throw new TsCombinationNotMigrated('MPEG-2 packet needs an original PES presentation timestamp');
        const codes = startCodes(bytes), kind = picture(bytes, codes), config = sequence(bytes, codes);
        if (!configuration) {
          if (!config.length || kind !== 1) error('first picture requires a sequence header and intra picture');
          configuration = config;
        } else if (config.length && (config.length !== configuration.length || config.some((b, i) => b !== configuration![i]))) {
          throw new TsCombinationNotMigrated('MPEG-2 sequence changes require configuration segments');
        }
        const au = packets.length, ptsUs = Math.round(clock.pts * 1e6 / 90000);
        if (times.has(ptsUs)) error('ambiguous packet enumeration');
        times.add(ptsUs);
        if (this.prefix && ptsUs < this.prefix.nextPtsUs) error('display order crosses the published boundary');
        // An I picture can be followed by earlier B pictures in an open GOP.
        // Wait for the next reference before committing the preceding group.
        if (boundary) {
          boundary.next = Math.min(boundary.next, ptsUs);
          if (kind !== 3) {
            if (boundary.high < boundary.next && boundary.count > (this.prefix?.packets.length ?? 0)) {
              this.prefix = extendTsPrefix(this.prefix, 'mpeg2video', pid, configuration, packets, boundary.count, boundary.next);
              await publish!(this.prefix);
              this.signal.throwIfAborted();
            }
            boundary = undefined;
          }
        }
        if (kind === 1) anchor = au;
        if (publish && (au === 1 || kind === 1 && au > 0)) boundary = { count: au, high: highPts, next: ptsUs };
        highPts = Math.max(highPts, ptsUs);
        packets.push({au,locator:start,transportEnd:end,pesOffset:start,configuration:0,timestamp:ptsUs/1e6,ptsUs,durationUs:0,size:bytes.length,key:kind===1,timing:{...clock,timebase:[1,90000],origin:'pes'}});
        this.packetsRead++;
        if (au % 128 === 0) progress?.({ packets: au + 1, scannedBytes: end, totalBytes: this.reader.size, bytesRead: this.bytesRead });
      }
      if (scan.damage === 'gap') {
        if (anchor <= 0) error('no safe complete GOP before transport damage');
        scan.limit = packets[anchor].locator;
        packets.length = anchor;
      }
      if (!configuration || !packets.length) error('empty packet enumeration');
      const order=[...packets].sort((a,b)=>a.ptsUs-b.ptsUs);for(let i=0;i<order.length;i++)order[i].durationUs=i+1<order.length?order[i+1].ptsUs-order[i].ptsUs:i?order[i-1].durationUs:0;
      this.index=sealJsIndex<TsPacketIndex>({schema:2,kind:'js-ts-packets',build:TS_PACKET_BUILD,sourceVersion:this.version,size:this.reader.size,streamKey:'video:0',pid,codec:'mpeg2video',
        ...(scan.damage ? { indexIntegrity: 'prefix', indexTruncatedAt: scan.limit, transportLimit: scan.limit } : {}),
        configuration:[...configuration!],packets,completeness:{state:'complete',packets:packets.length}});
      this.prefix = undefined;
      progress?.({ packets: packets.length, scannedBytes: scan.limit, totalBytes: this.reader.size, bytesRead: this.bytesRead });
      return this.index;
    } catch (e) {
      if (!this.prefix) this.close();
      throw e;
    }
  }
  async readUnit(au: number) {
    const index = this.index ?? this.prefix, p = index?.packets[au];
    if (!p || !Number.isSafeInteger(au)) throw new MediaOpenError('container', 'MPEG-2 AU outside index');
    const { bytes, clock } = await readTsPesUnit((at, n) => this.read(at, n), p.locator, p.transportEnd!, index!.pid, this.checkPsi!);
    this.packetsRead++;
    if (bytes.length !== p.size || picture(bytes) === 1 !== p.key || clock.pts !== p.timing.pts || clock.dts !== p.timing.dts)
      error('packet/index mismatch');
    return bytes;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.signal.removeEventListener('abort', this.abort);
    this.index = this.prefix = undefined;
    this.reader.close();
  }
}

/** Delay adapter probing until payload is needed. A completely cached analysis
 * range must remain metadata-only and must not read a startup transport window. */
export class TsContainerPacketSource {
  private source?:TsPacketSource|Mpeg2TsPacketSource|RecoveredHevcTsPacketSource;
  private closed=false;index?:TsPacketIndex;
  private publishedPackets=0;
  private progress?:Parameters<TsPacketSource['open']>[1];private readBytes=0;private scanned=0;private scannedPackets=0;private lastProgress=-Infinity;
  get scanProgress() {
    return { packets: this.scannedPackets, scannedBytes: this.scanned, totalBytes: this.reader.size, bytesRead: this.readBytes };
  }
  private publish(force = false) {
    const now = performance.now();
    if (!this.progress || !force && now - this.lastProgress < 25) return;
    this.lastProgress = now;
    this.progress(this.scanProgress);
  }
  private reader:TsPacketReader;private version:string;private signal:AbortSignal;
  constructor(reader: TsPacketReader, version: string, signal: AbortSignal) {
    let released = false;
    this.reader = {
      size: reader.size, peek: reader.peek?.bind(reader),
      read: async (at, n) => {
        const bytes = await abortableWait(reader.read(at, n), signal);
        this.readBytes += bytes.length;
        this.scanned = Math.max(this.scanned, at + bytes.length);
        this.publish();
        return bytes;
      },
      close() { if (!released) { released = true; reader.close(); } },
    };
    this.version = version;
    this.signal = signal;
  }
  get nativeConfig(){return this.source?.nativeConfig;}
  get packetsRead(){return this.source?.packetsRead??0;}
  get bytesRead(){return this.readBytes;}
  get indexReused(){return this.source?.indexReused??false;}
  private serverPrefix?: TsPlaybackPrefix;
  async startServerPlayback(prefix: TsPlaybackPrefix) {
    if (this.closed || this.source) error('source already opened or closed');
    const Source = prefix.codec === 'mpeg2video' ? Mpeg2TsPacketSource : TsPacketSource;
    this.source = new Source(this.reader, this.version, this.signal);
    this.serverPrefix = prefix;
    await this.source.startServerPlayback(prefix);
  }
  finishServerPlayback(index: TsPacketIndex) {
    if (!this.source || !('finishServerPlayback' in this.source) || !this.serverPrefix || !isSealedJsIndex(index) || index.sourceVersion !== this.version || index.size !== this.reader.size
      || index.recovery || index.codec !== this.serverPrefix.codec || index.pid !== this.serverPrefix.pid) throw new TsSourceChangedError();
    this.source.finishServerPlayback(index);
    this.index = index;
    this.serverPrefix = undefined;
  }
  async open(cached?: unknown, progress?: Parameters<TsPacketSource['open']>[1], serverPlayback = false, publishPrefix?: PublishTsPrefix) {
    try {
      this.progress = progress;
      if (this.closed) error('source closed');
      const restored = parseTsPacketIndex(cached, this.version, this.reader.size);
      const trusted = restored && isSealedJsIndex(restored) ? restored : undefined;
      if (serverPlayback && !trusted) error('server playback requires a verified index');
      let codec = trusted?.codec, recovery = !!trusted?.recovery;
      let head: Uint8Array | undefined;
      if (!trusted) {
        const n = Math.min(188 * 348, Math.floor(this.reader.size / 188) * 188);
        head = await this.reader.read(0, n);
        if (head.length !== n) throw new MediaOpenError('input', 'Short TS source read');
        let valid = 0;
        while (valid < n && head[valid] === 0x47) valid += 188;
        try {
          const streams = staticTsPsi(head.subarray(0, valid)).videoStreams;
          if (streams.length === 1 && streams[0].type === 2) codec = 'mpeg2video';
        } catch (e) {
          if (!(e instanceof TsCombinationNotMigrated) || !/(188-byte TS|complete startup PSI)/.test(e.message)) throw e;
          recovery = true;
        }
      }
      const limit = !recovery && trusted?.transportLimit || this.reader.size;
      const reader: TsPacketReader = {
        size: limit, peek: this.reader.peek,
        read: head ? withTsHead(this.reader.read, head) : this.reader.read,
        close: () => this.reader.close(),
      };
      const Source = recovery ? RecoveredHevcTsPacketSource : codec === 'mpeg2video' ? Mpeg2TsPacketSource : TsPacketSource;
      this.source = new Source(reader, this.version, this.signal);
      if (this.closed) { this.source.close(); error('source closed'); }
      const inner = trusted && limit !== this.reader.size
        ? sealJsIndex({ ...trusted, size: limit, indexIntegrity: undefined, indexTruncatedAt: undefined, transportLimit: undefined }) : trusted;
      const index = await this.source.open(inner, p => {
        this.scannedPackets = Math.max(this.scannedPackets, p.packets);
        this.scanned = Math.max(this.scanned, p.scannedBytes);
        this.publish();
      }, serverPlayback, publishPrefix && (prefix => {
        const firstGroup = this.publishedPackets === 1;
        this.publishedPackets = prefix.packets.length;
        this.scannedPackets = Math.max(this.scannedPackets, this.publishedPackets);
        const wait = publishPrefix(prefix);
        if (firstGroup) this.publish(true);
        return wait;
      }));
      reader.read = this.reader.read;
      this.index = trusted ?? index;
      this.scannedPackets = index.packets.length;
      this.publish(true);
      return this.index;
    } catch (e) {
      if (!this.publishedPackets) this.close();
      throw e;
    } finally { this.progress = undefined; }
  }
  private active(au: number) {
    if (!this.source || au >= (this.index?.packets.length ?? this.serverPrefix?.packets.length ?? this.publishedPackets))
      throw new MediaOpenError('container', 'TS AU outside playable prefix');
    return this.source;
  }
  readUnit(au: number) { return this.active(au).readUnit(au); }
  readPacket(au: number) {
    const source = this.active(au);
    return source instanceof TsPacketSource ? source.readPacket(au) : source.readUnit(au);
  }
  close(){if(this.closed)return;this.closed=true;this.index=undefined;this.serverPrefix=undefined;if(this.source)this.source.close();else this.reader.close();}
}
