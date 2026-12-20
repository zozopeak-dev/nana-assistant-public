# Nana

An Arabic-language Telegram assistant webhook for Cloudflare Workers. It accepts text from one configured Telegram sender in private chat and calls the Gemini API. It does not keep conversation history. Text sent to the bot is passed to Gemini for processing.

Configure your own Worker with `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY`, `WEBHOOK_SECRET`, `ALLOWED_USER_ID`, and `GEMINI_MODEL`. Store tokens and the webhook secret in your deployment's secret store. Select a Gemini model available to your own account. Register `/webhook` with Telegram using the same webhook secret. No owner-discovery or browser setup endpoint is included.

```sh
node test.mjs
```

The tests mock Telegram and Gemini. They do not verify a live deployment. Rate limiting and duplicate detection use in-memory state, so they are best effort and can reset when a Worker isolate restarts.
