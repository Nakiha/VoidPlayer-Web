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
