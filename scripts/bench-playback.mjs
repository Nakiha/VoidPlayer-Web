// Runs the shared playback benchmark through WebMCP.
// Default: visible browser, 3 repetitions, 8 seconds or clip end per run.
// Usage: node scripts/bench-playback.mjs [chromium|webkit] [--headless]
// BASE_URL, BENCH_REPEATS, BENCH_DURATION_MS override the defaults.
import { chromium, webkit } from 'playwright';
import { writeFile } from 'node:fs/promises';
const browserName = process.argv[2] === 'webkit' ? 'webkit' : 'chromium';
const headless = process.argv.includes('--headless');
const repeats = Number(process.env.BENCH_REPEATS ?? 3);
const durationMs = Number(process.env.BENCH_DURATION_MS ?? 8000);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 20 || !Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 30000) throw new Error('Invalid benchmark repeat count or duration');
const scenarios = process.env.BENCH_SCENARIOS ? JSON.parse(process.env.BENCH_SCENARIOS) : {
  'hevc-4k-solo': ['mhw_hevc_fullrange_bt709_3s.mp4'],
  'vvc-wasm-solo': ['h266_10s_1920x1080.mp4'],
  'vvc+hevc-4k': ['h266_10s_1920x1080.mp4', 'mhw_hevc_fullrange_bt709_3s.mp4'],
  'mpeg2ts+h264': ['mpeg2_10s_1280x720.ts', 'h264_9s_1920x1080.mp4'],
};
const results = [];
const browser = await (browserName === 'webkit' ? webkit : chromium).launch({ headless, ...(browserName === 'chromium' && process.env.BENCH_CHANNEL ? { channel: process.env.BENCH_CHANNEL } : {}),
  ...(browserName === 'chromium' && process.env.CHROME_EXECUTABLE_PATH && process.env.BENCH_CHANNEL==='chrome' ? {executablePath:process.env.CHROME_EXECUTABLE_PATH}:{}),
  ...(browserName === 'chromium' && process.env.BENCH_HTTP === '1' ? { args: ['--host-resolver-rules=MAP voidplayer.test 127.0.0.1', '--no-proxy-server'] } : {}) });
try {
  for (const [scenario, files] of Object.entries(scenarios)) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    if(process.env.BENCH_COLOR_MODE)await page.addInitScript(mode=>localStorage.setItem('voidplayer.color-mode',mode),process.env.BENCH_COLOR_MODE);
    if(process.env.BENCH_FORCE_WASM==='1')await page.addInitScript(()=>{globalThis.VideoDecoder=undefined;});
    // Repeat in the same page to exercise replacement/worker cleanup, not just cold starts.
    for (let repeat = 1; repeat <= repeats; repeat++) {
      let timer;
      let onCrash;
      try {
        const crashed = new Promise((_, reject) => { onCrash = () => reject(new Error('page crashed')); page.once('crash', onCrash); });
        const run = async () => {
          if (repeat === 1) await page.goto(process.env.BASE_URL ?? 'http://127.0.0.1:5180/');
          await page.bringToFront();
          await page.waitForFunction(() => window.voidPlayer);
          await page.evaluate(async ({ files, referenceDecode }) => {
            const tool = name => window.voidPlayer.tools.find(t => t.name === name);
            const previous = await tool('get_review_session').execute({});
            for (const track of previous.tracks) await tool('remove_review_track').execute({slot:track.slot});
            if (referenceDecode) await tool('set_reference_decode').execute(referenceDecode);
            const lib = await tool('list_library').execute({});
            for (let i = 0; i < files.length; i++) {
              const entry = lib.entries?.find(e => e.name === files[i]);
              if (!entry) throw new Error(`Missing library sample: ${files[i]}`);
              await tool('load_library_item').execute({ id: entry.id, slot: i ? 'B' : 'A' });
            }
          }, { files, referenceDecode: process.env.BENCH_REFERENCE_DECODE ? JSON.parse(process.env.BENCH_REFERENCE_DECODE) : null });
          // A fresh browser context may still have a translucent modal over
          // the video. Finish guest onboarding before timing GPU work.
          const welcome = page.locator('#identity-welcome');
          if (await welcome.isVisible()) {
            await welcome.locator('[data-guest]').click();
            await welcome.waitFor({ state: 'hidden' });
          }
          return page.evaluate(async durationMs => {
            const report = await window.voidPlayer.tools.find(t => t.name === 'benchmark_review').execute({ durationMs });
            if (document.querySelector('#identity-welcome[open]')) throw new Error('Welcome dialog covered the playback benchmark');
            return {...report,presentationSurfaces:[...document.querySelectorAll('canvas[data-color-executor]')].map(c=>({performance:c.dataset.colorPerformance,id:c.id,executor:c.dataset.colorExecutor,width:c.width,height:c.height}))};
          }, durationMs);
        };
        const report = await Promise.race([run(), crashed, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('scenario timeout (including navigation/load)')), durationMs + 45000);
        })]);
        if(process.env.BENCH_DIAGNOSTICS==='1') report.scheduling=await page.evaluate(async()=>{
          const start=performance.now();let frames=0;
          await new Promise(resolve=>{const tick=()=>{frames++;if(performance.now()-start>=1000)resolve();else requestAnimationFrame(tick);};requestAnimationFrame(tick);});
          return{frames,wallMs:performance.now()-start,visible:document.visibilityState,focused:document.hasFocus(),canvases:[...document.querySelectorAll('.frame-presentation')].map(c=>({rect:c.getBoundingClientRect().toJSON(),hidden:c.hidden,display:getComputedStyle(c).display,visibility:getComputedStyle(c).visibility}))};
        });
        results.push({ scenario, repeat, browserName, headless, ...report });
      } catch (error) {
        results.push({ scenario, repeat, browserName, headless, passed: false, error: String(error.message ?? error) });
        break;
      } finally { clearTimeout(timer); if (onCrash) page.off('crash', onCrash); }
      console.error(`[bench] ${scenario} ${repeat}/${repeats}: ${results.at(-1).passed ? 'PASS' : 'FAIL'}`);
    }
    await page.close().catch(() => {});
  }
} finally { await browser.close(); }
for (const result of results) console.log(JSON.stringify(result));
if (process.env.BENCH_REPORT) await writeFile(process.env.BENCH_REPORT, JSON.stringify(results, null, 2));
const passed = results.length === Object.keys(scenarios).length * repeats && results.every(r => r.passed);
console.error(`summary: ${passed ? 'PASS' : 'FAIL'}; ${results.length} runs; headless=${headless}`);
process.exitCode = passed ? 0 : 1;
