import type { AnalysisBlock, BlockDepth } from '../../../../shared/analysis/bitstream/contract.ts';
import type { QualityCause, QualitySeverity } from '../../../../shared/analysis/bitstream/quality.ts';
import { formatTime } from '../../../../shared/review/model.ts';
import type { Slot } from '../../../../shared/review/model.ts';
import { msg, t } from '../../../i18n.ts';
import { qualityCauseText, qualitySeverityText } from '../../bitstream-reasons.ts';
import { analysisMetricValue, analysisTrackBadge } from '../card.ts';
import { depthLabel, predictionLabel } from './frame-inspector.ts';

export interface BlockHoverTrack {
  slot: Slot;
  name: string;
  timeUs?: number;
  block: Readonly<AnalysisBlock>;
  depth?: BlockDepth;
  interTools?: readonly string[];
  intraDetail?: { plane: 'Y' | 'CbCr'; rect: { x: number; y: number; width: number; height: number }; modeText: string; tags: readonly string[] } | null;
  interDetail?: { rect: { x: number; y: number; width: number; height: number }; details: readonly string[] } | null;
  quality?: { degradation: number; severity: QualitySeverity; cause: QualityCause } | null;
}

function createTrackDetails(slot: Slot) {
  const element = document.createElement('section');
  element.className = 'bitstream-hit-track';
  element.dataset.slot = slot;
  element.innerHTML = `
    <div class="bitstream-hit-heading">
      <span class="analysis-card-track-name"></span><time class="analysis-card-track-time"></time>
    </div>
    <dl class="bitstream-hit-line">
      <div><dt data-label="position"></dt><dd data-field="position"></dd></div>
      <div><dt data-label="size"></dt><dd data-field="size"></dd></div>
    </dl>
    <dl class="bitstream-hit-line bitstream-hit-prediction-line">
      <div><dt data-label="prediction"></dt><dd data-field="prediction"></dd><dd data-field="inter-tools" hidden></dd></div>
      <div><dt>QP</dt><dd data-field="qp"></dd></div>
      <div data-depth hidden><dt data-label="depth"></dt><dd data-field="depth"></dd></div>
    </dl>
    <dl class="bitstream-hit-line bitstream-hit-intra" hidden>
      <div><dt data-label="intra-detail"></dt><dd data-field="intra-detail"></dd><dd data-field="intra-tags" hidden></dd></div>
    </dl>
    <dl class="bitstream-hit-line bitstream-hit-inter-detail" hidden>
      <div><dt data-label="inter-detail"></dt><dd data-field="inter-detail"></dd></div>
    </dl>
    <div class="bitstream-hit-coding" hidden>
      <span data-label="coding"></span><span data-field="bits"></span><span data-field="kib"></span>
    </div>
    <dl class="bitstream-hit-line bitstream-hit-quality" hidden>
      <div><dt data-label="quality"></dt><dd data-field="quality"></dd></div>
    </dl>`;
  const select = (selector: string) => element.querySelector<HTMLElement>(selector)!;
  select('.bitstream-hit-heading').prepend(analysisTrackBadge(slot));
  const name = select('.analysis-card-track-name'), time = select('time');
  const position = select('[data-field=position]'), size = select('[data-field=size]'), prediction = select('[data-field=prediction]');
  const tools = select('[data-field=inter-tools]');
  const qp = select('[data-field=qp]'), depth = select('[data-field=depth]'), depthTitle = select('[data-label=depth]');
  const depthPair = select('[data-depth]'), coding = select('.bitstream-hit-coding');
  const bits = select('[data-field=bits]'), kib = select('[data-field=kib]');
  const intraRow = select('.bitstream-hit-intra'), intraLabel = select('[data-label=intra-detail]'), intraValue = select('[data-field=intra-detail]'), intraTags = select('[data-field=intra-tags]');
  const interRow = select('.bitstream-hit-inter-detail'), interLabel = select('[data-label=inter-detail]'), interValue = select('[data-field=inter-detail]');
  const qualityRow = select('.bitstream-hit-quality'), qualityValue = select('[data-field=quality]');
  let previousBits: number | undefined;
  let previousTools: readonly string[] | undefined;
  let previousIntraTags = '';
  const updateText = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.textContent = value; };

  function localize() {
    select('[data-label=position]').textContent = t(msg('bitstream.blockPosition', '坐标'));
    select('[data-label=size]').textContent = t(msg('bitstream.blockSize', '块尺寸'));
    select('[data-label=prediction]').textContent = t(msg('bitstream.predictionTypes', '预测类型'));
    select('[data-label=inter-detail]').textContent = t(msg('bitstream.interDetail', '帧间明细'));
    select('[data-label=coding]').textContent = t(msg('bitstream.estimatedCodedSize', '估算编码大小'));
    select('[data-label=quality]').textContent = t(msg('bitstream.qualityDegradation', '质量劣化'));
  }

  function update(track: BlockHoverTrack) {
    const { block } = track;
    if (name.textContent !== track.name) { name.textContent = track.name; name.title = track.name; }
    updateText(time, `${track.timeUs === undefined ? '—' : formatTime(track.timeUs)} PTS`);
    updateText(position, `${block.x}, ${block.y}`);
    updateText(size, `${block.width}×${block.height}`);
    updateText(prediction, predictionLabel(block.mode));
    if (previousTools !== track.interTools) {
      previousTools = track.interTools;
      tools.replaceChildren(...(track.interTools ?? []).map(tool => {
        const tag = document.createElement('span');
        tag.textContent = tool;
        return tag;
      }));
      tools.hidden = !track.interTools?.length;
    }
    updateText(qp, String(block.qp ?? '—'));
    depthPair.hidden = block.depth === undefined;
    if (block.depth !== undefined) {
      updateText(depthTitle, depthLabel(track.depth));
      updateText(depth, String(block.depth));
    }
    coding.hidden = block.bits === undefined;
    if (block.bits !== undefined && block.bits !== previousBits) {
      previousBits = block.bits;
      bits.textContent = `${block.bits} bit · ${block.bits / 8} B`;
      analysisMetricValue(kib, (block.bits / 8192).toFixed(4), 'KiB');
    }
    intraRow.hidden = !track.intraDetail;
    if (track.intraDetail) {
      const detail = track.intraDetail;
      const sameRect = detail.rect.x === block.x && detail.rect.y === block.y &&
        detail.rect.width === block.width && detail.rect.height === block.height;
      updateText(intraLabel, sameRect ? `${detail.plane} ${t(msg('bitstream.intra', '帧内'))}` : `${detail.plane} ${detail.rect.width}×${detail.rect.height}`);
      updateText(intraValue, detail.modeText);
      const tagSig = detail.tags.join('|');
      if (tagSig !== previousIntraTags) {
        previousIntraTags = tagSig;
        intraTags.replaceChildren(...detail.tags.map(text => {
          const tag = document.createElement('span');
          tag.textContent = text;
          return tag;
        }));
      }
      intraTags.hidden = !detail.tags.length;
    }
    interRow.hidden = !track.interDetail?.details.length;
    if (track.interDetail?.details.length) {
      const detail = track.interDetail;
      const sameRect = detail.rect.x === block.x && detail.rect.y === block.y &&
        detail.rect.width === block.width && detail.rect.height === block.height;
      updateText(interLabel, sameRect ? t(msg('bitstream.interDetail', '帧间明细')) : `PU ${detail.rect.width}×${detail.rect.height}`);
      updateText(interValue, detail.details.join(' · '));
    }
    qualityRow.hidden = !track.quality;
    if (track.quality) {
      const q = track.quality;
      const suffix = q.cause !== 'none' ? ` · ${qualityCauseText(q.cause)}` : '';
      updateText(qualityValue, `${q.degradation.toFixed(1)} · ${qualitySeverityText(q.severity)}${suffix}`);
    }
  }

  localize();
  return { element, localize, update };
}

export function installBlockHoverCard(viewport: HTMLElement, signal: AbortSignal) {
  const card = document.createElement('div');
  card.className = 'analysis-card bitstream-hit-tooltip';
  card.hidden = true;
  card.setAttribute('aria-hidden', 'true');
  viewport.append(card);
  let pointer: { x: number; y: number; bounds: DOMRect } | undefined;
  let width = 0, height = 0;
  function position() {
    if (!pointer || !width || !height || card.hidden) return;
    const { x, y, bounds } = pointer;
    const place = (value: number, length: number, limit: number) => {
      const candidate = value + 12 + length <= limit - 8 ? value + 12 : value - length - 12;
      return Math.max(8, Math.min(candidate, limit - length - 8)) + 'px';
    };
    card.style.left = place(x - bounds.left, width, bounds.width);
    card.style.top = place(y - bounds.top, height, bounds.height);
    card.style.visibility = '';
  }
  const observer = new ResizeObserver(([entry]) => {
    if (card.hidden || signal.aborted) return;
    const size = entry.borderBoxSize?.[0];
    width = size?.inlineSize ?? card.offsetWidth;
    height = size?.blockSize ?? card.offsetHeight;
    position();
  });
  observer.observe(card, { box: 'border-box' });
  signal.addEventListener('abort', () => { observer.disconnect(); card.remove(); }, { once: true });

  const details = new Map<Slot, ReturnType<typeof createTrackDetails>>();
  function hide() { if (!card.hidden) card.hidden = true; }
  function show(tracks: readonly BlockHoverTrack[], clientX: number, clientY: number, bounds: DOMRect) {
    if (!tracks.length) return hide();
    if (card.hidden) card.hidden = false;
    const children = tracks.map(track => {
      let row = details.get(track.slot);
      if (!row) {
        row = createTrackDetails(track.slot);
        details.set(track.slot, row);
      }
      row.update(track);
      return row.element;
    });
    if (card.childElementCount !== children.length || children.some((row, i) => row !== card.children[i])) {
      card.replaceChildren(...children);
    }
    pointer = { x: clientX, y: clientY, bounds };
    if (!width) card.style.visibility = 'hidden';
    position();
  }

  return { show, localize() { for (const row of details.values()) row.localize(); }, hide };
}
