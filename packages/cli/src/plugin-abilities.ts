import type { Feature } from '@oneagento/config';
import { ABILITIES } from '@oneagento/engine';
import { OPTIONAL_PLUGINS } from './plugins.ts';
import type { LoadedPlugin } from './plugins.ts';

// Not in plugins.ts: the short commands (`agento plugin list`) read that file, and should not load the engine and the database.

/** Lets the agent tell which optional parts exist, whether each is on, and how to add it. */
export function optionalPluginAbilities(plugins: readonly LoadedPlugin[]): Feature {
  return {
    name: 'optional-plugins',
    plugin: {
      name: 'optional-plugins',
      setup(ctx) {
        for (const o of OPTIONAL_PLUGINS) {
          const found = plugins.find((p) => p.spec.name === o.name);
          const loaded = found?.status === 'loaded' ? found.feature.name : undefined;
          ctx.register(ABILITIES, o.name, {
            title: o.title, ...(o.technical ? { technical: true } : {}), about: `${o.summary}.`, component: `plugin:${loaded ?? o.name}`,
            state: () => ({ on: found !== undefined }),
            setup: `stop the agent, then \`agento plugin add ${o.name}\`.`,
          });
        }
      },
    },
  };
}
