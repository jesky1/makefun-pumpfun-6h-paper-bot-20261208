# Strategy — floor-dip, capital-preservation build

This entry is the conservative variant of a floor-dip pyramid. An aggressive
build of the same rules (adds every +6%, up to 4.0 SOL per coin, 35% trailing
stop, no take-profit) graded +10.01 SOL on the dev window, but its 20-copy
block-surrogate stress median was −1.99 SOL with 17 of 20 copies losing — the
dev score rested on 3 specific coins. This variant was re-tuned against the
stress median, not the dev score.

Entry (`strategy.ts`): a curve becomes a buy when, within its first 900 slots,
it has already peaked at least 60% over its create price and faded back to at
most 30% over create, while holding at least 3 SOL of real reserves and its
creator has not sold. The create price is a hard floor on pump.fun (every token
sold was first bought through the curve), so buying the dip after a proven
run-up bounds the loss to fees plus the fade back to the floor.

Sizing: first buy 0.02 SOL (capped by the harness rule of 1% of real reserves
per reply, and never below 0.01 SOL). At most 3 adds, one per +10% above the
last buy's decision price, at most 0.5 SOL spent per curve — no single coin
can dominate the book. At most 5 positions open at once; a coin is never
entered twice.

Exits protect capital first: take profit at +60% over cost; stop loss at −20%
under cost; a 20% trailing stop (armed once the best liquidation value is 5%
above cost) that banks a partial run before it can fade; exit at once if the
creator sells while held; time limit 1000 slots regardless. One sell order for
the whole position — splitting a sell never improves the price and costs an
extra tx fee per piece.

Measured on the kit's dev window (grade-local, driver process): net PnL
+0.36 SOL, max drawdown 2.7%, 206 fills over 82 coins, win rate 11.0%.
Stress test, 20 rebuilt block surrogates of the dev window: median −0.30 SOL,
p10 −0.54, p90 +0.04, 16 of 20 copies losing — a typical rebuilt window loses
about 0.3 SOL where the aggressive build loses about 2 SOL, and the worst
decile loses about 0.5 SOL instead of 3.4 SOL. The trade-off is explicit: this
build gives up the aggressive build's dev-window upside (+10.01 SOL) and is
not expected to top a final leaderboard whose prior editions paid at
+0.94…+4.05 SOL; it is built to survive an unseen window with its capital
nearly intact.

Guardrails: the run needs a round trip of at least 0.01 SOL on each of at
least 20 coins and max drawdown 50%. The bot's own first buys are 0.01–0.02
SOL, so every entry it makes counts toward the 20-coin bar; on the dev window
it trades 82 coins at a 2.7% max drawdown.

The bot is deterministic: no clock, no randomness, no network, no environment
reads. All price comparisons are exact bigint cross-multiplications of reserve
ratios, so the two graded executions agree byte for byte. Everything it runs
ships in this repository.
