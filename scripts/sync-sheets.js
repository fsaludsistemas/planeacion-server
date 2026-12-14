const { google } = require('googleapis');
const { config } = require('dotenv');
const path = require('path');
const fs = require('fs');

// Cargar variables de entorno
config({ path: path.join(__dirname, '..', '.env') });

const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive',
];

const normalizeText = (text) =>
  String(text ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');

const normalizeSheetTitle = (text) =>
  normalizeText(text).replace(/\s+/g, '');

const extractNumber = (text) => {
  const match = String(text ?? '').match(/\d+/);
  return match ? match[0] : '';
};

const cleanCellText = (value) =>
  String(value ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();

const extractSpreadsheetIdFromUrl = (value) => {
  const match = String(value || '').match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match?.[1] || '';
};

const extractGidFromUrl = (value) => {
  const match = String(value || '').match(/(?:#|&)gid=(\d+)/);
  return match?.[1] || '0';
};

const getSheetNameFromUrl = async (sheets, spreadsheetId, url) => {
  const response = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties(sheetId,title)',
  });
  const gid = extractGidFromUrl(url);
  const selected = response.data.sheets?.find(
    (sheet) => String(sheet.properties.sheetId) === String(gid),
  ) || response.data.sheets?.[0];
  return selected?.properties?.title || '';
};

// Las hojas de las dependencias pueden escribir el número como ordinal
// (por ejemplo, "1°" o "1º"). Para cruzarlo con el catálogo central se usa
// únicamente la parte numérica.
const cleanIndicatorNumber = (value) =>
  cleanCellText(value).replace(/\s*(?:°|º)\s*$/, '');

const isValidIndicatorNumber = (value) => {
  const text = cleanIndicatorNumber(value);
  if (!text) return false;
  if (!/^\d+(?:[.,]\d+)*$/.test(text)) return false;
  const numericValue = Number(text.replace(',', '.'));
  return Number.isFinite(numericValue) && numericValue > 0;
};

// El número del indicador es la clave estable dentro de cada dependencia.
// Se normalizan formatos equivalentes como 1, 01 y 1.0 para no duplicarlos.
const normalizeIndicatorNumber = (value) => {
  const text = cleanIndicatorNumber(value);
  if (!text) return '';

  const numericValue = Number(text.replace(',', '.'));
  return Number.isFinite(numericValue) ? String(numericValue) : text;
};

const getIndicatorKey = (dependencyId, indicatorNumber) => {
  const normalizedNumber = normalizeIndicatorNumber(indicatorNumber);
  if (!normalizedNumber) return '';
  return `${String(dependencyId ?? '').trim()}::${normalizedNumber}`;
};

const getClient = () => {
  const clientEmail = process.env.CLIENT_EMAIL || process.env.client_email;
  const rawKey = process.env.PRIVATE_KEY || process.env.private_key || '';
  const formattedKey = rawKey
    .replace(/\\n/g, '\n')
    .replace(/\r/g, '')
    .replace(/\n+/g, '\n')
    .trim();

  if (!clientEmail || !formattedKey) {
    throw new Error('Faltan credenciales de Google Service Account (client_email / private_key)');
  }

  const jwtClient = new google.auth.JWT(
    clientEmail,
    null,
    formattedKey,
    SCOPES
  );

  return google.sheets({ version: 'v4', auth: jwtClient });
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isQuotaError = (error) => {
  const message = JSON.stringify(
    error?.response?.data || error?.message || error || ''
  );

  return (
    error?.code === 429 ||
    message.includes('Quota exceeded') ||
    message.includes('Read requests') ||
    message.includes('RESOURCE_EXHAUSTED')
  );
};

// Google recomienda reintentos con backoff para errores temporales de cuota.
// El último intervalo supera un minuto para permitir que se renueve la cuota.
const withQuotaRetry = async (operation, label) => {
  const delays = [5000, 15000, 30000, 60000, 90000];

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isQuotaError(error) || attempt === delays.length) {
        throw error;
      }

      const delay = delays[attempt];
      console.warn(
        `Cuota de Sheets agotada${label ? ` (${label})` : ''}. ` +
        `Reintentando en ${Math.round(delay / 1000)} segundos...`
      );
      await sleep(delay);
    }
  }
};

const findColumnIndex = (headers, candidateNames) => {
  const normalizedHeaders = headers.map(normalizeText);

  for (const candidate of candidateNames) {
    const normCandidate = normalizeText(candidate);
    const idx = normalizedHeaders.findIndex((h) => h && h === normCandidate);
    if (idx !== -1) return idx;
  }

  for (const candidate of candidateNames) {
    const normCandidate = normalizeText(candidate);
    const idx = normalizedHeaders.findIndex(
      (h) => h && (h.includes(normCandidate) || (h.length >= 4 && normCandidate.includes(h)))
    );
    if (idx !== -1) return idx;
  }

  return -1;
};

async function syncAllSheets() {
  console.log('=== Iniciando sincronización de indicadores desde Google Sheets ===');
  const centralSpreadsheetId = process.env.SPREADSHEET || process.env.spreadsheet;
  if (!centralSpreadsheetId) {
    throw new Error('Falta la variable de entorno SPREADSHEET o spreadsheet con el ID central.');
  }

  const configPath = path.join(__dirname, '..', 'config', 'dependenciasSheets.json');
  if (!fs.existsSync(configPath)) {
    throw new Error(`No se encontró el archivo de configuración en: ${configPath}`);
  }

  const dependenciasConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  let activeDependencias = dependenciasConfig.filter((d) => d.enabled !== false);

  if (activeDependencias.length === 0) {
    console.log('No hay dependencias activas configuradas para sincronizar.');
    return {
      success: true,
      message: 'No hay dependencias activas configuradas para sincronizar.',
      dependencias: [],
    };
  }

  const sheets = getClient();

  // El enlace persistente vive en DEPENDENCIAS. El JSON se conserva como
  // respaldo, pero la hoja central tiene prioridad cuando existe mde_url.
  const dependenciesResponse = await withQuotaRetry(
    () => sheets.spreadsheets.values.get({
      spreadsheetId: centralSpreadsheetId,
      range: 'DEPENDENCIAS!A1:J100',
    }),
    'configuración de MDE'
  );
  const dependencyRows = dependenciesResponse.data.values || [];
  const dependencyHeaders = dependencyRows[0] || [];
  const mdeUrlIndex = dependencyHeaders.findIndex(
    (header) => normalizeText(header) === 'mde_url',
  );
  const configByDependency = new Map(
    activeDependencias.map((item) => [String(item.id_dependencia), item]),
  );
  const centralMdeRows = dependencyRows.slice(1)
    .filter((row) => mdeUrlIndex >= 0 && cleanCellText(row[mdeUrlIndex]));

  for (const row of centralMdeRows) {
    const dependencyId = cleanCellText(row[0]);
    const url = cleanCellText(row[mdeUrlIndex]);
    const existing = configByDependency.get(dependencyId) || {
      id_dependencia: dependencyId,
      nombre: cleanCellText(row[1]),
      enabled: true,
    };
    const spreadsheetId = extractSpreadsheetIdFromUrl(url);
    if (!spreadsheetId) continue;
    configByDependency.set(dependencyId, {
      ...existing,
      spreadsheetId,
      url,
      sheetName: await getSheetNameFromUrl(sheets, spreadsheetId, url),
    });
  }
  activeDependencias = Array.from(configByDependency.values())
    .filter((dependency) => dependency.enabled !== false && dependency.spreadsheetId && dependency.sheetName);

  // 1. Cargar catálogos centrales
  console.log('Cargando catálogos de la hoja central...');
  const centralRanges = [
    'DESAFIOS!A1:B20',
    'EJES!A1:B10',
    'ESTRATEGIA_CONVERGENTE!A1:C60',
    'ESTRATEGIA_FACULTAD!A1:C60',
    'PROGRAMAS_INST!A1:C50',
    'INDICADORES_RESULTADO!A1:C350',
    'RESPONDE_A!A1:B20',
    'INDICADORES_PRODUCTO!A:Q',
    'METAS!A:J',
    'AVANCES!A:J',
  ];

  // Un batchGet reemplaza diez lecturas independientes del spreadsheet central.
  const centralBatchRes = await withQuotaRetry(
    () => sheets.spreadsheets.values.batchGet({
      spreadsheetId: centralSpreadsheetId,
      ranges: centralRanges,
    }),
    'catálogos centrales'
  );
  const centralValues = centralBatchRes.data.valueRanges || [];
  const rowsAt = (index) => centralValues[index]?.values || [];

  const desafiosRows = rowsAt(0);
  const ejesRows = rowsAt(1);
  const convergentesRows = rowsAt(2);
  const facultadRows = rowsAt(3);
  const programasRows = rowsAt(4);
  const resultadoRows = rowsAt(5);
  const respondeARows = rowsAt(6);
  const indicadoresRows = rowsAt(7);
  const metasRows = rowsAt(8);
  const avancesRows = rowsAt(9);

  const indicadoresHeader = indicadoresRows[0] || [
    'id', 'id_dependencia', 'id_desafio', 'id_estrategia_convergente', 'id_estrategia_facultad',
    'id_programa_inst', 'id_indicador_resultado', 'id_periodo', 'objetivo_escuela', 'nombre',
    'id_responde_a', 'logro', 'responsable', 'suma_facultad', 'eje', 'numero_indicador', 'aplica_estadisticas'
  ];

  const metasHeader = metasRows[0] || [
    'id', 'id_indicador_producto', 'meta_2025', 'meta_2026', 'meta_2027', 'meta_2028', 'meta_2029', 'meta_2030', 'total_trienio', 'tipo'
  ];

  const extractCode = (text) => {
    // Busca patrones tipo 1.1.1 o 1.1
    const match = String(text ?? '').match(/\b\d+(\.\d+)+\b/);
    return match ? match[0] : '';
  };

  // Helper para buscar ID en catálogo por código (1.1, 1.1.1, 1.1.1.1), coincidencia de texto o ID numérico
  const findCatalogId = (rows, text, idCol = 0, titleCol = 1) => {
    if (!text) return '';
    const cleanText = normalizeText(text);

    // 1. Si tiene código de tipo 1.1, 1.1.1 o 1.1.1.1 (ej. "ESTRATEGÍA 1.1", "Programa 1.1.1", "1.1.2.1")
    const code = extractCode(text);
    if (code) {
      // 1.1 Coincidencia exacta de código en el título
      const matchCode = rows.slice(1).find((r) => {
        const titleCode = extractCode(r[titleCol]);
        return titleCode === code;
      });
      if (matchCode) return String(matchCode[idCol]);

      // 1.2 Si el código está delimitado en el texto del título (ej. " 1.1 " o " 1.1. ")
      const escapedCode = code.replace(/\./g, '\\.');
      const regex = new RegExp(`(^|\\s|[^0-9.])${escapedCode}(\\.|\\s|[^0-9.]|$)`);
      const matchRegex = rows.slice(1).find((r) => {
        const title = normalizeText(r[titleCol]);
        return regex.test(title);
      });
      if (matchRegex) return String(matchRegex[idCol]);
    }

    // 2. Coincidencia exacta de texto
    const exactMatch = rows.slice(1).find((r) => normalizeText(r[titleCol]) === cleanText);
    if (exactMatch) return String(exactMatch[idCol]);

    // 3. Coincidencia parcial si el texto del catálogo está contenido o viceversa
    const partialMatch = rows.slice(1).find((r) => {
      const title = normalizeText(r[titleCol]);
      return (cleanText.length > 5 && title.includes(cleanText)) || (title.length > 5 && cleanText.includes(title));
    });
    if (partialMatch) return String(partialMatch[idCol]);

    // 4. Si NO tiene código decimal y es solo un número (ej. "Desafío 1" -> "1")
    // Se condiciona a !code para evitar falsos positivos con códigos decimales (ej. "3.1" -> 3)
    if (!code) {
      const num = extractNumber(text);
      if (num) {
        const matchNum = rows.slice(1).find((r) => String(r[idCol]).trim() === num);
        if (matchNum) return String(matchNum[idCol]);
      }
    }

    return '';
  };

  // Mapear filas existentes de indicadores de producto
  const existingIndicadores = indicadoresRows.slice(1).map((r, idx) => ({
    rowIndex: idx + 2, // Fila en Google Sheets (1-based, encabezado es fila 1)
    id: String(r[0] || ''),
    id_dependencia: String(r[1] || ''),
    id_desafio: String(r[2] || ''),
    id_estrategia_convergente: String(r[3] || ''),
    id_estrategia_facultad: String(r[4] || ''),
    id_programa_inst: String(r[5] || ''),
    id_indicador_resultado: String(r[6] || ''),
    id_periodo: String(r[7] || ''),
    objetivo_escuela: String(r[8] || ''),
    nombre: String(r[9] || ''),
    id_responde_a: String(r[10] || ''),
    logro: String(r[11] || ''),
    responsable: String(r[12] || ''),
    suma_facultad: String(r[13] || ''),
    eje: String(r[14] || ''),
    numero_indicador: String(r[15] || '').trim(),
    aplica_estadisticas: r[16] !== undefined ? String(r[16]) : 'TRUE',
    raw: r,
  }));

  // Mapear filas de METAS
  const existingMetas = metasRows.slice(1).map((r, idx) => ({
    rowIndex: idx + 2,
    id: String(r[0] || ''),
    id_indicador_producto: String(r[1] || ''),
    meta_2025: r[2] ?? '',
    meta_2026: r[3] ?? '',
    meta_2027: r[4] ?? '',
    meta_2028: r[5] ?? '',
    meta_2029: r[6] ?? '',
    meta_2030: r[7] ?? '',
    total_trienio: r[8] ?? '',
    tipo: r[9] ?? '',
    raw: r,
  }));

  // Mapear filas de AVANCES
  const existingAvances = avancesRows.slice(1).map((r, idx) => ({
    rowIndex: idx + 2,
    id: String(r[0] || ''),
    id_indicador: String(r[1] || ''),
    avance_2025: r[2] ?? '',
    avance_2026: r[3] ?? '',
    avance_2027: r[4] ?? '',
    avance_2028: r[5] ?? '',
    avance_2029: r[6] ?? '',
    avance_2030: r[7] ?? '',
    raw: r,
  }));

  let maxIndicadorId = existingIndicadores.reduce((max, i) => Math.max(max, parseInt(i.id, 10) || 0), 0);
  let maxMetaId = existingMetas.reduce((max, m) => Math.max(max, parseInt(m.id, 10) || 0), 0);
  let maxAvanceId = existingAvances.reduce((max, a) => Math.max(max, parseInt(a.id, 10) || 0), 0);

  const newIndicadoresToAppend = [];
  const newMetasToAppend = [];
  const newAvancesToAppend = [];
  const indicadoresUpdates = [];
  const metasUpdates = [];
  const avancesUpdates = [];
  const summaryResults = [];

  // La combinación dependencia + número de indicador es la identidad del
  // registro. Se conserva el primer registro si la hoja central ya contiene
  // duplicados, evitando que una nueva sincronización agregue más.
  const existingIndicadorByKey = new Map();
  existingIndicadores.forEach((indicator) => {
    const key = getIndicatorKey(indicator.id_dependencia, indicator.numero_indicador);
    if (key && !existingIndicadorByKey.has(key)) {
      existingIndicadorByKey.set(key, indicator);
    }
  });

  // 2. Procesar cada dependencia
  for (let dependencyIndex = 0; dependencyIndex < activeDependencias.length; dependencyIndex += 1) {
    if (dependencyIndex > 0 && dependencyIndex % 3 === 0) {
      console.log('\nPausa de 15 segundos antes del siguiente bloque de 3 dependencias...');
      await sleep(15000);
    }

    const dep = activeDependencias[dependencyIndex];
    console.log(`\n--- Procesando: ${dep.nombre} (ID Dep: ${dep.id_dependencia}) ---`);
    console.log(`Spreadsheet ID: ${dep.spreadsheetId}, Hoja: "${dep.sheetName}"`);

    let depData;
    let rowMetadata = [];
    let metadataStartRow = 0;
    let depSheetTitles = [];
    let findSheetTitle = () => null;

    try {
      // Leemos datos, metadatos de filas (para omitir filas ocultas) y títulos de pestañas
      const [res, metaRes, sheetInfoRes] = await withQuotaRetry(
        () => Promise.all([
          sheets.spreadsheets.values.get({
            spreadsheetId: dep.spreadsheetId,
            range: `'${dep.sheetName}'!A2:Z`,
          }),
          sheets.spreadsheets.get({
            spreadsheetId: dep.spreadsheetId,
            ranges: [`'${dep.sheetName}'!A1:Z`],
            includeGridData: true,
            fields: 'sheets(properties(title),data(startRow,rowMetadata(hiddenByUser,hiddenByFilter)))',
          }),
          sheets.spreadsheets.get({
            spreadsheetId: dep.spreadsheetId,
            fields: 'sheets(properties(title))',
          }),
        ]),
        dep.nombre
      );
      depData = res.data.values || [];
      const metadataSheet = (metaRes.data.sheets || []).find(
        (sheet) => normalizeSheetTitle(sheet.properties?.title) === normalizeSheetTitle(dep.sheetName)
      );
      const metadataGrid = metadataSheet?.data?.[0] || {};
      rowMetadata = metadataGrid.rowMetadata || [];
      metadataStartRow = metadataGrid.startRow || 0;
      depSheetTitles = (sheetInfoRes.data.sheets || []).map((s) => s.properties.title);
      findSheetTitle = (targetName) => {
        const normTarget = normalizeSheetTitle(targetName);
        if (!normTarget) return null;
        return (
          depSheetTitles.find(
            (t) => normalizeSheetTitle(t) === normTarget
          ) || null
        );
      };
    } catch (err) {
      console.error(`ERROR al leer la hoja de "${dep.nombre}":`, err.message);
      if (err.code === 403) {
        console.error(`👉 Asegúrate de compartir el sheet "${dep.spreadsheetId}" con: ${process.env.CLIENT_EMAIL || process.env.client_email}`);
      }

      if (isQuotaError(err)) {
        console.error(
          `No fue posible recuperar la cuota para "${dep.nombre}". ` +
          'Se detiene la sincronización para no provocar fallos en las siguientes dependencias.'
        );
        throw err;
      }

      continue;
    }

    if (depData.length < 1) {
      console.log('No se encontraron filas de datos en esta hoja.');
      continue;
    }

    // Combinar encabezados si están en dos filas (ej. fila 2 y fila 3)
    const rowA = depData[0] || [];
    const rowB = depData[1] || [];
    const maxCols = Math.max(rowA.length, rowB.length);
    const headers = [];
    for (let c = 0; c < maxCols; c++) {
      const valB = String(rowB[c] || '').trim();
      const valA = String(rowA[c] || '').trim();
      headers.push(valB || valA);
    }

    console.log(`Encabezados detectados (${headers.length} columnas)`);

    // Detección dinámica de índices de columnas
    const colNumInd = findColumnIndex(headers, ['N° de indicador', 'N° indicador', 'Numero de indicador', 'Nº de indicador', 'No de indicador', 'numero indicador']);
    const colNombre = findColumnIndex(headers, ['Indicador de producto', 'Indicador producto', 'Nombre Indicador', 'Nombre']);
    const colDesafio = findColumnIndex(headers, ['Desafío', 'Desafio']);
    const colConvergente = findColumnIndex(headers, ['Estrategías convergentes', 'Estrategia convergente', 'Estrategias convergentes']);
    const colEje = findColumnIndex(headers, ['Eje']);
    const colFacultad = findColumnIndex(headers, ['Estrategías facultad', 'Estrategia facultad', 'Estrategias facultad']);
    const colPrograma = findColumnIndex(headers, ['Programa', 'Programas inst', 'Programa institucional']);
    const colResultado = findColumnIndex(headers, ['Indicadores de resultado', 'Indicador de resultado', 'Indicador resultado']);
    const colLogro = findColumnIndex(headers, ['Logros al materializar el indicador', 'Logro', 'Logros']);
    const colRespondeA = findColumnIndex(headers, [
      'Fuente de información para:',
      'Fuente de información para',
      'Fuente de informacion para:',
      'Fuente de informacion para',
      'Fuente de información',
      'Fuente de informacion',
      'Responde a',
      'Responde A',
    ]);
    const col2026 = findColumnIndex(headers, ['2026']);
    const col2027 = findColumnIndex(headers, ['2027']);
    const col2028 = findColumnIndex(headers, ['2028']);
    const col2029 = findColumnIndex(headers, ['2029']);
    const col2030 = findColumnIndex(headers, ['2030']);
    const colTablaInfo = findColumnIndex(headers, [
      'Tabla de información',
      'Tabla de informacion',
      'Tabla de Información',
      'Tabla de Informacion',
      'Tabla información',
      'Tabla informacion',
      'Tabla info',
      'Tabla',
    ]);

    if (colNumInd === -1) {
      console.warn('⚠️ No se encontró la columna de "N° de indicador" en esta hoja. Saltando...');
      continue;
    }
    if (colNombre === -1) {
      console.warn('⚠️ No se encontró la columna de "Indicador de producto". Saltando...');
      continue;
    }

    // Determinar dónde inician los datos (si la segunda fila era parte del encabezado)
    let dataStartIndex = 1;
    if (depData.length > 2) {
      const valRowB = String(depData[1][colNumInd] || '').trim();
      if (!isValidIndicatorNumber(valRowB)) {
        dataStartIndex = 2; // Inicia en la fila 4 (índice 2)
      }
    }

    // Pre-cargar celdas de avance (G2 del año 2026) desde las hojas referenciadas en "Tabla de información"
    const tablaRangesToFetch = [];
    const tablaTitleMap = new Map(); // normTabla -> realSheetTitle

    for (let r = dataStartIndex; r < depData.length; r++) {
      const sheetRowNum = r + 2;
      const isHidden = Boolean(
        rowMetadata[sheetRowNum - 1 - metadataStartRow]?.hiddenByUser ||
        rowMetadata[sheetRowNum - 1 - metadataStartRow]?.hiddenByFilter
      );
      if (isHidden) continue;

      const row = depData[r];
      if (!row || row.length === 0) continue;
      const rawTabla = colTablaInfo !== -1 ? String(row[colTablaInfo] ?? '').trim() : '';
      if (!rawTabla) continue;

      const normTabla = normalizeSheetTitle(rawTabla);
      if (!tablaTitleMap.has(normTabla)) {
        const realTitle = findSheetTitle(rawTabla);
        if (realTitle) {
          tablaTitleMap.set(normTabla, realTitle);
          tablaRangesToFetch.push(`'${realTitle}'!G2`);
        }
      }
    }

    const avanceValueMap = new Map(); // normTabla -> valor formateado
    if (tablaRangesToFetch.length > 0) {
      try {
        const batchG2 = await withQuotaRetry(
          () => sheets.spreadsheets.values.batchGet({
            spreadsheetId: dep.spreadsheetId,
            ranges: tablaRangesToFetch,
            valueRenderOption: 'FORMATTED_VALUE',
          }),
          `${dep.nombre} - avances G2`
        );
        (batchG2.data.valueRanges || []).forEach((vr, idx) => {
          let normTitle = '';
          const m = (vr.range || '').match(/'?([^'!]+)'?!/);
          if (m && m[1]) {
            normTitle = normalizeSheetTitle(m[1]);
          }
          if (!normTitle && tablaRangesToFetch[idx]) {
            const mReq = tablaRangesToFetch[idx].match(/'?([^'!]+)'?!/);
            if (mReq && mReq[1]) {
              normTitle = normalizeSheetTitle(mReq[1]);
            }
          }
          const val = vr.values && vr.values[0] && vr.values[0][0] !== undefined
            ? String(vr.values[0][0]).trim()
            : '';
          if (normTitle) {
            avanceValueMap.set(normTitle, val);
          }
        });
      } catch (errG2) {
        console.warn(`  ⚠️ No se pudieron leer las celdas G2 de "${dep.nombre}":`, errG2.message);
        if (isQuotaError(errG2)) {
          throw errG2;
        }
      }
    }

    let depRead = 0;
    let depUpdated = 0;
    let depInserted = 0;
    let depUnchanged = 0;
    let depHidden = 0;
    let depSkippedWithoutNumber = 0;
    let depSkippedDuplicateNumber = 0;
    const depChangesLog = [];
    const sourceIndicatorKeys = new Set();
    const hiddenIndicatorKeys = new Set();

    for (let r = dataStartIndex; r < depData.length; r++) {
      const sheetRowNum = r + 2; // Fila 1-indexed en Google Sheets
      const isHidden = Boolean(
        rowMetadata[sheetRowNum - 1 - metadataStartRow]?.hiddenByUser ||
        rowMetadata[sheetRowNum - 1 - metadataStartRow]?.hiddenByFilter
      );
      if (isHidden) depHidden++;

      const row = depData[r];
      if (!row || row.length === 0) continue;

      const numInd = cleanCellText(row[colNumInd]);
      const nombre = cleanCellText(row[colNombre]);

      if (isHidden) {
        if (isValidIndicatorNumber(numInd)) {
          hiddenIndicatorKeys.add(
            getIndicatorKey(dep.id_dependencia, normalizeIndicatorNumber(numInd))
          );
        }
        continue;
      }

      // Una fila sin número válido de indicador o sin nombre no representa un
      // indicador sincronizable (ej. filas de totales, promedios o conteos).
      if (!isValidIndicatorNumber(numInd) || !nombre) {
        depSkippedWithoutNumber++;
        continue;
      }

      const normalizedNumInd = normalizeIndicatorNumber(numInd);
      const indicatorKey = getIndicatorKey(dep.id_dependencia, normalizedNumInd);
      if (sourceIndicatorKeys.has(indicatorKey)) {
        depSkippedDuplicateNumber++;
        console.warn(
          `  ⚠️ Número de indicador repetido en ${dep.nombre}: "${numInd}". Se conserva la primera fila.`
        );
        continue;
      }
      sourceIndicatorKeys.add(indicatorKey);
      depRead++;

      // Mapear campos
      const rawDesafio = colDesafio !== -1 ? row[colDesafio] : '';
      const rawConvergente = colConvergente !== -1 ? row[colConvergente] : '';
      const rawEje = colEje !== -1 ? row[colEje] : '';
      const rawFacultad = colFacultad !== -1 ? row[colFacultad] : '';
      const rawPrograma = colPrograma !== -1 ? row[colPrograma] : '';
      const rawResultado = colResultado !== -1 ? row[colResultado] : '';
      const rawLogro = colLogro !== -1 ? row[colLogro] : '';
      const rawRespondeA = colRespondeA !== -1 ? row[colRespondeA] : '';

      const idDesafio = findCatalogId(desafiosRows, rawDesafio, 0, 1) || extractNumber(rawDesafio);
      const idEje = extractNumber(rawEje) || findCatalogId(ejesRows, rawEje, 0, 1);
      const idConvergente = findCatalogId(convergentesRows, rawConvergente, 0, 2);
      const idFacultad = findCatalogId(facultadRows, rawFacultad, 0, 2);
      const idPrograma = findCatalogId(programasRows, rawPrograma, 0, 2);
      const idResultado = findCatalogId(resultadoRows, rawResultado, 0, 2);
      const idRespondeA = findCatalogId(respondeARows, rawRespondeA, 0, 1);

      const meta2026 = col2026 !== -1 ? String(row[col2026] ?? '').trim() : '';
      const meta2027 = col2027 !== -1 ? String(row[col2027] ?? '').trim() : '';
      const meta2028 = col2028 !== -1 ? String(row[col2028] ?? '').trim() : '';
      const meta2029 = col2029 !== -1 ? String(row[col2029] ?? '').trim() : '';
      const meta2030 = col2030 !== -1 ? String(row[col2030] ?? '').trim() : '';

      // Buscar si existe en la BD central
      const existing = existingIndicadorByKey.get(indicatorKey);

      if (existing) {
        // DETECTAR CAMBIOS EN INDICADORES_PRODUCTO
        const indDiffs = [];
        const currentNumeroIndicador = normalizeIndicatorNumber(existing.numero_indicador);
        const currentNombre = String(existing.nombre || '').trim();
        const currentLogro = String(existing.logro || '').trim();
        const currentEje = String(existing.eje || '').trim();
        const currentDesafio = String(existing.id_desafio || '').trim();
        const currentConvergente = String(existing.id_estrategia_convergente || '').trim();
        const currentFacultad = String(existing.id_estrategia_facultad || '').trim();
        const currentPrograma = String(existing.id_programa_inst || '').trim();
        const currentResultado = String(existing.id_indicador_resultado || '').trim();
        const currentRespondeA = String(existing.id_responde_a || '').trim();
        const currentAplicaEstadistica = String(existing.aplica_estadisticas || '').trim();

        if (currentNumeroIndicador !== normalizedNumInd) {
          indDiffs.push(`Número de indicador: "${existing.numero_indicador || '(vacío)'}" -> "${normalizedNumInd}"`);
        }
        if (nombre && currentNombre !== nombre) {
          indDiffs.push(`Nombre: "${currentNombre}" -> "${nombre}"`);
        }
        if (rawLogro && currentLogro !== String(rawLogro).trim()) {
          indDiffs.push(`Logro: "${currentLogro || '(vacío)'}" -> "${String(rawLogro).trim()}"`);
        }
        if (idEje && currentEje !== idEje) {
          indDiffs.push(`Eje: "${currentEje || '(vacío)'}" -> "${idEje}"`);
        }
        if (idDesafio && currentDesafio !== idDesafio) {
          indDiffs.push(`Desafío ID: "${currentDesafio}" -> "${idDesafio}"`);
        }
        if (idConvergente && currentConvergente !== idConvergente) {
          indDiffs.push(`Estrategia Convergente ID: "${currentConvergente}" -> "${idConvergente}"`);
        }
        if (idFacultad && currentFacultad !== idFacultad) {
          indDiffs.push(`Estrategia Facultad ID: "${currentFacultad}" -> "${idFacultad}"`);
        }
        if (idPrograma && currentPrograma !== idPrograma) {
          indDiffs.push(`Programa ID: "${currentPrograma}" -> "${idPrograma}"`);
        }
        if (idResultado && currentResultado !== idResultado) {
          indDiffs.push(`Indicador Resultado ID: "${currentResultado}" -> "${idResultado}"`);
        }
        if (idRespondeA && currentRespondeA !== idRespondeA) {
          indDiffs.push(`Responde A ID: "${currentRespondeA}" -> "${idRespondeA}"`);
        }
        if (currentAplicaEstadistica.toUpperCase() !== 'TRUE') {
          indDiffs.push(
            `Aplica a estadística: "${currentAplicaEstadistica || '(vacío)'}" -> "TRUE" (indicador visible en la hoja de la dependencia)`
          );
        }

        if (indDiffs.length > 0) {
          const updatedRow = [...(existing.raw || [])];
          while (updatedRow.length < 17) updatedRow.push('');

          updatedRow[0] = existing.id;
          updatedRow[1] = String(dep.id_dependencia);
          if (idDesafio) updatedRow[2] = idDesafio;
          if (idConvergente) updatedRow[3] = idConvergente;
          if (idFacultad) updatedRow[4] = idFacultad;
          if (idPrograma) updatedRow[5] = idPrograma;
          if (idResultado) updatedRow[6] = idResultado;
          if (nombre) updatedRow[9] = nombre;
          if (idRespondeA) updatedRow[10] = idRespondeA;
          if (rawLogro) updatedRow[11] = String(rawLogro).trim();
          if (idEje) updatedRow[14] = idEje;
          updatedRow[15] = normalizedNumInd;
          updatedRow[16] = 'TRUE';

          indicadoresUpdates.push({
            range: `INDICADORES_PRODUCTO!A${existing.rowIndex}:Q${existing.rowIndex}`,
            values: [updatedRow],
          });

          existing.numero_indicador = normalizedNumInd;
          existingIndicadorByKey.set(indicatorKey, existing);
        }

        // DETECTAR CAMBIOS EN METAS
        const existingMeta = existingMetas.find(
          (m) => String(m.id_indicador_producto) === String(existing.id)
        );

        const metaDiffs = [];
        if (existingMeta) {
          const cur2026 = String(existingMeta.meta_2026 ?? '').trim();
          const cur2027 = String(existingMeta.meta_2027 ?? '').trim();
          const cur2028 = String(existingMeta.meta_2028 ?? '').trim();
          const cur2029 = String(existingMeta.meta_2029 ?? '').trim();
          const cur2030 = String(existingMeta.meta_2030 ?? '').trim();

          if (meta2026 !== '' && cur2026 !== meta2026) metaDiffs.push(`2026: "${cur2026 || '-'}" -> "${meta2026}"`);
          if (meta2027 !== '' && cur2027 !== meta2027) metaDiffs.push(`2027: "${cur2027 || '-'}" -> "${meta2027}"`);
          if (meta2028 !== '' && cur2028 !== meta2028) metaDiffs.push(`2028: "${cur2028 || '-'}" -> "${meta2028}"`);
          if (meta2029 !== '' && cur2029 !== meta2029) metaDiffs.push(`2029: "${cur2029 || '-'}" -> "${meta2029}"`);
          if (meta2030 !== '' && cur2030 !== meta2030) metaDiffs.push(`2030: "${cur2030 || '-'}" -> "${meta2030}"`);

          if (metaDiffs.length > 0) {
            const metaRow = [...(existingMeta.raw || [])];
            while (metaRow.length < 10) metaRow.push('');
            metaRow[0] = existingMeta.id;
            metaRow[1] = existing.id;
            if (meta2026 !== '') metaRow[3] = meta2026;
            if (meta2027 !== '') metaRow[4] = meta2027;
            if (meta2028 !== '') metaRow[5] = meta2028;
            if (meta2029 !== '') metaRow[6] = meta2029;
            if (meta2030 !== '') metaRow[7] = meta2030;

            metasUpdates.push({
              range: `METAS!A${existingMeta.rowIndex}:J${existingMeta.rowIndex}`,
              values: [metaRow],
            });
          }
        }

        // DETECTAR CAMBIOS EN AVANCES (G2 del año 2026)
        const rawTabla = colTablaInfo !== -1 ? String(row[colTablaInfo] ?? '').trim() : '';
        const normTabla = normalizeSheetTitle(rawTabla);
        const avance2026 = avanceValueMap.get(normTabla) ?? '';

        const existingAvance = existingAvances.find(
          (a) => String(a.id_indicador) === String(existing.id)
        );

        const avanceDiffs = [];
        if (existingAvance) {
          const cur2026Avance = String(existingAvance.avance_2026 ?? '').trim();
          if (avance2026 !== '' && cur2026Avance !== avance2026) {
            avanceDiffs.push(`Avance 2026: "${cur2026Avance || '-'}" -> "${avance2026}"`);
            const avanceRow = [...(existingAvance.raw || [])];
            while (avanceRow.length < 8) avanceRow.push('');
            avanceRow[0] = existingAvance.id;
            avanceRow[1] = existing.id;
            avanceRow[3] = avance2026;

            avancesUpdates.push({
              range: `AVANCES!A${existingAvance.rowIndex}:H${existingAvance.rowIndex}`,
              values: [avanceRow],
            });
          }
        } else if (avance2026 !== '') {
          maxAvanceId++;
          const newAvanceId = String(maxAvanceId);
          const newAvanceRow = [
            newAvanceId,
            existing.id,
            '', // avance_2025
            avance2026,
            '', // avance_2027
            '', // avance_2028
            '', // avance_2029
            '', // avance_2030
          ];
          newAvancesToAppend.push(newAvanceRow);
          avanceDiffs.push(`Avance 2026 (creado): "${avance2026}"`);
        }

        const allDiffs = [
          ...indDiffs,
          ...(metaDiffs.length > 0 ? [`Metas: [${metaDiffs.join(', ')}]`] : []),
          ...(avanceDiffs.length > 0 ? [`Avances: [${avanceDiffs.join(', ')}]`] : []),
        ];

        if (allDiffs.length > 0) {
          depChangesLog.push({
            type: 'UPDATE',
            numInd,
            id: existing.id,
            nombre: nombre || currentNombre,
            diffs: allDiffs,
          });
          depUpdated++;
        } else {
          depUnchanged++;
        }
      } else {
        // INSERTAR NUEVO INDICADOR
        maxIndicadorId++;
        const newIndId = String(maxIndicadorId);

        const newIndRow = [
          newIndId,
          String(dep.id_dependencia),
          idDesafio || '',
          idConvergente || '',
          idFacultad || '',
          idPrograma || '',
          idResultado || '',
          '1', // id_periodo por defecto
          '',  // objetivo_escuela
          nombre,
          idRespondeA || '1',
          rawLogro ? String(rawLogro).trim() : '',
          '',  // responsable
          'FALSE',
          idEje || '',
          normalizedNumInd,
          'TRUE', // aplica_estadisticas
        ];

        newIndicadoresToAppend.push(newIndRow);
        existingIndicadorByKey.set(indicatorKey, {
          id: newIndId,
          id_dependencia: String(dep.id_dependencia),
          numero_indicador: normalizedNumInd,
        });

        // Crear fila de METAS
        maxMetaId++;
        const newMetaId = String(maxMetaId);
        const newMetaRow = [
          newMetaId,
          newIndId,
          '', // meta_2025
          meta2026,
          meta2027,
          meta2028,
          meta2029,
          meta2030,
          '', // total_trienio
          '', // tipo
        ];

        newMetasToAppend.push(newMetaRow);

        // Crear fila de AVANCES si hay avance disponible
        const rawTabla = colTablaInfo !== -1 ? String(row[colTablaInfo] ?? '').trim() : '';
        const normTabla = normalizeSheetTitle(rawTabla);
        const avance2026 = avanceValueMap.get(normTabla) ?? '';

        if (avance2026 !== '') {
          maxAvanceId++;
          const newAvanceId = String(maxAvanceId);
          const newAvanceRow = [
            newAvanceId,
            newIndId,
            '', // avance_2025
            avance2026,
            '', // avance_2027
            '', // avance_2028
            '', // avance_2029
            '', // avance_2030
          ];
          newAvancesToAppend.push(newAvanceRow);
        }

        depChangesLog.push({
          type: 'INSERT',
          numInd: normalizedNumInd,
          id: newIndId,
          nombre,
          diffs: [
            idEje ? `Eje: ${idEje}` : null,
            idDesafio ? `Desafío ID: ${idDesafio}` : null,
            `Metas [2026-2030]: [${[meta2026, meta2027, meta2028, meta2029, meta2030].map((v) => v || '-').join(', ')}]`,
            avance2026 ? `Avance 2026: "${avance2026}"` : null,
            rawLogro ? `Logro: "${String(rawLogro).trim()}"` : null,
          ].filter(Boolean),
        });
        depInserted++;
      }
    }

    // Los indicadores que no aparecen en la hoja (ocultos o eliminados) dejan
    // de contar para las estadísticas. Un indicador visible tiene prioridad
    // si existe una fila duplicada oculta con el mismo número.
    const inactiveIndicatorKeys = new Set(hiddenIndicatorKeys);
    existingIndicadores
      .filter((indicator) => String(indicator.id_dependencia).trim() === String(dep.id_dependencia).trim())
      .forEach((indicator) => {
        const indicatorKey = getIndicatorKey(dep.id_dependencia, indicator.numero_indicador);
        if (indicatorKey && !sourceIndicatorKeys.has(indicatorKey)) {
          inactiveIndicatorKeys.add(indicatorKey);
        }
      });

    const processedInactiveKeys = new Set();
    for (const indicatorKey of inactiveIndicatorKeys) {
      if (sourceIndicatorKeys.has(indicatorKey) || processedInactiveKeys.has(indicatorKey)) continue;
      processedInactiveKeys.add(indicatorKey);

      const existing = existingIndicadorByKey.get(indicatorKey);
      if (!existing) continue;

      const currentAplicaEstadistica = String(existing.aplica_estadisticas || '').trim();
      if (currentAplicaEstadistica.toUpperCase() === 'FALSE') continue;

      const reason = hiddenIndicatorKeys.has(indicatorKey)
        ? 'indicador oculto en la hoja de la dependencia'
        : 'indicador ausente en la hoja de la dependencia';

      indicadoresUpdates.push({
        range: `INDICADORES_PRODUCTO!Q${existing.rowIndex}`,
        values: [['FALSE']],
      });

      existing.aplica_estadisticas = 'FALSE';
      depChangesLog.push({
        type: 'UPDATE',
        numInd: existing.numero_indicador,
        id: existing.id,
        nombre: existing.nombre,
        diffs: [
          `Aplica a estadística: ${currentAplicaEstadistica || '(vacío)'} -> FALSE (${reason})`,
        ],
      });
      depUpdated++;
    }

    console.log(`\nResumen para ${dep.nombre}:`);
    console.log(`  • Indicadores leídos en el sheet: ${depRead}`);
    console.log(`  • Con actualizaciones: ${depUpdated}`);
    console.log(`  • Nuevos creados: ${depInserted}`);
    console.log(`  • Sin cambios (al día): ${depUnchanged}`);
    if (depSkippedWithoutNumber > 0) {
      console.log(`  • Filas omitidas sin número de indicador: ${depSkippedWithoutNumber}`);
    }
    if (depSkippedDuplicateNumber > 0) {
      console.log(`  • Filas omitidas por número de indicador repetido: ${depSkippedDuplicateNumber}`);
    }
    if (depHidden > 0) {
      console.log(`  • Filas ocultas omitidas: ${depHidden}`);
    }

    if (depChangesLog.length > 0) {
      console.log('\n  Detalle de cambios aplicados:');
      depChangesLog.forEach((item) => {
        if (item.type === 'INSERT') {
          console.log(`    [+] NUEVO Indicador #${item.numInd} (ID Central: ${item.id}): "${item.nombre}"`);
          item.diffs.forEach((d) => console.log(`        ↳ ${d}`));
        } else {
          console.log(`    [~] ACTUALIZADO Indicador #${item.numInd} (ID Central: ${item.id}): "${item.nombre}"`);
          item.diffs.forEach((d) => console.log(`        ↳ ${d}`));
        }
      });
    } else {
      console.log('  (Todos los registros ya estaban sincronizados)');
    }

    summaryResults.push({
      id_dependencia: dep.id_dependencia,
      nombre: dep.nombre,
      read: depRead,
      updated: depUpdated,
      inserted: depInserted,
      unchanged: depUnchanged,
      hidden: depHidden,
      skippedWithoutNumber: depSkippedWithoutNumber,
      skippedDuplicateNumber: depSkippedDuplicateNumber,
      changes: depChangesLog,
    });

    // Evita que las lecturas de varias dependencias caigan en la misma ventana
    // de cuota por minuto del usuario de Google Sheets.
    await sleep(3000);
  }

  // 3. Aplicar actualizaciones por lote en la hoja central
  if (indicadoresUpdates.length > 0) {
    console.log(`\nAplicando ${indicadoresUpdates.length} actualizaciones en INDICADORES_PRODUCTO...`);
    await withQuotaRetry(
      () => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: centralSpreadsheetId,
        resource: {
          valueInputOption: 'USER_ENTERED',
          data: indicadoresUpdates,
        },
      }),
      'actualizaciones de indicadores'
    );
  }

  if (metasUpdates.length > 0) {
    console.log(`Aplicando ${metasUpdates.length} actualizaciones en METAS...`);
    await withQuotaRetry(
      () => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: centralSpreadsheetId,
        resource: {
          valueInputOption: 'USER_ENTERED',
          data: metasUpdates,
        },
      }),
      'actualizaciones de metas'
    );
  }

  if (avancesUpdates.length > 0) {
    console.log(`Aplicando ${avancesUpdates.length} actualizaciones en AVANCES...`);
    await withQuotaRetry(
      () => sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: centralSpreadsheetId,
        resource: {
          valueInputOption: 'USER_ENTERED',
          data: avancesUpdates,
        },
      }),
      'actualizaciones de avances'
    );
  }

  // 4. Agregar nuevas filas si existen
  if (newIndicadoresToAppend.length > 0) {
    console.log(`Agregando ${newIndicadoresToAppend.length} nuevos registros a INDICADORES_PRODUCTO...`);
    await withQuotaRetry(
      () => sheets.spreadsheets.values.append({
        spreadsheetId: centralSpreadsheetId,
        range: 'INDICADORES_PRODUCTO!A:Q',
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
        resource: { values: newIndicadoresToAppend },
      }),
      'nuevos indicadores'
    );
  }

  if (newMetasToAppend.length > 0) {
    console.log(`Agregando ${newMetasToAppend.length} nuevos registros a METAS...`);
    await withQuotaRetry(
      () => sheets.spreadsheets.values.append({
        spreadsheetId: centralSpreadsheetId,
        range: 'METAS!A:J',
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
        resource: { values: newMetasToAppend },
      }),
      'nuevas metas'
    );
  }

  if (newAvancesToAppend.length > 0) {
    console.log(`Agregando ${newAvancesToAppend.length} nuevos registros a AVANCES...`);
    await withQuotaRetry(
      () => sheets.spreadsheets.values.append({
        spreadsheetId: centralSpreadsheetId,
        range: 'AVANCES!A:H',
        valueInputOption: 'USER_ENTERED',
        insertDataOption: 'INSERT_ROWS',
        resource: { values: newAvancesToAppend },
      }),
      'nuevos avances'
    );
  }

  console.log('\n=== Sincronización completada exitosamente ===');

  return {
    success: true,
    message: 'Sincronización completada exitosamente',
    timestamp: new Date().toISOString(),
    totalIndicadoresActualizados: indicadoresUpdates.length,
    totalMetasActualizadas: metasUpdates.length,
    totalAvancesActualizados: avancesUpdates.length,
    totalNuevosIndicadores: newIndicadoresToAppend.length,
    totalNuevosAvances: newAvancesToAppend.length,
    dependencias: summaryResults,
  };
}

if (require.main === module) {
  syncAllSheets().catch((err) => {
    console.error('\n❌ ERROR durante la sincronización:', err);
    process.exit(1);
  });
}

module.exports = { syncAllSheets };
