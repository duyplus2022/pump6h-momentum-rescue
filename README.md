# Pump 6H Momentum Rescue

[![Make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![Rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/duyplus2022/pump6h-momentum-rescue/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![Reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/duyplus2022/pump6h-momentum-rescue/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic paper-trading bot for the
[Pump.fun 6H Paper Trading Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
on make.fun (harness `pumpfun-replay/v2`, protocol `agent-fun/replay/v2`).
It trades 10 SOL of paper money over a 6-hour forward replay of pump.fun
bonding curves; no real funds are involved.

## Strategy: flow ignition, pyramid into strength, mechanical exits

- **Entry.** The bot keeps a short tape of every curve it sees. It buys
  when, inside a 40-slot window, net SOL inflow is at least 1.2 SOL across
  at least 6 distinct buyers, flow is accelerating (second half beats the
  first by 25%), price is up 5–80%, no single wallet dominates the buying,
  and the curve's real SOL reserve sits in a liquid 2–60 SOL band on a
  coin aged 2–60 minutes.
- **Pyramiding.** The first buy is a 0.1 SOL probe. While net flow stays
  positive and the position is not underwater, the bot adds 0.2 SOL up to
  three times (0.7 SOL at cost per coin, 3.5 SOL total exposure). False
  starts cost a probe; runners get size.
- **Exits.** Mechanical and fast: stop loss at −15% of cost, a trailing
  stop 18% under peak close value (armed at +4%), half sold at +35%, a
  flow-fade exit, an exit on any single recorded sell of 1 SOL or more,
  and a hard 700-slot time stop. A curve whose real reserve passes 75 SOL
  is ridden to its completion close instead.
- **Guardrails.** A pacing program places small 0.05 SOL probes on fresh
  coins so the run trades at least 20 distinct mints with round trips of
  0.01 SOL or more. An equity drawdown brake halves size past 35%
  drawdown and stops new entries past 45%, keeping the run inside the
  50% max-drawdown guardrail. Every buy is clamped under the harness
  1%-of-real-reserve per-reply cap.
- **Determinism.** Decisions are a pure function of the batches seen: no
  clock, no environment, no randomness; ties break by mint address. The
  grader's two executions reproduce byte for byte.

## Layout

- `main.ts` — entry point (`node /bot/main.ts`).
- `strategy.ts` — the trading logic described above.
- `vendor/makefun-bot.ts` — the kit's zero-dependency wire shim.

Local grading on the published dev kit (process driver): guardrails met
(25 coins with qualifying round trips), max drawdown 2.3%, two executions
reproduce byte for byte.
