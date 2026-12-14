// demo-shop 정적 서버 (의존성 0). 사용: node demo-shop/server.js [port]
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const port = Number(process.argv[2] ?? process.env.PORT ?? 4173);
const html = fs.readFileSync(path.join(__dirname, 'index.html'));

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/g/collect') { // 스텁 수집 엔드포인트 (EventProof가 가로채는 게 기본)
    req.resume();
    req.on('end', () => { res.writeHead(204).end(); });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});
server.listen(port, '127.0.0.1', () => console.log(`demo-shop http://127.0.0.1:${port}`));
