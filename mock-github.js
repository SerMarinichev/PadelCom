// Minimal stand-in for the GitHub API calls the server makes, so the app can be
// exercised end to end without touching a real repo.
const http = require("http");
const fs = require("fs");
const FILE = "/tmp/mock-blob.json";
// Флаг-файл заставляет мок отвечать 404 — так проверяется поведение сервера
// при пропавшем файле данных (именно с этого начался инцидент 23 октября).
const MISSING = "/tmp/mock-missing.flag";
// Contents API отдаёт содержимое только до 1 МиБ. Файл больше приходит со
// статусом 200, encoding:"none" и ПУСТЫМ content — без признака ошибки.
// Это поведение воспроизводится здесь, потому что именно оно стёрло базу
// 26 декабря: пустой ответ был прочитан как пустая база.
const CONTENTS_LIMIT = 1024 * 1024;
if (!fs.existsSync(FILE)) fs.writeFileSync(FILE, JSON.stringify({}));

http.createServer((req, res) => {
  const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (fs.existsSync(MISSING)) return json(404, { message: "Not Found" });
  const isBlob = req.url.includes("/git/blobs/");
  if (req.method === "GET") {
    const content = fs.readFileSync(FILE, "utf8");
    const size = Buffer.byteLength(content, "utf8");
    const b64 = Buffer.from(content, "utf8").toString("base64");
    // Blobs API ограничения в 1 МиБ не имеет — отдаёт содержимое до 100 МБ.
    if (isBlob) return json(200, { content: b64, sha: "mocksha", encoding: "base64", size });
    if (size > CONTENTS_LIMIT) return json(200, { content: "", sha: "mocksha", encoding: "none", size });
    return json(200, { content: b64, sha: "mocksha", encoding: "base64", size });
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
