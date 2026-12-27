type TimeInputOptions = {
  read(): number;
  format(value: number): string;
  parse(value: string): number;
  commit(value: number): Promise<unknown>;
  begin?(): void;
  /** Only track offsets opt into live frame alignment. */
  step?(direction: -1 | 1, from: number, signal: AbortSignal): Promise<number>;
  failed?(error: unknown): void;
};

type Steps = { controller: AbortController; tail: Promise<void>; count: number };

/** Enter/blur commits once. Escape also undoes live frame alignment, while
 * normal text fields retain native arrow editing and composition behavior. */
export function installTimeInput(input: HTMLInputElement, options: TimeInputOptions) {
  let original = options.read(), preview: number | undefined;
  let disposed = false, cancelled = false, committing = false, revision = 0, steps: Steps | undefined;
  function cancelSteps() {
    revision++;
    steps?.controller.abort();
    steps = undefined;
    input.removeAttribute('aria-busy');
  }
  function clearError() {
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-description');
  }
  function display(value: number) {
    input.value = options.format(value);
    clearError();
  }
  function parse() {
    try { return options.parse(input.value); }
    catch (error) {
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-description', String(error));
    }
  }
  function failed(error: unknown, token: number) {
    if (token !== revision) return;
    display(options.read());
    if (error instanceof Error && error.name === 'AbortError') return;
    if (options.failed) options.failed(error);
    else {
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-description', String(error));
    }
  }
  const focus = input.onfocus = () => {
    cancelSteps();
    cancelled = committing = false;
    preview = undefined;
    options.begin?.();
    original = options.read();
    display(original);
    input.select();
  };
  const change = input.oninput = () => {
    cancelSteps();
    committing = false;
    clearError();
  };

  function enqueue(direction: -1 | 1, repeat: boolean) {
    if (!options.step || committing) return;
    const batch = steps ??= { controller: new AbortController(), tail: Promise.resolve(), count: 0 };
    // Keep discrete key presses ordered without accumulating unbounded held-key lag.
    if (repeat && batch.count >= 2) return;
    batch.count++;
    input.setAttribute('aria-busy', 'true');
    const { signal } = batch.controller;
    batch.tail = batch.tail.then(async () => {
      if (signal.aborted) return;
      const from = parse();
      if (from === undefined) return;
      const value = await options.step!(direction, from, signal);
      if (signal.aborted) return;
      preview = value;
      display(value);
      if (input.ownerDocument.activeElement === input) input.select();
    }).catch(error => {
      if (signal.aborted) return;
      cancelSteps();
      committing = false;
      failed(error, revision);
    }).finally(() => {
      if (!--batch.count && steps === batch) {
        steps = undefined;
        input.removeAttribute('aria-busy');
      }
    });
  }

  async function commit(blur: boolean) {
    if (cancelled || committing) return;
    const token = revision;
    committing = true;
    try {
      if (steps) await steps.tail;
      if (token !== revision) return;
      if (preview !== undefined || input.value !== options.format(original)) {
        const value = parse();
        if (value === undefined) return;
        if (value !== options.read()) await options.commit(value);
        if (token !== revision) return;
        original = options.read();
        preview = undefined;
        display(original);
      }
      if (blur) input.blur();
    } catch (error) {
      failed(error, token);
    } finally {
      if (token === revision) committing = false;
    }
  }
  async function undoStep(value: number, token: number) {
    try { await options.commit(value); }
    catch (error) { failed(error, token); }
  }
  const keydown = input.onkeydown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (options.step && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
        && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      event.stopPropagation();
      enqueue(event.key === 'ArrowLeft' ? -1 : 1, event.repeat);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void commit(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelled = true;
      cancelSteps();
      const undo = preview !== undefined && preview !== original && preview === options.read();
      display(undo ? original : options.read());
      input.blur();
      if (undo) void undoStep(original, revision);
    }
  };
  const blur = input.onblur = () => { void commit(false); };
  display(original);
  return {
    sync(value: number) {
      if (!disposed && input.ownerDocument.activeElement !== input && !committing && !steps) display(value);
    },
    dispose() {
      if (disposed) return;
      disposed = cancelled = true;
      cancelSteps();
      if (input.onfocus === focus) input.onfocus = null;
      if (input.oninput === change) input.oninput = null;
      if (input.onkeydown === keydown) input.onkeydown = null;
      if (input.onblur === blur) input.onblur = null;
    },
  };
}
