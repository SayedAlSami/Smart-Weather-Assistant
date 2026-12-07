// Run: node server.js   (Node 18 or newer, no packages needed)
// Open http://localhost:3000
// Optional: AI_URL overrides the chat endpoint (default is Groq).
const http = require("http");
const fs = require("fs");
const path = require("path");
// The Groq key (starts with "gsk_") is read from the GROQ_API_KEY environment variable,
// or from a local .env file (GROQ_API_KEY=gsk_...). Never commit the key: .env is git-ignored.
const envFile = path.join(__dirname, ".env");
if (fs.existsSync(envFile))
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
const KEY = process.env.GROQ_API_KEY;
const PORT = process.env.PORT || 3000;
const AI_URL =
  process.env.AI_URL || "https://api.groq.com/openai/v1/chat/completions";
// The one model the app uses. The server sets it on every request, so a browser cannot pick another.
const MODEL = "openai/gpt-oss-20b";
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
};
if (!KEY)
  console.warn(
    "Warning: GROQ_API_KEY is not set. Chat will fall back to local answers.",
  );

http
  .createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/chat") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (!KEY) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message:
                "Groq API key is not configured. Set GROQ_API_KEY and restart the server.",
            },
          }),
        );
        return;
      }
      let request;
      try {
        request = JSON.parse(body);
        if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("not an object");
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "The request must be a JSON object." } }));
        return;
      }
      request.model = MODEL;
      try {
        const r = await fetch(AI_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + KEY,
          },
          body: JSON.stringify(request),
        });
        res.writeHead(r.status, { "Content-Type": "application/json" });
        res.end(await r.text());
      } catch (e) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Proxy could not reach the AI service: " + e.message,
            },
          }),
        );
      }
      return;
    }
    if (req.method === "GET") {
      const url = req.url.split("?")[0];
      const rel = url === "/" ? "html/index.html" : url.slice(1);
      const file = path.join(__dirname, rel);
      const allowed = ["html", "css", "js"].some((d) =>
        file.startsWith(path.join(__dirname, d) + path.sep),
      );
      if (allowed && fs.existsSync(file)) {
        res.writeHead(200, {
          "Content-Type": TYPES[path.extname(file)] || "text/plain",
          "Cache-Control": "no-cache",
        });
        return res.end(fs.readFileSync(file));
      }
    }
    res.writeHead(404);
    res.end("Not found");
  })
  .listen(PORT, () =>
    console.log(`Smart Weather Assistant running at http://localhost:${PORT}`),
  );
