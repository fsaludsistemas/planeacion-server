const fs = require('fs');
const path = require('path');

const configPath = path.join(__dirname, '../../config/dependenciasSheets.json');

const extractSpreadsheetId = (value) => {
  const text = String(value || '').trim();
  const match = text.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match?.[1] || null;
};

const readMdeConfig = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));

const saveMdeConfig = (items) => {
  fs.writeFileSync(configPath, `${JSON.stringify(items, null, 2)}\n`, 'utf8');
};

const getMdeConfig = (dependencyId) => readMdeConfig().find(
  (item) => String(item.id_dependencia) === String(dependencyId),
);

const withMdeUrl = (item) => item && ({
  ...item,
  url: item.url || `https://docs.google.com/spreadsheets/d/${item.spreadsheetId}/edit`,
});

const updateMdeConfig = ({ dependencyId, url, sheetName, nombre }) => {
  const spreadsheetId = extractSpreadsheetId(url);
  if (!spreadsheetId) {
    throw new Error('Ingresa un enlace válido de Google Sheets.');
  }

  const items = readMdeConfig();
  const index = items.findIndex(
    (item) => String(item.id_dependencia) === String(dependencyId),
  );
  const current = index >= 0 ? items[index] : { id_dependencia: Number(dependencyId) };
  const next = {
    ...current,
    id_dependencia: current.id_dependencia ?? Number(dependencyId),
    ...(nombre ? { nombre } : {}),
    spreadsheetId,
    url: String(url).trim(),
    ...(sheetName ? { sheetName } : {}),
    headerRow: 3,
    enabled: current.enabled !== false,
  };

  let persisted = true;
  try {
    if (index >= 0) items[index] = next;
    else items.push(next);
    saveMdeConfig(items);
  } catch (error) {
    persisted = false;
  }
  return { ...next, jsonPersisted: persisted };
};

module.exports = {
  extractSpreadsheetId,
  getMdeConfig: (dependencyId) => withMdeUrl(getMdeConfig(dependencyId)),
  updateMdeConfig,
};
