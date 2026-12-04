/**
 * Utility for TSC TTP-244CE Label Printing using TSPL commands.
 * Uses Web Serial API to communicate with the printer via the browser.
 */

const sanitizeTSPL = (val) => String(val || '').replace(/[\r\n]+/g, ' ').replace(/"/g, "'").trim();

const formatDateDDMMYYYY = (dateInput) => {
  if (typeof dateInput === 'string' && /^\d{2}\/\d{2}\/\d{4}$/.test(dateInput.trim())) {
    return dateInput.trim();
  }
  const d = dateInput ? new Date(dateInput) : new Date();
  if (isNaN(d.getTime())) {
    const now = new Date();
    return `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
  }
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
};

const wrapTextLines = (text, maxCharsPerLine, maxLines = 2) => {
  const clean = sanitizeTSPL(text).toUpperCase();
  if (!clean) return [];
  const words = clean.split(/\s+/);
  const lines = [];
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w.slice(0, maxCharsPerLine);
    } else if ((current + ' ' + w).length <= maxCharsPerLine) {
      current += ' ' + w;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) return lines;
      current = w.slice(0, maxCharsPerLine);
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
};

const buildExternalProcessTSPL = (data, boxLegend = '') => {
  const { code, description, quantity, qty, op, location, date, cliente, proceso, proveedor, section, observaciones, cotizacion } = data;
  const finalQty = quantity !== undefined ? quantity : qty;
  const formattedDate = formatDateDDMMYYYY(date);
  const safeCode = sanitizeTSPL(code);
  const safeOp = sanitizeTSPL(op);
  const safeCliente = sanitizeTSPL(cliente).substring(0, 34).toUpperCase();
  const safeBoxLegend = sanitizeTSPL(boxLegend);

  if (section === 'RECOLECCION') {
    const provCombined = cotizacion
      ? `${sanitizeTSPL(proveedor)} / COT: ${sanitizeTSPL(cotizacion)}`
      : sanitizeTSPL(proveedor || location || 'SIN ASIGNAR');
    const safeProv = provCombined.substring(0, 38).toUpperCase();
    const safeProceso = sanitizeTSPL(proceso || 'RECOLECCION').substring(0, 34).toUpperCase();
    const obsLines = wrapTextLines(observaciones || 'SIN OBSERVACIONES', 40, 2);

    return `
SIZE 4.00, 2.00
GAP 0.12, 0.00
DIRECTION 1
CLS
TEXT 35, 16, "ROMAN.TTF", 0, 9, 9, "AIRMAN WMS - PROCESO EXTERNO (RECOLECCION)"
TEXT 635, 16, "ROMAN.TTF", 0, 8, 8, "${formattedDate}"
BAR 35, 42, 740, 3
QRCODE 545, 55, M, 5, A, 0, "${safeCode}"
TEXT 515, 215, "ROMAN.TTF", 0, 7, 7, "${safeCode}"
TEXT 35, 52, "ROMAN.TTF", 0, 12, 12, "PEDIDO: #${safeOp}   [  ]"
TEXT 35, 86, "ROMAN.TTF", 0, 9, 9, "CLIENTE: ${safeCliente}"
TEXT 35, 114, "ROMAN.TTF", 0, 9, 9, "PROCESO: ${safeProceso}"
TEXT 35, 142, "ROMAN.TTF", 0, 8, 8, "PROVEEDOR / # COT: ${safeProv}"
BOX 35, 170, 505, 242, 2
TEXT 45, 178, "ROMAN.TTF", 0, 7, 7, "OBS / METODO DE PAGO:"
${obsLines[0] ? `TEXT 45, 198, "ROMAN.TTF", 0, 7, 7, "${obsLines[0]}"` : ''}
${obsLines[1] ? `TEXT 45, 218, "ROMAN.TTF", 0, 7, 7, "${obsLines[1]}"` : ''}
BAR 35, 254, 740, 2
TEXT 35, 266, "ROMAN.TTF", 0, 8, 8, "ENTREGADO (FIRMA): _______________________"
TEXT 35, 302, "ROMAN.TTF", 0, 8, 8, "RECIBIDO (FIRMA):  _______________________"
TEXT 35, 342, "ROMAN.TTF", 0, 8, 8, "CUIDAR LA VISIBILIDAD DE LA ETIQUETA"
${safeBoxLegend ? `TEXT 540, 342, "ROMAN.TTF", 0, 9, 9, "${safeBoxLegend}"` : ''}
PRINT 1
`;
  }

  const cleanObs = observaciones ? sanitizeTSPL(observaciones).substring(0, 90).toUpperCase() : '';
  const safeProceso = sanitizeTSPL(proceso || description || '').substring(0, 35).toUpperCase();
  const safeProveedor = sanitizeTSPL(proveedor || location || '').substring(0, 30).toUpperCase();

  return `
SIZE 4.00, 2.00
GAP 0.12, 0.00
DIRECTION 1
CLS
TEXT 40, 20, "ROMAN.TTF", 0, 10, 10, "AIRMAN WMS - PROCESO EXTERNO (${sanitizeTSPL(section || 'MAQUILA')})"
TEXT 600, 20, "ROMAN.TTF", 0, 8, 8, "${formattedDate}"
QRCODE 520, 45, M, 5, A, 0, "${safeCode}"
TEXT 490, 200, "ROMAN.TTF", 0, 8, 8, "${safeCode}"
TEXT 40, 50, "ROMAN.TTF", 0, 12, 12, "PEDIDO: #${safeOp}"
TEXT 270, 50, "ROMAN.TTF", 0, 12, 12, "CANT: ${finalQty} PZ"
TEXT 40, 80, "ROMAN.TTF", 0, 10, 10, "CLIENTE: ${safeCliente}"
TEXT 40, 110, "ROMAN.TTF", 0, 10, 10, "PROCESO: ${safeProceso}"
TEXT 40, 140, "ROMAN.TTF", 0, 10, 10, "PROVEEDOR: ${safeProveedor}"
${cleanObs ? `TEXT 40, 170, "ROMAN.TTF", 0, 8, 8, "OBS: ${cleanObs}"` : ''}
TEXT 40, 195, "ROMAN.TTF", 0, 8, 8, "${safeBoxLegend || 'Cuidar la visibilidad de la etiqueta'}"
TEXT 40, 220, "ROMAN.TTF", 0, 8, 8, "RECIBIDO (FIRMA): _______________________"
PRINT 1
`;
};

const buildIncidentTSPL = (data) => {
  const { code, incFolio, op, smFolio, opFolio, almacenOrigen, cliente, causa, routeSteps, date } = data;
  const formattedDate = formatDateDDMMYYYY(date);
  const safeCode = sanitizeTSPL(code);
  const safeIncFolio = sanitizeTSPL(incFolio || '');
  const safeOp = sanitizeTSPL(op);
  const hasProductionOrder = Boolean(opFolio && String(opFolio).trim());
  const refLabel = hasProductionOrder ? 'OP' : 'SM (ERP)';
  const safeRefVal = sanitizeTSPL(hasProductionOrder ? opFolio : smFolio);
  const safeAlm = sanitizeTSPL(almacenOrigen || 'MATRIZ').substring(0, 14).toUpperCase();
  const safeCliente = sanitizeTSPL(cliente).substring(0, 34).toUpperCase();
  const causaLines = wrapTextLines(causa || 'SIN CAUSA ESPECIFICADA', 40, 2);

  const stepsArr = Array.isArray(routeSteps) ? routeSteps : [];
  const routeFormatted = stepsArr.map(s => `[ ] ${sanitizeTSPL(s).toUpperCase()}`).join(' -> ');
  const routeLines = wrapTextLines(routeFormatted || '[ ] RUTA SIN DEFINIR', 42, 3);

  return `
SIZE 4.00, 2.00
GAP 0.12, 0.00
DIRECTION 1
CLS
TEXT 35, 16, "ROMAN.TTF", 0, 10, 10, "AIRMAN WMS - INCIDENCIA ${safeIncFolio ? `(${safeIncFolio})` : '(INC)'}"
TEXT 635, 16, "ROMAN.TTF", 0, 8, 8, "${formattedDate}"
BAR 35, 42, 740, 3
QRCODE 545, 55, M, 5, A, 0, "${safeCode}"
TEXT 505, 220, "ROMAN.TTF", 0, 7, 7, "${safeCode}"
TEXT 35, 52, "ROMAN.TTF", 0, 10, 10, "PEDIDO: #${safeOp}  |  ${refLabel}: #${safeRefVal}"
TEXT 35, 82, "ROMAN.TTF", 0, 9, 9, "ALMACEN: ${safeAlm}"
TEXT 35, 110, "ROMAN.TTF", 0, 9, 9, "CLIENTE: ${safeCliente}"
TEXT 35, 138, "ROMAN.TTF", 0, 8, 8, "CAUSA: ${causaLines[0] || ''}"
${causaLines[1] ? `TEXT 35, 158, "ROMAN.TTF", 0, 8, 8, "       ${causaLines[1]}"` : ''}
BOX 35, 184, 505, 290, 2
TEXT 45, 192, "ROMAN.TTF", 0, 8, 8, "RUTA DE PROCESOS A SEGUIR:"
${routeLines[0] ? `TEXT 45, 214, "ROMAN.TTF", 0, 7, 7, "${routeLines[0]}"` : ''}
${routeLines[1] ? `TEXT 45, 236, "ROMAN.TTF", 0, 7, 7, "${routeLines[1]}"` : ''}
${routeLines[2] ? `TEXT 45, 258, "ROMAN.TTF", 0, 7, 7, "${routeLines[2]}"` : ''}
BAR 35, 304, 740, 2
TEXT 35, 316, "ROMAN.TTF", 0, 8, 8, "ESCANEAR CODIGO QR COMPLETO EN CADA AREA DE LA RUTA"
TEXT 35, 344, "ROMAN.TTF", 0, 8, 8, "CUIDAR LA VISIBILIDAD DE LA ETIQUETA"
PRINT 1
`;
};

export const printLabel = async (data) => {
  const { code, description, talla, quantity, qty, op, location, date, cliente, isExternalProcess, isIncident, cajaNum, totalCajas } = data;
  const finalQty = quantity !== undefined ? quantity : qty;

  let commands = '';

  if (isIncident) {
    commands = buildIncidentTSPL(data);
  } else if (isExternalProcess || cliente) {
    // Build box legend if multi-box
    const boxLegend = (totalCajas && totalCajas > 1) ? `CAJA ${cajaNum} DE ${totalCajas}` : '';
    // TSPL commands for External Process Label (4.00 x 2.00 inches) — NO COSTS
    commands = buildExternalProcessTSPL(data, boxLegend);
  } else {
    // Standard Inventory TSPL commands
    const pkgId = data.package_id || Math.floor(100000 + Math.random() * 900000).toString();
    const cleanCode = (code || '').substring(0, 10).padEnd(10, ' ');
    const cleanTalla = (talla || '').substring(0, 2).padEnd(2, ' ');
    const cleanQty = String(finalQty || 0).substring(0, 2).padStart(2, '0');
    const cleanOP = String(op || '0').substring(0, 10).padEnd(10, ' ');
    let qrDate = '000000';
    const d = date ? new Date(date) : new Date();
    if (!isNaN(d.getTime())) {
      const day = String(d.getDate()).padStart(2, '0');
      const month = String(d.getMonth() + 1).padStart(2, '0');
      const year = String(d.getFullYear()).substring(2);
      qrDate = `${day}${month}${year}`;
    }
    const fullQrString = `${cleanCode}${cleanTalla}${cleanQty}${cleanOP}${qrDate}${pkgId}`;

    commands = `
SIZE 4.00, 2.00
GAP 0.12, 0.00
DIRECTION 1
CLS
TEXT 400, 20, "ROMAN.TTF", 0, 10, 10, "AIRMAN WMS"
TEXT 780, 20, "ROMAN.TTF", 0, 8, 8, "${date || new Date().toLocaleDateString('es-MX')}"
BARCODE 80, 60, "128", 120, 1, 0, 3, 3, "${code}"
QRCODE 550, 60, M, 7, A, 0, "${fullQrString}"
TEXT 80, 230, "ROMAN.TTF", 0, 14, 14, "COD: ${code}"
TEXT 80, 290, "ROMAN.TTF", 0, 10, 10, "${(description || '').substring(0, 30)}"
TEXT 80, 400, "ROMAN.TTF", 0, 12, 12, "TALLA: ${talla}"
TEXT 400, 400, "ROMAN.TTF", 0, 12, 12, "CANT: ${finalQty}"
TEXT 80, 460, "ROMAN.TTF", 0, 10, 10, "OP: ${op || 'S/OP'}"
TEXT 420, 460, "ROMAN.TTF", 0, 12, 12, "PKG: ${pkgId}"
TEXT 80, 520, "ROMAN.TTF", 0, 15, 15, "LOC: ${location}"
PRINT 1
`;
  }

  try {
    const port = await connectPrinter();
    if (!port) return { success: false, error: 'No se pudo conectar a la impresora.' };

    const encoder = new TextEncoder();
    const writer = port.writable.getWriter();
    await writer.write(encoder.encode(commands));
    
    writer.releaseLock();
    return { success: true };
  } catch (error) {
    console.error('Label printing error (Web Serial):', error);
    return { success: false, error: error.message };
  }
};

/**
 * Prints N box labels for an external process record.
 * Each label gets "CAJA X DE N" legend.
 */
export const printLabelMultiBox = async (data, totalCajas, onProgress) => {
  try {
    const port = await connectPrinter();
    if (!port) return { success: false, error: 'No se pudo conectar a la impresora.' };

    const encoder = new TextEncoder();
    const writer = port.writable.getWriter();

    for (let i = 1; i <= totalCajas; i++) {
      const boxLegend = `CAJA ${i} DE ${totalCajas}`;
      const commands = buildExternalProcessTSPL(data, boxLegend);
      await writer.write(encoder.encode(commands));
      if (onProgress) onProgress(Math.round((i / totalCajas) * 100));
      await new Promise(r => setTimeout(r, 700));
    }

    writer.releaseLock();
    return { success: true };
  } catch (error) {
    console.error('Multi-box printing error:', error);
    return { success: false, error: error.message };
  }
};

/**
 * Connects to the serial printer and returns the port.

 * Reuses existing port if available.
 */
let sharedPort = null;
export const connectPrinter = async (forceRequest = false) => {
  if (!('serial' in navigator)) {
    console.warn('Web Serial API no soportada en este navegador.');
    return null;
  }

  try {
    if (!forceRequest && sharedPort && sharedPort.readable && sharedPort.writable) {
      return sharedPort;
    }

    let port = null;

    if (!forceRequest) {
      const ports = await navigator.serial.getPorts();
      if (ports.length > 0) {
        port = ports[0];
      }
    }

    if (!port || forceRequest) {
      port = await navigator.serial.requestPort();
    }

    if (port) {
      try {
        if (!port.readable || !port.writable) {
          await port.open({ baudRate: 9600 });
        }
        sharedPort = port;
        return port;
      } catch (openErr) {
        console.warn('No se pudo abrir el puerto cacheado, solicitando selección de nuevo puerto...', openErr);
        port = await navigator.serial.requestPort();
        if (!port.readable || !port.writable) {
          await port.open({ baudRate: 9600 });
        }
        sharedPort = port;
        return port;
      }
    }

    return null;
  } catch (err) {
    console.error('Error al conectar con la impresora:', err);
    sharedPort = null;
    return null;
  }
};

/**
 * Prints a batch of labels efficiently.
 */
export const printLabelsBatch = async (items, onProgress) => {
  try {
    const port = await connectPrinter();
    if (!port) return { success: false, error: 'No se pudo conectar a la impresora.' };

    const encoder = new TextEncoder();
    const writer = port.writable.getWriter();

    for (let i = 0; i < items.length; i++) {
      const data = items[i];
      const pkgId = data.package_id || Math.floor(100000 + Math.random() * 900000).toString();
      
      // FIFO Date formatting
      let qrDate = '000000';
      const d = data.date ? new Date(data.date) : new Date();
      if (!isNaN(d.getTime())) {
        const day = String(d.getDate()).padStart(2, '0');
        const month = String(d.getMonth() + 1).padStart(2, '0');
        const year = String(d.getFullYear()).substring(2);
        qrDate = `${day}${month}${year}`;
      }

      const cleanCode = (data.code || '').substring(0, 10).padEnd(10, ' ');
      const cleanTalla = (data.talla || '').substring(0, 2).padEnd(2, ' ');
      const cleanQty = String(data.quantity !== undefined ? data.quantity : (data.qty || 0)).substring(0, 2).padStart(2, '0');
      const cleanOP = String(data.op || '0').substring(0, 10).padEnd(10, ' ');
      
      const qrString = `${cleanCode}${cleanTalla}${cleanQty}${cleanOP}${qrDate}${pkgId}`;

      const commands = `
SIZE 4.00, 2.00
GAP 0.12, 0.00
DIRECTION 1
CLS
TEXT 400, 20, "ROMAN.TTF", 0, 10, 10, "AIRMAN WMS"
TEXT 780, 20, "ROMAN.TTF", 0, 8, 8, "${new Date().toLocaleDateString('es-MX')}"
BARCODE 80, 60, "128", 120, 1, 0, 3, 3, "${data.code}"
QRCODE 550, 60, M, 7, A, 0, "${qrString}"
TEXT 80, 230, "ROMAN.TTF", 0, 14, 14, "COD: ${data.code}"
TEXT 80, 290, "ROMAN.TTF", 0, 10, 10, "${(data.description || '').substring(0, 30)}"
TEXT 80, 400, "ROMAN.TTF", 0, 12, 12, "TALLA: ${data.talla}"
TEXT 400, 400, "ROMAN.TTF", 0, 12, 12, "CANT: ${data.quantity !== undefined ? data.quantity : data.qty}"
TEXT 80, 460, "ROMAN.TTF", 0, 10, 10, "OP: ${data.op || 'S/OP'}"
TEXT 420, 460, "ROMAN.TTF", 0, 12, 12, "PKG: ${pkgId}"
TEXT 80, 520, "ROMAN.TTF", 0, 15, 15, "LOC: ${data.location}"
PRINT 1
`;
      await writer.write(encoder.encode(commands));
      
      if (onProgress) onProgress(Math.round(((i + 1) / items.length) * 100));
      
      // Delay for printer buffer
      await new Promise(r => setTimeout(r, 600));
    }

    writer.releaseLock();
    return { success: true };
  } catch (error) {
    console.error('Batch printing error:', error);
    return { success: false, error: error.message };
  }
};
