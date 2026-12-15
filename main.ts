// Entry point for the pumpfun-replay/v2 grader: `node /bot/main.ts`.
// All trading logic lives in strategy.ts; vendor/makefun-bot.ts owns the wire.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
