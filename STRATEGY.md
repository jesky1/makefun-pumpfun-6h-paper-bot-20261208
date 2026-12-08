# Strategy — floor-dip pyramid

Entry (`strategy.ts`): a curve becomes a buy when, within its first 600 slots, it
has already peaked at least 30% over its create price and faded back to at most
40% over create, while holding at least 1 SOL of real reserves and its creator
has not sold. The create price is a hard floor on pump.fun (every token sold was
first bought through the curve), so buying the dip after a proven run-up bounds
the loss to fees plus the fade back to the floor.

Sizing: first buy 0.02 SOL (capped by the harness rule of 1% of real reserves per
reply, and never below 0.01 SOL). Pyramid into strength: one add per +6% above
the last buy's decision price, up to 10 adds, at most 4.0 SOL spent per curve.
At most 5 positions open at once; a coin is never entered twice.

Exits: trailing stop of 35% from the position's best liquidation value (armed
once the best is 3% above cost); exit at once if the creator sells while held;
time limit 800 slots regardless. One sell order for the whole position — splitting
a sell never improves the price and costs an extra tx fee per piece.

Guardrails: the run needs a round trip of at least 0.01 SOL on each of at least
20 coins and max drawdown 50%. The bot's own first buys are 0.01–0.02 SOL, so
every entry it makes counts toward the 20-coin bar; on the dev window it trades
~170 coins.

The bot is deterministic: no clock, no randomness, no network, no environment
reads. All price comparisons are exact bigint cross-multiplications of reserve
ratios, so the two graded executions agree byte for byte. Everything it runs
ships in this repository.
