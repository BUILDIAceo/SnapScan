# Stripe integration setup

This project adds a server-side Stripe Hosted Checkout Session endpoint for Visio's recurring subscriptions. It does not activate paid entitlements; verified webhook fulfillment and account authentication still need to be implemented before selling subscriptions publicly.

## Values to Replace

The following values are placeholders and must be updated before testing/live use.

**Files containing placeholders:**
- [.env.example](.env.example) — copy to `.env` for local development, or set the same variables in your hosting provider's secret/environment settings.

| Field | Current Value | What to Set |
|---|---|---|
| STRIPE_SECRET_KEY | `sk_test_REPLACE_ME` | Your Stripe test secret key from the Stripe Dashboard. Keep it server-side only. |
| STRIPE_PRICE_PLUS | `price_REPLACE_WITH_PLUS_MONTHLY_PRICE_ID` | The Stripe Price ID for Visio Plus, configured as £10 GBP recurring monthly. |
| STRIPE_PRICE_DELUXE | `price_REPLACE_WITH_DELUXE_MONTHLY_PRICE_ID` | The Stripe Price ID for Visio Deluxe, configured as £15 GBP recurring monthly. |
| DOMAIN | `http://localhost:3000` | Your deployed HTTPS app origin when deployed. |

The checkout endpoint expects `{ "plan": "plus" }` or `{ "plan": "deluxe" }` in a JSON POST to `/api/create-checkout-session`. It responds with `{ "url": "..." }`; redirect the browser to that URL.

## Configured Parameters

**File containing these parameters:**
- [server.js](server.js)

| Parameter | Value |
|---|---|
| ui_mode | `hosted_page` (Stripe Node SDK 21+) |
| mode | `subscription` |
| billing_address_collection | `auto` |
| phone_number_collection.enabled | `false` |
| automatic_tax.enabled | `false` |
| allow_promotion_codes | `false` |
| payment_method_collection | `always` |
| submit_type | `auto` |
| integration_identifier | `hosted_web_0004` |
| origin_context | `web` |
| success_url | `${DOMAIN}/?checkout=success&session_id={CHECKOUT_SESSION_ID}` |
| cancel_url | `${DOMAIN}/?checkout=cancelled` |
| line_items | One monthly Price ID selected by the server from the requested plan; quantity `1` |

## Setup and next steps

1. Install dependencies with `npm install` (the Stripe Node SDK dependency is included in `package.json`).
2. Copy `.env.example` to `.env` and replace the test secret key, both Price IDs, and `DOMAIN`.
3. In Stripe Dashboard test mode, create two recurring GBP prices: £10/month for Plus and £15/month for Deluxe. Copy their `price_...` IDs into the environment variables.
4. Start the server with `npm start` and POST `{ "plan": "plus" }` or `{ "plan": "deluxe" }` to `/api/create-checkout-session`.
5. The browser should read the JSON `url` and navigate to it. Do not pass a price ID from the browser; the server maps the plan name to its configured Price ID.
6. Test using Stripe test mode and test card `4242 4242 4242 4242`, any future expiry date, and any CVC/postcode accepted by the form. Do not use real card details in test mode.
7. Before going live, implement a signed Stripe webhook (at minimum `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, and relevant invoice payment events) and persist verified customer/subscription IDs against a real authenticated user account. The current starter uses anonymous signed cookies and a JSON file, which is not sufficient for reliable production subscription ownership.
8. Do not unlock Plus/Deluxe from a success query string or browser local storage. Grant and revoke entitlements only from verified server-side Stripe events, and provide a subscription-management/cancellation flow.
9. Add your production secret key and live Price IDs only after test-mode verification; never commit `.env` or expose `STRIPE_SECRET_KEY` in frontend code.

## Project structure

- `server.js` — existing Express backend plus the new checkout-session endpoint.
- `package.json` — includes the Stripe Node SDK dependency.
- `.env.example` — documents the required server environment variables.
- `public/index.html` — original starter frontend; wire its plan buttons to the endpoint if using this starter UI.

## Flow overview

The frontend sends a plan slug to the backend. The backend validates the slug, selects the corresponding server-configured Stripe Price ID, creates a hosted recurring Checkout Session, and returns the hosted URL. The frontend redirects the customer to Stripe. Successful payment is not yet provisioned into an account; webhook-based fulfillment is a required next step.

## SDK note

`ui_mode: hosted_page` is configured for Stripe Node SDK 21.0.0 or later. If you change to an older SDK, follow Stripe's SDK version guidance and use the corresponding supported hosted mode.

## Resources

- https://dashboard.stripe.com/test/apikeys
- https://dashboard.stripe.com/test/products
- https://docs.stripe.com/checkout/quickstart
- https://docs.stripe.com/webhooks
- https://support.stripe.com
- https://docs.stripe.com/mcp
