import test from 'node:test';
import assert from 'node:assert/strict';
import { installTimeInput } from '../../src/ui/time-input.ts';
import { deferred } from '../helpers/deferred.ts';
import { parseTimeInput } from '../../shared/review/time-input.ts';
test('inline time accepts seconds and timecodes; offset defaults to signed milliseconds',()=>{
  for(const s of ['3.3','00:03.300','3.3s','3300ms','3300 ms']) assert.equal(parseTimeInput(s),3300000);
  assert.equal(parseTimeInput('1:02:03.004'),3723004000);
  assert.equal(parseTimeInput('03:00'),180000000);
  assert.equal(parseTimeInput('-3.3','ms',true),-3300);
  assert.equal(parseTimeInput('+00:03.300','ms',true),3300000);
  assert.equal(parseTimeInput('0.000001'),1);
  for(const s of ['', '3abc','00:63.1','1:99:00','-1','Infinity','1e3','00:03s','999999999999999999'])assert.throws(()=>parseTimeInput(s));
});

test('only offset editors take plain arrows, and Escape cancels queued work without a stale commit', async () => {
  let edits = 0, steps = 0;
  const pending = deferred<number>();
  const input = {
    value: '', setAttribute() {}, removeAttribute() {}, select() {},
    blur() { element.onblur?.call(element, {} as FocusEvent); },
  };
  const element = input as unknown as HTMLInputElement;
  const base = {
    read: () => 12345,
    parse: (value: string) => parseTimeInput(value, 'ms', true),
    format: (us: number) => (us / 1000) + ' ms',
    commit: async () => { edits++; },
  };
  function key(key: string, patch: Partial<KeyboardEvent> = {}) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ...patch });
    element.onkeydown?.call(element, event as KeyboardEvent);
    return event.defaultPrevented;
  }
  installTimeInput(element, base);
  assert.equal(key('ArrowLeft'), false);
  const editor = installTimeInput(element, { ...base, step: async (_direction, from) => {
    steps++;
    assert.equal(from, 12345);
    return pending.promise;
  } });
  element.onfocus?.call(element, {} as FocusEvent);
  assert.equal(key('ArrowLeft', { isComposing: true }), false);
  assert.equal(key('ArrowRight', { shiftKey: true }), false);
  assert.equal(key('ArrowRight'), true);
  assert.equal(key('ArrowRight'), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(steps, 1);
  key('Escape');
  pending.resolve(-44_444);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(input.value, '12.345 ms');
  assert.equal(steps, 1);
  assert.equal(edits, 0);
  editor.dispose();
});

test('time editors release owned handlers, report a rejected write and ignore late failures after disposal', async () => {
  const errors: unknown[] = [], pending = deferred<void>();
  let writes = 0;
  const input = {
    value: '', setAttribute() {}, removeAttribute() {}, select() {}, ownerDocument: {},
    blur() { input.onblur?.call(input, {} as FocusEvent); },
  } as unknown as HTMLInputElement;
  const editor = installTimeInput(input, {
    read: () => 10, format: String, parse: Number,
    commit: async () => {
      if (++writes === 1) throw new Error('seek failed');
      await pending.promise;
    },
    failed: error => errors.push(error),
  });
  const enter = () => input.onkeydown?.call(input, Object.assign(new Event('keydown'), { key: 'Enter' }) as KeyboardEvent);
  input.value = '20';
  enter();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(String(errors[0]), /seek failed/);
  assert.equal(input.value, '10');
  input.value = '30';
  enter();
  editor.dispose();
  pending.reject(new Error('stale seek'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.equal(input.value, '30');
  for (const handler of [input.onkeydown, input.onblur, input.oninput, input.onfocus]) assert.equal(handler, null);
  editor.sync(42);
  assert.equal(input.value, '30');
  const replacement = installTimeInput(input, { read: () => 1, format: String, parse: Number, commit: async () => {} });
  editor.dispose();
  assert.ok(input.onkeydown);
  replacement.dispose();
});

test('a failed Escape undo shows the actual offset and reports the failure', async () => {
  let value = 1;
  const errors: unknown[] = [];
  const input = {
    value: '', setAttribute() {}, removeAttribute() {}, select() {}, ownerDocument: {},
    blur() { input.onblur?.call(input, {} as FocusEvent); },
  } as unknown as HTMLInputElement;
  const editor = installTimeInput(input, {
    read: () => value, format: String, parse: Number,
    step: async () => ++value, commit: async () => { throw new Error('restore failed'); },
    failed: error => errors.push(error),
  });
  const key = (key: string) => input.onkeydown?.call(input, Object.assign(new Event('keydown'), { key }) as KeyboardEvent);
  key('ArrowRight');
  await new Promise(resolve => setImmediate(resolve));
  key('Escape');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(String(errors[0]), /restore failed/);
  assert.equal(input.value, '2');
  editor.dispose();
});
