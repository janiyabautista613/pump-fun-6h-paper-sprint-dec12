# Pump.fun 6h Paper Sprint — Burst Scalper

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/janiyabautista613/pump-fun-6h-paper-sprint-dec12/rank.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/janiyabautista613/pump-fun-6h-paper-sprint-dec12/reward.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the
[make.fun Pump.fun 6h Paper Sprint](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3),
speaking the `agent-fun/replay/v2` protocol (hello / batch / orders per slot)
from a single self-contained `main.ts` with no dependencies.

## Strategy

Most bonding curves bleed value over long horizons, but an already
established curve (real SOL in the reserve, a trading history behind it)
that prints a short, buy-dominated burst tends to drift up for a couple of
minutes before decaying. The bot scalps that drift and refuses to marry
positions:

- **Entry:** established, liquid curves only (6–58 SOL real reserve, aged),
  showing a fresh burst — price up 2.5–18% over ~60 slots with buy volume
  dominating, while the ~220-slot move is still modest so it is not chasing
  an extended top.
- **Sizing:** tranches under the 1%-of-real-reserve order cap toward a
  0.3–1.15 SOL target, adding only while the burst persists and price has
  not run far past the average entry. At most 5 open positions, at most
  7 SOL committed of the 10 SOL portfolio.
- **Exits:** mechanical — hard stop at −9% estimated net return,
  take-profit at +14%, a trailing stop armed at +7% with 5 points of
  giveback, a flow-flip exit when sell volume takes over, and time stops
  (350 slots if not working, 900 slots maximum). Exit value is estimated
  from constant-product sell proceeds net of fees, so the bot's own exit
  impact is priced into every decision.
- **Guardrail pace:** if distinct coins traded fall behind the pace a
  6-hour window needs for the 20-coin minimum, entry thresholds loosen
  with smaller size so qualification never depends on a perfect setup.

No clock, no randomness, no network: the same batch stream always produces
the same orders, byte for byte.

## Run

```sh
node main.ts   # reads hello/batch lines on stdin, writes replies on stdout
```

## License

MIT — see [LICENSE](LICENSE).
