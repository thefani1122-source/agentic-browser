// A small app with the bugs a coding agent makes. Each button of the page has one of them.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const file = (name) => readFileSync(new URL(`./public/${name}`, import.meta.url));

const routes = {
  'POST /api/orders': (body) => (body.quantity === undefined ? [422, { error: 'validation', details: [{ field: 'quantity', message: 'Required' }] }] : [201, { id: 1 }]),
  'GET /api/products': () => [200, { items: [{ name: 'Blue Kettle' }, { name: 'Red Mug' }], total: 2 }],
  'POST /api/settings': () => [200, { success: false, error: 'permission denied for table settings' }],
  'GET /api/report': () => new Promise((done) => setTimeout(() => done([200, { total: 42 }]), 1500)),
  'POST /api/refunds/:id': () => refund(undefined),
  'GET /api/user': () => [200, { id: 1, name: 'Ali' }],
  'POST /api/invoices': () => [201, { ok: true }],
};

function refund(payment) {
  return [200, { refunded: payment.amount }];
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c)).on('end', async () => {
    const path = req.url.split('?')[0];
    const page = (body, type) => res.writeHead(200, { 'content-type': type }).end(body);
    if (path === '/') return page(file('index.html'), 'text/html');
    if (path === '/shop.js') return page(file('shop.js'), 'text/javascript');
    if (path === '/second') return page('<title>Second</title><h1>Second page</h1>', 'text/html');
    if (path === '/api/events') return res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: ready\n\n');
    const route = routes[`${req.method} ${path}`] ?? (path.startsWith('/api/refunds/') ? routes['POST /api/refunds/:id'] : undefined);
    let answer = [404, { error: 'not found' }];
    try {
      if (route) answer = await route(JSON.parse(Buffer.concat(chunks).toString() || '{}'));
    } catch (e) {
      console.error(e.stack);
      answer = [500, { error: 'internal error' }];
    }
    res.writeHead(answer[0], { 'content-type': 'application/json' }).end(JSON.stringify(answer[1]));
  });
});

// Just enough WebSocket to answer "pong".
server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('data', (d) => (d[0] & 15) === 1 && socket.write(Buffer.concat([Buffer.from([0x81, 4]), Buffer.from('pong')])));
  socket.on('error', () => undefined);
});

server.listen(Number(process.env.PORT ?? 0), process.env.HOST ?? '127.0.0.1', () => console.log(`ready on http://${process.env.HOST ?? '127.0.0.1'}:${server.address().port}`));
