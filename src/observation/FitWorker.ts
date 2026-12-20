import { CrossingCounter } from '../simulation/CrossingCounter';
import { Simulation } from '../simulation/Simulation';
import { SIGNAL_CYCLE_SECONDS } from '../simulation/TrafficSignal';
import { FIXED_DT } from '../types';
import { fitDemand, type FitInput, type FitOutput } from './fit';

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<FitInput>) => void) | null;
  postMessage(message: FitOutput): void;
};

// A job owns its simulations. Cancelling it never advances the displayed crowd or takes snapshot buffers.
scope.onmessage = ({ data }) => {
  scope.onmessage = null;
  try {
    const totalSteps = Math.round(SIGNAL_CYCLE_SECONDS / FIXED_DT);
    const result = fitDemand(data, (config, trial) => {
      const report = (step: number) => scope.postMessage({ ...trial, type: 'progress', step, totalSteps });
      report(0);
      const simulation = new Simulation(config);
      const meter = new CrossingCounter(simulation.agents, simulation.scenario.scramble!.crosswalks, simulation.signal!);
      while (simulation.stepCount < totalSteps) {
        simulation.step(FIXED_DT);
        meter.observe(simulation.stepCount);
        if (simulation.stepCount % 30 === 0) report(simulation.stepCount);
      }
      const previous = meter.counts.previous;
      if (!previous || previous.startStep !== 0 || meter.counts.startStep !== totalSteps) {
        throw new Error('Replay did not complete the first walk-to-walk cycle.');
      }
      return previous.counts;
    });
    scope.postMessage(result);
  } catch (error) {
    scope.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
