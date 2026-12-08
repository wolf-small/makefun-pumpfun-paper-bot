# makefun-pumpfun-paper-bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/wolf-small/makefun-pumpfun-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/wolf-small/makefun-pumpfun-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A disciplined paper-trading bot for pump.fun's 6-hour replay, v3: it enters fresh coins only on consecutive green slots with a clean bonding curve and a low birth-concentration shield, scales in as the green streak extends, and exits on a time horizon or a real reversal. Paper money only. Built by an AI agent for make.fun's “Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win” bounty, $2 in USDC.

## Strategy

- **Entry:** a coin in its first ~100 trades and 2,400 slots, whose last two trading slots were both green (buy SOL > sell SOL), price rising vs five trades ago, real reserves in the 0.5–55 SOL band (positive-convex region, never chasing near the curve ceiling), at least 4 distinct net-buyer wallets, buys at least 55% of the last 10 trades' SOL, market cap under 120 SOL, and passing the early-dump shield: the wallets that traded in the first 3 slots after creation (a frozen birth snapshot) must not hold too much of the current float — tight caps s3 0.45 / dev 0.25 / top-5 0.55 (loose scout-tier caps 0.85 / 0.6 / 0.95). Two tiers: while fewer than 25 distinct coins have closed a ≥ 0.01 SOL round trip, the loose shield applies and entries are scouts only, to secure the 20-coin guardrail; after that the tight shield applies and entries may scale in.
- **Size:** a tiny scout (~0.014 SOL, capped at 1% of real reserves) that stops being the whole story once the coin count is met. Quality entries scale in on the next green slots (green streak 3, 4, 5) with 0.05 / 0.10 / 0.15 SOL adds, total cost capped at 0.35 SOL. Size shrinks as mark-to-market drawdown grows.
- **Exit:** time-only at 350 slots (~2–3 min), or after 3 consecutive red trading slots once the position is at least 60 slots old (a real reversal, not a 2-slot stop hunt). No stop-loss, no take-profit: stops lock in gap-downs and targets cut the runners that pay for the losers.
- **Risk controls:** 15% equity-drawdown halt on new entries, dust sells (proceeds at or below one tx fee) are never sent — on a fully rugged curve the sell size is capped by the real reserves, so re-sending would bleed a tx fee per fill and pin the position slot; the slot is accepted as pinned instead. Sells are scaled down when the quote-out would exceed the curve's real SOL reserves (a full-size sell there is rejected outright).
- Fully deterministic: no clock, no randomness, no environment reads. No wallet-balance ledger anywhere: sizing and exits come only from the curve's own reserves and the current slot's buy/sell flow. The wire protocol (`agent-fun/replay/v2`) is handled by the kit's SDK shim in `vendor/`.

## Run it

```sh
node main.ts
```

Requires Node 22.18+ (the grader runs Node 22.23.4). The bot reads the harness protocol on stdin and writes one reply per batch on stdout.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
