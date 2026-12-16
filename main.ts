// Free Solana Hourly Bars Sprint II entry: trend-gated momentum with staged
// entries. See strategy.ts for the full rationale and README.md for the
// summary. Paper money only: this bot only answers the replay harness on
// stdin/stdout and never touches real funds, a wallet, or the network.

import { runBars } from './vendor/makefun-bars.ts';
import { createStrategy } from './strategy.ts';

await runBars(createStrategy());
