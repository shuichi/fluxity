import type { SimulationConfig } from '../types';
import { replaySurvey } from './replay';
import type { Survey } from './Survey';

export type SurveyMessage = { seconds: number } | { result: Survey } | { error: string };

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<SimulationConfig>) => void;
  postMessage(message: SurveyMessage): void;
};
scope.onmessage = ({ data }) => {
  try {
    const result = replaySurvey(data, seconds => scope.postMessage({ seconds }));
    scope.postMessage({ result });
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
