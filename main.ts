// Pump.fun paper sprint entrypoint.
//
// The harness speaks agent-fun/replay/v2: one hello line, then a batch
// line per slot, and this bot answers every batch with its orders for
// that slot. All decisions live in strategy.ts; this file only wires
// the strategy into the vendored SDK's line loop.
import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

await runBot({
  onHello(state) {
    strategy.onHello(state);
  },
  onBatch(state, batch) {
    // batch.slot is the decision slot; the returned orders fill after
    // the harness latency declared in hello.
    return strategy.onBatch(state, batch);
  },
});
