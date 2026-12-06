const db = require('./db');

// Valores por defecto. Todo se puede cambiar desde Configuración.
const DEFAULTS = {
  business_name: 'Estética',
  business_phone: '',
  business_address: '',
  timezone: 'America/Argentina/Buenos_Aires',
  public_url: '', // URL pública (https) donde está publicado el sistema, necesaria para webhooks
  currency: 'ARS',

  // Agenda
  slot_interval_min: '30',
  capacity: '1', // cantidad de clientes que se pueden atender al mismo tiempo (camas / cabinas)
  booking_window_days: '30',
  min_advance_min: '60',
  booking_hold_min: '15', // minutos que se reserva el turno mientras se espera el pago de la seña
  booking_terms: 'La seña confirma el turno y se descuenta del total. Cancelaciones con al menos 24 hs de anticipación.',

  // Ticket (comprobante no fiscal)
  ticket_width: '80', // mm: 80 o 58 (impresoras térmicas)
  ticket_footer: '¡Gracias por tu visita!',
  ticket_print_width: '', // mm imprimibles (vacío = automático: 72 en papel de 80, 48 en papel de 58)
  ticket_font: 'normal', // chico | normal | grande
  ticket_bold: '0', // letra en negrita (las térmicas a veces imprimen muy claro)
  ticket_offset: '0', // mm para correr el ticket a la derecha si sale cortado a la izquierda
  ticket_mode: 'browser', // browser = ventana de impresión (con driver) | usb = directo por USB (ESC/POS, sin driver)
  ticket_codepage: 'cp850', // tabla de caracteres para tildes en modo USB: cp850 | cp1252 | ascii
  ticket_cut: '1', // cortar el papel al terminar (modo USB)

  // Mercado Pago
  mp_access_token: '',
  mp_public_key: '',
  mp_webhook_secret: '',

  // Verificación automática de pagos pendientes contra Mercado Pago
  mp_auto_check: '1',

  // WhatsApp (API oficial de Meta - WhatsApp Cloud API)
  wa_enabled: '0',
  wa_token: '',
  wa_phone_number_id: '',
  wa_template_name: 'confirmacion_turno',
  wa_template_lang: 'es_AR',
  // Datos que completan las variables {{1}}, {{2}}, ... de la plantilla, en orden.
  wa_template_vars: 'nombre,servicio,fecha,hora,indicaciones',
  wa_info:
    'Venir con la piel limpia, sin cremas ni desodorante. Exfoliarse el día anterior. Usar ropa holgada y oscura. No bañarse durante 8 horas después de la sesión.',

  // Tienda Nube
  tn_client_id: '',
  tn_client_secret: '',
  tn_store_id: '',
  tn_access_token: '',
  tn_user_agent: '',
  tn_auto_sync: '1',
  tn_sync_price: '1',
  // Órdenes de Tienda Nube: las creadas antes de esta fecha se importan sin tocar el stock.
  tn_orders_since: '',
  tn_orders_last_sync: '',
};

// Claves que nunca se devuelven completas al frontend.
const SECRET_KEYS = ['mp_access_token', 'mp_webhook_secret', 'tn_client_secret', 'tn_access_token', 'wa_token'];

function getAll() {
  const rows = db.all('SELECT key, value FROM settings');
  const out = { ...DEFAULTS };
  for (const r of rows) out[r.key] = r.value;
  return out;
}

function get(key) {
  const row = db.one('SELECT value FROM settings WHERE key = ?', key);
  if (row && row.value !== null) return row.value;
  return DEFAULTS[key] ?? '';
}

function getInt(key) {
  const n = parseInt(get(key), 10);
  return Number.isFinite(n) ? n : parseInt(DEFAULTS[key] || '0', 10);
}

function set(values) {
  const stmt = db.get().prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  db.tx(() => {
    for (const [key, value] of Object.entries(values)) {
      if (!(key in DEFAULTS)) continue;
      stmt.run(key, value === null || value === undefined ? '' : String(value));
    }
  });
}

function mask(value) {
  if (!value) return '';
  return value.length <= 8 ? '••••' : `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

function publicView() {
  const all = getAll();
  for (const key of SECRET_KEYS) {
    all[`${key}_set`] = Boolean(all[key]);
    all[key] = mask(all[key]);
  }
  return all;
}

function publicUrl() {
  return (get('public_url') || process.env.PUBLIC_URL || '').replace(/\/+$/, '');
}

module.exports = { DEFAULTS, SECRET_KEYS, getAll, get, getInt, set, publicView, publicUrl };
