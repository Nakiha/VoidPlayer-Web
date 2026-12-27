import { setTimeout as delay } from 'node:timers/promises';

// UI waits observe completed behavior; they do not retry actions or change
// reduced-motion preferences, animation durations, or assertion deadlines.
export async function waitForDialogClosed(page, selector = '#settings', { invoker = '#settings-open', timeout = 30000 } = {}) {
  await page.waitForFunction(({ selector, invoker }) => {
    const dialog = document.querySelector(selector), button = invoker && document.querySelector(invoker);
    return !!dialog && !dialog.open && !dialog.hasAttribute('data-closing')
      && (!invoker || !!button && button.getAttribute('aria-expanded') !== 'true' && document.activeElement === button);
  }, { selector, invoker }, { timeout });
}

export async function settleAppearance(page, { timeout = 30000 } = {}) {
  // Let style changes and ResizeObserver work reach the animation registry.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForFunction(() => document.getAnimations().every(animation =>
    !Number.isFinite(animation.effect?.getComputedTiming().endTime) || animation.playState !== 'running'), null, { timeout });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

// Run in the page after requesting the first track. Surface a terminal load or
// presentation error as soon as it is known, while keeping the real frame gate.
export function firstFrameReady() {
  const state = window.voidPlayer?.getState();
  if (!state || state.busy) return false;
  if (state.error) throw new Error(state.error);
  if (state.tracks[0]?.frame) return true;
  if (!navigator.gpu) {
    const message = document.querySelector('.toast-warning .toast-message')?.textContent;
    throw new Error(message || 'WebGPU unavailable in this browser context');
  }
  return false;
}

// Playwright can match the Promise itself before the browser predicate resolves.
// Evaluate one read at a time. A pending call must also respect the overall deadline.
export async function waitForAsyncCondition(page, predicate, arg, { timeout = 30000, polling = 50 } = {}) {
  const controller = new AbortController();
  const failure = new Error(`Browser condition did not resolve truthy within ${timeout} ms: ${predicate}`);
  const deadline = delay(timeout, null, { signal: controller.signal }).then(() => { throw failure; });
  const poll = async () => {
    while (!controller.signal.aborted) {
      if (await page.evaluate(predicate, arg)) return;
      await delay(polling, null, { signal: controller.signal });
    }
  };
  try {
    await Promise.race([poll(), deadline]);
  } finally {
    controller.abort();
  }
}
