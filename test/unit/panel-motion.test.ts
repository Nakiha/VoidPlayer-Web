import test from 'node:test';
import assert from 'node:assert/strict';
import { cssDurationMs } from '../../src/ui/css-time.ts';
import { installPanelMotion } from '../../src/ui/panel-motion.ts';

test('cssDurationMs parses minified second and millisecond tokens with fallbacks', () => {
  assert.equal(cssDurationMs('220ms'), 220);
  assert.equal(cssDurationMs('.22s'), 220);
  assert.equal(cssDurationMs('0.35s'), 350);
  assert.equal(cssDurationMs(' 1.5S '), 1500);
  assert.equal(cssDurationMs('2.2e2MS'), 220);
  assert.equal(cssDurationMs('0s'), 0);
  assert.equal(cssDurationMs('0ms', 350), 0);
  assert.equal(cssDurationMs('220'), 220);
  assert.equal(cssDurationMs('-10ms', 350), 350);
  assert.equal(cssDurationMs('', 350), 350);
  assert.equal(cssDurationMs('auto', 350), 350);
  assert.equal(cssDurationMs('220px', 350), 350);
});

test('panel exit stays mounted, reversed toggles cancel stale hiding, and reduced motion hides immediately', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  function element() {
    const classes = new Set<string>();
    return {
      hidden:true, inert:false, offsetWidth:240,
      style:{width:'',height:'',removeProperty(name:string) { (this as Record<string, unknown>)[name] = ''; }},
      classList:{add:(name:string)=>classes.add(name),remove:(name:string)=>classes.delete(name),toggle:(name:string,on:boolean)=>on?classes.add(name):classes.delete(name)},
      getBoundingClientRect:()=>({width:240,height:180}),
    };
  }
  const panel = element(), workspace = element();
  let reduced = false;
  const overrides = {
    document:{getElementById:()=>panel},
    matchMedia:()=>({matches:reduced}),
    getComputedStyle:()=>({getPropertyValue:()=> '.22s'}),
  };
  for (const [key,value] of Object.entries(overrides)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>{ if(previous) Object.defineProperty(globalThis,key,previous); else Reflect.deleteProperty(globalThis,key); });
  }
  const life = new AbortController();
  const motion = installPanelMotion(workspace as unknown as HTMLElement,life.signal);
  motion.set('sources',true);
  assert.equal(panel.hidden,false);
  motion.set('sources',false);
  assert.equal(panel.hidden,false);
  assert.equal(panel.inert,true);
  assert.equal(panel.style.width,'240px');
  t.mock.timers.tick(100);
  motion.set('sources',true);
  t.mock.timers.tick(220);
  assert.equal(panel.hidden,false);
  assert.equal(panel.inert,false);
  assert.equal(panel.style.width,'');
  motion.set('sources',false);
  t.mock.timers.tick(100);
  assert.equal(panel.hidden,false);
  t.mock.timers.tick(120);
  assert.equal(panel.hidden,true);
  reduced = true;
  motion.set('sources',true);
  motion.set('sources',false);
  assert.equal(panel.hidden,true);
  life.abort();
});
