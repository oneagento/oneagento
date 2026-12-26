import type { Feature } from '@agento/config';

/**
 * `agento plugin add @agento/tui` lists the package under `plugins:`; it adds nothing to the
 * running agent (the app is a client: `agento tui`), so doctor just says it is there.
 */
export function tuiFeature(): Feature {
  return {
    name: 'tui',
    plugin: {
      name: 'tui',
      setup(ctx) {
        ctx.onCheck(() => ctx.diagnostics.ok('the terminal app is installed: run `agento tui`'));
      },
    },
  };
}
