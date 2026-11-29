const express = require('express');
const QRCode = require('qrcode');
const db = require('../db');
const settings = require('../settings');
const auth = require('../auth');
const agenda = require('../services/agenda');
const stock = require('../services/stock');
const cash = require('../services/cash');
const payments = require('../services/payments');
const mp = require('../services/mercadopago');
const tn = require('../services/tiendanube');
const whatsapp = require('../services/whatsapp');
const weborders = require('../services/weborders');
const inventory = require('../services/inventory');
const articlesio = require('../services/articlesio');
const expenses = require('../services/expenses');
const reports = require('../services/reports');
const { recent } = require('../services/log');
const { badRequest, notFound, conflict, money, int, requireText, isDate, isTime, nowInTz } = require('../util');

const router = express.Router();
router.use(auth.requireAuth);

const uid = (req) => req.user.id;

// ---------- Panel ----------

router.get('/dashboard', (req, res) => {
  agenda.expirePending();
  const today = nowInTz(settings.get('timezone')).date;
  const session = cash.currentSession();
  res.json({
    today,
    appointments: agenda.list({ from: today, to: today }).filter((a) => !['cancelled', 'expired'].includes(a.status)),
    alerts: db.all(
      `SELECT a.id, a.date, a.start_time, a.alert, c.name AS client_name FROM appointments a JOIN clients c ON c.id = a.client_id
       WHERE a.alert IS NOT NULL ORDER BY a.date DESC LIMIT 20`
    ),
    lowStock: db.all(
      `SELECT p.id, p.name, p.sku, p.stock, p.min_stock FROM products p LEFT JOIN articles a ON a.id = p.article_id
       WHERE p.active = 1 AND IFNULL(a.active, 1) = 1 AND p.stock <= p.min_stock ORDER BY p.stock, p.name LIMIT 50`
    ),
    cash: cash.summary(session.id),
    cashToday: cash.todaySummary(),
    integrations: { mercadopago: mp.isConfigured(), tiendanube: tn.isConfigured() },
    tnSyncErrors: db.one(`SELECT COUNT(*) AS n FROM articles WHERE tn_sync_status = 'error'`).n,
    webOrders: weborders.stats(),
  });
});

// ---------- Servicios ----------

function serviceInput(body) {
  const price = money(body.price ?? 0, 'precio');
  const deposit = money(body.deposit_amount ?? 0, 'seña');
  if (deposit > price && price > 0) throw badRequest('La seña no puede ser mayor al precio');
  const duration = int(body.duration_min, 'duración');
  if (duration < 5 || duration > 600) throw badRequest('La duración debe estar entre 5 y 600 minutos');
  return {
    name: requireText(body.name, 'el nombre'),
    description: String(body.description || '').trim() || null,
    duration_min: duration,
    price,
    deposit_amount: deposit,
    cost: body.cost === undefined || body.cost === null || body.cost === '' ? null : money(body.cost, 'costo'),
    active: body.active === false || body.active === 0 ? 0 : 1,
    sort: Number(body.sort) || 0,
  };
}

router.get('/services', (req, res) => res.json(db.all('SELECT * FROM services ORDER BY sort, name')));

router.post('/services', (req, res) => {
  const s = serviceInput(req.body);
  const r = db.run(
    'INSERT INTO services (name, description, duration_min, price, deposit_amount, cost, active, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    s.name, s.description, s.duration_min, s.price, s.deposit_amount, s.cost, s.active, s.sort
  );
  res.status(201).json(db.one('SELECT * FROM services WHERE id = ?', Number(r.lastInsertRowid)));
});

router.put('/services/:id', (req, res) => {
  const s = serviceInput(req.body);
  const r = db.run(
    'UPDATE services SET name = ?, description = ?, duration_min = ?, price = ?, deposit_amount = ?, cost = ?, active = ?, sort = ? WHERE id = ?',
    s.name, s.description, s.duration_min, s.price, s.deposit_amount, s.cost, s.active, s.sort, Number(req.params.id)
  );
  if (!r.changes) throw notFound();
  res.json(db.one('SELECT * FROM services WHERE id = ?', Number(req.params.id)));
});

router.delete('/services/:id', (req, res) => {
  const id = Number(req.params.id);
  const used = db.one('SELECT 1 FROM appointments WHERE service_id = ? UNION SELECT 1 FROM sale_items WHERE service_id = ?', id, id);
  if (used) {
    db.run('UPDATE services SET active = 0 WHERE id = ?', id);
    return res.json({ deactivated: true });
  }
  db.run('DELETE FROM services WHERE id = ?', id);
  res.json({ deleted: true });
});

// ---------- Horarios y feriados ----------

router.get('/hours', (req, res) => res.json(db.all('SELECT * FROM business_hours ORDER BY weekday, start_time')));

router.put('/hours', (req, res) => {
  const rows = Array.isArray(req.body) ? req.body : [];
  for (const r of rows) {
    if (!(Number.isInteger(r.weekday) && r.weekday >= 0 && r.weekday <= 6)) throw badRequest('Día inválido');
    if (!isTime(r.start_time) || !isTime(r.end_time) || r.start_time >= r.end_time) throw badRequest('Revisá los horarios: el inicio debe ser anterior al fin');
  }
  db.tx(() => {
    db.run('DELETE FROM business_hours');
    for (const r of rows) db.run('INSERT INTO business_hours (weekday, start_time, end_time) VALUES (?, ?, ?)', r.weekday, r.start_time, r.end_time);
  });
  res.json(db.all('SELECT * FROM business_hours ORDER BY weekday, start_time'));
});

router.get('/blocked-dates', (req, res) => res.json(db.all('SELECT * FROM blocked_dates WHERE date >= date(\'now\', \'-30 days\') ORDER BY date')));

router.post('/blocked-dates', (req, res) => {
  if (!isDate(req.body.date)) throw badRequest('Fecha inválida');
  db.run('INSERT INTO blocked_dates (date, reason) VALUES (?, ?) ON CONFLICT(date) DO UPDATE SET reason = excluded.reason', req.body.date, String(req.body.reason || '').trim() || null);
  res.status(201).json({ ok: true });
});

router.delete('/blocked-dates/:id', (req, res) => {
  db.run('DELETE FROM blocked_dates WHERE id = ?', Number(req.params.id));
  res.json({ ok: true });
});

// ---------- Turnos ----------

router.get('/appointments', (req, res) => {
  agenda.expirePending();
  res.json(agenda.list({ from: req.query.from, to: req.query.to, status: req.query.status, q: req.query.q }));
});

// Disponibilidad para el panel. Con appointmentId (reprogramar) se usa el servicio y la duración de ese turno
// y el turno no ocupa su propio lugar. Sin date devuelve los días; con date, los horarios libres de ese día.
router.get('/availability', (req, res) => {
  let serviceId = Number(req.query.serviceId);
  let opts = {};
  if (req.query.appointmentId) {
    const appt = agenda.getAppointment(Number(req.query.appointmentId));
    serviceId = appt.service_id;
    opts = { excludeId: appt.id, duration: agenda.apptDuration(appt) };
  }
  if (!serviceId) throw badRequest('Falta el servicio');
  if (req.query.date) return res.json({ slots: agenda.availableSlots(String(req.query.date), serviceId, { admin: true, ...opts }) });
  res.json({ days: agenda.adminDays(serviceId, opts) });
});

router.get('/appointments/slots', (req, res) => {
  res.json({ slots: agenda.availableSlots(String(req.query.date || ''), Number(req.query.serviceId), { admin: true }) });
});

router.post('/appointments', (req, res) => {
  res.status(201).json(agenda.createManual(req.body || {}));
});

router.get('/appointments/:id', (req, res) => {
  const appt = agenda.getAppointment(Number(req.params.id));
  appt.movements = db.all('SELECT * FROM cash_movements WHERE appointment_id = ? ORDER BY id', appt.id);
  appt.wa_link = whatsapp.manualLink(appt);
  appt.wa_configured = whatsapp.isConfigured();
  appt.mp_configured = mp.isConfigured();
  res.json(appt);
});

router.post('/appointments/:id/reschedule', (req, res) => {
  res.json(agenda.reschedule(Number(req.params.id), req.body || {}));
});

router.post('/appointments/:id/status', (req, res) => {
  const status = String((req.body && req.body.status) || '');
  if (status === 'cancelled') throw badRequest('Usá la opción Cancelar turno');
  res.json(agenda.setStatus(Number(req.params.id), status));
});

router.put('/appointments/:id/notes', (req, res) => {
  res.json(agenda.updateNotes(Number(req.params.id), req.body && req.body.notes));
});

router.post('/appointments/:id/cancel', async (req, res) => {
  res.json(await payments.cancelAppointment(Number(req.params.id), { refund: Boolean(req.body && req.body.refund) }, uid(req)));
});

router.post('/appointments/:id/deposit', (req, res) => {
  const { amount, method } = req.body || {};
  const appt = cash.chargeDeposit(Number(req.params.id), { amount, method }, uid(req));
  whatsapp.notifyConfirmed(appt.id);
  res.json(appt);
});

// Consulta en Mercado Pago si la seña del turno ya se pagó.
router.post('/appointments/:id/check-payment', async (req, res) => {
  const appt = agenda.getAppointment(Number(req.params.id));
  const result = await payments.checkReference('appt', appt.id);
  res.json({ ...result, appointment: agenda.getAppointment(appt.id) });
});

// Envía (o reenvía) la confirmación por WhatsApp.
router.post('/appointments/:id/whatsapp', async (req, res) => {
  res.json(await whatsapp.sendConfirmation(Number(req.params.id), { force: true, throwErrors: true }));
});

// Link de Mercado Pago para que la clienta pague la seña (para turnos cargados por teléfono/WhatsApp).
router.post('/appointments/:id/deposit-link', async (req, res) => {
  const appt = agenda.getAppointment(Number(req.params.id));
  const pref = await payments.depositCheckout(appt.id, { holdMinutes: 48 * 60 });
  const msg = `Hola ${appt.client_name}! Para confirmar tu turno de ${appt.service_name} el ${appt.date} a las ${appt.start_time} aboná la seña acá: ${pref.init_point}`;
  const phone = agenda.normalizePhone(appt.client_phone);
  res.json({
    init_point: pref.init_point,
    qr: await QRCode.toDataURL(pref.init_point, { margin: 1, width: 260 }),
    whatsapp: phone ? `https://wa.me/${phone.startsWith('54') ? phone : `54${phone}`}?text=${encodeURIComponent(msg)}` : null,
  });
});

// ---------- Clientas ----------

// Clientas con su resumen: turnos, compras en el local y en la tienda online.
router.get('/clients', (req, res) => {
  const q = `%${String(req.query.q || '').trim()}%`;
  const order = {
    name: 'c.name COLLATE NOCASE',
    spent: 'spent DESC, c.name',
    recent: 'last_activity IS NULL, last_activity DESC, c.name',
    visits: 'visits DESC, c.name',
  }[req.query.sort] || 'c.name COLLATE NOCASE';
  res.json(
    db.all(
      `SELECT * FROM (
         SELECT c.*,
           (SELECT COUNT(*) FROM appointments a WHERE a.client_id = c.id AND a.status = 'completed') AS visits,
           (SELECT MAX(date) FROM appointments a WHERE a.client_id = c.id AND a.status IN ('confirmed','completed')) AS last_visit,
           (SELECT COUNT(*) FROM sales s WHERE s.client_id = c.id AND s.status = 'paid') AS local_purchases,
           (SELECT COUNT(*) FROM web_orders w WHERE w.client_id = c.id AND w.payment_status = 'paid' AND IFNULL(w.status, '') != 'cancelled') AS web_purchases,
           COALESCE((SELECT SUM(total) FROM sales s WHERE s.client_id = c.id AND s.status = 'paid'), 0)
             + COALESCE((SELECT SUM(total) FROM web_orders w WHERE w.client_id = c.id AND w.payment_status = 'paid' AND IFNULL(w.status, '') != 'cancelled'), 0)
             + COALESCE((SELECT SUM(deposit_paid) FROM appointments a WHERE a.client_id = c.id), 0) AS spent,
           MAX(
             COALESCE((SELECT MAX(date) FROM appointments a WHERE a.client_id = c.id AND a.status IN ('confirmed','completed')), ''),
             COALESCE((SELECT MAX(substr(paid_at, 1, 10)) FROM sales s WHERE s.client_id = c.id AND s.status = 'paid'), ''),
             COALESCE((SELECT MAX(substr(ordered_at, 1, 10)) FROM web_orders w WHERE w.client_id = c.id), '')
           ) AS last_activity
         FROM clients c
         WHERE c.name LIKE ? OR c.phone LIKE ? OR c.email LIKE ? OR IFNULL(c.dni, '') LIKE ?
       ) c ORDER BY ${order} LIMIT 500`,
      q, q, q, q
    ).map((c) => ({ ...c, last_activity: c.last_activity || null }))
  );
});

// Historial completo de una clienta.
router.get('/clients/:id/history', (req, res) => {
  const id = Number(req.params.id);
  const client = db.one('SELECT * FROM clients WHERE id = ?', id);
  if (!client) throw notFound();
  const appointments = db.all(
    `SELECT a.id, a.date, a.start_time, a.status, a.price, a.deposit_paid, a.balance_paid, s.name AS service_name
     FROM appointments a JOIN services s ON s.id = a.service_id WHERE a.client_id = ? ORDER BY a.date DESC, a.start_time DESC`,
    id
  );
  const sales = db.all(
    `SELECT s.id, s.paid_at, s.created_at, s.total, s.payment_method, s.status,
            (SELECT GROUP_CONCAT(quantity || 'x ' || description, ', ') FROM sale_items WHERE sale_id = s.id) AS detail
     FROM sales s WHERE s.client_id = ? ORDER BY s.id DESC`,
    id
  );
  const webOrders = db.all(
    `SELECT id, number, ordered_at, total, payment_status, shipping_status, status, items FROM web_orders WHERE client_id = ? ORDER BY ordered_at DESC`,
    id
  ).map((w) => ({ ...w, detail: JSON.parse(w.items || '[]').map((i) => `${i.quantity}x ${i.name}${i.variant ? ` (${i.variant})` : ''}`).join(', '), items: undefined }));
  const paidSales = sales.filter((s) => s.status === 'paid');
  const paidWeb = webOrders.filter((w) => w.payment_status === 'paid' && w.status !== 'cancelled');
  const totals = {
    visits: appointments.filter((a) => a.status === 'completed').length,
    deposits: appointments.reduce((t, a) => t + (a.deposit_paid || 0), 0),
    local: paidSales.reduce((t, s) => t + s.total, 0),
    web: paidWeb.reduce((t, w) => t + (w.total || 0), 0),
  };
  totals.spent = Math.round((totals.deposits + totals.local + totals.web) * 100) / 100;
  res.json({ client, appointments, sales, webOrders, totals });
});

function clientInput(body, id = null) {
  const { name, phone, email, notes, dni } = body || {};
  const data = {
    dni: String(dni || '').replace(/[^\dA-Za-z]/g, '') || null,
    name: requireText(name, 'el nombre'),
    phone: agenda.normalizePhone(phone) || null,
    email: String(email || '').trim().toLowerCase() || null,
    notes: String(notes || '').trim() || null,
  };
  if (data.phone && data.phone.length < 8) throw badRequest('El teléfono no es válido');
  if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) throw badRequest('El email no es válido');
  // Evita duplicados: el mismo teléfono o email ya cargado en otra clienta.
  const byPhone = data.phone && db.one('SELECT name FROM clients WHERE phone = ? AND id IS NOT ?', data.phone, id);
  if (byPhone) throw conflict(`Ya existe una clienta con ese teléfono: ${byPhone.name}`);
  const byEmail = data.email && db.one('SELECT name FROM clients WHERE email = ? AND id IS NOT ?', data.email, id);
  if (byEmail) throw conflict(`Ya existe una clienta con ese email: ${byEmail.name}`);
  return data;
}

router.post('/clients', (req, res) => {
  const c = clientInput(req.body);
  const r = db.run('INSERT INTO clients (name, phone, email, notes, dni) VALUES (?, ?, ?, ?, ?)', c.name, c.phone, c.email, c.notes, c.dni);
  res.status(201).json(db.one('SELECT * FROM clients WHERE id = ?', Number(r.lastInsertRowid)));
});

router.put('/clients/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!db.one('SELECT 1 FROM clients WHERE id = ?', id)) throw notFound();
  const c = clientInput(req.body, id);
  db.run('UPDATE clients SET name = ?, phone = ?, email = ?, notes = ?, dni = ? WHERE id = ?', c.name, c.phone, c.email, c.notes, c.dni, id);
  res.json(db.one('SELECT * FROM clients WHERE id = ?', id));
});

// ---------- Inventario ----------

// Categorías y subcategorías
router.get('/categories', (req, res) => res.json(inventory.categoryTree()));

router.post('/categories', (req, res) => res.status(201).json(inventory.saveCategory(req.body || {})));

router.put('/categories/:id', (req, res) => {
  const c = inventory.saveCategory(req.body || {}, Number(req.params.id));
  tn.updateCategory(c.id);
  res.json(c);
});

router.delete('/categories/:id', (req, res) => res.json(inventory.deleteCategory(Number(req.params.id))));

// Artículos
router.get('/articles', (req, res) => {
  const { q, categoryId, status } = req.query;
  res.json({ articles: inventory.listArticles({ q, categoryId, status }), tnConnected: tn.isConfigured() });
});

// Exportar / importar artículos (planilla Excel)
const sendXlsx = (res, buffer, name) => {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(Buffer.from(buffer));
};

router.get('/articles/export', async (req, res) => sendXlsx(res, await articlesio.exportXlsx(), `articulos-${nowInTz(settings.get('timezone')).date}.xlsx`));

router.get('/articles/template', async (req, res) => sendXlsx(res, await articlesio.templateXlsx(), 'planilla-modelo-articulos.xlsx'));

router.post('/articles/import', async (req, res) => {
  const { file, filename, dryRun } = req.body || {};
  const m = /^data:[^;]*;base64,(.+)$/.exec(String(file || ''));
  if (!m) throw badRequest('Elegí un archivo .xlsx o .csv');
  const buffer = Buffer.from(m[1], 'base64');
  if (buffer.length > 15 * 1024 * 1024) throw badRequest('El archivo es demasiado grande (máximo 15 MB)');
  res.json(await articlesio.importFile(buffer, filename, { dryRun: dryRun !== false, userId: uid(req) }));
});

router.get('/articles/:id', (req, res) => res.json(inventory.getArticle(Number(req.params.id))));

router.post('/articles', (req, res) => res.status(201).json(inventory.saveArticle(req.body, { userId: uid(req) })));

router.put('/articles/:id', (req, res) => res.json(inventory.saveArticle(req.body, { id: Number(req.params.id), userId: uid(req) })));

router.delete('/articles/:id', (req, res) => res.json(inventory.deleteArticle(Number(req.params.id))));

router.post('/articles/:id/sync', async (req, res) => {
  await tn.pushArticle(Number(req.params.id));
  res.json(inventory.getArticle(Number(req.params.id)));
});

// Descuento por porcentaje (todo, una categoría o artículos elegidos). 0 = quitar descuento.
// Cambio masivo de precios: aumentar, bajar, poner descuento o quitarlo (por % o por monto fijo).
router.post('/articles/prices', (req, res) => {
  const { action, kind, value, categoryId, articleIds, round } = req.body || {};
  res.json(inventory.applyPriceChange({ action, kind, value, categoryId: categoryId || null, articleIds, round }));
});

router.post('/articles/discount', (req, res) => {
  const { percent, categoryId, articleIds } = req.body || {};
  res.json(inventory.applyDiscount({ percent, categoryId: categoryId || null, articleIds }));
});

// Variantes vendibles (para la caja)
router.get('/products', (req, res) => res.json(inventory.sellableProducts(String(req.query.q || '').trim())));

// Ajuste de stock de una variante: mode "add" (entrada), "remove" (salida/rotura) o "set" (conteo físico).
router.post('/products/:id/adjust', (req, res) => {
  const { mode, quantity, reason } = req.body || {};
  const qty = int(quantity, 'cantidad');
  const why = requireText(reason, 'el motivo del ajuste');
  const opts = { type: 'adjustment', reason: why, userId: uid(req) };
  if (mode === 'set') opts.setTo = qty;
  else if (mode === 'add' || mode === 'remove') {
    if (qty <= 0) throw badRequest('La cantidad debe ser mayor a cero');
    opts.delta = mode === 'add' ? qty : -qty;
  } else throw badRequest('Tipo de ajuste inválido');
  res.json(stock.change(Number(req.params.id), opts));
});

router.get('/stock-movements', (req, res) => {
  res.json(
    stock.movements({
      productId: req.query.productId ? Number(req.query.productId) : null,
      articleId: req.query.articleId ? Number(req.query.articleId) : null,
      limit: Math.min(1000, Number(req.query.limit) || 200),
    })
  );
});

// ---------- Caja ----------

router.get('/cash', (req, res) => {
  const session = cash.currentSession();
  res.json({
    methods: cash.METHODS,
    session: cash.summary(session.id),
    today: cash.todaySummary(),
    movements: cash.movements(session.id),
    sales: cash.listSales({ limit: 200 }),
    unassigned: cash.movements(null).slice(0, 50),
    pendingSales: cash.listSales({ status: 'pending', limit: 50 }),
  });
});

router.post('/cash/open', (req, res) => res.status(201).json(cash.openSession({ openingAmount: req.body.openingAmount, notes: req.body.notes }, uid(req))));

router.post('/cash/close', (req, res) => res.json(cash.closeSession({ countedAmount: req.body.countedAmount, notes: req.body.notes }, uid(req))));

router.post('/cash/movements', (req, res) => {
  const body = req.body || {};
  const id = db.tx(() => {
    const movementId = cash.manualMovement(body, uid(req));
    // Los egresos de caja también quedan como gasto, con su categoría (salvo los retiros del dueño, que no son gasto).
    if (body.type === 'expense' && body.category === 'retiro') db.run(`UPDATE cash_movements SET reference = 'retiro' WHERE id = ?`, movementId);
    else if (body.type === 'expense') expenses.fromCashMovement(movementId, body, uid(req));
    return movementId;
  });
  res.status(201).json({ id });
});

router.get('/cash/sessions', (req, res) => res.json(cash.sessions()));

router.get('/cash/sessions/:id', (req, res) => {
  const id = Number(req.params.id);
  res.json({ ...cash.summary(id), movements: cash.movements(id), sales: cash.listSales({ sessionId: id }) });
});

router.get('/sales', (req, res) => res.json(cash.listSales({ status: req.query.status, limit: 300 })));

router.get('/sales/:id', (req, res) => res.json(cash.getSale(Number(req.params.id))));

router.post('/sales', async (req, res) => {
  const sale = cash.createSale(req.body || {}, uid(req));
  if (req.body.method !== 'mp_link') return res.status(201).json({ sale });
  try {
    const pref = await payments.saleCheckout(sale.id);
    res.status(201).json({ sale: cash.getSale(sale.id), init_point: pref.init_point, qr: await QRCode.toDataURL(pref.init_point, { margin: 1, width: 260 }) });
  } catch (err) {
    cash.cancelSale(sale.id, uid(req));
    throw err;
  }
});

router.post('/sales/:id/link', async (req, res) => {
  const pref = await payments.saleCheckout(Number(req.params.id));
  res.json({ init_point: pref.init_point, qr: await QRCode.toDataURL(pref.init_point, { margin: 1, width: 260 }) });
});

// Para cobros con link/QR cuando no hay webhook (ej. probando en local): verifica pagos por ID.
router.post('/payments/check', async (req, res) => {
  const paymentId = String((req.body && req.body.paymentId) || '').replace(/\D/g, '');
  if (!paymentId) throw badRequest('Ingresá el número de operación de Mercado Pago');
  res.json(await payments.processPayment(paymentId));
});

// Marca una venta pendiente como cobrada por otro medio.
router.post('/sales/:id/pay', (req, res) => {
  const method = String((req.body && req.body.method) || '');
  if (!cash.METHODS[method]) throw badRequest('Medio de pago inválido');
  const sale = db.tx(() => {
    const s = cash.getSale(Number(req.params.id));
    if (s.status !== 'pending') throw conflict('La venta no está pendiente');
    db.run('UPDATE sales SET payment_method = ? WHERE id = ?', method, s.id);
    return cash.finalizeSale(s.id, { userId: uid(req) });
  });
  res.json(sale);
});

router.post('/sales/:id/cancel', (req, res) => res.json(cash.cancelSale(Number(req.params.id), uid(req))));

// ---------- Ventas web (Tienda Nube) ----------

router.get('/web-orders', (req, res) => {
  const { q, payment, shipping, status, month, offset, limit } = req.query;
  let { from, to } = req.query;
  // month = "2026-10": todo ese mes.
  if (/^\d{4}-\d{2}$/.test(String(month || ''))) {
    const [y, m] = month.split('-').map(Number);
    from = `${month}-01`;
    to = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
  }
  res.json({
    ...weborders.list({ q, payment, shipping, status, from, to, offset, limit }),
    stats: weborders.stats(),
    months: weborders.months(),
    connected: tn.isConfigured(),
    lastSync: settings.get('tn_orders_last_sync'),
    history: weborders.historyStatus(),
  });
});

// Historial completo de Tienda Nube (ventas y clientes), en segundo plano.
router.post('/web-orders/history', (req, res) => res.json(weborders.startHistoryImport()));
router.get('/web-orders/history', (req, res) => res.json(weborders.historyStatus()));

router.post('/web-orders/sync', async (req, res) => res.json(await weborders.sync({ days: Math.min(180, Number(req.body && req.body.days) || 30) })));

router.get('/web-orders/:id', (req, res) => res.json(weborders.get(Number(req.params.id))));

router.post('/web-orders/:id/verify-payment', async (req, res) => res.json(await weborders.verifyPayment(Number(req.params.id))));

// ---------- Resultados y gastos ----------

router.get('/reports/results', (req, res) => res.json(reports.build(String(req.query.from || ''), String(req.query.to || ''))));

router.get('/expenses', (req, res) => {
  const { from, to } = req.query;
  if (!isDate(from) || !isDate(to)) throw badRequest('Período inválido');
  res.json({ expenses: expenses.list({ from, to }), categories: expenses.CATEGORIES });
});

router.get('/expenses/categories', (req, res) => res.json(expenses.CATEGORIES));

router.post('/expenses', (req, res) => res.status(201).json(expenses.create(req.body || {}, uid(req))));

router.delete('/expenses/:id', (req, res) => res.json(expenses.remove(Number(req.params.id))));

// ---------- Configuración ----------

router.get('/settings', (req, res) => res.json(settings.publicView()));

router.put('/settings', (req, res) => {
  const values = { ...(req.body || {}) };
  for (const key of settings.SECRET_KEYS) {
    // Los secretos se muestran enmascarados: si vuelve la máscara, no se cambia.
    if (typeof values[key] === 'string' && values[key].includes('••••')) delete values[key];
  }
  for (const key of ['slot_interval_min', 'capacity', 'booking_window_days', 'min_advance_min', 'booking_hold_min']) {
    if (key in values && !(Number.isInteger(Number(values[key])) && Number(values[key]) >= 0)) throw badRequest(`Valor inválido para ${key}`);
  }
  if (values.public_url) values.public_url = String(values.public_url).trim().replace(/\/+$/, '');
  settings.set(values);
  res.json(settings.publicView());
});

router.get('/integrations', (req, res) => {
  res.json({
    publicUrl: settings.publicUrl(),
    mercadopago: { configured: mp.isConfigured(), log: recent('mercadopago', 30) },
    whatsapp: { configured: whatsapp.isConfigured(), enabled: whatsapp.isEnabled(), fields: whatsapp.FIELD_NAMES, log: recent('whatsapp', 30) },
    tiendanube: {
      configured: tn.isConfigured(),
      storeId: settings.get('tn_store_id'),
      queue: tn.pendingQueue(),
      linked: db.one('SELECT COUNT(*) AS n FROM articles WHERE tn_product_id IS NOT NULL').n,
      errors: db.all(`SELECT id, name, tn_sync_error FROM articles WHERE tn_sync_status = 'error' LIMIT 50`),
      log: recent('tiendanube', 30),
    },
  });
});

router.post('/integrations/mercadopago/test', async (req, res) => {
  const me = await mp.me();
  res.json({ ok: true, account: me.nickname || me.email || me.id, test: String(settings.get('mp_access_token')).startsWith('TEST-') });
});

router.post('/integrations/mercadopago/check-now', async (req, res) => res.json(await payments.reconcilePending({ force: true })));

router.post('/integrations/whatsapp/test', async (req, res) => res.json(await whatsapp.sendTest(req.body && req.body.phone)));

router.post('/integrations/tiendanube/test', async (req, res) => res.json({ ok: true, store: await tn.testConnection() }));

router.get('/integrations/tiendanube/install-url', (req, res) => res.json({ url: tn.installUrl() }));

router.post('/integrations/tiendanube/import', async (req, res) => {
  res.json(await tn.importProducts({ stockFrom: req.body && req.body.stockFrom === 'local' ? 'local' : 'remote' }));
});

router.post('/integrations/tiendanube/push-all', async (req, res) => res.json(await tn.pushAll()));

router.post('/integrations/tiendanube/webhooks', async (req, res) => res.json(await tn.registerWebhooks()));

// Completa la conexión con el código que devuelve Tienda Nube (cuando se autorizó sin sesión en el panel).
router.post('/integrations/tiendanube/exchange', async (req, res) => {
  const code = String((req.body && req.body.code) || '').replace(/[^a-zA-Z0-9]/g, '');
  if (!code) throw badRequest('Falta el código de autorización');
  try {
    const data = await tn.exchangeCode(code);
    res.json({ ok: true, storeId: String(data.user_id) });
  } catch (err) {
    throw badRequest(`Tienda Nube rechazó el código (${err.message}). Puede haber vencido: volvé a tocar "Conectar con Tienda Nube".`);
  }
});

router.post('/integrations/tiendanube/disconnect', (req, res) => {
  settings.set({ tn_access_token: '', tn_store_id: '' });
  res.json({ ok: true });
});

// ---------- Usuarios ----------

router.get('/users', (req, res) => res.json(db.all('SELECT id, username, name, created_at FROM users ORDER BY username')));

router.post('/users', (req, res) => {
  const username = requireText(req.body.username, 'el usuario');
  const password = String(req.body.password || '');
  if (password.length < 6) throw badRequest('La contraseña debe tener al menos 6 caracteres');
  if (db.one('SELECT 1 FROM users WHERE username = ?', username)) throw conflict('Ese usuario ya existe');
  auth.createUser(username, password, String(req.body.name || '').trim() || null);
  res.status(201).json({ ok: true });
});

router.delete('/users/:id', (req, res) => {
  const id = Number(req.params.id);
  if (id === uid(req)) throw badRequest('No podés borrar tu propio usuario');
  if (db.one('SELECT COUNT(*) AS n FROM users').n <= 1) throw badRequest('Tiene que quedar al menos un usuario');
  db.run('DELETE FROM users WHERE id = ?', id);
  res.json({ ok: true });
});

router.post('/me/password', (req, res) => {
  const { current, password } = req.body || {};
  const user = db.one('SELECT * FROM users WHERE id = ?', uid(req));
  if (!auth.verifyPassword(String(current || ''), user.password_hash)) throw badRequest('La contraseña actual no es correcta');
  if (String(password || '').length < 6) throw badRequest('La nueva contraseña debe tener al menos 6 caracteres');
  db.run('UPDATE users SET password_hash = ? WHERE id = ?', auth.hashPassword(password), user.id);
  res.json({ ok: true });
});

module.exports = router;
