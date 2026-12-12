# Card Table

Mobile web app for rule-free card sessions. The host opens a table, adds players, and deals; the system shuffles and distributes. Runs on Cloudflare Workers with a D1 database.

## Deploy

```bash
npm install
npx wrangler login
npx wrangler d1 create card-table-db      # copy the printed database_id into wrangler.jsonc
npm run db:remote                         # create tables in D1
npm run deploy
```

## Run locally

```bash
npm run dev      # applies the local migration, then serves http://localhost:8787
```

## How it works

- **Shuffle**: Fisher–Yates driven by `crypto.getRandomValues` with rejection sampling (no modulo bias). Supports 1–6 decks, optional jokers. The shuffled order lives only on the server, so nobody can see cards they don't hold.
- **Host controls**: add or remove players by username, deal N cards to selected players, reshuffle with new deck settings, toggle player self-draw, clear the table, end the session.
- **Players**: draw any number of cards, play cards face-up to the table, take back their own played cards.
- **Record**: every deck (`game_cards`, per round), every action (`events`) and all chat (`messages`) stay in D1. A reshuffle starts a new round; old rounds are kept.
- **Chat and state**: per-table chat, refreshed by polling every 2 s.
- **Auth**: PBKDF2-SHA256 password hashes; random session tokens, stored hashed.
