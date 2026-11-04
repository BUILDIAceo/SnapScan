# Visio backend (starter)

This project serves the Visio HTML app and adds server-side Gemini/OpenAI proxy endpoints. Provider keys stay in `.env` on the server and are never sent to the browser.

## Run locally

1. Install Node.js 20+.
2. In this folder, copy `.env.example` to `.env`.
3. Add `GEMINI_API_KEY` and/or `OPENAI_API_KEY` to `.env` (get keys from the providers; never commit `.env`).
4. Run `npm install` then `npm start`.
5. Open http://localhost:3000

## API

- `GET /api/status` — daily usage + provider availability.
- `POST /api/scan` — accepts the existing Gemini image-analysis payload.
- `POST /api/coach` — accepts `{ "text": "...", "foodLog": [...], "provider": "gemini" | "openai" }`.

Anonymous signed cookies separate basic usage counters; usage is stored in `usage.json`. This is a prototype: deleting cookies or changing browsers can create a new anonymous profile. Production needs real accounts, a database, stronger abuse controls, privacy/retention controls, and server-side subscription entitlements.

## Plans / Visio+

Free tier: first 3 scans and 5 Coach replies per day use enhanced settings; subsequent requests continue in lower-token/lighter mode. The backend does **not** trust the frontend's Visio+ toggle. `user.plus` is false by default. A real Visio+ subscription requires Stripe Checkout plus verified webhook handling that updates the account entitlement; that is not included/configured here. Do not advertise paid access as live until billing and account management are implemented.

## Deploy

Deploy this Node app to a Node-capable host (Render, Railway, Fly.io, or your own server), configure environment variables, and use HTTPS. Ensure the host supports persistent storage for `usage.json`, or replace it with PostgreSQL/Redis before production. Set a long random `SESSION_SECRET`, `NODE_ENV=production`, and add provider keys in the host's secret manager.

## Notes

- YouTube/TikTok discovery UI remains a frontend feature. Their official APIs/embedding permissions and platform policies must be followed for a true integrated feed.
- This starter does not include authentication, Stripe checkout/webhooks, a production database, or legal/privacy compliance review.
