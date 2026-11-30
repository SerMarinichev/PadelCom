// Minimal stand-in for the two GitHub Contents API calls the server makes,
// so the app can be exercised end to end without touching a real repo.
const http = require("http");
const fs = require("fs");
const FILE = "/tmp/mock-blob.json";
// Флаг-файл заставляет мок отвечать 404 — так проверяется поведение сервера
// при пропавшем файле данных (именно с этого начался инцидент 23 октября).
const MISSING = "/tmp/mock-missing.flag";
if (!fs.existsSync(FILE)) fs.writeFileSync(FILE, JSON.stringify({}));

http.createServer((req, res) => {
  const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (fs.existsSync(MISSING)) return json(404, { message: "Not Found" });
  if (req.method === "GET") {
    const content = fs.readFileSync(FILE, "utf8");
    return json(200, { content: Buffer.from(content, "utf8").toString("base64"), sha: "mocksha", encoding: "base64" });
  }
  if (req.method === "PUT") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      fs.writeFileSync(FILE, Buffer.from(parsed.content, "base64").toString("utf8"));
      json(200, { content: { sha: "mocksha" } });
    });
    return;
  }
  json(405, { error: "method" });
}).listen(8899, () => console.log("mock github on 8899"));
