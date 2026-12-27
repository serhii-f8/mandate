// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Mandate Authors
// A webhook target for the acceptance scripts (NTF-1): keeps the body of every POST in memory and
// answers them as a JSON list, so a script can count what a channel was told and read the words.
//   POST <any path>   → 204, the body is kept (at most 64 KiB each, 1000 bodies)
//   GET  /messages    → 200 ["<body>", …] in the order they arrived
//   GET  /healthz     → 200
// Usage: node webhook-listener.mjs [port]   (default 8080; listens on every interface of its container)
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 8080);
const LIMIT = 64 * 1024;
const messages = [];

createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/messages') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(messages));
    return;
  }
  if (req.method === 'GET' && req.url === '/healthz') {
    res.writeHead(200).end('ok');
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size <= LIMIT) chunks.push(chunk);
  });
  req.on('end', () => {
    if (messages.length < 1000) messages.push(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(204).end();
  });
}).listen(port, '0.0.0.0');
