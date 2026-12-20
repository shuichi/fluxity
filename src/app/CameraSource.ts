import type { DetectionOutput } from '../observation/DetectionWorker';
import { cameraCrop, GATES } from '../observation/detector';
import type { ObservationFrame } from '../observation/Observation';
import { FNN_LAMPS } from '../observation/signal';
import { CROSSING_NAMES } from './crossingGuides';

/** One opt-in, local source. Never queue frames behind an inference. */
export class CameraSource {
  private readonly video = document.createElement('video');
  private readonly preview = document.createElement('canvas');
  private worker?: Worker;
  private stopped = false;
  private stream?: MediaStream;
  private url?: string;
  private callback?: number;
  private lastTime = -Infinity;

  constructor(private readonly player: HTMLElement,
    private readonly onSample: (sample: ObservationFrame, frozen: boolean) => void,
    private readonly onEnd: (message: string) => void) {}

  async start(file?: File): Promise<void> {
    const video = this.video;
    video.muted = true;
    video.playsInline = true;
    try {
      if (!video.requestVideoFrameCallback) throw new Error('This browser does not support video frame callbacks.');
      if (file) {
        this.url = URL.createObjectURL(file);
        video.src = this.url;
        video.playbackRate = 0.5;
      } else {
        if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Use a desktop browser on HTTPS or localhost, or choose a file.');
        const options = {
          video: { displaySurface: 'browser', frameRate: { ideal: 12 } }, audio: false,
          selfBrowserSurface: 'exclude', surfaceSwitching: 'exclude', monitorTypeSurfaces: 'exclude',
        };
        const stream = await navigator.mediaDevices.getDisplayMedia(options);
        if (this.stopped) { stream.getTracks().forEach(track => track.stop()); return; }
        this.stream = stream;
        const [track] = stream.getVideoTracks();
        if (track?.getSettings().displaySurface !== 'browser') throw new Error('Select the FNN camera tab in the browser tab list.');
        track.onended = () => this.finish('Tab sharing ended.');
        video.srcObject = stream;
      }
      video.onended = () => this.finish('End of file. Partial cycle discarded.');
      video.onerror = () => this.finish('Unable to play this video.');
      const worker = this.worker = new Worker(new URL('../observation/DetectionWorker.ts', import.meta.url), { type: 'module' });
      worker.onerror = event => this.finish(event.message || 'Could not load the detection worker.');
      worker.onmessage = ({ data }: MessageEvent<DetectionOutput>) => {
        if (this.stopped) {
          if (data.type === 'sample') data.frame.close();
          return;
        }
        if (data.type === 'error') { this.finish(data.message); return; }
        if (data.type === 'ready') {
          video.play().then(() => this.next(), () => this.finish('Could not start the source. Check playback permissions.'));
          return;
        }
        this.draw(data.frame, data.sample);
        data.frame.close();
        this.onSample(data.sample, data.frozen);
        this.next();
      };
      this.preview.width = 960;
      this.preview.height = 540;
      this.preview.setAttribute('aria-label', 'FNN video with pedestrian tracks, signal samples and count lines');
      this.player.replaceChildren(this.preview);
      this.player.hidden = false;
      worker.postMessage({ model: new URL('models/yolox_tiny.onnx', document.baseURI).href });
    } catch (error) {
      this.finish(error instanceof Error ? error.message : 'Camera unavailable.');
    }
  }

  private next(): void {
    if (this.stopped) return;
    this.callback = this.video.requestVideoFrameCallback(async (_, { mediaTime }) => {
      if (this.stopped) return;
      if (mediaTime >= this.lastTime && mediaTime - this.lastTime < 1 / 8) { this.next(); return; }
      this.lastTime = mediaTime;
      const crop = cameraCrop(this.video.videoWidth, this.video.videoHeight);
      try {
        const frame = await createImageBitmap(this.video, crop.x, crop.y, crop.width, crop.height,
          { resizeWidth: 960, resizeHeight: 540, resizeQuality: 'medium' });
        if (this.stopped) { frame.close(); return; }
        this.worker!.postMessage({ frame, time: mediaTime }, [frame]);
      } catch { this.finish('The selected video frame could not be read.'); }
    });
  }

  private draw(frame: ImageBitmap, sample: ObservationFrame): void {
    const ctx = this.preview.getContext('2d')!;
    ctx.drawImage(frame, 0, 0);
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#66ffda';
    ctx.font = 'bold 14px system-ui';
    for (const g of GATES) {
      ctx.beginPath();
      ctx.moveTo(g.ax, g.ay);
      ctx.lineTo(g.bx, g.by);
      ctx.stroke();
      const x = Math.max(g.ax, g.bx) + 5, y = g.ax > g.bx ? g.ay : g.by;
      ctx.fillStyle = '#081c1cef';
      ctx.fillRect(x, y - 16, 84, 21);
      ctx.save();
      ctx.translate(x + 11, y - 6);
      ctx.rotate(Math.atan2(g.dy, g.dx));
      ctx.fillStyle = '#66ffda';
      ctx.fillText('→', -7, 5);
      ctx.restore();
      ctx.fillStyle = '#fff';
      ctx.fillText(CROSSING_NAMES[g.index], x + 22, y);
    }
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    for (const lamp of FNN_LAMPS) {
      ctx.beginPath();
      ctx.arc(lamp.x, lamp.y, lamp.radius, 0, 2 * Math.PI);
      ctx.stroke();
    }
    for (const track of sample.tracks) {
      ctx.fillStyle = `hsl(${track.id * 137 % 360} 100% 57%)`;
      ctx.beginPath();
      ctx.arc(track.x, track.y, 3, 0, 2 * Math.PI);
      ctx.fill();
      ctx.stroke();
    }
  }

  private finish(message: string): void {
    if (this.stopped) return;
    this.stop();
    this.onEnd(message);
  }

  stop(): void {
    this.stopped = true;
    if (this.callback !== undefined) this.video.cancelVideoFrameCallback(this.callback);
    this.worker?.terminate();
    this.stream?.getTracks().forEach(track => track.stop());
    this.video.pause();
    this.video.srcObject = null;
    this.video.removeAttribute('src');
    this.video.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.preview.remove();
    this.player.hidden = true;
  }
}
