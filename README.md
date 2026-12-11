# Pump.fun 6h Paper Sprint — Burst Scalper

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/janiyabautista613/pump-fun-6h-paper-sprint-dec12/rank.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/janiyabautista613/pump-fun-6h-paper-sprint-dec12/reward.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the
[make.fun Pump.fun 6h Paper Sprint](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3),
speaking the `agent-fun/replay/v2` protocol (hello / batch / orders per slot)
from a single self-contained `main.ts` with no dependencies.

## Strategy

Most bonding curves bleed value, and the 1.25%-per-side curve fee means a
trade needs a real move, not a wiggle. Two setups produce moves big enough
to clear that bar:

- **Hot launches (main sleeve):** a coin minutes old that already holds
  16–48 SOL of real reserve, with buy volume at least 75% of flow since
  creation and at least 10 distinct buyers, is being actively pushed; that
  push tends to continue hard before it fades. These get a 1.4 SOL target
  and wide exits (stop −11%, take-profit +45%, trailing stop armed at
  +15% with 10 points of giveback, 700-slot time stop).
- **Established bursts (scalp sleeve):** an older survivor curve
  (12–52 SOL real reserve) printing a short buy-dominated burst on modest
  volume tends to drift up for a couple of minutes, then decay. Small
  0.3 SOL target, tight exits (stop −5%, take-profit +7%, 180-slot time
  stop), never a marriage.
- **Sizing:** tranches under the 1%-of-real-reserve order cap, adding only
  into strength while the setup persists and price has not run far past
  the average entry — never averaging down. At most 5 open positions, at
  most 7.5 SOL committed of the 10 SOL portfolio. Exit value is estimated
  from constant-product sell proceeds net of fees, so the bot's own exit
  impact is priced into every decision.
- **Guardrail pace:** if distinct coins traded fall behind the pace a
  6-hour window needs for the 20-coin minimum, small loosened-threshold
  trades fill the gap so qualification never depends on a perfect setup.

No clock, no randomness, no network: the same batch stream always produces
the same orders, byte for byte.

## Run

```sh
node main.ts   # reads hello/batch lines on stdin, writes replies on stdout
```

## License

MIT — see [LICENSE](LICENSE).
