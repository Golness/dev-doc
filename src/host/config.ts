import { parseConfig } from '../shared/settings';
export { parseConfig, type HostConfig } from '../shared/settings';

/** Cordis 4.2 consumes Standard Schema v1; validation is synchronous and has no startup effects. */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dev-doc',
    validate(input: unknown) {
      try {
        return { value: parseConfig(input) };
      } catch {
        return {
          issues: [{ message: 'Invalid DevDoc configuration or unsupported configuration key.' }],
        };
      }
    },
  },
};
