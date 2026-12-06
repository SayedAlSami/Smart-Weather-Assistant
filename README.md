# Smart Weather Assistant

A weather assistant web app that shows local conditions and forecasts (Open-Meteo), helps plan tasks and hobbies around the weather, and includes an AI chat helper (Groq).

## Run locally

Requires Node.js 18 or newer. No packages to install.

1. Copy `.env.example` to `.env` and put your Groq API key in it:
   ```
   GROQ_API_KEY=gsk_...
   ```
   (Without a key the app still works; the chat falls back to local answers.)
2. Start the server:
   ```
   npm start
   ```
3. Open http://localhost:3000

## Tests

```
npm test
```

## Project structure

- `server.js` – static file server and `/chat` proxy to the AI API (keeps the key off the browser)
- `html/index.html` – page
- `css/styles.css` – styles
- `js/` – app logic (`app.js`), hobby agent, road conditions, icons
- `test/` – integration tests

## Deploy on Render (free)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/SayedAlSami/Smart-Weather-Assistant)

Click the button, sign in with GitHub, paste your Groq key when asked for `GROQ_API_KEY`, and click **Apply**. Visitors never need a key: it stays on the server.
