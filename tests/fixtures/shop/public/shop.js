const $ = (id) => document.getElementById(id);
const say = (text) => ($('status').textContent = text);

function send(path, body) {
  return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

$('add').onclick = async () => {
  const res = await send('/api/orders', { product: $('product').value, qty: Number($('quantity').value) });
  say(res.ok ? 'Order added' : 'Something went wrong');
};

$('load').onclick = async () => {
  const data = await (await fetch('/api/products')).json();
  $('list').innerHTML = (data.products || []).map((p) => `<li>${p.name}</li>`).join('');
  say('Products loaded');
};

$('save').onclick = async () => {
  await send('/api/settings', { theme: 'dark' });
  say('Settings saved');
};

$('report').onclick = async () => {
  const data = await (await fetch('/api/report')).json();
  say(`Report: ${data.total}`);
};

$('refund').onclick = async () => {
  await send('/api/refunds/7', {});
};

$('show').onclick = async () => {
  const user = await (await fetch('/api/user')).json();
  say(user.profile.name);
};

$('invoice').onclick = () => {
  send('/api/invoices', { order: 1 });
  send('/api/invoices', { order: 1 }).then(() => say('Invoice created'));
};

$('remove').onclick = () => {
  if (confirm('Delete this order?')) say('Order deleted');
};

$('copy').onclick = () => void navigator.clipboard?.writeText(location.href).catch(() => undefined);

$('country').onclick = () => ($('countries').hidden = false);
for (const li of $('countries').children) {
  li.onclick = () => {
    $('country').textContent = li.textContent;
    $('countries').hidden = true;
  };
}

const socket = new WebSocket(`ws://${location.host}/chat`);
socket.onmessage = (e) => say(`Reply: ${e.data}`);
$('chat').onclick = () => socket.send('hello');

// Never ends: no action may wait for it.
new EventSource('/api/events');
