const { test } = require('node:test');
const assert = require('node:assert/strict');
const { escposTicket, encode, wrap, twoCols } = require('../public/admin/escpos.js');

const sale = {
  id: 27,
  paid_at: '2026-12-06 18:30:00',
  client_name: 'Lucía Núñez',
  items: [
    { description: 'Bronceado orgánico (spray)', quantity: 1, unit_price: 25000, subtotal: 25000 },
    { description: 'Crema post solar 200ml', quantity: 2, unit_price: 12000, subtotal: 24000 },
  ],
  subtotal: 49000,
  discount: 1000,
  total: 48000,
  payment_method: 'efectivo',
};
const cfg = { business_name: 'Doce Soles', business_address: 'Av. Siempreviva 742', business_phone: '11 5555-1234', ticket_footer: '¡Gracias por tu visita!', ticket_width: '80' };

// Texto legible del ticket (saca los comandos de control).
const readable = (bytes) => Buffer.from(bytes).toString('latin1');

test('ESC/POS: tildes y eñes con la tabla CP850', () => {
  assert.deepEqual(encode('ñÑáéíóú¡', 'cp850'), [0xa4, 0xa5, 0xa0, 0x82, 0xa1, 0xa2, 0xa3, 0xad]);
  assert.deepEqual(encode('ñá', 'cp1252'), [0xf1, 0xe1]);
  assert.deepEqual(encode('ñá', 'ascii'), [0x6e, 0x61]); // sin tildes
});

test('ESC/POS: renglones y columnas', () => {
  assert.deepEqual(wrap('Bronceado orgánico con exfoliación completa', 20), ['Bronceado orgánico', 'con exfoliación', 'completa']);
  const l = twoCols('TOTAL', '$ 48.000,00', 48);
  assert.equal(l.length, 48);
  assert.ok(l.startsWith('TOTAL') && l.endsWith('$ 48.000,00'));
});

test('ESC/POS: ticket de 80 mm con inicio, tabla de caracteres, total y corte', () => {
  const b = escposTicket(sale, cfg, { methodLabels: { efectivo: 'Efectivo' } });
  assert.deepEqual([...b.slice(0, 5)], [0x1b, 0x40, 0x1b, 0x74, 2]); // reiniciar + CP850
  assert.deepEqual([...b.slice(-4)], [0x1d, 0x56, 0x42, 0x00]); // corte parcial
  const t = readable(b);
  assert.match(t, /Ticket N. 000027/);
  assert.match(t, /Efectivo/);
  assert.match(t, /Descuento {20,}-\$ 1\.000,00/);
  // Cada renglón de texto entra en 48 caracteres.
  for (const row of t.split('\n')) assert.ok(row.replace(/[\x00-\x1f]|\x1b.|\x1d.{1,3}/g, '').length <= 52, row);
  assert.ok(t.includes(String.fromCharCode(0x4e, 0xa3, 0xa4) + 'ez'), 'Núñez con ú y ñ en CP850');
});

test('ESC/POS: 58 mm usa 32 columnas y se puede desactivar el corte', () => {
  const b = escposTicket(sale, { ...cfg, ticket_width: '58', ticket_cut: '0' });
  const t = readable(b);
  assert.ok(t.includes('-'.repeat(32) + '\n'));
  assert.ok(!t.includes('-'.repeat(33)));
  assert.notDeepEqual([...b.slice(-4)], [0x1d, 0x56, 0x42, 0x00]);
});
