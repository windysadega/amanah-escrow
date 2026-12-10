# Amanah frontend

Milestone escrow UI against Cardano **preprod**: connect a CIP-30 wallet,
lock an escrow, and act on it (approve / claim after silence / refund)
with a live timeline of the three windows.

## Run (one command)

```bash
just -f frontend/Justfile dev
# or, from the project root:
just frontend
```

Then open http://localhost:5173.

## Configure

Copy `.env.example` to `.env.local`:

- `VITE_BLOCKFROST_KEY` — your Blockfrost **preprod** project id (or a
  Demeter Blockfrost-compatible key). Leave empty to use the free Koios
  preprod endpoint instead.
- `VITE_SETTINGS_*` — the Settings deployment (public chain data) from
  `../off-chain/settings.json`, created by `just settings-init` in
  `../off-chain`. Escrows are bound to that Settings instance; its pause
  flag blocks seller payouts but never refunds.
