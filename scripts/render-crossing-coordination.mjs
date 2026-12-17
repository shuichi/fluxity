// Requires Google Chrome with WebGPU, ffmpeg, and Playwright on Node's module path.
// node scripts/render-crossing-coordination.mjs <new-output.mp4> [encounter|shibuya|crowded] [--footsteps]
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'vite';

const { chromium } = createRequire(import.meta.url)('playwright');
const args = process.argv.slice(2);
const footsteps = args.includes('--footsteps');
const [output, onlyScene] = args.filter(arg => arg !== '--footsteps');
const modes = footsteps
  ? [['individual', '個別回避　Individual'], ['follow', '前方の進路を共有　Shared paths'], ['trail', '通った足跡を追う　Follow footsteps']]
  : [['individual', '現行の個別回避'], ['anticipate', '先頭の進路選択'], ['follow', '進路選択 ＋ 後続の整列']];
const scenes = [
  { id: 'encounter', title: '北の横断歩道　30人 対 30人', count: 60, marking: 4, start: 0, seconds: 12,
    x: 10.5, z: -18, overview: 19, street: 8.5, directions: ['東行', '西行'] },
  { id: 'shibuya', title: '東の横断歩道　渋谷 1,000人', count: 1000, marking: 3, start: 8, seconds: 10,
    x: 23, z: 4, overview: 23, street: 8.5, directions: ['南行', '北行'] },
  { id: 'crowded', title: '東の横断歩道　渋谷 5,000人', count: 5000, marking: 3, start: 15, seconds: 6,
    x: 23, z: 4, overview: 23, street: 8.5, directions: ['南行', '北行'] },
];
if (footsteps) {
  Object.assign(scenes[0], { focus: [0, 12], focusLabel: '黄：先行者　桃：後続　輪の足跡は直前3秒' });
  Object.assign(scenes[1], { focus: [283, 78], focusLabel: '黄：先行者　桃：後続（右列では迂回者同士の追従）' });
  // Both walkers were advancing on the same east route at contact in Shared paths.
  // Among those moving at least 1 m sideways in the next 2 s, this path had the greatest length over its chord.
  Object.assign(scenes[2], { x: 25.7, z: -2.85, start: 10, focus: [2522, 3107], impactAt: 372 / 30,
    focusLabel: '黄：接触後を追う人　桃：その相手（中央列・12.40秒）' });
}
const selected = scenes.filter(scene => !onlyScene || scene.id === onlyScene);
if (!output || existsSync(output) || !selected.length) {
  throw new Error('Specify a new MP4 path and optionally encounter, shibuya or crowded.');
}
const server = await createServer({ logLevel: 'error', server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false } });
let browser, encoder;
try {
  await server.listen();
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1550, height: 768 }, deviceScaleFactor: 1 });
  page.on('pageerror', error => console.error(error.message));
  await page.route('**/capture.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>Crossing comparison</title>' }));
  await page.goto(new URL('capture.html', server.resolvedUrls.local[0]).href);
  const gpu = await page.evaluate(async () => {
    const { WebGPURenderer } = await import('/src/renderer/WebGPURenderer.ts');
    const { shibuya } = await import('/src/scenarios/shibuya.ts');
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:512px;height:268px;';
    document.body.append(canvas);
    const renderer = await WebGPURenderer.create(canvas, message => { throw new Error(message); });
    await renderer.setScenario(shibuya);
    const composite = document.createElement('canvas');
    composite.width = 1544; composite.height = 632;
    const ctx = composite.getContext('2d', { alpha: false });
    window.capture = { renderer, canvas, composite, ctx };
    return renderer.capabilities;
  });
  console.log(gpu);
  encoder = spawn('ffmpeg', ['-loglevel', 'error', '-n', '-f', 'image2pipe', '-framerate', '15',
    '-vcodec', 'mjpeg', '-i', 'pipe:0', '-c:v', 'libx264', '-crf', '22', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', output], { stdio: ['pipe', 'ignore', 'inherit'] });
  const encoded = once(encoder, 'close');
  for (const scene of selected) {
    await page.evaluate(async ({ shot, modes }) => {
      const { crossingScene } = await import('/scripts/crossing-coordination-scene.ts');
      const { Simulation } = await import('/src/simulation/Simulation.ts');
      const { DEFAULT_CONFIG, SNAPSHOT_STRIDE, VEHICLE_SNAPSHOT_STRIDE } = await import('/src/types.ts');
      const meet = shot.id === 'encounter';
      const c = window.capture;
      c.meet = meet; c.shot = shot;
      c.trailSample = sim => ({ x: sim.agents.current.x.slice(), z: sim.agents.current.z.slice(), life: sim.agents.generation.slice() });
      c.sims = modes.map(([mode, label]) => {
        const sim = meet ? crossingScene() : new Simulation({ ...DEFAULT_CONFIG, count: shot.count, seed: 42,
          signalMode: 'allRed', crossingCoordination: 'individual' });
        if (!meet) for (let j = 0; j < 450; j++) sim.step();
        sim.updateSettings(meet ? { crossingCoordination: mode } : { signalMode: 'auto', crossingCoordination: mode });
        const history = [];
        if (!meet) for (let j = 0; j < shot.start * 30; j++) {
          if (j >= (shot.start - (shot.focus ? 3 : 1)) * 30 && j % 2 === 0) history.push(c.trailSample(sim));
          sim.step();
        }
        return { sim, mode, label, people: new Float32Array(SNAPSHOT_STRIDE * sim.agents.count),
          cars: new Float32Array(VEHICLE_SNAPSHOT_STRIDE * sim.vehicleCapacity), history };
      });
    }, { shot: scene, modes });
    const frames = scene.seconds * 15;
    for (let frame = 0; frame < frames; frame++) {
      const jpeg = await page.evaluate(frameIndex => {
        const { renderer, canvas, composite, ctx, sims, meet, shot, trailSample } = window.capture;
        const w = 512, h = 268;
        const seconds = shot.start + frameIndex / 15;
        const text = (value, x, y, size, color, weight = 500) => {
          ctx.fillStyle = color; ctx.font = weight + ' ' + size + 'px sans-serif'; ctx.fillText(value, x, y);
        };
        ctx.fillStyle = '#151c20'; ctx.fillRect(0, 0, composite.width, composite.height);
        text(shot.title, 12, 27, 20, '#fff', 650);
        ctx.textAlign = 'right';
        text((meet ? '出発' : '青への切替操作') + 'から ' + seconds.toFixed(1) + ' 秒　｜　等速', composite.width - 12, 26, 17, '#dce8ea');
        ctx.textAlign = 'left';
        for (let column = 0; column < sims.length; column++) {
          const { sim, mode, label, people, cars, history } = sims[column];
          if (frameIndex) { sim.step(); sim.step(); }
          sim.writeSnapshot(people); sim.writeVehicleSnapshot(cars);
          history.push(trailSample(sim));
          if (history.length > (shot.focus ? 46 : 16)) history.shift();
          const x = column * (w + 4);
          text(label, x + 12, 56, 18, '#fff', 600);
          const camera = renderer.camera;
          const mark = sim.scenario.scramble.crosswalks[shot.marking - 1];
          // Both camera positions stay fixed in world coordinates across all three modes.
          camera.yaw = -Math.atan2(mark.to.z - mark.from.z, mark.to.x - mark.from.x);
          for (let row = 0; row < 2; row++) {
            const top = row === 0;
            const y = top ? 68 : 340;
            camera.target.set([shot.x, top ? 0 : 0.85, shot.z]);
            camera.distance = top ? shot.overview : shot.street;
            camera.elevation = top ? 1.53 : Math.asin((1.65 - 0.85) / camera.distance);
            const stats = renderer.render(people, people, sim.agents.count, 1, { quality: 'balanced', debug: false,
              rain: sim.settings.rain, frameSeconds: 1 / 15, signal: sim.signal, simulationTime: sim.time, vehicles: { previous: cars, current: cars } });
            if (!stats.drawCalls) throw new Error('No scene drawn');
            ctx.drawImage(canvas, x, y, w, h);
            if (top) {
              // Show one second of measured motion, projected with the renderer's own camera.
              ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
              const m = camera.viewProjection, flow = sim.crosswalkFlow;
              function ground(px, pz) {
                const cw = m[3] * px + m[11] * pz + m[15];
                return [x + (1 + (m[0] * px + m[8] * pz + m[12]) / cw) * w / 2,
                  y + (1 - (m[1] * px + m[9] * pz + m[13]) / cw) * h / 2];
              }
              function actualTrail(id, count) {
                ctx.beginPath();
                let started = false;
                for (let j = Math.max(0, history.length - count); j < history.length; j++) {
                  const sample = history[j];
                  if (sample.life[id] !== sim.agents.generation[id]) continue;
                  const [vx, vy] = ground(sample.x[id], sample.z[id]);
                  if (started) ctx.lineTo(vx, vy); else ctx.moveTo(vx, vy);
                  started = true;
                }
              }
              for (let id = 0; id < sim.agents.count; id++) {
                const route = flow.activeCrossing(id);
                if (Math.abs(route) !== shot.marking) continue;
                actualTrail(id, 16);
                const crossing = flow.crossings[Math.abs(flow.active[id]) - 1];
                ctx.setLineDash(crossing.detours?.routes[id] ? [3, 2] : []);
                ctx.lineWidth = 2.2;
                ctx.strokeStyle = route > 0 ? '#006aa6' : '#f08419';
                ctx.stroke();
              }
              for (const [person, id] of (shot.focus ?? []).entries()) {
                const color = person ? '#c7409d' : '#fff287';
                ctx.setLineDash([]);
                actualTrail(id, 46);
                ctx.lineWidth = 5; ctx.strokeStyle = '#293239'; ctx.stroke();
                ctx.lineWidth = 2.6; ctx.strokeStyle = color; ctx.stroke();
                const [cx, cy] = ground(sim.agents.current.x[id], sim.agents.current.z[id]);
                ctx.beginPath(); ctx.arc(cx, cy, 7, 0, 2 * Math.PI);
                ctx.lineWidth = 4.5; ctx.strokeStyle = '#293239'; ctx.stroke();
                ctx.lineWidth = 2.5; ctx.strokeStyle = color; ctx.stroke();
              }
              if (shot.focus && shot.impactAt === undefined && mode === 'trail'
                && sim.crossingPassages.trails?.leader[shot.focus[1]] === shot.focus[0]) {
                ctx.fillStyle = 'rgba(13,22,27,.84)'; ctx.fillRect(x + 8, y + 6, 133, 24);
                text('桃が黄の足跡を追従中', x + 15, y + 23, 13, '#fff');
              }
              if (mode === 'follow' && seconds >= shot.impactAt && seconds < shot.impactAt + 0.8) {
                ctx.fillStyle = 'rgba(13,22,27,.84)'; ctx.fillRect(x + 8, y + 6, 137, 24);
                text(shot.impactAt.toFixed(2) + '秒で身体円が接触', x + 15, y + 23, 13, '#fff');
              }
              ctx.restore();
            }
            if (!column) {
              ctx.fillStyle = 'rgba(13,22,27,.82)'; ctx.fillRect(6, y + 6, top ? 49 : 115, 24);
              text(top ? '俯瞰' : '目の高さ 1.65 m', 13, y + 23, 13, '#fff');
            }
          }
        }
        text('俯瞰の軌跡　直前1秒', 12, 625, 13, '#fff');
        text('青：' + shot.directions[0], 169, 625, 13, '#8ed3ff');
        text('橙：' + shot.directions[1], 249, 625, 13, '#ffb65f');
        if (!meet) text('破線：迂回経路を選択中', 335, 625, 13, '#fff');
        if (shot.focus) text(shot.focusLabel, meet ? 335 : 540, 625, 13, '#fff');
        ctx.textAlign = 'right';
        text('3D都市モデル（Project PLATEAU）渋谷区（2025年度）を加工', composite.width - 12, 625, 13, '#c6d5d6');
        ctx.textAlign = 'left';
        return composite.toDataURL('image/jpeg', 0.91).split(',')[1];
      }, frame);
      if (!encoder.stdin.write(Buffer.from(jpeg, 'base64'))) await once(encoder.stdin, 'drain');
    }
    console.log('Rendered', scene.id, frames, 'frames');
  }
  encoder.stdin.end();
  const [code] = await encoded;
  if (code !== 0) throw new Error('ffmpeg exited with ' + code);
} finally {
  encoder?.kill();
  await browser?.close();
  await server.close();
}
