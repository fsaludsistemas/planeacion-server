const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const multer = require('multer');
const { google } = require('googleapis');
const { sheetValuesToObject } = require('./src/utils/utils'); 
const { config } = require('dotenv');
const { jwtClient } = require('./src/config/google'); 
const { sendEmail } = require('./src/services/sendEmails');
const { getAllSheetsData, exportToGoogleDocs, exportToGoogleSlides, createRow, updateRow, deleteRow, addAvance, addMeta, addIndicadorProducto, updateIndicadorProducto, deleteIndicadorProducto, saveEvidenciaWithImportRange, uploadFileToDrive, updateFileInDrive, deleteFileFromDrive } = require('./src/controllers/sheetsController');
const { syncAllSheets } = require('./scripts/sync-sheets');
const { getMdeConfig, updateMdeConfig, extractSpreadsheetId } = require('./src/services/mdeConfig');
config(); 


const app = express();
const router = express.Router();
const PORT = process.env.PORT || 3001;
const spreadsheetId = process.env.spreadsheet;
app.use(bodyParser.json({ limit: '50mb' }));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));
app.use(cors());

// Ruta raíz para verificar si el servidor está funcionando
app.get('/', (req, res) => {
  res.send('El servidor está funcionando correctamente');
  
});

app.get('/getAllSheetsData', getAllSheetsData);
app.post('/export-docs', exportToGoogleDocs);

app.post('/evidencias/:id', saveEvidenciaWithImportRange);
const uploadMiddleware = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } }).single('file');
app.post('/export-slides', uploadMiddleware, exportToGoogleSlides);
app.post('/upload-drive', uploadMiddleware, uploadFileToDrive);
app.put('/upload-drive/:fileId', uploadMiddleware, updateFileInDrive);
app.delete('/upload-drive/:fileId', deleteFileFromDrive);

app.post('/send-email', async (req, res) => {
  try {
    const result = await sendEmail(req.body || {});
    const statusCode = result.status ? 200 : 400;
    return res.status(statusCode).json(result);
  } catch (error) {
    console.error('Error enviando correo:', error);
    return res.status(500).json({
      status: false,
      message: 'No se pudo enviar el correo.',
      error: error.message,
    });
  }
});

app.post('/sync-sheets', async (req, res) => {
  try {
    const result = await syncAllSheets();
    return res.status(200).json(result);
  } catch (error) {
    console.error('Error ejecutando sincronización manual:', error);
    return res.status(500).json({
      success: false,
      message: 'Error al sincronizar las hojas de cálculo.',
      error: error.message,
    });
  }
});

app.get('/mde-config/:dependencyId', async (req, res) => {
  try {
    const fallbackConfig = getMdeConfig(req.params.dependencyId);
    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SPREADSHEET || process.env.spreadsheet,
      range: 'DEPENDENCIAS!A1:L100',
    });
    const rows = response.data.values || [];
    const headers = rows[0] || [];
    const mdeUrlIndex = headers.findIndex((header) => String(header).trim().toLowerCase() === 'mde_url');
    const row = rows.find((item, index) => (
      index > 0 && String(item[0] || '').trim() === String(req.params.dependencyId).trim()
    ));
    const url = mdeUrlIndex >= 0 ? String(row?.[mdeUrlIndex] || '').trim() : '';
    return res.status(200).json({
      status: true,
      data: url ? { ...(fallbackConfig || {}), url, spreadsheetId: extractSpreadsheetId(url) } : (fallbackConfig || null),
    });
  } catch (error) {
    return res.status(500).json({ status: false, message: error.message });
  }
});

app.put('/mde-config/:dependencyId', async (req, res) => {
  try {
    const url = String(req.body?.url || '').trim();
    const spreadsheetId = extractSpreadsheetId(url);
    if (!spreadsheetId) {
      return res.status(400).json({ status: false, message: 'Ingresa un enlace válido de Google Sheets.' });
    }

    const sheets = google.sheets({ version: 'v4', auth: jwtClient });
    const centralSpreadsheetId = process.env.SPREADSHEET || process.env.spreadsheet;
    const dependencyRowsResponse = await sheets.spreadsheets.values.get({
      spreadsheetId: centralSpreadsheetId,
      range: 'DEPENDENCIAS!A1:L100',
    });
    const dependencyRows = dependencyRowsResponse.data.values || [];
    const headers = dependencyRows[0] || [];
    const mdeUrlIndex = headers.findIndex((header) => String(header).trim().toLowerCase() === 'mde_url');
    const serviceAccountShareIndex = headers.findIndex(
      (header) => String(header).trim().toLowerCase() === 'mde_compartido_cuenta_servicio',
    );
    const fsaludShareIndex = headers.findIndex(
      (header) => String(header).trim().toLowerCase() === 'mde_compartido_fsalud',
    );
    const dependencyRowIndex = dependencyRows.findIndex((row, index) => (
      index > 0 && String(row[0] || '').trim() === String(req.params.dependencyId).trim()
    ));
    if (mdeUrlIndex < 0 || serviceAccountShareIndex < 0 || dependencyRowIndex < 0) {
      return res.status(400).json({ status: false, message: 'No se encontró la columna del MDE, la columna de verificación o la dependencia en la hoja DEPENDENCIAS.' });
    }

    const toColumnLetter = (index) => {
      let column = '';
      for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) {
        column = String.fromCharCode(65 + ((value - 1) % 26)) + column;
      }
      return column;
    };
    const rowNumber = dependencyRowIndex + 1;
    const urlRange = `DEPENDENCIAS!${toColumnLetter(mdeUrlIndex)}${rowNumber}`;
    const shareRange = `DEPENDENCIAS!${toColumnLetter(serviceAccountShareIndex)}${rowNumber}`;

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: centralSpreadsheetId,
      requestBody: {
        valueInputOption: 'USER_ENTERED',
        data: [
          { range: urlRange, values: [[url]] },
          { range: shareRange, values: [[false]] },
        ],
      },
    });

    const gidMatch = url.match(/(?:#|&)gid=(\d+)/);
    const requestedGid = gidMatch ? gidMatch[1] : null;
    let shared = null;
    let verificationStatus = 'unavailable';
    let verificationMessage = 'El enlace se guardó, pero no se pudo verificar el acceso de la cuenta de servicio.';
    let sheetName = '';

    try {
      const metadata = await sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties(sheetId,title)',
      });
      const selectedSheet = metadata.data.sheets?.find((sheet) => (
        requestedGid === null || String(sheet.properties.sheetId) === requestedGid
      )) || metadata.data.sheets?.[0];
      sheetName = selectedSheet?.properties?.title || '';
      if (!sheetName) {
        shared = false;
        verificationStatus = 'unreadable';
        verificationMessage = 'El enlace se guardó, pero no se encontró una pestaña legible en el MDE.';
      } else {
        const escapedSheetName = sheetName.replace(/'/g, "''");
        await sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `'${escapedSheetName}'!A1`,
        });
        shared = true;
        verificationStatus = 'verified';
        verificationMessage = 'La cuenta de servicio puede leer el MDE.';
      }
    } catch (error) {
      const statusCode = Number(error.response?.status || error.code);
      if (statusCode === 403 || statusCode === 404) {
        shared = false;
        verificationStatus = 'unreadable';
        verificationMessage = 'El enlace se guardó, pero la cuenta de servicio no puede leer el MDE. Verifica que el documento esté compartido con esa cuenta.';
      }
    }

    try {
      if (shared === null) {
        await sheets.spreadsheets.values.clear({
          spreadsheetId: centralSpreadsheetId,
          range: shareRange,
        });
      } else {
        await sheets.spreadsheets.values.update({
          spreadsheetId: centralSpreadsheetId,
          range: shareRange,
          valueInputOption: 'USER_ENTERED',
          requestBody: { values: [[shared]] },
        });
      }
    } catch (error) {
      console.error('Error guardando el estado de acceso al MDE:', error);
      return res.status(500).json({
        status: false,
        message: 'El enlace del MDE se guardó, pero no se pudo actualizar el check de la cuenta de servicio.',
      });
    }

    let config = null;
    if (shared && sheetName) {
      const dependencyName = String(dependencyRows[dependencyRowIndex][1] || '').trim();
      config = updateMdeConfig({
        dependencyId: req.params.dependencyId,
        nombre: dependencyName,
        url,
        sheetName,
      });
    }

    const fsaludValue = dependencyRows[dependencyRowIndex][fsaludShareIndex];
    const fsaludShared = ['true', '1', 'si', 'sí'].includes(
      String(fsaludValue ?? '').trim().toLowerCase(),
    );
    return res.status(200).json({
      status: true,
      data: {
        ...(config || {}),
        id_dependencia: req.params.dependencyId,
        url,
        spreadsheetId,
        ...(sheetName ? { sheetName } : {}),
      },
      persistedToCentralSheet: true,
      sharing: {
        serviceAccount: { shared },
        fsalud: { shared: fsaludShared },
      },
      verification: {
        status: verificationStatus,
        message: verificationMessage,
      },
    });
  } catch (error) {
    console.error('Error guardando o validando MDE:', error);
    return res.status(400).json({
      status: false,
      message: error.response?.data?.error?.message || error.message,
    });
  }
});

router.post('/metas', addMeta);
router.post('/avances', addAvance);

router.post('/indicadores_producto', addIndicadorProducto);
router.put('/indicadores_producto/:id', updateIndicadorProducto);
router.delete('/indicadores_producto/:id', deleteIndicadorProducto);

// Rutas genéricas
router.post('/:sheetName', createRow);
router.put('/:sheetName/:id', updateRow);
router.delete('/:sheetName/:id', deleteRow);



// Ruta para actualizar datos en Google Sheets
app.post('/updateData', async (req, res) => {
  try {
    const { updateData, id, sheetName } = req.body;
    const spreadsheetId = process.env.spreadsheet;
    const range = `${sheetName}!A1:Z1000`; 
    const sheets = google.sheets({ version: 'v4', auth: jwtClient });

    const responseSheet = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range,
    });

    const currentValues = responseSheet.data.values;
    const rowIndex = currentValues.findIndex(row => row[0] == id);

    if (rowIndex === -1) {
      return res.status(404).json({ error: 'ID no encontrado', status: false });
    }

    const updatedRange = `${sheetName}!A${rowIndex + 1}`;
    const sheetsResponse = await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: updatedRange,
      valueInputOption: 'RAW',
      resource: {
        values: [updateData],
      },
    });

    if (sheetsResponse.status === 200) {
      return res.status(200).json({ success: 'Se actualizó correctamente', status: true });
    } else {
      return res.status(400).json({ error: 'No se actualizó', status: false });
    }
  } catch (error) {
    console.error('Error actualizando datos en Google Sheets:', error);
    return res.status(400).json({ error: 'Error en la conexión', status: false });
  }
});

// Ruta para actualizar metas en Google Sheets
app.post('/updateMetas', async (req, res) => {
  try {
    const { updateData, id, sheetName } = req.body;
    const spreadsheetId = '1sp9G8A6-hPUtnmfK7jSpAqQfoMzKR3kmYGYzhOAC6vM'; 
    const range = `${sheetName}!A1:Z1000`; 
    const sheets = google.sheets({ version: 'v4', auth: jwtClient });

    const responseSheet = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range,
    });

    const currentValues = responseSheet.data.values;
    const rowIndex = currentValues.findIndex(row => row[0] == id);

    if (rowIndex === -1) {
      return res.status(404).json({ error: 'ID no encontrado', status: false });
    }

    const updatedRange = `${sheetName}!A${rowIndex + 1}:${rowIndex + 1}`;
    const updatedValues = [...currentValues[rowIndex]];

    // Buscar el índice de la columna que queremos actualizar
    const columnIndex = currentValues[0].indexOf(updateData[0]);
    if (columnIndex === -1) {
      return res.status(400).json({ error: 'Columna no encontrada', status: false });
    }

    // Actualizar el valor en la columna correspondiente
    updatedValues[columnIndex] = updateData[1];

    // Recalcular meta_trienio y total_ejec
    const meta2024 = parseFloat(updatedValues[currentValues[0].indexOf('2024')]) || 0;
    const meta2025 = parseFloat(updatedValues[currentValues[0].indexOf('2025')]) || 0;
    const meta2026 = parseFloat(updatedValues[currentValues[0].indexOf('2026')]) || 0;
    const ejec2024 = parseFloat(updatedValues[currentValues[0].indexOf('ejec_2024')]) || 0;
    const ejec2025 = parseFloat(updatedValues[currentValues[0].indexOf('ejec_2025')]) || 0;
    const ejec2026 = parseFloat(updatedValues[currentValues[0].indexOf('ejec_2026')]) || 0;

    updatedValues[currentValues[0].indexOf('meta_trienio')] = meta2024 + meta2025 + meta2026;
    updatedValues[currentValues[0].indexOf('total_ejec')] = ejec2024 + ejec2025 + ejec2026;

    const sheetsResponse = await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: updatedRange,
      valueInputOption: 'RAW',
      resource: {
        values: [updatedValues],
      },
    });

    if (sheetsResponse.status === 200) {
      return res.status(200).json({ success: 'Se actualizó correctamente', status: true });
    } else {
      return res.status(400).json({ error: 'No se actualizó', status: false });
    }
  } catch (error) {
    console.error('Error actualizando metas en Google Sheets:', error);
    return res.status(400).json({ error: 'Error en la conexión', status: false });
  }
});

router.post('/createIndicator', async (req, res) => {
  try {
    const { nombre, oficinaEscuela, responsable, coequipero, meta2024, meta2025, meta2026, tipoOficinaEscuela, id_obj_dec, plantillaId, currentAvance } = req.body;
    const year = new Date().getFullYear();
    const idEscOfi = oficinaEscuela;

    const sheets = google.sheets({ version: 'v4', auth: jwtClient });

    const escOfiResponse = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.spreadsheet,
      range: 'ESC_OFI!A1:E1000',
    });

    const escOfiValues = escOfiResponse.data.values;
    const escOfi = escOfiValues.find(row => row[0] === idEscOfi);

    if (!escOfi) {
      return res.status(404).json({ status: false, message: 'Escuela u oficina no encontrada' });
    }

    const nombreEscuelaOficina = escOfi[1];
    const tipo = escOfi[2];

    const indicadoresResponse = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.spreadsheet,
      range: 'INDICADORES!A1:I1000',
    });

    const indicadoresValues = indicadoresResponse.data.values;
    const indicadoresForEscOfi = indicadoresValues
      .slice(1) 
      .filter(row => row[7] === idEscOfi); 

    const currentIds = indicadoresForEscOfi.map(row => parseInt(row[8], 10));
    const newIdIndicadorDep = currentIds.length ? Math.max(...currentIds) + 1 : 1; 

    const currentGeneralIds = indicadoresValues.slice(1).map(row => parseInt(row[0], 10)); // IDs generales
    const newId = Math.max(...currentGeneralIds) + 1;

    const tipoArchivo = tipo === 'Escuela' ? 'Esc' : 'Ofi';
    const sheetName = `${year}MDE - ${tipoArchivo} ${nombreEscuelaOficina} - IndicadorNo_${newIdIndicadorDep}`;

    const drive = google.drive({ version: 'v3', auth: jwtClient });

    const plantillaResponse = await sheets.spreadsheets.values.get({
      spreadsheetId: '1sp9G8A6-hPUtnmfK7jSpAqQfoMzKR3kmYGYzhOAC6vM',
      range: 'PLANTILLAS!A1:D1000',
    });

    const plantillas = plantillaResponse.data.values;
    const plantilla = plantillas.find(row => row[0] === plantillaId); 

    if (!plantilla) {
      return res.status(404).json({ status: false, message: 'Plantilla no encontrada' });
    }

    const plantillaFileId = plantilla[3]; 

    // Crear una copia de la plantilla seleccionada en Google Drive
    const file = await drive.files.copy({
      fileId: plantillaFileId, // Usar el ID de la plantilla
      resource: {
        name: sheetName,
        parents: ['1wBWPuy0TH3rNnQvGA9mEDgYLYxq48HgQ'],  // Carpeta donde se almacenará
      },
    });

    const spreadsheetId = file.data.id;
    const urlIndicador = `https://docs.google.com/spreadsheets/d/${spreadsheetId}`;

    const newIndicator = [newId, nombre, '', id_obj_dec, responsable, coequipero, urlIndicador, idEscOfi, newIdIndicadorDep];

    await sheets.spreadsheets.values.append({
      spreadsheetId: process.env.spreadsheet,
      range: 'INDICADORES!A1:I1',
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      resource: {
        values: [newIndicator],
      },
    });

    const metaTrienio = parseFloat(meta2024) + parseFloat(meta2025) + parseFloat(meta2026);

    const newMeta = [newId, newIdIndicadorDep, meta2024, '', meta2025, '', meta2026, '', metaTrienio, ''];

    await sheets.spreadsheets.values.append({
      spreadsheetId: process.env.spreadsheet,
      range: 'METAS!A1:J1',
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      resource: {
        values: [newMeta],
      },
    });

    await sheets.spreadsheets.values.update({
      spreadsheetId: spreadsheetId,
      range: 'Hoja 1!B1', 
      valueInputOption: 'RAW',
      resource: {
        values: [[currentAvance]], 
      },
    });

    const requests = [
      {
        addProtectedRange: {
          protectedRange: {
            range: {
              sheetId: 0, 
              startRowIndex: 0,
              endRowIndex: 1,
              startColumnIndex: 0,
              endColumnIndex: 2,
            },
            description: 'Protección de A1 y B1',
            editors: {
              users: [], 
            },
          },
        },
      },
    ];

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: spreadsheetId,
      resource: {
        requests,
      },
    });

    return res.status(200).json({ status: true, message: 'Indicador y metas creados con éxito, celdas protegidas', url: urlIndicador });
  } catch (error) {
    console.error('Error creando indicador y metas:', error);
    return res.status(500).json({ status: false, message: 'Error al crear el indicador y las metas', error });
  }
});

app.use(router);  

app.listen(PORT, () => {
  console.log(`Servidor backend escuchando en el puerto ${PORT}`);
  
});
