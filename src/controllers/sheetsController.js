import {sheetRanges} from '../config/sheetRanges.js';
import { config } from 'dotenv';
import { google } from 'googleapis';
import { jwtClient } from '../config/google.js';
import { sheetValuesToObject } from '../utils/utils.js';
import { Readable } from 'stream';
config();


const SHEET_COLUMNS = {
  USUARIOS:{
    id: 0,
    id_dependencia: 1,
    correo: 2,
    rol: 3,
    editor: 4,
    refresh_token: 5
  },
  PERIODO:{
    id: 0,
    anio_ini: 1,
    anio_final: 2,
    nombre_decano: 3,
    actual: 4
  },
  DEPENDENCIAS:{
    id: 0,
    nombre: 1,
    abreviatura: 2,
    tipo: 3,
    2026: 4,
    2027: 5,
    2028: 6,
    2029: 7,
    2030: 8,
    mde_url: 9,
    mde_compartido_cuenta_servicio: 10,
    mde_compartido_fsalud: 11
  },
  DESAFIOS:{
    id: 0,
    titulo: 1,
  },
  ESTRATEGIA_COVERGENTE:{
    id: 0,
    id_desafio: 1,
    titulo: 2,
  },
  ESTRATEGIA_FACULTAD:{
    id: 0,
    id_convergente: 1,
    titulo: 2,
  },
  PROGRAMAS_INST:{
    id: 0,
    id_estrategia_facultad: 1,
    titulo: 2,
  },
  INDICADORES_RESULTADO:{
    id: 0,
    id_programa_inst: 1,
    nombre: 2,
  },
  INDICADORES_PRODUCTO:{
    id: 0,
    id_dependencia: 1,
    id_desafio: 2,
    id_estrategia_convergente: 3,
    id_estrategia_facultad: 4,
    id_programa_inst: 5,
    id_indicador_resultado: 6,
    id_periodo: 7,
    objetivo_escuela: 8,
    nombre: 9,
    id_responde_a: 10,
    logro: 11,
    responsable: 12,
    suma_facultad: 13,
    eje: 14,
    numero_indicador: 15,
    aplica_estadisticas: 16,
  },
  RESPONDE_A:{
    id: 0,
    nombre: 1,
  },
  METAS:{
    id: 0,
    id_indicador_producto: 1,
    meta_2025: 2,
    meta_2026: 3,
    meta_2027: 4,
    meta_2028: 5,
    meta_2029: 6,
    meta_2030: 7,
    total_trienio: 8,
    tipo: 9,
  },
  AVANCES:{
    id: 0,
    id_indicador: 1,
    Avance2025: 2,
    Avance2026: 3,
    Avance2027: 5,
    Avance2028: 6,
    Avance2029: 7,
  },
  EVIDENCIAS:{
    id: 0,
    id_indicador_producto: 1,
    url_2025: 2,
    url_2026: 3,
    url_2027: 4,
    url_2028: 5,
    url_2029: 6,
    url_2030: 7,
  },
  EJES:{
    id: 0,
    nombre: 1,
  },
};


function buildRange(sheetName, range) {
  if (range.includes('!')) {
    return range;
  }

  return `${sheetName}!${range}`;
}


function columnIndexToLetter(index) {
  let result = '';
  let current = index + 1;

  while (current > 0) {
    const remainder = (current - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    current = Math.floor((current - 1) / 26);
  }

  return result;
}

async function getSheetRows(sheets, spreadsheetId, sheetName) {
  const range = `${sheetName}!${sheetRanges[sheetName]}`;
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range,
  });

  return response.data.values || [];
}


export const getAllSheetsData = async (req, res) => {
  try {
    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const spreadsheetId = process.env.spreadsheet;

    // Promesas para cada hoja
    const dataPromises = Object.entries(sheetRanges).map(async ([sheetName, range]) => {
      const fullRange = `${sheetName}!${range}`;
      const response = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: fullRange,
      });
      return { [sheetName]: response.data.values };
    });

    // Espera a que todas las promesas se resuelvan
    const allDataArray = await Promise.all(dataPromises);

    // Unifica los resultados en un solo objeto
    const allData = Object.assign({}, ...allDataArray);
    const allDataWithObjects = {};

    for (const [sheetName, values] of Object.entries(allData)) {
      allDataWithObjects[sheetName] = sheetValuesToObject(values).map((row) => {
        if (sheetName === 'USUARIOS') {
          delete row.refresh_token;
        }
        return row;
      });
    }
    res.status(200).json({ status: true, data: allDataWithObjects }); //
  } catch (error) {
    console.error('Error obteniendo datos de todas las hojas:', error);
    console.log('Error details:', error.response ? error.response.data : error.message);
    res.status(400).json({ status: false, error });
  }
};

const getAdminRefreshToken = async (sheets, spreadsheetId) => {
  const rows = await getSheetRows(sheets, spreadsheetId, 'USUARIOS');
  const adminEmail = String(process.env.EMAIL || '').trim().toLowerCase();
  const emailColumn = SHEET_COLUMNS.USUARIOS.correo;
  const tokenColumn = SHEET_COLUMNS.USUARIOS.refresh_token;
  const adminRow = rows.slice(1).find((row) => (
    String(row[emailColumn] || '').trim().toLowerCase() === adminEmail
  ));
  const refreshToken = String(adminRow?.[tokenColumn] || '').trim();

  if (!adminEmail) {
    throw new Error('Falta configurar EMAIL para identificar al administrador.');
  }

  if (!refreshToken) {
    throw new Error(`No hay refresh_token para el administrador ${process.env.EMAIL}.`);
  }

  return refreshToken;
};

const getAdminOAuthClient = async (sheets, spreadsheetId) => {
  const refreshToken = await getAdminRefreshToken(sheets, spreadsheetId);
  const clientId = process.env.GOOGLE_WEB_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI;

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error('Faltan GOOGLE_WEB_CLIENT_ID, GOOGLE_CLIENT_SECRET o GOOGLE_REDIRECT_URI.');
  }

  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
  oauth2Client.setCredentials({ refresh_token: refreshToken });
  return oauth2Client;
};

export const uploadFileToDrive = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ status: false, message: 'Debes enviar un archivo en el campo "file".' });
    }

    if (!process.env.DRIVE_FOLDER_ID) {
      return res.status(500).json({ status: false, message: 'Falta configurar DRIVE_FOLDER_ID.' });
    }

    const spreadsheetId = process.env.spreadsheet;
    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const oauth2Client = await getAdminOAuthClient(sheets, spreadsheetId);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    const uploadedFile = await drive.files.create({
      requestBody: {
        name: req.file.originalname,
        parents: [process.env.DRIVE_FOLDER_ID],
      },
      media: {
        mimeType: req.file.mimetype || 'application/octet-stream',
        body: Readable.from(req.file.buffer),
      },
      fields: 'id,name,mimeType,webViewLink,webContentLink',
    });

    const fileId = uploadedFile.data.id;
    return res.status(201).json({
      status: true,
      message: 'Archivo subido correctamente.',
      fileId,
      name: uploadedFile.data.name,
      mimeType: uploadedFile.data.mimeType,
      url: uploadedFile.data.webViewLink || `https://drive.google.com/file/d/${fileId}/view`,
      webViewLink: uploadedFile.data.webViewLink || null,
      webContentLink: uploadedFile.data.webContentLink || null,
    });
  } catch (error) {
    console.error('Error subiendo archivo a Drive:', error);
    return res.status(400).json({ status: false, message: error.message });
  }
};

export const updateFileInDrive = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ status: false, message: 'Debes enviar un archivo en el campo "file".' });
    }

    const fileId = String(req.params.fileId || '').trim();
    if (!fileId) {
      return res.status(400).json({ status: false, message: 'Debes indicar el fileId del documento.' });
    }

    const spreadsheetId = process.env.spreadsheet;
    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const oauth2Client = await getAdminOAuthClient(sheets, spreadsheetId);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    const updatedFile = await drive.files.update({
      fileId,
      requestBody: { name: req.file.originalname },
      media: {
        mimeType: req.file.mimetype || 'application/octet-stream',
        body: Readable.from(req.file.buffer),
      },
      fields: 'id,name,mimeType,webViewLink,webContentLink',
    });

    const file = updatedFile.data;
    return res.status(200).json({
      status: true,
      message: 'Archivo actualizado correctamente.',
      fileId: file.id || fileId,
      name: file.name,
      mimeType: file.mimeType,
      url: file.webViewLink || `https://drive.google.com/file/d/${file.id || fileId}/view`,
      webViewLink: file.webViewLink || null,
      webContentLink: file.webContentLink || null,
    });
  } catch (error) {
    console.error('Error actualizando archivo en Drive:', error);
    const statusCode = error?.code === 404 || error?.status === 404 ? 404 : 400;
    return res.status(statusCode).json({ status: false, message: error.message });
  }
};

export const deleteFileFromDrive = async (req, res) => {
  try {
    const fileId = String(req.params.fileId || '').trim();
    if (!fileId) {
      return res.status(400).json({ status: false, message: 'Debes indicar el fileId del documento.' });
    }

    const spreadsheetId = process.env.spreadsheet;
    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const oauth2Client = await getAdminOAuthClient(sheets, spreadsheetId);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    await drive.files.delete({ fileId });

    return res.status(200).json({
      status: true,
      message: 'Archivo eliminado correctamente.',
      fileId,
    });
  } catch (error) {
    console.error('Error eliminando archivo de Drive:', error);
    const statusCode = error?.code === 404 || error?.status === 404 ? 404 : 400;
    return res.status(statusCode).json({ status: false, message: error.message });
  }
};

export const exportToGoogleDocs = async (req, res) => {
  try {
    const { title = 'Exportacion de planeacion', data, content, html, shareWith } = req.body;

    if (content === undefined && data === undefined && html === undefined) {
      return res.status(400).json({
        status: false,
        message: 'Debes enviar content, data o html para crear el documento.',
      });
    }

    const docs = google.docs({ version: 'v1', auth: jwtClient });
    const drive = google.drive({ version: 'v3', auth: jwtClient });
    let documentId;

    if (html) {
      // Si envían HTML, usamos la API de Drive para crear y convertir el archivo
      const fileMetadata = {
        name: title,
        mimeType: 'application/vnd.google-apps.document',
      };
      
      if (process.env.DRIVE_FOLDER_ID_CONSOLIDADOS) {
        fileMetadata.parents = [process.env.DRIVE_FOLDER_ID_CONSOLIDADOS];
      }

      const media = {
        mimeType: 'text/html',
        body: html,
      };

      const file = await drive.files.create({
        resource: fileMetadata,
        media: media,
        fields: 'id',
      });
      
      documentId = file.data.id;
    } else {
      // Flujo original para texto plano o data
      const documentContent = content !== undefined ? String(content) : JSON.stringify(data, null, 2);
      
      const document = await docs.documents.create({
        requestBody: { title: String(title) },
      });

      documentId = document.data.documentId;
      const text = `${String(title)}\n\n${documentContent}`;

      await docs.documents.batchUpdate({
        documentId,
        requestBody: {
          requests: [
            { insertText: { location: { index: 1 }, text } },
            {
              updateParagraphStyle: {
                range: { startIndex: 1, endIndex: String(title).length + 1 },
                paragraphStyle: { namedStyleType: 'TITLE' },
                fields: 'namedStyleType',
              },
            },
          ],
        },
      });

      // Mover a la carpeta de consolidados si es texto plano (el html ya se crea allí directamente)
      if (process.env.DRIVE_FOLDER_ID_CONSOLIDADOS) {
        const fileData = await drive.files.get({ fileId: documentId, fields: 'parents' });
        const previousParents = fileData.data.parents ? fileData.data.parents.join(',') : '';
        await drive.files.update({
          fileId: documentId,
          addParents: process.env.DRIVE_FOLDER_ID_CONSOLIDADOS,
          removeParents: previousParents,
          fields: 'id, parents',
        });
      }
    }

    // Compartir el documento si viene el correo
    if (shareWith) {
      await drive.permissions.create({
        fileId: documentId,
        sendNotificationEmail: true,
        requestBody: {
          type: 'user',
          role: 'writer',
          emailAddress: shareWith,
        },
      });
    }

    return res.status(201).json({
      status: true,
      message: 'Google Docs creado correctamente.',
      documentId,
      url: `https://docs.google.com/document/d/${documentId}/edit`,
    });
  } catch (error) {
    console.error('Error creando Google Docs:', error);
    return res.status(500).json({
      status: false,
      message: 'No se pudo crear el Google Docs.',
      error: error.message,
    });
  }
};

export const exportToGoogleSlides = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        status: false,
        message: 'Debes enviar el archivo .pptx para crear la presentación en Google Slides.',
      });
    }

    const { title = 'Presentacion de planeacion', shareWith } = req.body;
    const drive = google.drive({ version: 'v3', auth: jwtClient });

    const fileMetadata = {
      name: String(title),
      mimeType: 'application/vnd.google-apps.presentation',
    };

    if (process.env.DRIVE_FOLDER_ID_CONSOLIDADOS) {
      fileMetadata.parents = [process.env.DRIVE_FOLDER_ID_CONSOLIDADOS];
    }

    const media = {
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      body: Readable.from(req.file.buffer),
    };

    const file = await drive.files.create({
      resource: fileMetadata,
      media,
      fields: 'id',
    });

    const presentationId = file.data.id;

    if (shareWith) {
      await drive.permissions.create({
        fileId: presentationId,
        sendNotificationEmail: true,
        requestBody: {
          type: 'user',
          role: 'writer',
          emailAddress: shareWith,
        },
      });
    }

    return res.status(201).json({
      status: true,
      message: 'Google Slides creado correctamente.',
      presentationId,
      url: `https://docs.google.com/presentation/d/${presentationId}/edit`,
    });
  } catch (error) {
    console.error('Error creando Google Slides:', error);
    return res.status(500).json({
      status: false,
      message: 'No se pudo crear la presentación en Google Slides.',
      error: error.message,
    });
  }
};


const updateSheetData = async (req, res) => {
  try {
    const spreadsheetId = process.env.spreadsheet;
    const sheetName = String(req.params.sheetName || '').toUpperCase();
    const { range, values, valueInputOption = 'USER_ENTERED' } = req.body;

    if (!sheetRanges[sheetName]) {
      return res.status(400).json({
        status: false,
        message: `Hoja invalida. Opciones: ${Object.keys(sheetRanges).join(', ')}`,
      });
    }

    if (!range || typeof range !== 'string') {
      return res.status(400).json({
        status: false,
        message: 'Debes enviar range en el body, por ejemplo A2:C2.',
      });
    }

    if (!Array.isArray(values) || !values.every(Array.isArray)) {
      return res.status(400).json({
        status: false,
        message: 'values debe ser una matriz bidimensional. Ej: [["dato1", "dato2"]].',
      });
    }

    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const fullRange = buildRange(sheetName, range);

    const response = await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: fullRange,
      valueInputOption,
      requestBody: { values },
    });

    return res.status(200).json({
      status: true,
      message: 'Datos actualizados correctamente.',
      data: response.data,
    });
  } catch (error) {
    console.error('Error actualizando datos en la hoja:', error);
    return res.status(400).json({ status: false, message: error.message });
  }
};



const appendSheetRow = async (req, res) => {
  try {
    const spreadsheetId = process.env.spreadsheet;
    const sheetName = String(req.params.sheetName || '').toUpperCase();
    const { values, valueInputOption = 'USER_ENTERED' } = req.body;

    if (!sheetRanges[sheetName]) {
      return res.status(400).json({
        status: false,
        message: `Hoja invalida. Opciones: ${Object.keys(sheetRanges).join(', ')}`,
      });
    }

    if (!Array.isArray(values)) {
      return res.status(400).json({
        status: false,
        message: 'Debes enviar values como arreglo.',
      });
    }

    const normalizedValues = Array.isArray(values[0]) ? values : [values];

    const sheets = await google.sheets({ version: 'v4', auth: jwtClient });
    const response = await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${sheetName}!A1`,
      valueInputOption,
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: normalizedValues },
    });

  
    return res.status(201).json({
      status: true,
      message: 'Fila agregada correctamente.',
      data: response.data,
    });
  } catch (error) {
    console.error('Error agregando fila en la hoja:', error);
    return res.status(400).json({ status: false, message: error.message });
  }
};

export const createRow = async (req, res) => {
  try {
    const spreadsheetId = process.env.spreadsheet;
    const sheetName = String(req.params.sheetName || '').toUpperCase();
    const { data } = req.body;

    if (!sheetRanges[sheetName]) {
      return res.status(400).json({
        status: false,
        message: `Hoja invalida. Opciones: ${Object.keys(sheetRanges).join(', ')}`,
      });
    }

    if (!data || typeof data !== 'object') {
      return res.status(400).json({
        status: false,
        message: 'Debes enviar un objeto con los datos de la fila.',
      });
    }

    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const rows = await getSheetRows(sheets, spreadsheetId, sheetName);
    const newId = rows.length > 0 ? Math.max(...rows.slice(1).map(r => parseInt(r[0]) || 0)) + 1 : 1;

    const baseColumns = SHEET_COLUMNS[sheetName] || {};
    const columns = { ...baseColumns };
    if (rows[0] && Array.isArray(rows[0])) {
      rows[0].forEach((colName, idx) => {
        const cleanCol = String(colName || '').trim();
        if (cleanCol && columns[cleanCol] === undefined) {
          columns[cleanCol] = idx;
        }
      });
    }
    const maxColIndex = Math.max(...Object.values(columns), 0);
    const newRow = Array(maxColIndex + 1).fill('');
    newRow[columns.id] = newId;

    for (const key in data) {
      if (columns[key] !== undefined) {
        newRow[columns[key]] = data[key];
      }
    }

    const response = await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${sheetName}!A1`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { values: [newRow] },
    });

    const createdRow = await sheetValuesToObject([newRow], sheetName)[0];
      const fallbackData = {};
    for (const key in columns) {
      fallbackData[key] = newRow[columns[key]];
    }

    return res.status(201).json({
      status: true,
      message: 'Fila creada correctamente.',
      data: fallbackData,
    });
    
  } catch (error) {
    console.error('Error creando fila:', error);
    return res.status(400).json({ status: false, message: error.message });
  }
};

const withFixedSheetName = (handler, sheetName) => {
  return (req, res) => {
    req.params = {
      ...req.params,
      sheetName,
    };

    return handler(req, res);
  };
};

export const updateRow = async (req, res) => {
  try {
    const spreadsheetId = process.env.spreadsheet;
    const sheetName = String(req.params.sheetName || '').toUpperCase();
    const { id } = req.params;
    const { data } = req.body;

    if (!sheetRanges[sheetName]) {
      return res.status(400).json({
        status: false,
        message: `Hoja invalida. Opcionesss: ${Object.keys(sheetRanges).join(', ')}`,
      });
    }

    if (!data || typeof data !== 'object') {
      return res.status(400).json({
        status: false,
        message: 'Debes enviar un objeto con los datos a actualizar.',
      });
    }

    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const rows = await getSheetRows(sheets, spreadsheetId, sheetName);
    const rowIndex = rows.findIndex(row => row[0] === id);

    if (rowIndex === -1) {
      return res.status(404).json({ status: false, message: 'Fila no encontrada.' });
    }

    const baseColumns = SHEET_COLUMNS[sheetName] || {};
    const columns = { ...baseColumns };
    if (rows[0] && Array.isArray(rows[0])) {
      rows[0].forEach((colName, idx) => {
        const cleanCol = String(colName || '').trim();
        if (cleanCol && columns[cleanCol] === undefined) {
          columns[cleanCol] = idx;
        }
      });
    }

    const updatedRow = [...rows[rowIndex]];

    for (const key in data) {
      if (columns[key] !== undefined) {
        updatedRow[columns[key]] = data[key];
      }
    }

    const range = `${sheetName}!A${rowIndex + 1}`;
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [updatedRow] },
    });

    let resultRow = sheetValuesToObject([rows[0], updatedRow])[0];
    if (!resultRow) {
      resultRow = {};
      for (const key in columns) {
        resultRow[key] = updatedRow[columns[key]];
      }
    }

    return res.status(200).json({
      status: true,
      message: 'Fila actualizada correctamente.',
      data: resultRow,
    });
  } catch (error) {
    console.error('Error actualizando fila:', error);
    return res.status(400).json({ status: false, message: error.message });
  }
};

/**
 * Funciones para guardar la url de evidencia y desde la url de la evidencia extraer la tabla
 * para hacer crear un importrange en la hoja de avances
 * 
 */
const extractSpreadsheetId = (url) => {
  const match = url.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  const paramMatch = url.match(/[?&]id=([a-zA-Z0-9-_]+)/);
  if (paramMatch) return paramMatch[1];
  return null;
};

const extractGid = (url) => {
  const match = url.match(/[#&]gid=(\d+)/);
  return match ? match[1] : '0';
};

const getSheetNameByGid = async (sheets, spreadsheetId, gid) => {
  const metadata = await sheets.spreadsheets.get({ spreadsheetId });
  const sheet = metadata.data.sheets.find(
    (s) => String(s.properties.sheetId) === String(gid)
  );
  if (!sheet) {
    throw new Error(`No se encontró una hoja con gid=${gid} en el sheet externo.`);
  }
  return sheet.properties.title;
};

const findRowIndexByColumnValue = (rows, columnIndex, value) => {
  return rows.findIndex((row, index) => {
    if (index === 0) {
      return false;
    }

    return String(row[columnIndex] || '') === String(value);
  });
};

const getAvanceFieldFromUrlField = (urlField) => {
  const suffix = String(urlField || '').replace(/^url_/, '');
  if (!suffix) {
    return null;
  }

  return `Avance${suffix}`;
};

/**
 * Controlador:
 * 1. Guarda todos los campos de data en EVIDENCIAS usando SHEET_COLUMNS
 * 2. Por cada campo cuyo nombre empiece con "url_", extrae la tabla del sheet
 *    externo y escribe un IMPORTRANGE en AVANCES apuntando a G2
 *
 * Body esperado:
 * {
 *   "data": {
 *     "url_2024": "https://docs.google.com/spreadsheets/d/ABC.../edit#gid=0",
 *     "avances_2024": "C5",   // celda de AVANCES donde va el IMPORTRANGE de url_2024
 *     "otro_campo": "valor"
 *   }
 * }
 *
 * Convención: por cada campo "url_X" se actualiza automáticamente el campo
 * "AvanceX" en la hoja AVANCES para el indicador de la ruta.
 */
export const saveEvidenciaWithImportRange = async (req, res) => {
  try {
    const spreadsheetId = process.env.spreadsheet;
    const sheetName = 'EVIDENCIAS';
    const { id } = req.params;
    const { data = {}, urlField, valueInputOption = 'USER_ENTERED' } = req.body;
    const detectedUrlField = urlField || Object.keys(data).find((key) => key.startsWith('url_')) || 'url_2025';

    if (!data || typeof data !== 'object') {
      return res.status(400).json({
        status: false,
        message: 'Debes enviar un objeto data con los campos de la evidencia.',
      });
    }

    if (!data[detectedUrlField]) {
      return res.status(400).json({
        status: false,
        message: `Debes enviar el campo "${detectedUrlField}" con el link de la evidencia.`,
      });
    }

    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const rows = await getSheetRows(sheets, spreadsheetId, sheetName);
    const columns = SHEET_COLUMNS[sheetName];

    if (!columns) {
      return res.status(500).json({
        status: false,
        message: `No se encontró la configuración de columnas para ${sheetName}.`,
      });
    }

    const evidenceIdIndex = rows.findIndex((row, index) => index > 0 && String(row[columns.id]) === String(id));
    const indicadorIdIndex = findRowIndexByColumnValue(rows, columns.id_indicador_producto, id);
    const rowIndex = evidenceIdIndex !== -1 ? evidenceIdIndex : indicadorIdIndex;
    const evidenceUrl = data[detectedUrlField];

    let updatedRow;
    if (rowIndex !== -1) {
      updatedRow = [...rows[rowIndex]];
    } else {
      const newRowSize = Math.max(...Object.values(columns)) + 1;
      updatedRow = Array(newRowSize).fill('');
      updatedRow[columns.id] = rows.length > 1
        ? Math.max(...rows.slice(1).map((row) => parseInt(row[columns.id], 10) || 0)) + 1
        : 1;
      updatedRow[columns.id_indicador_producto] = id;
    }

    for (const [key, value] of Object.entries(data)) {
      if (columns[key] !== undefined) {
        updatedRow[columns[key]] = value;
      }
    }

    updatedRow[columns.id_indicador_producto] = id;
    updatedRow[columns[detectedUrlField]] = evidenceUrl;

    const rowRange = rowIndex !== -1 ? `${sheetName}!A${rowIndex + 1}` : `${sheetName}!A${rows.length + 1}`;
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: rowRange,
      valueInputOption,
      requestBody: { values: [updatedRow] },
    });

    const externalSpreadsheetId = extractSpreadsheetId(evidenceUrl);
    if (!externalSpreadsheetId) {
      return res.status(400).json({
        status: false,
        message: 'No se pudo extraer el ID del spreadsheet desde la URL de la evidencia.',
      });
    }

    const gid = extractGid(evidenceUrl);
    let externalSheetName;

    try {
      externalSheetName = await getSheetNameByGid(sheets, externalSpreadsheetId, gid);
    } catch (err) {
      if (err?.code === 403 || err?.status === 403) {
        return res.status(403).json({
          status: false,
          message: `Sin acceso al sheet externo. Compártelo con: ${process.env.SERVICE_ACCOUNT_EMAIL}`,
          serviceAccountEmail: process.env.SERVICE_ACCOUNT_EMAIL,
        });
      }

      if (err?.code === 404 || err?.status === 404) {
        return res.status(404).json({
          status: false,
          message: 'No se encontró el sheet externo. Verifica la URL.',
        });
      }

      throw err;
    }

    const avanceRows = await getSheetRows(sheets, spreadsheetId, 'AVANCES');
    const avanceColumns = SHEET_COLUMNS.AVANCES;
    const avanceField = getAvanceFieldFromUrlField(detectedUrlField);

    if (!avanceField || avanceColumns[avanceField] === undefined) {
      return res.status(400).json({
        status: false,
        message: `No existe una columna AVANCES para el campo "${detectedUrlField}".`,
      });
    }

    const avanceRowIndex = findRowIndexByColumnValue(avanceRows, avanceColumns.id_indicador, id);
    const importRangeFormula = `=IMPORTRANGE("${evidenceUrl}"; "${externalSheetName}!G2")`;

    let updatedAvanceRow;
    let avanceTargetRange;

    if (avanceRowIndex === -1) {
      const avanceId = avanceRows.length > 1
        ? Math.max(...avanceRows.slice(1).map((row) => parseInt(row[avanceColumns.id], 10) || 0)) + 1
        : 1;

      updatedAvanceRow = Array(Math.max(...Object.values(avanceColumns)) + 1).fill('');
      updatedAvanceRow[avanceColumns.id] = avanceId;
      updatedAvanceRow[avanceColumns.id_indicador] = id;
      updatedAvanceRow[avanceColumns[avanceField]] = importRangeFormula;
      avanceTargetRange = `AVANCES!A${avanceRows.length + 1}`;
    } else {
      updatedAvanceRow = [...avanceRows[avanceRowIndex]];
      updatedAvanceRow[avanceColumns[avanceField]] = importRangeFormula;
      avanceTargetRange = `AVANCES!A${avanceRowIndex + 1}`;
    }

    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: avanceTargetRange,
      valueInputOption: 'USER_ENTERED',
      requestBody: { values: [updatedAvanceRow] },
    });

    return res.status(200).json({
      status: true,
      message: 'Evidencia guardada y avance actualizado con IMPORTRANGE.',
      evidence: sheetValuesToObject([updatedRow], sheetName)[0],
      importRange: {
        hojaExterna: externalSheetName,
        idIndicador: id,
        campoEvidencia: detectedUrlField,
        campoAvance: avanceField,
        celdaAvance: avanceRowIndex === -1
          ? `AVANCES!${columnIndexToLetter(avanceColumns[avanceField])}${avanceRows.length + 1}`
          : `AVANCES!${columnIndexToLetter(avanceColumns[avanceField])}${avanceRowIndex + 1}`,
        formula: importRangeFormula,
        rowCreated: avanceRowIndex === -1,
      },
    });
  } catch (error) {
    console.error('Error en saveEvidenciaWithImportRange:', error);
    return res.status(400).json({ status: false, message: error.message });
  }
};




export const deleteRow = async (req, res) => {
  try {
    const spreadsheetId = process.env.spreadsheet;
    const sheetName = String(req.params.sheetName || '').toUpperCase();
    const { id } = req.params;

    if (!sheetRanges[sheetName]) {
      return res.status(400).json({
        status: false,
        message: `Hoja invalida. Opciones: ${Object.keys(sheetRanges).join(', ')}`,
      });
    }

    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const rows = await getSheetRows(sheets, spreadsheetId, sheetName);
    const rowIndex = rows.findIndex(row => row[0] === id);

    if (rowIndex === -1) {
      return res.status(404).json({ status: false, message: 'Fila no encontrada.' });
    }

    const sheetId = await getSheetId(sheets, spreadsheetId, sheetName);

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId,
                dimension: 'ROWS',
                startIndex: rowIndex,
                endIndex: rowIndex + 1,
              },
            },
          },
        ],
      },
    });

    return res.status(200).json({ status: true, message: 'Fila eliminada correctamente.' });
  } catch (error) {
    console.error('Error eliminando fila:', error);
    return res.status(400).json({ status: false, message: error.message });
  }
};

async function getSheetId(sheets, spreadsheetId, sheetName) {
    const response = await sheets.spreadsheets.get({
        spreadsheetId,
    });
    const sheet = response.data.sheets.find(s => s.properties.title === sheetName);
    return sheet.properties.sheetId;
}

export const addIndicadorProducto = withFixedSheetName(createRow, 'INDICADORES_PRODUCTO');
export const updateIndicadorProducto = withFixedSheetName(updateRow, 'INDICADORES_PRODUCTO');
export const deleteIndicadorProducto = withFixedSheetName(deleteRow, 'INDICADORES_PRODUCTO');
export const addMeta = withFixedSheetName(createRow, 'METAS');
export const addAvance = withFixedSheetName(createRow, 'AVANCES');
