/*
 * Impresión directa en comanderas térmicas (ESC/POS), sin driver.
 * - escposTicket(): arma los bytes del ticket (texto, negrita, tamaño, corte).
 * - UsbPrinter: envía los bytes por USB desde Chrome (WebUSB). Funciona en Mac, Android y Chromebook.
 * El archivo también se puede cargar desde Node (tests).
 */
(function (root) {
  const ESC = 0x1b;
  const GS = 0x1d;

  // Tablas de caracteres para tildes y eñes. El número es el que se le pide a la impresora con ESC t n.
  const CODEPAGES = {
    cp850: {
      select: 2,
      map: { á: 0xa0, é: 0x82, í: 0xa1, ó: 0xa2, ú: 0xa3, ñ: 0xa4, Ñ: 0xa5, Á: 0xb5, É: 0x90, Í: 0xd6, Ó: 0xe0, Ú: 0xe9, ü: 0x81, Ü: 0x9a, '¡': 0xad, '¿': 0xa8, '°': 0xf8, º: 0xa7, ª: 0xa6 },
    },
    cp1252: {
      select: 16,
      map: { á: 0xe1, é: 0xe9, í: 0xed, ó: 0xf3, ú: 0xfa, ñ: 0xf1, Ñ: 0xd1, Á: 0xc1, É: 0xc9, Í: 0xcd, Ó: 0xd3, Ú: 0xda, ü: 0xfc, Ü: 0xdc, '¡': 0xa1, '¿': 0xbf, '°': 0xb0, º: 0xba, ª: 0xaa },
    },
    ascii: { select: null, map: {} },
  };

  const stripAccents = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

  function encode(text, codepage) {
    const cp = CODEPAGES[codepage] || CODEPAGES.cp850;
    const out = [];
    for (const ch of String(text)) {
      const code = ch.charCodeAt(0);
      if (code >= 0x20 && code < 0x7f) out.push(code);
      else if (cp.map[ch] !== undefined) out.push(cp.map[ch]);
      else if (ch === '\n') out.push(0x0a);
      else if (/\s/.test(ch)) out.push(0x20);
      else {
        const plain = stripAccents(ch);
        out.push(plain && plain.charCodeAt(0) < 0x7f ? plain.charCodeAt(0) : 0x3f); // "?"
      }
    }
    return out;
  }

  // Corta un texto en renglones de `width` caracteres, sin partir palabras si se puede.
  function wrap(text, width) {
    const words = String(text).split(/\s+/).filter(Boolean);
    const lines = [];
    let line = '';
    for (const w of words) {
      if (!line) line = w;
      else if ((line + ' ' + w).length <= width) line += ' ' + w;
      else {
        lines.push(line);
        line = w;
      }
      while (line.length > width) {
        lines.push(line.slice(0, width));
        line = line.slice(width);
      }
    }
    if (line) lines.push(line);
    return lines.length ? lines : [''];
  }

  // Texto a la izquierda y monto a la derecha en el mismo renglón.
  function twoCols(left, right, width) {
    const r = String(right);
    const maxLeft = Math.max(1, width - r.length - 1);
    const l = String(left).length > maxLeft ? String(left).slice(0, maxLeft) : String(left);
    return l + ' '.repeat(Math.max(1, width - l.length - r.length)) + r;
  }

  const money = (n) =>
    '$ ' +
    (Number(n) || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).replace(/\s/g, ' ');

  /**
   * Bytes ESC/POS del ticket.
   * sale: { id, paid_at|created_at, client_name, items[{description, quantity, unit_price, subtotal}], subtotal, discount, total, payment_method }
   * cfg:  { business_name, business_address, business_phone, ticket_footer, ticket_width (58|80), ticket_codepage, ticket_cut, ticket_bold }
   */
  function escposTicket(sale, cfg, { methodLabels = {}, now = null } = {}) {
    const cols = Number(cfg.ticket_width) === 58 ? 32 : 48;
    const codepage = cfg.ticket_codepage || 'cp850';
    const bytes = [];
    const raw = (...b) => bytes.push(...b);
    const text = (s) => bytes.push(...encode(s, codepage));
    const line = (s = '') => {
      text(s);
      raw(0x0a);
    };
    const align = (n) => raw(ESC, 0x61, n); // 0 izq, 1 centro
    const bold = (on) => raw(ESC, 0x45, on ? 1 : 0);
    const size = (n) => raw(GS, 0x21, n); // 0x00 normal, 0x11 doble alto y ancho, 0x01 doble alto
    const sep = () => line('-'.repeat(cols));

    raw(ESC, 0x40); // reiniciar
    const cp = CODEPAGES[codepage] || CODEPAGES.cp850;
    if (cp.select !== null) raw(ESC, 0x74, cp.select);
    if (cfg.ticket_bold === '1') bold(true);

    align(1);
    if (cfg.business_name) {
      bold(true);
      size(0x11);
      for (const l of wrap(cfg.business_name, Math.floor(cols / 2))) line(l);
      size(0x00);
      if (cfg.ticket_bold !== '1') bold(false);
    }
    if (cfg.business_address) for (const l of wrap(cfg.business_address, cols)) line(l);
    if (cfg.business_phone) line(`Tel: ${cfg.business_phone}`);
    align(0);
    sep();
    const date = now || new Date(`${String(sale.paid_at || sale.created_at).replace(' ', 'T')}Z`);
    const when = date.toLocaleString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    line(`Ticket N° ${String(sale.id).padStart(6, '0')}`);
    line(when);
    if (sale.client_name) for (const l of wrap(`Clienta: ${sale.client_name}`, cols)) line(l);
    sep();
    for (const it of sale.items || []) {
      for (const l of wrap(it.description, cols)) line(l);
      line(twoCols(`  ${it.quantity} x ${money(it.unit_price)}`, money(it.subtotal), cols));
    }
    sep();
    if (sale.discount) {
      line(twoCols('Subtotal', money(sale.subtotal), cols));
      line(twoCols('Descuento', `-${money(sale.discount)}`, cols));
    }
    bold(true);
    size(0x01);
    line(twoCols('TOTAL', money(sale.total), cols));
    size(0x00);
    if (cfg.ticket_bold !== '1') bold(false);
    line(twoCols('Pago', methodLabels[sale.payment_method] || sale.payment_method || '', cols));
    sep();
    align(1);
    if (cfg.ticket_footer) for (const l of wrap(cfg.ticket_footer, cols)) line(l);
    line('Comprobante no válido como factura');
    align(0);
    raw(ESC, 0x64, 4); // avanzar 4 renglones
    if (cfg.ticket_cut !== '0') raw(GS, 0x56, 0x42, 0x00); // corte parcial
    return new Uint8Array(bytes);
  }

  // ---- Envío por USB (WebUSB) ----
  const UsbPrinter = {
    supported: () => typeof navigator !== 'undefined' && Boolean(navigator.usb),

    // Pide a la persona que elija la comandera (solo la primera vez; Chrome la recuerda).
    async choose() {
      const device = await navigator.usb.requestDevice({ filters: [] });
      try {
        localStorage.setItem('usbPrinter', `${device.vendorId}:${device.productId}`);
      } catch {
        // sin almacenamiento local
      }
      return device;
    },

    async device() {
      const devices = await navigator.usb.getDevices();
      let saved = null;
      try {
        saved = localStorage.getItem('usbPrinter');
      } catch {
        saved = null;
      }
      return devices.find((d) => `${d.vendorId}:${d.productId}` === saved) || devices[0] || null;
    },

    async print(bytes) {
      const device = await UsbPrinter.device();
      if (!device) throw new Error('No hay una comandera USB conectada. Andá a Configuración → Comandera y tocá "Conectar comandera USB".');
      if (!device.opened) await device.open();
      if (device.configuration === null) await device.selectConfiguration(1);
      // Interfaz con salida "bulk": preferimos la de impresora (clase 7).
      let target = null;
      for (const iface of device.configuration.interfaces) {
        const alt = iface.alternates[0];
        const out = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
        if (out && (!target || alt.interfaceClass === 7)) target = { iface, out };
      }
      if (!target) throw new Error('Este dispositivo USB no parece una impresora.');
      try {
        if (!target.iface.claimed) await device.claimInterface(target.iface.interfaceNumber);
      } catch {
        throw new Error('La compu está usando la comandera. Quitala de Ajustes del Sistema → Impresoras (si la agregaste) y desenchufala y volvé a enchufarla.');
      }
      // En partes, para impresoras con poco buffer.
      for (let i = 0; i < bytes.length; i += 4096) {
        await device.transferOut(target.out.endpointNumber, bytes.slice(i, i + 4096));
      }
    },
  };

  const api = { escposTicket, encode, wrap, twoCols, CODEPAGES, UsbPrinter };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? window : globalThis);
