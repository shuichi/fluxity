import { env, InferenceSession, Tensor } from 'onnxruntime-web/wasm';
import wasm from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { CROPS, CURB_CROPS, decodePeople, GATES, packInput, suppressOverlaps, TILE, visibleGates } from './detector';
import { Observation, type ObservationFrame } from './Observation';
import { readLights } from './signal';
import { DiagonalMotion } from './DiagonalMotion';

type Input = { model: string } | { frame: ImageBitmap; time: number };
export type DetectionOutput = { type: 'ready' } | { type: 'error'; message: string }
  | { type: 'sample'; frame: ImageBitmap; sample: ObservationFrame; frozen: boolean };

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<Input>) => void;
  postMessage(message: DetectionOutput, transfer?: Transferable[]): void;
};
const observation = new Observation(GATES);
const motion = new DiagonalMotion();
const image = new OffscreenCanvas(960, 540).getContext('2d', { willReadFrequently: true })!;
const mosaic = new OffscreenCanvas(416, 416).getContext('2d', { willReadFrequently: true })!;
const input = new Tensor('float32', new Float32Array(3 * 416 * 416), [1, 3, 416, 416]);
let session: InferenceSession;
let lastChange = 0;
let previous: Uint8ClampedArray | undefined;

async function detect(frame: ImageBitmap, crops: typeof CURB_CROPS[number]) {
  for (const crop of crops) {
    mosaic.drawImage(frame, crop.x, crop.y, crop.size, crop.size, crop.left, crop.top, TILE, TILE);
  }
  packInput(mosaic.getImageData(0, 0, 416, 416).data, input.data);
  const { output } = await session.run({ images: input });
  return decodePeople(output.data as Float32Array, crops);
}

// A frozen tab can still supply fresh timestamps. Compare a sparse sample of the intersection.
function frozenFrame(rgba: Uint8ClampedArray, time: number): boolean {
  let changed = 0;
  const pixels = previous ??= new Uint8ClampedArray(80 * 45);
  let j = 0;
  for (let y = 0; y < 540; y += 12) for (let x = 0; x < 960; x += 12) {
    const green = rgba[(y * 960 + x) * 4 + 1];
    if (Math.abs(green - pixels[j]) > 8) changed++;
    pixels[j++] = green;
  }
  if (changed > 4 || time < lastChange) lastChange = time;
  return time - lastChange > 2;
}

scope.onmessage = async ({ data }) => {
  try {
    if ('model' in data) {
      env.wasm.numThreads = 1;
      env.wasm.wasmPaths = { wasm: new URL(wasm, self.location.href).href };
      session = await InferenceSession.create(data.model, { executionProviders: ['wasm'] });
      scope.postMessage({ type: 'ready' });
      return;
    }
    const { frame, time } = data;
    image.drawImage(frame, 0, 0);
    const rgba = image.getImageData(0, 0, 960, 540).data;
    const frozen = frozenFrame(rgba, time);
    if (frozen) observation.reset();
    const light = frozen ? 'unknown' : readLights(rgba);
    const people = await detect(frame, CROPS);
    motion.update(time, rgba, people);
    let waiting;
    if (light === 'red' && observation.canSampleCurb(time)) {
      const boxes = [];
      for (const crops of CURB_CROPS) boxes.push(...await detect(frame, crops));
      waiting = suppressOverlaps(boxes);
    }
    const sample = observation.update(time, light, people, light === 'red' ? visibleGates(rgba) : [], waiting);
    scope.postMessage({ type: 'sample', frame, sample, frozen }, [frame]);
  } catch (error) {
    if ('frame' in data) data.frame.close();
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
