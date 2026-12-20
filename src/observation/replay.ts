import { Simulation } from '../simulation/Simulation';
import { SIGNAL_CYCLE_SECONDS } from '../simulation/TrafficSignal';
import { FIXED_DT, type SimulationConfig } from '../types';
import { MOTION_SECONDS, StreetSurvey, WAIT_SECONDS } from './Survey';

/** Independent first cycle from the selected seed. Never consumes render snapshots. */
export function replaySurvey(config: SimulationConfig, progress?: (seconds: number) => void) {
  if (config.scenario !== 'shibuya' || config.signalMode !== 'auto') throw new Error('Select Shibuya and Auto signals.');
  const sim = new Simulation(config), agents = sim.agents;
  const survey = new StreetSurvey('map');
  const end = Math.round(SIGNAL_CYCLE_SECONDS / FIXED_DT);
  while (sim.stepCount < end) {
    const time = sim.stepCount * FIXED_DT;
    const walking = time < MOTION_SECONDS && sim.stepCount % 8 === 0;
    const waiting = time >= SIGNAL_CYCLE_SECONDS - WAIT_SECONDS - 3 &&
      sim.signal?.pedestrian === 'red' && sim.stepCount % 15 === 0;
    if (walking || waiting) {
      const positions = [];
      for (let i = 0; i < agents.count; i++) {
        if (agents.opacity[i] < 0.5) continue;
        positions.push({ id: agents.generation[i] * agents.count + i, x: agents.current.x[i], z: agents.current.z[i] });
      }
      if (walking) survey.walk(time, positions);
      if (waiting) survey.stop(time, positions);
    }
    sim.step();
    if (sim.stepCount % 30 === 0) progress?.(sim.stepCount * FIXED_DT);
  }
  return survey.finish();
}
