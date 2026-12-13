require('dotenv').config();
process.env.NTBA_FIX_350 = 1; // Apagar el DeprecationWarning de envío de archivos
const admin = require('firebase-admin');
const TelegramBot = require('node-telegram-bot-api');
const Tesseract = require('tesseract.js');
const Jimp = require('jimp');
const exifr = require('exifr');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

// Variable global de apagado de emergencia
global.isAutomationEnabled = true;

// ========================================
// 1. CARGAR CLAVES DE FIREBASE
// ========================================
console.log('⏳ Inicializando el Cerebro Central...');

const keysDir = path.join(__dirname, 'keys');
const candyStoreKeyPath = path.join(keysDir, 'candystore.json');
const recargaSharkKeyPath = path.join(keysDir, 'recargashark.json');
const accessPlayKeyPath = path.join(keysDir, 'accessplay.json');

// Verificar si existen las claves locales (o si estamos en producción usando variables de entorno)
const hasLocalKeys = fs.existsSync(candyStoreKeyPath) && fs.existsSync(recargaSharkKeyPath) && fs.existsSync(accessPlayKeyPath);
const hasEnvKeys = process.env.CANDYSTORE_FIREBASE_JSON && process.env.RECARGASHARK_FIREBASE_JSON && process.env.ACCESSPLAY_FIREBASE_JSON;

if (!hasLocalKeys && !hasEnvKeys) {
  console.error('❌ ERROR FATAL: Faltan las credenciales de Firebase.');
  console.error('Debes tener la carpeta "keys" con los JSON o usar variables de entorno (CANDYSTORE_FIREBASE_JSON, etc).');
  process.exit(1);
}

// Función auxiliar para obtener credenciales (Prioriza Variables de Entorno sobre archivos locales)
function getFirebaseCreds(envName, filePath) {
  if (process.env[envName]) {
    try {
      return admin.credential.cert(JSON.parse(process.env[envName]));
    } catch (e) {
      console.error(`❌ Error parseando la variable de entorno ${envName}. Asegúrate de que sea un JSON válido.`);
      process.exit(1);
    }
  }
  return admin.credential.cert(require(filePath));
}

// ========================================
// 2. INICIALIZAR LAS 3 APLICACIONES FIREBASE
// ========================================
const candyStoreApp = admin.initializeApp({
  credential: getFirebaseCreds('CANDYSTORE_FIREBASE_JSON', candyStoreKeyPath),
  databaseURL: "https://candystore-eea7d-default-rtdb.firebaseio.com"
}, 'CandyStore');

const recargaSharkApp = admin.initializeApp({
  credential: getFirebaseCreds('RECARGASHARK_FIREBASE_JSON', recargaSharkKeyPath),
  databaseURL: "https://recargashark-default-rtdb.firebaseio.com"
}, 'RecargaShark');

const accessPlayApp = admin.initializeApp({
  credential: getFirebaseCreds('ACCESSPLAY_FIREBASE_JSON', accessPlayKeyPath),
  databaseURL: "https://accesplay-8bf5d-default-rtdb.firebaseio.com"
}, 'AccessPlay');

console.log('✅ Bases de datos conectadas.');

// ── Helper Unificado: Notificación In-App + FCM Web Push ──
function getStoreBaseUrl(appInstance) {
  const name = (appInstance && appInstance.name) || '';
  if (name === 'CandyStore') return 'https://candystore-zeta.vercel.app';
  if (name === 'RecargaShark') return 'https://recargashark.vercel.app';
  return 'https://acessplay.vercel.app';
}

async function sendPushFromBot(appInstance, uid, title, body, opts = {}) {
  if (!appInstance || !uid || !title || !body) return;
  try {
    const tokenSnap = await appInstance.database().ref('users/' + uid + '/fcmTokens').once('value');
    const tokensObj = tokenSnap.val();
    if (!tokensObj || typeof tokensObj !== 'object') return;

    const entries = Object.entries(tokensObj).filter(([, val]) => val && val.token);
    if (entries.length === 0) return;

    const baseUrl = getStoreBaseUrl(appInstance);
    const targetUrl = opts.url || '/usuario.html';
    const fullLink = targetUrl.startsWith('http') ? targetUrl : (baseUrl + targetUrl);

    await Promise.allSettled(entries.map(async ([safeKey, val]) => {
      try {
        await appInstance.messaging().send({
          token: val.token,
          notification: { title: String(title), body: String(body) },
          webpush: {
            notification: {
              title: String(title),
              body: String(body),
              icon: baseUrl + '/img/favicon-192.png',
              badge: baseUrl + '/img/favicon-32.png',
              tag: opts.tag || 'accesplay-order',
              vibrate: [200, 100, 200]
            },
            fcmOptions: { link: fullLink }
          },
          data: {
            url: targetUrl,
            tag: opts.tag || 'accesplay-order',
            title: String(title),
            body: String(body)
          }
        });
      } catch (err) {
        if (err && (err.code === 'messaging/registration-token-not-registered' || err.code === 'messaging/invalid-registration-token')) {
          await appInstance.database().ref('users/' + uid + '/fcmTokens/' + safeKey).remove().catch(() => {});
        } else {
          console.warn(`[Push] Error enviando FCM a ${uid}:`, err && err.message ? err.message : err);
        }
      }
    }));
  } catch (err) {
    console.warn(`[Push] Error leyendo fcmTokens de ${uid}:`, err && err.message ? err.message : err);
  }
}

async function notifyAndPushUser(appInstance, uid, { title, body, type = 'order', url = '/usuario.html', tag = 'accesplay-order' }) {
  if (!appInstance || !uid || !title || !body) return;
  await appInstance.database().ref('users/' + uid + '/notifications').push({
    title,
    body,
    type,
    timestamp: new Date().toISOString(),
    read: false
  });
  await sendPushFromBot(appInstance, uid, title, body, { url, tag });
}

// ========================================
// 3. CONFIGURAR LOS 3 BOTS DE TELEGRAM
// ========================================
const bots = {
  CandyStore: {
    bot: new TelegramBot(process.env.CANDYSTORE_BOT_TOKEN, { polling: false }),
    chatId: process.env.CANDYSTORE_CHAT_ID,
    emoji: '🍬',
    adminUrl: 'https://candystore-zeta.vercel.app/admin'
  },
  RecargaShark: {
    bot: new TelegramBot(process.env.RECARGASHARK_BOT_TOKEN || '8515103558:AAFMRrUiYRna3PbEbZogrIA-i7vIls0clbY', { polling: false }),
    chatId: process.env.RECARGASHARK_CHAT_ID || '6012452103',
    emoji: '🦈',
    adminUrl: 'https://admin.recargashark.com/admin'
  },
  AccessPlay: {
    bot: new TelegramBot(process.env.ACCESSPLAY_BOT_TOKEN, { polling: false }),
    chatId: process.env.ACCESSPLAY_CHAT_ID,
    emoji: '🎮',
    adminUrl: 'https://www.accesplay.com/admin'
  }
};

console.log('✅ Bots de Telegram configurados.');

// ========================================
// 3.5 VIP DESCUENTOS & PUNTOS (Replica de data.js para el bot)
// ========================================
// NOTA: El cashback fue reemplazado por REBAJAS DIRECTAS en tienda según nivel VIP.
// El robot ya no entrega saldo de cashback, solo acumula totalSpent y asigna AccessPoints.
const VIP_TIERS = [
  { max: 1, name: 'Novato', discount: 0, cashback: 0 },
  { max: 20, name: 'BRONCE I', discount: 0.2, cashback: 0 },
  { max: 40, name: 'BRONCE II', discount: 0.4, cashback: 0 },
  { max: 60, name: 'BRONCE III', discount: 0.6, cashback: 0 },
  { max: 80, name: 'BRONCE IV', discount: 0.8, cashback: 0 },
  { max: 100, name: 'BRONCE V', discount: 1.0, cashback: 0 },
  { max: 120, name: 'PLATA I', discount: 1.2, cashback: 0 },
  { max: 140, name: 'PLATA II', discount: 1.4, cashback: 0 },
  { max: 160, name: 'PLATA III', discount: 1.6, cashback: 0 },
  { max: 180, name: 'PLATA IV', discount: 1.8, cashback: 0 },
  { max: 200, name: 'PLATA V', discount: 2.0, cashback: 0 },
  { max: 220, name: 'ORO I', discount: 2.2, cashback: 0 },
  { max: 240, name: 'ORO II', discount: 2.4, cashback: 0 },
  { max: 260, name: 'ORO III', discount: 2.6, cashback: 0 },
  { max: 280, name: 'ORO IV', discount: 2.8, cashback: 0 },
  { max: 300, name: 'ORO V', discount: 3.0, cashback: 0 },
  { max: 320, name: 'DIAMANTE I', discount: 3.2, cashback: 0 },
  { max: 340, name: 'DIAMANTE II', discount: 3.4, cashback: 0 },
  { max: 360, name: 'DIAMANTE III', discount: 3.6, cashback: 0 },
  { max: 380, name: 'DIAMANTE IV', discount: 3.8, cashback: 0 },
  { max: Infinity, name: 'DIAMANTE V', discount: 4.0, cashback: 0 }
];

function getVipLevel(spent) {
  for (let i = 0; i < VIP_TIERS.length; i++) {
    if (spent < VIP_TIERS[i].max) {
      return { name: VIP_TIERS[i].name, discount: VIP_TIERS[i].discount, cashback: 0 };
    }
  }
  return { name: 'DIAMANTE V', discount: 4.0, cashback: 0 };
}

/**
 * Aplica puntos AccessPoints y cashback VIP al usuario cuando un pedido es completado.
 * Replica exactamente la lógica de updateOrderStatus en data.js del frontend.
 * Solo se aplica a compras de productos (no wallet-recharge) y usuarios no-revendedores.
 */
async function applyVipRewards(orderData, appInstance, storeName) {
  try {
    // Solo aplicar a compras de productos (no recargas de monedero ni canjes de PIN)
    if (!orderData.userId || orderData.productType === 'wallet-recharge' || orderData.paymentMethodId === 'pin-redemption') return;

    const price = parseFloat(orderData.priceUsd || 0);
    if (price <= 0) return;

    const userRef = appInstance.database().ref('users/' + orderData.userId);
    const userSnap = await userRef.once('value');
    const userData = userSnap.val();
    if (!userData) return;

    const role = userData.role || 'cliente';
    if (role === 'revendedor') return;

    // 1. Calcular puntos AccessPoints
    let earnedPoints = 0;
    if (price < 5) earnedPoints = 2;
    else if (price <= 12) earnedPoints = 4;
    else earnedPoints = 7;

    // 2. Calcular nuevo totalSpent (para progreso de nivel VIP)
    const currentSpent = parseFloat(userData.totalSpent || 0);
    const newSpent = currentSpent + price;

    // NOTA: El cashback al monedero está DESACTIVADO.
    // La rebaja ahora se aplica directamente sobre el precio en tienda al momento de la compra.

    // 3. Aplicar puntos y totalSpent con transacción atómica
    await userRef.transaction(current => {
      if (current === null) return current;

      current.totalSpent = (parseFloat(current.totalSpent) || 0) + price;
      current.points = (current.points || 0) + earnedPoints;

      return current;
    });

    console.log(`🎯 [${storeName}] VIP progreso aplicado a ${orderData.userId}: +${earnedPoints} PTS, nuevo totalSpent=$${newSpent.toFixed(2)} (Cashback desactivado - Descuento directo en tienda)`);

    // 5. Lógica de Comisión para Influencers
    if (orderData.discountCode) {
      const discountsSnap = await appInstance.database().ref('discounts').once('value');
      const discounts = discountsSnap.val();
      if (discounts) {
        const discountObj = Object.values(discounts).find(d => d.code === orderData.discountCode);
        if (discountObj && discountObj.influencerUid && discountObj.commissionRate > 0) {
          const commissionUsd = price * (discountObj.commissionRate / 100);
          const commissionPoints = Math.floor(commissionUsd * 100);
          if (commissionPoints > 0) {
             await appInstance.database().ref('users/' + discountObj.influencerUid + '/points').transaction(current => (current || 0) + commissionPoints);
             console.log(`🌟 [${storeName}] Influencer ${discountObj.influencerUid} recibió ${commissionPoints} PTS por comisión del cupón ${orderData.discountCode}`);
          }
        }
      }
    }
  } catch (e) {
    console.error(`❌ [${storeName}] Error aplicando VIP rewards para #${orderData.id}:`, e.message);
  }
}

// --- NUEVA LÓGICA AGREGADA PARA REFERIDOS Y RECARGAS DE MONEDERO ---
async function applyWalletAndReferralRewards(orderData, appInstance, storeName) {
  try {
    // Los canjes de PIN son premios/regalos, no aplican para monedero ni referidos
    if (!orderData.userId || orderData.paymentMethodId === 'pin-redemption') return;
    const db = appInstance.database();
    const price = parseFloat(orderData.priceUsd || 0);

    // 1. Lógica de Recarga de Monedero
    if (orderData.productType === 'wallet-recharge') {
      await db.ref('users/' + orderData.userId + '/wallet').transaction(current => {
        return (parseFloat(current) || 0) + price;
      });
      await db.ref('users/' + orderData.userId + '/transactions').push({
        id: Date.now().toString(),
        type: 'deposit',
        amount: price,
        description: 'Recarga de monedero aprobada (Bot)',
        date: Date.now()
      });
      console.log(`💰 [${storeName}] Recarga de monedero de $${price} aplicada al usuario ${orderData.userId}`);
    }

    // 2. Lógica de Referidos (Aplica tanto a recargas como a compras)
    const userSnap = await db.ref('users/' + orderData.userId).once('value');
    const p = userSnap.val() || {};
    if (p.referredBy) {
      const refQuerySnap = await db.ref('users').orderByChild('referralCode').equalTo(p.referredBy).once('value');
      if (refQuerySnap.exists()) {
        const referrerUid = Object.keys(refQuerySnap.val())[0];
        const referrerData = refQuerySnap.val()[referrerUid];
        
        const referrerRole = referrerData.role || 'cliente';
        if (referrerRole === 'cliente' || referrerRole === 'influencer' || referrerRole === 'partner') {
          const maxReferrals = (referrerRole === 'influencer' || referrerRole === 'partner') ? (referrerData.referralLimit || 100) : 10;
          let refCount = referrerData.referralsCount || 0;
          let referrerReward = 0;
          let isFirst = false;

          if (!p.hasMadeFirstPurchase) {
            if (refCount >= maxReferrals) {
              await db.ref('users/' + orderData.userId).update({ referredBy: null, hasMadeFirstPurchase: true });
              return;
            }
            referrerReward = 12;
            isFirst = true;
            await db.ref('users/' + orderData.userId).update({ hasMadeFirstPurchase: true });
          } else {
            let baseReward = referrerRole === 'partner' ? 3 : 2;
            if (price >= 2) referrerReward = baseReward;
            else referrerReward = 1;
          }

          if (referrerReward > 0) {
            if (isFirst) refCount++;
            
            await db.ref('users/' + referrerUid).transaction(refUser => {
              if (refUser === null) return refUser;
              refUser.points = (refUser.points || 0) + referrerReward;
              refUser.referralsCount = isFirst ? (refUser.referralsCount || 0) + 1 : (refUser.referralsCount || 0);
              refUser.referralsEarnedPoints = (refUser.referralsEarnedPoints || 0) + referrerReward;
              if (referrerRole === 'influencer' && (refUser.referralsCount || 0) >= 100) {
                refUser.role = 'partner';
              }
              return refUser;
            });

            await db.ref('users/' + referrerUid + '/transactions').push({
              id: Date.now().toString(),
              type: 'deposit',
              amount: 0,
              description: `Bono referido (${p.name || 'Amigo'} / Bot): +${referrerReward} PTS`,
              date: Date.now()
            });
            console.log(`👥 [${storeName}] Referido aplicado para ${referrerUid}: +${referrerReward} PTS`);
          }
        }
      }
    }
  } catch (e) {
    console.error(`❌ [${storeName}] Error en applyWalletAndReferralRewards para #${orderData.id}:`, e.message);
  }
}
// -------------------------------------------------------------------

// ========================================
// 4. FUNCIONES AUXILIARES (DESCARGA DE IMAGEN Y OCR)
// ========================================

// Función para descargar imagen a un buffer temporal (ahora soporta Base64)
async function getImageBuffer(screenshotStr) {
  if (!screenshotStr) return null;

  // Si es un string Base64 (data:image/jpeg;base64,...)
  if (screenshotStr.startsWith('data:image')) {
    const base64Data = screenshotStr.replace(/^data:image\/\w+;base64,/, "");
    return Buffer.from(base64Data, 'base64');
  }

  // Si es una URL HTTP normal
  if (screenshotStr.startsWith('http')) {
    return new Promise((resolve, reject) => {
      const download = (url) => {
        const protocol = url.startsWith('https') ? require('https') : require('http');
        protocol.get(url, (response) => {
          // Seguir redirecciones (301, 302, 303, 307, 308)
          if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
            return download(response.headers.location);
          }
          if (response.statusCode !== 200) {
            return reject(new Error('Falló la descarga de la imagen. Status: ' + response.statusCode));
          }
          const data = [];
          response.on('data', (chunk) => data.push(chunk));
          response.on('end', () => resolve(Buffer.concat(data)));
        }).on('error', reject);
      };
      download(screenshotStr);
    });
  }

  return null;
}

// Función para extraer números de referencia usando Tesseract
async function performOCR(imageBuffer) {
  console.log('🔍 Iniciando lectura OCR...');
  try {
    // PREPROCESAMIENTO DE IMAGEN PARA MEJORAR OCR
    console.log('🖼️ Procesando imagen para mejorar legibilidad...');
    const image = await Jimp.read(imageBuffer);
    
    // Escalar la imagen x2 y ponerla en escala de grises
    image.scale(2).greyscale();
    
    // Calcular la luminancia promedio para detectar si es Dark Mode
    let totalLum = 0;
    const width = image.bitmap.width;
    const height = image.bitmap.height;
    
    image.scan(0, 0, width, height, function(x, y, idx) {
      totalLum += this.bitmap.data[idx + 0];
    });
    const avgLum = totalLum / (width * height);
    
    // Si la imagen es oscura (ej. Banesco Dark Mode), aplicar filtro adaptativo
    if (avgLum < 120) {
      console.log(`[OCR] Detectado Dark Mode (Luminancia: ${avgLum.toFixed(2)}). Aplicando filtro adaptativo...`);
      image.scan(0, 0, width, height, function(x, y, idx) {
        const lum = this.bitmap.data[idx + 0];
        // Medir distancia desde el color de fondo (luminancia promedio)
        const dist = Math.abs(lum - avgLum);
        
        // Convertir fondo a Blanco (255) y textos (blanco o negro) a Negro (0)
        let new_lum = 255 - (dist * 3.5);
        if (new_lum < 0) new_lum = 0;
        if (new_lum > 255) new_lum = 255;
        
        this.bitmap.data[idx + 0] = new_lum;
        this.bitmap.data[idx + 1] = new_lum;
        this.bitmap.data[idx + 2] = new_lum;
      });
    } else {
      // Light Mode normal (ej. BDV)
      console.log(`[OCR] Detectado Light Mode (Luminancia: ${avgLum.toFixed(2)}). Aplicando contraste estándar...`);
      image.contrast(0.2).normalize();
    }

    // Obtener el nuevo buffer procesado
    const processedBuffer = await image.getBufferAsync(Jimp.MIME_JPEG);

    const worker = await Tesseract.createWorker('spa');
    const { data: { text } } = await worker.recognize(processedBuffer);
    await worker.terminate();

    console.log('📝 Texto extraído por OCR:\n', text);

    // Normalizar texto (minúsculas y sin acentos básicos)
    let normalizedText = text.toLowerCase()
      .replace(/[áäâà]/g, 'a').replace(/[éëêè]/g, 'e').replace(/[íïîì]/g, 'i')
      .replace(/[óöôò]/g, 'o').replace(/[úüûù]/g, 'u');

    // Corregir errores comunes de OCR en números (o -> 0, i/l -> 1, s -> 5, b -> 8) si están pegados a otros números
    normalizedText = normalizedText
      .replace(/(?<=\d)o|o(?=\d)/g, '0')
      .replace(/(?<=\d)[il]|[il](?=\d)/g, '1')
      .replace(/(?<=\d)s|s(?=\d)/g, '5')
      .replace(/(?<=\d)z|z(?=\d)/g, '2')
      .replace(/(?<=\d)b|b(?=\d)/g, '8')
      .replace(/(?<=\d)g|g(?=\d)/g, '9');

    // Expresión regular mejorada para bancos (incluye recibo, comprobante, transaccion)
    // Se cambia a \d{5,25} para EVITAR capturar años (ej. 2024, 2026) que tienen 4 dígitos
    const keywordRegex = /(?:referencia|ref\.|ref|recibo|comprobante|transaccion|aprobacion|numero\s+de\s+operacion|operacion|tipo\s+de\s+operacion|numero\s+de\s+referencia|id\s+de\s+orden)[\s\S]{0,35}?(\d{5,25})/gi;
    
    let ocrNumbers = [];
    let match;
    
    // Buscar todas las coincidencias
    while ((match = keywordRegex.exec(normalizedText)) !== null) {
      ocrNumbers.push(match[1]);
    }

    // Eliminar duplicados si hay varios
    if (ocrNumbers.length > 0) {
      ocrNumbers = [...new Set(ocrNumbers)];
    } else {
      console.log('⚠️ Palabras clave no encontradas. (Fuerza bruta desactivada por seguridad)');
    }

    console.log('✅ OCR Terminado. Referencias encontradas:', ocrNumbers);
    return ocrNumbers;
  } catch (error) {
    console.error('❌ Error en OCR:', error);
    return [];
  }
}

// ========================================
// 4.3 PARSEO DE NOTIFICACIONES BANCARIAS (BDV)
// ========================================

/**
 * Parsea el texto de una notificación del Banco de Venezuela (BDV).
 * Soporta 3 formatos:
 *   1. PagomovilBDV: "Recibiste un PagomovilBDV por Bs.874,00 del 0414-1649377 Ref: 924138321095 ..."
 *   2. Transferencia otros bancos: "Recibiste una transferencia de otros bancos de NOMBRE por Bs. 873,60 bajo el número de operación 00516851."
 *   3. Transferencia BDV: "Recibiste una transferencia BDV de NOMBRE por Bs.2.345,00 bajo el numero de operacion 059133209947"
 *
 * @param {string} title - Título de la notificación (ej: "PagomovilBDV recibido")
 * @param {string} text  - Cuerpo de la notificación
 * @returns {{ ref: string, amountBs: number, type: string, name: string|null, phone: string|null } | null}
 */
function parseBankNotification(title, text) {
  if (!text) return null;

  // Limpiar comillas que a veces envuelven el texto de transferencias BDV
  const cleanText = text.replace(/^["']|["']$/g, '').trim();
  const titleLower = (title || '').toLowerCase();

  // ── Formato 1: PagomovilBDV (con número de teléfono) ──
  // "Recibiste un PagomovilBDV por Bs.874,00 del 0414-1649377 Ref: 924138321095 en fecha ..."
  if ((titleLower.includes('pagomovil') || cleanText.toLowerCase().includes('pagomovilbdv')) && cleanText.match(/del\s+([\d-]+)/i)) {
    const amountMatch = cleanText.match(/por\s+Bs\.?\s*([\d.,]+)/i);
    const phoneMatch = cleanText.match(/del\s+([\d-]+)/i);
    const refMatch = cleanText.match(/Ref:\s*(\d+)/i);

    if (amountMatch && refMatch) {
      return {
        ref: refMatch[1].trim(),
        amountBs: parseBsAmount(amountMatch[1]),
        type: 'pagomovil',
        name: null,
        phone: phoneMatch ? phoneMatch[1].trim() : null
      };
    }
  }

  // ── Formato 2: Transferencia de otros bancos ──
  // "Recibiste una transferencia de otros bancos de NOMBRE por Bs. 873,60 bajo el número de operación 00516851."
  if (titleLower.includes('otros bancos') || cleanText.toLowerCase().includes('transferencia de otros bancos')) {
    const match = cleanText.match(/transferencia de otros bancos de\s+(.+?)\s+por\s+Bs\.?\s*([\d.,]+)\s+bajo\s+(?:el\s+)?n[uú]mero\s+de\s+operaci[oó]n\s+(\d+)/i);
    if (match) {
      return {
        ref: match[3].trim(),
        amountBs: parseBsAmount(match[2]),
        type: 'transferencia_otros',
        name: match[1].trim(),
        phone: null
      };
    }
  }

  // ── Formato 3: Transferencia BDV o PagomovilBDV (con nombre) ──
  // Transferencia: "Recibiste una transferencia BDV de NOMBRE por Bs.2.345,00 bajo el numero de operacion 059133209947"
  // Pagomovil: "Recibiste un PagomovilBDV de FRANCIS DEL PEREZ VELASQUEZ por Bs.4.789,98  bajo el numero de operacion 007200396665"
  if (cleanText.toLowerCase().includes('transferencia bdv') || cleanText.toLowerCase().includes('pagomovilbdv')) {
    const match = cleanText.match(/(?:transferencia\s+BDV|PagomovilBDV)\s+de\s+(.+?)\s+por\s+Bs\.?\s*([\d.,]+)\s+bajo\s+(?:el\s+)?n[uú]mero\s+de\s+operaci[oó]n\s+(\d+)/i);
    if (match) {
      const isPagomovil = cleanText.toLowerCase().includes('pagomovilbdv');
      return {
        ref: match[3].trim(),
        amountBs: parseBsAmount(match[2]),
        type: isPagomovil ? 'pagomovil' : 'transferencia_bdv',
        name: match[1].trim(),
        phone: null
      };
    }
  }

  // ── No reconocido ──
  return null;
}

/**
 * Convierte un string de monto en Bs venezolano a número.
 * Maneja formatos como: "874,00", "2.345,00", "873,60", "460.621,98"
 * En Venezuela: punto = separador de miles, coma = decimales.
 */
function parseBsAmount(amountStr) {
  if (!amountStr) return 0;
  // Quitar puntos de miles, reemplazar coma decimal por punto
  const cleaned = amountStr.replace(/\./g, '').replace(',', '.');
  const num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
}

// ========================================
// 4.5 SISTEMA ANTI-XSS Y LIMPIEZA AUTOMÁTICA
// ========================================

// Patrones sospechosos que indican inyección XSS / ataques
const XSS_PATTERNS = [
  /<script/i,
  /javascript\s*:/i,
  /on(?:error|load|click|mouseover|focus|blur)\s*=/i,
  /eval\s*\(/i,
  /document\./i,
  /window\./i,
  /\.src\s*=/i,
  /fetch\s*\(/i,
  /XMLHttpRequest/i,
  /\.cookie/i,
  /atob\s*\(/i,
  /btoa\s*\(/i,
  /String\.fromCharCode/i,
  /\balert\s*\(/i,
  /\bprompt\s*\(/i,
  /\bconfirm\s*\(/i,
  /getIdToken/i,
  /\.auth\(\)/i,
  /webhook\./i,
  /new\s+Image\s*\(/i,
  /encodeURIComponent/i,
  /<img[^>]+onerror/i,
  /<iframe/i,
  /<svg[^>]+onload/i
];

/**
 * Detecta si un pedido contiene payloads XSS/inyección en cualquiera de sus campos de texto.
 * Revisa: gameId, playerName, customerContact, accountEmail, productName, packageLabel, adminNote
 */
function isSuspiciousOrder(order) {
  if (!order) return false;
  const fieldsToCheck = [
    order.gameId, order.playerName, order.customerContact,
    order.accountEmail, order.productName, order.packageLabel,
    order.adminNote, order.id, order.groupPurchaseId
  ];
  for (const field of fieldsToCheck) {
    if (!field || typeof field !== 'string') continue;
    for (const pattern of XSS_PATTERNS) {
      if (pattern.test(field)) return true;
    }
  }
  return false;
}

/**
 * Limpieza automática al iniciar: busca y elimina pedidos con IDs tipo XSS
 * o contenido malicioso de las 3 bases de datos.
 */
async function cleanupMaliciousOrders() {
  console.log('\n🧹 Iniciando limpieza de pedidos maliciosos (XSS)...');
  const stores = [
    { name: 'CandyStore', app: candyStoreApp },
    { name: 'RecargaShark', app: recargaSharkApp },
    { name: 'AccessPlay', app: accessPlayApp }
  ];

  let totalDeleted = 0;

  for (const store of stores) {
    try {
      const ordersRef = store.app.database().ref('orders');
      const snapshot = await ordersRef.once('value');
      const allOrders = snapshot.val();
      if (!allOrders) continue;

      const toDelete = [];
      for (const [orderId, orderData] of Object.entries(allOrders)) {
        // Criterio 1: El ID contiene "XSS" (pedidos de test)
        const hasXssId = /xss/i.test(orderId);
        // Criterio 2: El contenido tiene payloads maliciosos
        const hasMaliciousContent = isSuspiciousOrder(orderData);

        if (hasXssId || hasMaliciousContent) {
          toDelete.push(orderId);
        }
      }

      if (toDelete.length > 0) {
        console.log(`🚨 [${store.name}] Encontrados ${toDelete.length} pedidos maliciosos. Eliminando...`);
        const updates = {};
        for (const id of toDelete) {
          updates[id] = null; // null = eliminar en Firebase
          console.log(`   🗑️ Eliminando: #${id}`);
        }
        await ordersRef.update(updates);
        totalDeleted += toDelete.length;
        console.log(`✅ [${store.name}] ${toDelete.length} pedidos maliciosos eliminados.`);
      } else {
        console.log(`✅ [${store.name}] Limpio. No se encontraron pedidos maliciosos.`);
      }
    } catch (err) {
      console.error(`❌ [${store.name}] Error durante limpieza:`, err.message);
    }
  }

  console.log(`🧹 Limpieza completada. Total eliminados: ${totalDeleted}\n`);
  return totalDeleted;
}

// ========================================
// 5. PROCESAMIENTO PRINCIPAL DE PEDIDOS
// ========================================

const pendingOrderIds = new Set();
const processingLocks = new Set(); // Candado anti-duplicados

// Sistema de Cola (Queue) para procesar de 1 en 1 y no saturar la memoria RAM
class PromiseQueue {
  constructor(concurrency = 1) {
    this.concurrency = concurrency;
    this.running = 0;
    this.queue = [];
  }
  add(task) {
    return new Promise((resolve, reject) => {
      this.queue.push(async () => {
        try { resolve(await task()); } 
        catch (err) { reject(err); }
      });
      this.dequeue();
    });
  }
  dequeue() {
    if (this.running >= this.concurrency || this.queue.length === 0) return;
    this.running++;
    const task = this.queue.shift();
    task().finally(() => {
      this.running--;
      this.dequeue();
    });
  }
}
function isReferenceMatch(refA, refB) {
  if (!refA || !refB) return false;
  const a = String(refA).trim();
  const b = String(refB).trim();
  if (a === b) return true;
  
  // Si uno de los dos es un sufijo del otro, PERO tiene al menos 4 dígitos
  if (a.length >= 4 && b.endsWith(a)) return true;
  if (b.length >= 4 && a.endsWith(b)) return true;

  // Levenshtein Distance para permitir errores menores de OCR
  function getEditDistance(s1, s2) {
    if (s1.length === 0) return s2.length;
    if (s2.length === 0) return s1.length;
    let matrix = [];
    for (let i = 0; i <= s2.length; i++) matrix[i] = [i];
    for (let j = 0; j <= s1.length; j++) matrix[0][j] = j;
    for (let i = 1; i <= s2.length; i++) {
      for (let j = 1; j <= s1.length; j++) {
        if (s2.charAt(i - 1) === s1.charAt(j - 1)) {
          matrix[i][j] = matrix[i - 1][j - 1];
        } else {
          matrix[i][j] = Math.min(matrix[i - 1][j - 1] + 1, Math.min(matrix[i][j - 1] + 1, matrix[i - 1][j] + 1));
        }
      }
    }
    return matrix[s2.length][s1.length];
  }

  // Solo comparar similitud si tienen longitudes parecidas (max 3 de dif)
  if (Math.abs(a.length - b.length) <= 3) {
    const distance = getEditDistance(a, b);
    // Permitir hasta 20% de errores (OCR se equivoca a veces en 1 o 2 números)
    // Para números de 12 dígitos, maxErrors = 2. Para 4 dígitos, maxErrors = 1.
    const maxErrors = Math.max(1, Math.floor(Math.max(a.length, b.length) * 0.2));
    if (distance <= maxErrors) return true;
  }
  
  return false;
}

function escapeTelegramHtml(text) {
  if (!text) return text;
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isValidGroupPurchaseId(groupId) {
  return typeof groupId === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(groupId);
}

function isLegitimateGroupSibling(baseOrder, candidateOrder) {
  if (!baseOrder || !candidateOrder) return false;
  if (!isValidGroupPurchaseId(baseOrder.groupPurchaseId) || candidateOrder.groupPurchaseId !== baseOrder.groupPurchaseId) {
    return false;
  }
  const baseUid = baseOrder.userId || null;
  const candUid = candidateOrder.userId || null;
  if (baseUid !== candUid) return false;

  // Coincidencia de captura / hash cuando ambos tienen imagen
  if (baseOrder.imageHash && candidateOrder.imageHash && baseOrder.imageHash !== candidateOrder.imageHash) {
    return false;
  }
  if (baseOrder.screenshot && candidateOrder.screenshot && baseOrder.screenshot !== candidateOrder.screenshot) {
    return false;
  }

  // Para invitados sin UID, exigir evidencia compartida (misma captura, hash o contacto)
  if (!baseUid) {
    const sharesProof =
      (baseOrder.screenshot && candidateOrder.screenshot === baseOrder.screenshot) ||
      (baseOrder.imageHash && candidateOrder.imageHash === baseOrder.imageHash) ||
      (baseOrder.customerContact && candidateOrder.customerContact === baseOrder.customerContact);
    if (!sharesProof) return false;
  }

  // Ventana máxima de 10 minutos entre órdenes del mismo lote
  if (baseOrder.createdAt && candidateOrder.createdAt) {
    const t1 = new Date(baseOrder.createdAt).getTime();
    const t2 = new Date(candidateOrder.createdAt).getTime();
    if (!isNaN(t1) && !isNaN(t2) && Math.abs(t1 - t2) > 10 * 60 * 1000) {
      return false;
    }
  }
  return true;
}

function getExpectedPaymentBs(order, siblingOrders = []) {
  const unitBs = Math.max(0, parseFloat(order?.priceBs || 0) || 0);
  const groupTotal = Math.max(1, Math.min(10, parseInt(order?.groupPurchaseTotal, 10) || 1));
  if (order && isValidGroupPurchaseId(order.groupPurchaseId) && groupTotal > 1) {
    const clientTotalBs = Math.max(0, parseFloat(order.groupTotalBs || 0) || 0);
    const multipliedBs = unitBs * groupTotal;
    const siblingsSumBs = (Array.isArray(siblingOrders) && siblingOrders.length > 0)
      ? unitBs + siblingOrders.reduce((sum, s) => sum + Math.max(0, parseFloat(s?.priceBs || 0) || 0), 0)
      : 0;
    return Math.max(clientTotalBs, multipliedBs, siblingsSumBs);
  }
  return unitBs;
}

function canReuseVaultEntryForGroup(vaultEntry, order) {
  if (!vaultEntry) return false;
  if (!vaultEntry.used) return true;
  if (!order || !isValidGroupPurchaseId(order.groupPurchaseId) || vaultEntry.matchedGroup !== order.groupPurchaseId) return false;
  if ((vaultEntry.matchedUserId || null) !== (order.userId || null)) return false;
  if (vaultEntry.matchedImageHash && order.imageHash && vaultEntry.matchedImageHash !== order.imageHash) return false;
  if (vaultEntry.matchedScreenshot && order.screenshot && vaultEntry.matchedScreenshot !== order.screenshot) return false;
  if (!order.userId) {
    const sharesProof =
      (vaultEntry.matchedScreenshot && order.screenshot === vaultEntry.matchedScreenshot) ||
      (vaultEntry.matchedImageHash && order.imageHash === vaultEntry.matchedImageHash) ||
      (vaultEntry.matchedContact && order.customerContact === vaultEntry.matchedContact);
    if (!sharesProof) return false;
  }
  const matchedOrders = vaultEntry.matchedOrders || {};
  if (matchedOrders[order.id]) return false;
  const maxAllowed = Math.max(1, Math.min(10, parseInt(vaultEntry.groupExpectedCount || order.groupPurchaseTotal || 1, 10) || 1));
  if (Object.keys(matchedOrders).length >= maxAllowed) return false;
  if (vaultEntry.timestamp && Math.abs(Date.now() - vaultEntry.timestamp) > 15 * 60 * 1000) return false;
  return true;
}

function buildOrderPendingMarkup(order, storeConfig) {
  const rows = [
    [
      { text: '✅ Aprobar', callback_data: `approve_${order.id}` },
      { text: '❌ Rechazar', callback_data: `reject_${order.id}` }
    ]
  ];
  const groupTotal = Math.max(1, Math.min(10, parseInt(order.groupPurchaseTotal, 10) || 1));
  if (isValidGroupPurchaseId(order.groupPurchaseId) && groupTotal > 1) {
    rows.push([
      { text: `✅✅ Aprobar Grupo (${groupTotal})`, callback_data: `approvegrp_${order.groupPurchaseId}` },
      { text: `❌❌ Rechazar Grupo`, callback_data: `rejectgrp_${order.groupPurchaseId}_${order.id}` }
    ]);
  }
  rows.push([{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]);
  return { inline_keyboard: rows };
}

const orderQueue = new PromiseQueue(1);

async function processNewOrder(orderId, storeName, appInstance, eventType) {
  const dbRef = appInstance.database().ref('orders/' + orderId);
  const snapshot = await dbRef.once('value');
  const order = snapshot.val();

  if (!order || order.botProcessed) return;

  // 🎰 RULETA: Si es premio completado (ya procesado), solo notificar y saltar
  // Si está pending, dejarlo pasar para que processApiTopupFromTelegram haga la recarga al juego
  if (order.type === 'roulette_prize' && order.status === 'completed') {
    if (storeName === 'AccessPlay' && eventType === 'child_added') {
      await notifyRouletteWinner(order, appInstance).catch(e =>
        console.error(`❌ [${storeName}] Error notificando ganador de ruleta #${orderId}:`, e)
      );
    }
    await dbRef.update({ botProcessed: true });
    return;
  }

  // 🛡️ FILTRO ANTI-XSS: Detectar y eliminar pedidos con payloads maliciosos
  if (/xss/i.test(orderId) || isSuspiciousOrder(order)) {
    console.log(`🚨 [Seguridad] Pedido MALICIOSO detectado: #${orderId}. Eliminando de la base de datos...`);
    await dbRef.remove();
    return;
  }

  // Filtrar pedidos antiguos (más de 6 horas) que no fueron procesados por el bot (para evitar spam en reinicios)
  if (order.createdAt) {
      const orderDate = new Date(order.createdAt).getTime();
      if (!isNaN(orderDate)) {
          const ageHours = (Date.now() - orderDate) / (1000 * 60 * 60);
          if (ageHours > 6) {
              console.log(`🛡️ [Filtro] Pedido antiguo #${orderId} detectado (${Math.round(ageHours)} hrs). Marcando silenciosamente.`);
              await dbRef.update({ botProcessed: true });
              return;
          }
      }
  }

  // Si tiene la captura, lo procesamos INMEDIATAMENTE
  if (order.screenshot) {
    if (pendingOrderIds.has(orderId)) {
      pendingOrderIds.delete(orderId);
    }
    orderQueue.add(() => executeProcess(order, storeName, dbRef));
    return;
  }

  // Si pagó con monedero, PIN o RULETA → procesamiento automático sin foto
  const isWallet = order.paymentMethodId === 'wallet'
    || order.paymentMethodId === 'pin-redemption'
    || order.paymentMethodId === 'roulette'   // 🎰 Premio ruleta → recarga directa al juego
    || (order.paymentMethodName && order.paymentMethodName.toLowerCase().includes('monedero'));
  const isAlreadyProcessed = order.status !== 'pending';

  if (isWallet || isAlreadyProcessed) {
    if (pendingOrderIds.has(orderId)) pendingOrderIds.delete(orderId);
    if (order.paymentMethodId === 'roulette') {
      console.log(`🎰 [${storeName}] Pedido RULETA #${orderId} — despachando recarga automática al juego (gameId: ${order.gameId}).`);
    } else if (isWallet) {
      console.log(`⚡ [${storeName}] Pedido #${orderId} pagado con Monedero/PIN. Añadiendo a la cola sin foto.`);
    } else {
      console.log(`⏩ [${storeName}] Pedido #${orderId} ya estaba en estado '${order.status}'. Añadiendo a la cola sin foto.`);
    }
    orderQueue.add(() => executeProcess(order, storeName, dbRef));
    return;
  }

  // ── CHECK DEL BAÚL DE PAGOS BANCARIOS (Solo AccessPlay, pedidos pending no-wallet) ──
  if (storeName === 'AccessPlay' && order.status === 'pending') {
    const orderRefs = [];
    if (Array.isArray(order.ocrNumbers)) orderRefs.push(...order.ocrNumbers.map(r => String(r).trim()));
    if (order.manualRef) orderRefs.push(String(order.manualRef).trim());

    if (orderRefs.length > 0) {
      try {
        const vaultRef = appInstance.database().ref('bank_vault');
        const vaultSnap = await vaultRef.once('value');
        const vaultData = vaultSnap.val();

        if (vaultData) {
          for (const [vaultKey, vaultEntry] of Object.entries(vaultData)) {
            if (!canReuseVaultEntryForGroup(vaultEntry, order)) continue;

            const vaultRefStr = String(vaultEntry.ref || '').trim();
            if (!vaultRefStr) continue;

            const refMatch = orderRefs.some(r => r === vaultRefStr);
            if (!refMatch) continue;

            // Verificar monto: nunca auto-aprobar si expectedBs <= 0; exigir >= 99% del total esperado
            const expectedBs = getExpectedPaymentBs(order);
            if (expectedBs <= 0) {
              console.warn(`🚨 [Seguridad] #${orderId} tiene expectedBs=${expectedBs} <= 0. Saltando auto-aprobación bancaria.`);
              continue;
            }
            const minAcceptable = expectedBs * 0.99; // 1% menos permitido
            if (vaultEntry.amountBs < minAcceptable) {
              console.log(`⚠️ [AccessPlay] Vault ref ${vaultRefStr} coincide con #${orderId} pero monto insuficiente: Banco=Bs.${vaultEntry.amountBs} vs Mínimo=Bs.${minAcceptable.toFixed(2)}`);
              continue;
            }

            // ¡Match! Pago adelantado encontrado
            console.log(`🏦✅ [AccessPlay] Pago adelantado encontrado en vault para pedido #${orderId} (Ref: ${vaultRefStr})`);

            // Marcar como usada en vault (y registrar grupo si es compra múltiple)
            if (!vaultEntry.used) {
              await vaultRef.child(vaultKey).update({
                used: true,
                matchedOrder: orderId,
                matchedGroup: isValidGroupPurchaseId(order.groupPurchaseId) ? order.groupPurchaseId : null,
                groupExpectedCount: Math.max(1, Math.min(10, parseInt(order.groupPurchaseTotal, 10) || 1)),
                matchedUserId: order.userId || null,
                matchedScreenshot: order.screenshot || null,
                matchedImageHash: order.imageHash || null,
                matchedContact: order.customerContact || null,
                matchedOrders: { [orderId]: true }
              });
            } else {
              await vaultRef.child(`${vaultKey}/matchedOrders/${orderId}`).set(true);
            }

            // Marcar botProcessed para que el flujo normal no lo procese también
            await dbRef.update({ botProcessed: true });

            // Auto-aprobar
            const bankInfo = {
              ref: vaultEntry.ref,
              amountBs: vaultEntry.amountBs,
              type: vaultEntry.type || 'desconocido',
              name: vaultEntry.name || null,
              phone: vaultEntry.phone || null
            };

            autoApproveOrder(orderId, 'AccessPlay', bankInfo).catch(e => {
              console.error(`❌ [AccessPlay] Error auto-aprobando desde vault para #${orderId}:`, e);
            });
            return; // Salir de processNewOrder, ya se encargó autoApproveOrder
          }
        }
      } catch(e) {
        console.error(`Error revisando bank_vault para #${orderId}:`, e);
      }
    }
  }

  // Si no tiene captura y es el primer aviso, implementamos el ciclo de búsqueda de 60 segundos
  if (eventType === 'child_added' && !pendingOrderIds.has(orderId)) {
    pendingOrderIds.add(orderId);
    console.log(`🔍 [${storeName}] Pedido #${orderId} registrado. Buscando foto en Storage...`);
    
    const screenshotUrl = `https://firebasestorage.googleapis.com/v0/b/accesplay-8bf5d.firebasestorage.app/o/orders_screenshots%2F${orderId}.jpg?alt=media`;
    let attempts = 0;
    const maxAttempts = order.manualRef ? 3 : 12; // Si puso ref manual, espera máx 15s. Sino 60s.
    
    const pollImage = async () => {
      try {
        // Añadir timestamp para evitar que Firebase guarde en caché el error "404 Not Found" (cache busting)
        const timestampedUrl = `${screenshotUrl}&t=${Date.now()}`;
        const imageBuffer = await getImageBuffer(timestampedUrl);
        
        if (imageBuffer && pendingOrderIds.has(orderId)) {
          pendingOrderIds.delete(orderId);
          console.log(`✅ [${storeName}] Foto encontrada para #${orderId} (Intento ${attempts + 1}). Añadiendo a la cola...`);
          const currentSnap = await dbRef.once('value');
          const currentOrder = currentSnap.val();
          if (currentOrder) {
            currentOrder.screenshot = timestampedUrl;
            orderQueue.add(() => executeProcess(currentOrder, storeName, dbRef, imageBuffer));
          }
        }
      } catch (e) {
        attempts++;
        if (attempts >= maxAttempts) {
          if (pendingOrderIds.has(orderId)) {
            pendingOrderIds.delete(orderId);
            console.log(`⚠️ [${storeName}] Expiró el tiempo de espera (1 minuto) para #${orderId}. Procesando sin foto.`);
            const currentSnap = await dbRef.once('value');
            const currentOrder = currentSnap.val();
            if (currentOrder) {
              currentOrder.screenshot = null;
              orderQueue.add(() => executeProcess(currentOrder, storeName, dbRef));
            }
          }
        } else {
          // Volver a intentar en 5 segundos
          setTimeout(pollImage, 5000);
        }
      }
    };
    
    pollImage();
  }
}

async function executeProcess(order, storeName, dbRef, preFetchedBuffer = null) {
  // Candado de seguridad supremo para evitar duplicados
  if (processingLocks.has(order.id)) {
    console.log(`🛡️ [Seguridad] Se bloqueó un intento de procesamiento duplicado para #${order.id}`);
    return;
  }
  processingLocks.add(order.id);

  console.log(`\n🔔 [${storeName}] Procesando pedido definitivo: #${order.id}`);
  
  // Refrescar estado justo antes de enviar a Telegram (por si el frontend lo auto-completó)
  const freshSnap = await dbRef.once('value');
  const freshOrder = freshSnap.val();
  if (freshOrder) {
    order = freshOrder;
  }

  await dbRef.update({ botProcessed: true });

  let ocrResult = [];
  let imageBuffer = preFetchedBuffer;

  if (!imageBuffer && order.screenshot) {
    try {
      console.log(`🖼️ Analizando imagen para #${order.id}...`);
      imageBuffer = await getImageBuffer(order.screenshot);
    } catch (e) {
      console.error('❌ Error descargando la imagen:', e.message);
    }
  }
  
  let duplicateOrders = [];
  let siblingOrders = [];
  let siblingOrdersData = [];
  let exifrWarning = '';

  if (imageBuffer) {
    try {
      const exifrData = await exifr.parse(imageBuffer).catch(() => null);
      if (exifrData) {
        const software = (exifrData.Software || exifrData.CreatorTool || exifrData.ProcessingSoftware || '').toLowerCase();
        if (software.includes('photoshop') || software.includes('canva') || software.includes('picsart') || software.includes('illustrator') || software.includes('paint')) {
          exifrWarning = `⚠️ ALERTA: Imagen posiblemente editada con ${exifrData.Software || exifrData.CreatorTool}`;
        }
      }
    } catch(e) {}

    try {
      ocrResult = await performOCR(imageBuffer);
    } catch (e) {
      console.error('❌ Error OCR:', e.message);
    }
  }

  // Combinar referencias del OCR con las enviadas desde el frontend o ingresadas manualmente
  let finalOcrNumbers = [...ocrResult];
  if (Array.isArray(order.ocrNumbers)) {
    order.ocrNumbers.forEach(num => {
      if (num && !finalOcrNumbers.includes(String(num).trim())) {
        finalOcrNumbers.push(String(num).trim());
      }
    });
  }
  if (order.manualRef && !finalOcrNumbers.includes(String(order.manualRef).trim())) {
    finalOcrNumbers.push(String(order.manualRef).trim());
  }

  if (finalOcrNumbers.length > 0) {
    await dbRef.update({ ocrNumbers: finalOcrNumbers });

    // Buscar si esta referencia ya existe en otros pedidos (últimos 150 pedidos)
    // Se ejecuta antes de bank_vault para tener los hermanos validados y calcular el monto grupal real
    try {
      const snap = await dbRef.parent.orderByChild('createdAt').limitToLast(150).once('value');
      const allOrders = snap.val() || {};
      for (const [key, oldOrder] of Object.entries(allOrders)) {
        if (key === order.id) continue;
        // Misma compra múltiple legítima (mismo UID, captura/contacto y ventana temporal): NO es fraude
        if (isLegitimateGroupSibling(order, oldOrder)) {
          siblingOrders.push(key);
          siblingOrdersData.push(oldOrder);
          continue;
        }
        if (oldOrder.ocrNumbers && Array.isArray(oldOrder.ocrNumbers)) {
           const hasDuplicate = finalOcrNumbers.some(num => oldOrder.ocrNumbers.includes(num));
           if (hasDuplicate) {
             duplicateOrders.push(key);
           }
        }
      }
    } catch (e) {
      console.error('Error buscando duplicados:', e);
    }
    
    // ── Revisar bank_vault usando los números del OCR ──
    if (global.isAutomationEnabled && storeName === 'AccessPlay' && order.status === 'pending' && order.paymentMethodId !== 'wallet') {
      try {
        const expectedBs = getExpectedPaymentBs(order, siblingOrdersData);
        if (expectedBs <= 0) {
          console.warn(`🚨 [Seguridad] #${order.id} tiene expectedBs=${expectedBs} <= 0. Se omite auto-aprobación bancaria.`);
        } else {
          const vaultBaseRef = storeApps[storeName].database().ref('bank_vault');
          const unusedSnap = await vaultBaseRef.orderByChild('used').equalTo(false).once('value');
          let vaultEntries = unusedSnap.val() || {};

          let matchedVault = null;
          for (const [vaultKey, vaultEntry] of Object.entries(vaultEntries)) {
            const vaultRefStr = String(vaultEntry.ref || '').trim();
            if (finalOcrNumbers.some(ocrRef => isReferenceMatch(vaultRefStr, ocrRef))) {
              matchedVault = { vaultKey, vaultEntry, vaultRefStr };
              break;
            }
          }

          // Si es parte de una compra múltiple válida (groupPurchaseId), revisar si un hermano ya usó la entrada del baúl
          if (!matchedVault && isValidGroupPurchaseId(order.groupPurchaseId)) {
            const allVaultSnap = await vaultBaseRef.once('value');
            const allVaultEntries = allVaultSnap.val() || {};
            for (const [vaultKey, vaultEntry] of Object.entries(allVaultEntries)) {
              if (!canReuseVaultEntryForGroup(vaultEntry, order)) continue;
              const vaultRefStr = String(vaultEntry.ref || '').trim();
              if (finalOcrNumbers.some(ocrRef => isReferenceMatch(vaultRefStr, ocrRef))) {
                matchedVault = { vaultKey, vaultEntry, vaultRefStr };
                break;
              }
            }
          }

          if (matchedVault) {
            const { vaultKey, vaultEntry, vaultRefStr } = matchedVault;
            console.log(`🏦✅ [AccessPlay] Pago encontrado en vault (tras OCR) para pedido #${order.id} (Ref: ${vaultRefStr})`);

            const minAcceptable = expectedBs * 0.99; // Tolerancia 1%

            const bankInfo = {
              ref: vaultEntry.ref,
              amountBs: vaultEntry.amountBs,
              type: vaultEntry.type || 'desconocido',
              name: vaultEntry.name || null,
              phone: vaultEntry.phone || null
            };

            const isInsufficient = !!vaultEntry.rejectedReason || vaultEntry.amountBs < minAcceptable;

            // Marcar como usada (o vincular este hermano al grupo ya verificado)
            if (!vaultEntry.used) {
              await vaultBaseRef.child(vaultKey).update({
                used: true,
                matchedOrder: order.id,
                matchedGroup: isValidGroupPurchaseId(order.groupPurchaseId) ? order.groupPurchaseId : null,
                groupExpectedCount: Math.max(1, Math.min(10, parseInt(order.groupPurchaseTotal, 10) || 1)),
                matchedUserId: order.userId || null,
                matchedScreenshot: order.screenshot || null,
                matchedImageHash: order.imageHash || null,
                matchedContact: order.customerContact || null,
                matchedOrders: { [order.id]: true },
                rejectedReason: isInsufficient ? 'Monto insuficiente' : null
              });
            } else {
              await vaultBaseRef.child(`${vaultKey}/matchedOrders/${order.id}`).set(true);
            }
            await dbRef.update({ botProcessed: true });

            if (isInsufficient) {
              // Pago insuficiente -> Rechazar
              console.log(`⚠️ [AccessPlay] Monto insuficiente: Banco=Bs.${vaultEntry.amountBs} vs Mínimo=Bs.${minAcceptable.toFixed(2)}. Auto-rechazando.`);
              order.status = 'rejected';
              order.rejectReason = 'Monto insuficiente';
              await dbRef.update({
                status: 'rejected',
                rejectReason: 'Monto insuficiente',
                adminNote: `Rechazado auto: Pago insuficiente (Recibido Bs.${vaultEntry.amountBs}, Esperado Bs.${expectedBs.toFixed(2)})`
              });
            } else {
              // Monto correcto -> Aprobar
              await autoApproveOrder(order.id, 'AccessPlay', bankInfo);
              const refreshedAfterVault = await dbRef.once('value');
              if (refreshedAfterVault.val()) order = refreshedAfterVault.val();
            }
          }
        }
      } catch (e) {
        console.error(`Error revisando bank_vault tras OCR para #${order.id}:`, e);
      }
    }
  }

  // AUTO-API PARA PAGOS CON MONEDERO Y RULETA (Si la API está encendida)
  const appInstance = storeApps[storeName];
  const isAutoPayment = order.paymentMethodId === 'wallet'
    || order.paymentMethodId === 'pin-redemption'
    || order.paymentMethodId === 'roulette';  // 🎰 Premio ruleta → recarga directa
  if (isAutoPayment && order.status === 'pending') {
    const apiConfigsSnap = await appInstance.database().ref('api_configs').once('value');
    const apiConfigs = apiConfigsSnap.val() || [];
    const apiIdx = parseInt(order.apiProvider);
    
    const apiProductId = parseInt(order.apiProductId);
    if (!isNaN(apiIdx) && apiConfigs[apiIdx] && apiConfigs[apiIdx].enabled && !isNaN(apiProductId)) {
      console.log(`⚡ [${storeName}] API habilitada. Disparando recarga automática para pedido de monedero #${order.id}`);
      try {
        const apiRes = await processApiTopupFromTelegram(order, appInstance);
        
        // Si la API indica que no hay producto válido, tratar como manual
        if (apiRes.status === 'no-api') {
          apiRes.status = 'processing';
          apiRes.dbNote = 'Producto sin ID de API. Requiere entrega manual.';
        }
        
        order.status = apiRes.status;
        order.adminNote = apiRes.dbNote;
        if (apiRes.apiOrderId) {
          order.apiOrderId = apiRes.apiOrderId;
        }
        const statusHistory = order.statusHistory || [];
        statusHistory.push({
          status: apiRes.status,
          timestamp: new Date().toISOString(),
          note: apiRes.dbNote
        });
        const updateData = {
          status: apiRes.status,
          adminNote: apiRes.dbNote,
          updatedAt: new Date().toISOString(),
          statusHistory: statusHistory
        };
        if (apiRes.apiOrderId) {
          updateData.apiOrderId = apiRes.apiOrderId;
        }
        await dbRef.update(updateData);
        
        if (apiRes.status === 'completed') {
          await applyVipRewards(order, appInstance, storeName);
          await applyWalletAndReferralRewards(order, appInstance, storeName);
        }

        // --- ENVIAR NOTIFICACIÓN AL USUARIO TRAS AUTO-DISPATCH ---
        if (apiRes.status === 'completed' || apiRes.status === 'rejected' || apiRes.status === 'invalid-id' || apiRes.status === 'processing') {
            if (appInstance && order.userId) {
                const statusLabels = { processing: 'Procesando ⚙️', completed: 'Completado ✅', rejected: 'Rechazado ❌', 'invalid-id': 'ID Inválido ⚠️' };
                const statusText = statusLabels[apiRes.status] || apiRes.status.toUpperCase();
                
                let title = 'Actualización de Pedido 📦';
                let type = 'order';
                let body = `Tu pedido de ${order.productName || 'producto'} ahora está: ${statusText}.`;
                
                if (apiRes.status === 'completed' && order.productType === 'wallet-recharge') {
                    title = 'Recarga Exitosa 💵';
                    body = `Tu recarga de monedero por $${parseFloat(order.priceUsd||0).toFixed(2)} ha sido procesada con éxito.`;
                    type = 'wallet';
                } else if (apiRes.status === 'rejected') {
                    title = 'Pedido Rechazado ❌';
                    body = `Tu pedido de ${order.productName || 'producto'} ha sido rechazado. Nota: ${apiRes.dbNote || 'Sin nota'}`;
                } else if (apiRes.status === 'invalid-id') {
                    title = 'ID Inválido ⚠️';
                    body = `El ID proporcionado para ${order.productName || 'tu pedido'} es inválido. Nota: ${apiRes.dbNote || 'Verifica tu ID'}`;
                } else if (apiRes.status === 'completed') {
                    title = 'Pedido Completado ✅';
                    body = `Tu pedido de ${order.productName || 'producto'} ha sido procesado con éxito.${apiRes.dbNote ? ` Nota: ${apiRes.dbNote}` : ''}`;
                }

                await notifyAndPushUser(appInstance, order.userId, {
                    title,
                    body,
                    type,
                    url: `/index.html?view=tracking&order=${order.id}`,
                    tag: 'order-' + order.id
                }).catch(e => console.error('Error enviando notificación en auto-dispatch:', e));
                console.log(`🔔 Notificación de ${apiRes.status} enviada al usuario ${order.userId} desde auto-dispatch`);
            }
        }

      } catch(e) {
        console.error('Error auto-disparando API para monedero:', e);
      }
    }
  }

  await sendTelegramNotification(order, storeName, finalOcrNumbers, imageBuffer, duplicateOrders, exifrWarning, dbRef, siblingOrders, siblingOrdersData);

  if (order.status === 'processing' && order.paymentMethodId === 'wallet') {
      console.log(`[${storeName}] Pedido #${order.id} de monedero quedó PROCESANDO. Iniciando Polling automático.`);
      pollApiStatus(order.id, order, appInstance, storeName, bots[storeName].chatId, null).catch(console.error);
  }

  // 🎰 Si es un pedido de RULETA: notificar al Telegram en lugar del flujo normal de comprobante
  if (order.paymentMethodId === 'roulette') {
    await notifyRouletteWinner(order, appInstance).catch(e =>
      console.error(`[${storeName}] Error enviando notificación de ruleta:`, e)
    );
    await dbRef.update({ botProcessed: true });
    return; // No enviar el mensaje normal de "NUEVO PEDIDO"
  }
}

// ========================================
// 6. ENVIAR A TELEGRAM
// ========================================

async function sendTelegramNotification(order, storeName, ocrResult, imageBuffer, duplicateOrders = [], exifrWarning = '', dbRef = null, siblingOrders = [], siblingOrdersData = []) {
  const storeConfig = bots[storeName];
  if (!storeConfig || !storeConfig.bot || !storeConfig.chatId) {
    console.error(`❌ Faltan datos de Telegram para ${storeName}`);
    return;
  }

  const escapeHtml = escapeTelegramHtml;

  // Armar el mensaje
  const groupTotal = Math.max(1, Math.min(10, parseInt(order.groupPurchaseTotal, 10) || 1));
  const groupIndex = Math.max(1, Math.min(groupTotal, parseInt(order.groupPurchaseIndex, 10) || 1));
  const isGroupPurchase = !!(isValidGroupPurchaseId(order.groupPurchaseId) && groupTotal > 1);

  let msg = `${storeConfig.emoji} <b>NUEVO PEDIDO [${storeName.toUpperCase()}] — #${escapeHtml(order.id)}</b>\n`;
  if (isGroupPurchase) {
    msg += `📦 <b>COMPRA MÚLTIPLE (${groupIndex} de ${groupTotal})</b> · Grupo: <code>${escapeHtml(order.groupPurchaseId)}</code>\n`;
  }
  msg += `👤 <b>Jugador/Cliente:</b> ${escapeHtml(order.playerName || order.customerContact || 'ㅤ')}\n`;
  msg += `🆔 <b>ID / Correo:</b> <code>${escapeHtml(order.gameId || order.accountEmail || 'N/A')}</code>\n`;
  msg += `🔥 <b>Producto:</b> ${escapeHtml(order.productName)} (${escapeHtml(order.packageLabel)})\n`;
  let montoText = `$${(parseFloat(order.priceUsd) || 0).toFixed(2)} USD`;
  if (order.priceBs) {
    montoText += ` | Bs. ${parseFloat(order.priceBs).toFixed(2)}`;
  }
  msg += `💰 <b>${isGroupPurchase ? 'Monto este pedido' : 'Monto'}:</b> ${montoText}\n`;
  if (isGroupPurchase) {
    const unitUsd = Math.max(0, parseFloat(order.priceUsd || 0) || 0);
    const clientTotalUsd = Math.max(0, parseFloat(order.groupTotalUsd || 0) || 0);
    const siblingsSumUsd = Array.isArray(siblingOrdersData) && siblingOrdersData.length > 0
      ? unitUsd + siblingOrdersData.reduce((sum, s) => sum + Math.max(0, parseFloat(s?.priceUsd || 0) || 0), 0)
      : 0;
    const gTotalUsd = Math.max(clientTotalUsd, unitUsd * groupTotal, siblingsSumUsd);
    const gTotalBs = getExpectedPaymentBs(order, siblingOrdersData);
    msg += `💳 <b>TOTAL COMPROBANTE (${groupTotal}x):</b> <b>$${gTotalUsd.toFixed(2)} USD${gTotalBs ? ` | Bs. ${gTotalBs.toFixed(2)}` : ''}</b>\n`;
  }
  
  if (order.discountCode) {
    msg += `🎁 <b>Descuento:</b> ${escapeHtml(order.discountCode)}\n`;
  }

  const isManual = !!(order.manualRef || (!order.screenshot && order.ocrNumbers && order.ocrNumbers.length > 0));
  let refText = 'No detectado / Ver foto';
  if (ocrResult && ocrResult.length > 0) {
    refText = escapeHtml(ocrResult.join(', ')) + (isManual ? ' ✍️ (Manual)' : '');
  }
  msg += `🔢 <b>Referencia Leída (OCR):</b> <code>${refText}</code>\n`;

  if (isGroupPurchase && siblingOrders.length > 0) {
    msg += `🔗 <b>Comprobante compartido con:</b> <code>${escapeHtml(siblingOrders.join(', '))}</code> <i>(compra múltiple válida)</i>\n`;
  }
  
  if (duplicateOrders.length > 0) {
    msg += `🚨 <b>¡ALERTA DE FRAUDE!</b> Esta referencia ya fue usada en: <b>${escapeHtml(duplicateOrders.join(', '))}</b>\n`;
  }

  if (exifrWarning !== '') {
    msg += `🚨 <b>¡ALERTA EXIF!</b> ${escapeHtml(exifrWarning)}\n`;
  }

  msg += `🏦 <b>Método:</b> ${order.paymentMethodName || 'Desconocido'}\n`;
  msg += `📱 <b>Contacto:</b> ${order.customerContact || 'N/A'}\n`;

  let inline_keyboard = [];
  if (order.status !== 'pending') {
    let stateText = '✅ COMPLETADO';
    if (order.status === 'processing') stateText = '⏳ PROCESANDO...';
    else if (order.status === 'rejected') stateText = '❌ RECHAZADO';
    else if (order.status === 'invalid-id') stateText = '❌ ID INVÁLIDO';

    if (order.status === 'completed' && order.paymentMethodId === 'wallet') {
      stateText = '✅ Pagado con Monedero (Automático)';
    }

    inline_keyboard = [
       [{ text: stateText, callback_data: 'ignore' }],
       [{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]
    ];
  } else {
    if (order.paymentMethodId === 'wallet') {
      const hasApi = order.apiProvider !== undefined && order.apiProvider !== null && order.apiProvider !== '' && order.apiProductId !== undefined && order.apiProductId !== null && order.apiProductId !== '';
      if (hasApi) {
        inline_keyboard = [
           [{ text: '⏳ Auto-Procesando...', callback_data: 'ignore' }],
           [{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]
        ];
      } else {
        inline_keyboard = [
           [{ text: '👆 ENTREGAR Y APROBAR (Monedero)', callback_data: `approve_${order.id}` }],
           [{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]
        ];
      }
    } else {
      inline_keyboard = buildOrderPendingMarkup(order, storeConfig).inline_keyboard;
    }
  }

  // Opciones de botones para el mensaje
  const options = {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: inline_keyboard
    }
  };

  try {
    let sentMsg;
    if (imageBuffer) {
      // Enviar foto con el mensaje como pie de foto (caption)
      options.caption = msg;
      try {
        sentMsg = await storeConfig.bot.sendPhoto(storeConfig.chatId, imageBuffer, options, { filename: 'comprobante.jpg', contentType: 'image/jpeg' });
      } catch (photoErr) {
        console.error(`⚠️ [${storeName}] Error enviando foto, intentando solo texto. Detalles:`, photoErr.message);
        sentMsg = await storeConfig.bot.sendMessage(storeConfig.chatId, msg, { parse_mode: 'HTML', reply_markup: options.reply_markup });
      }
    } else {
      // Enviar solo texto
      sentMsg = await storeConfig.bot.sendMessage(storeConfig.chatId, msg, options);
    }
    
    if (sentMsg && sentMsg.message_id && dbRef) {
      await dbRef.update({ telegramMessageId: sentMsg.message_id });
    }
    console.log(`✅ [${storeName}] Notificación enviada a Telegram.`);
  } catch (error) {
    console.error(`❌ [${storeName}] Error enviando a Telegram:`, error.message);
  }

  // ── Recordatorio a los 5 minutos para pedidos que quedan PENDIENTES ──
  if (order.status === 'pending' && order.paymentMethodId !== 'wallet' && dbRef) {
    setTimeout(async () => {
      try {
        const snap = await dbRef.once('value');
        const checkOrder = snap.val();
        // Si después de 5 minutos SIGUE pendiente (no lo han aprobado ni manual ni automáticamente por banco)
        if (checkOrder && checkOrder.status === 'pending') {
          const reminderMsg = `⏰ <b>RECORDATORIO</b>: El pedido <b>#${order.id}</b> sigue PENDIENTE de aprobación.\n\n` +
            `<i>Han pasado 5 minutos y no se ha encontrado el pago bancario automático. Procede a la aprobación o rechazo manual.</i>`;
          await storeConfig.bot.sendMessage(storeConfig.chatId, reminderMsg, { parse_mode: 'HTML' }).catch(console.error);
        }
      } catch(e) {
        console.error(`Error en recordatorio de 5 min para pedido #${order.id}:`, e);
      }
    }, 5 * 60 * 1000); // 5 minutos
  }
}

// ========================================
// 6.5 AUTO-APROBACIÓN POR NOTIFICACIÓN BANCARIA
// ========================================

/**
 * Auto-aprueba un pedido pendiente. Replica EXACTAMENTE la lógica del botón
 * "✅ Aprobar" del callback_query handler, incluyendo:
 *   - Despacho de API (processApiTopupFromTelegram) si tiene apiProvider
 *   - VIP rewards y cashback
 *   - Wallet recharge y referidos
 *   - Notificación al usuario
 *   - Actualización de botones de Telegram
 *   - Polling si la API queda en "processing"
 *
 * @param {string} orderId    - ID del pedido a aprobar
 * @param {string} storeName  - Nombre de la tienda (ej: 'AccessPlay')
 * @param {object} bankInfo   - Info del pago bancario { ref, amountBs, type, name, phone }
 * @returns {Promise<boolean>} true si se procesó, false si ya no era pending
 */
// ========================================
// 6.4 NOTIFICACIÓN GANADOR DE RULETA
// ========================================

/**
 * Envía un mensaje a Telegram cuando un usuario gana la ruleta.
 * El bot lo notifica usando el bot propio de AccessPlay.
 * Los diamantes ya fueron acreditados automáticamente por el API de Vercel.
 */
async function notifyRouletteWinner(order, appInstance) {
  const botConfig = bots['AccessPlay'];
  if (!botConfig || !botConfig.chatId) return;

  // Intentar obtener más datos del usuario desde Firebase
  let userEmail = order.customerContact || 'N/A';
  let userName = order.userName || order.playerName || 'N/A';
  let gameId = order.gameId || 'N/A';

  if (order.userId) {
    try {
      const userSnap = await appInstance.database().ref('users/' + order.userId).once('value');
      const userData = userSnap.val();
      if (userData) {
        userEmail = userData.email || userEmail;
        userName = userData.displayName || userData.name || userName;
      }
    } catch (e) { /* silenciar */ }
  }

  const prizeDiamonds = order.prizeDiamonds || '?';
  const originOrderId = order.originOrderId || 'N/A';

  const msg =
    `🎰 <b>¡GANADOR DE RULETA! — AccessPlay</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `🏆 <b>Premio:</b> <b>${prizeDiamonds} 💎 Diamantes</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `👤 <b>Usuario:</b> ${userName}\n` +
    `📧 <b>Contacto:</b> ${userEmail}\n` +
    `🆔 <b>ID Juego:</b> <code>${gameId}</code>\n` +
    `🔑 <b>UID Firebase:</b> <code>${order.userId || 'N/A'}</code>\n` +
    `━━━━━━━━━━━━━━━━━━━━━━━\n` +
    `📦 <b>Pedido origen:</b> <code>${originOrderId}</code>\n` +
    `🎁 <b>Pedido premio:</b> <code>${order.id}</code>\n` +
    `✅ <b>Estado:</b> Diamantes acreditados automáticamente al monedero\n` +
    `🕐 <b>Fecha:</b> ${new Date().toLocaleString('es-VE', { timeZone: 'America/Caracas' })}`;

  await botConfig.bot.sendMessage(botConfig.chatId, msg, {
    parse_mode: 'HTML',
    reply_markup: {
      inline_keyboard: [
        [{ text: '🔍 Ver en Panel Admin', url: botConfig.adminUrl }]
      ]
    }
  });
  console.log(`🎰 [AccessPlay] Notificación de ganador de ruleta enviada para #${order.id} (${prizeDiamonds} 💎)`);
}

async function autoApproveOrder(orderId, storeName, bankInfo) {
  const appInstance = storeApps[storeName];
  const botConfig = bots[storeName];
  if (!appInstance || !botConfig) return false;

  const dbRef = appInstance.database().ref('orders/' + orderId);
  const snap = await dbRef.once('value');
  const orderData = snap.val();

  if (!orderData || orderData.status !== 'pending') {
    console.log(`[${storeName}] ⚠️ autoApproveOrder: Pedido #${orderId} ya no es pending (${orderData?.status}). Saltando.`);
    return false;
  }

  // No auto-aprobar pagos de billetera (esos ya tienen su flujo propio)
  if (orderData.paymentMethodId === 'wallet' || orderData.paymentMethodId === 'pin-redemption') {
    console.log(`[${storeName}] ⚠️ autoApproveOrder: Pedido #${orderId} es de billetera/PIN. Saltando.`);
    return false;
  }

  console.log(`[${storeName}] 🤖🏦 AUTO-APROBANDO pedido #${orderId} (Ref banco: ${bankInfo.ref}, Bs.${bankInfo.amountBs})`);

  let newStatus = 'completed';
  let buttonText = '✅ AUTO-APROBADO (Banco)';
  let adminNote = `Aprobado automáticamente por pago bancario (Ref: ${bankInfo.ref})`;

  // ── Despacho de API (igual que el botón Aprobar) ──
  let hasApi = orderData.apiProvider !== undefined && orderData.apiProvider !== null && orderData.apiProvider !== '' && orderData.apiProductId !== undefined && orderData.apiProductId !== null && orderData.apiProductId !== '';
  
  if (orderData.productType === 'wallet-recharge') {
    // Las recargas de monedero no necesitan API, se completan automáticamente
    newStatus = 'completed';
    buttonText = '✅ AUTO-APROBADO (Monedero)';
    adminNote = `Pago verificado (Ref: ${bankInfo.ref}). Recarga de monedero automática.`;
  } else if (hasApi) {
    // Actualizar Telegram con botón de "procesando" si tiene mensaje
    if (orderData.telegramMessageId) {
      try {
        await botConfig.bot.editMessageReplyMarkup(
          { inline_keyboard: [[{ text: '⏳ Auto-procesando (Banco)...', callback_data: 'noop' }], [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]] },
          { chat_id: botConfig.chatId, message_id: orderData.telegramMessageId }
        );
      } catch(e) {}
    }

    console.log(`[${storeName}] 🤖 Pedido #${orderId} tiene API configurada. Disparando recarga...`);
    try {
      const apiRes = await processApiTopupFromTelegram(orderData, appInstance);
      console.log(`[${storeName}] 🤖 Respuesta API para #${orderId}:`, apiRes);
      
      if (apiRes.status === 'no-api') {
        // El producto tiene apiProvider pero no tiene apiProductId válido → Tratar como manual
        newStatus = 'processing';
        buttonText = '👆 ENTREGAR Y APROBAR (Pago OK)';
        adminNote = `Pago verificado (Ref: ${bankInfo.ref}). ${apiRes.dbNote}`;
        hasApi = false; // Para que el botón sea clickable

        const manualMsg = `⚠️ <b>ENTREGA MANUAL REQUERIDA</b> ⚠️\n\nEl pedido #${orderId} de <b>${orderData.productName || 'Producto'}</b> ya fue pagado (Ref: <code>${bankInfo.ref}</code>).\n\n⚠️ ${apiRes.dbNote}\n\nDebes entregar el producto manualmente y luego hacer clic en el botón de Telegram.`;
        botConfig.bot.sendMessage(botConfig.chatId, manualMsg, { parse_mode: 'HTML' }).catch(console.error);
      } else {
        newStatus = apiRes.status;
        buttonText = apiRes.msg;
        adminNote = apiRes.dbNote || adminNote;
        if (apiRes.apiOrderId) orderData.apiOrderId = apiRes.apiOrderId;
      }
    } catch(e) {
      console.error(`[${storeName}] Error en API desde autoApproveOrder:`, e);
    }
  } else {
    // Es un producto manual sin API. No auto-completar, sino dejar en "processing" para entrega manual.
    newStatus = 'processing';
    buttonText = '👆 ENTREGAR Y APROBAR (Pago OK)';
    adminNote = `Pago verificado (Ref: ${bankInfo.ref}). Falta entrega manual.`;
    
    // Alerta por Telegram para que el admin sepa que debe entregar esto YA.
    const manualMsg = `⚠️ <b>ENTREGA MANUAL REQUERIDA</b> ⚠️\n\nEl pedido #${orderId} de <b>${orderData.productName || 'Producto'}</b> ya fue pagado automáticamente (Ref: <code>${bankInfo.ref}</code>).\n\nComo es un producto manual sin API, debes ir al Panel Admin, entregar el producto y marcarlo como completado.`;
    botConfig.bot.sendMessage(botConfig.chatId, manualMsg, { parse_mode: 'HTML' }).catch(console.error);
  }

  // ── Actualizar estado en Firebase ──
  const statusHistory = orderData.statusHistory || [];
  statusHistory.push({ status: newStatus, timestamp: new Date().toISOString(), note: adminNote });

  const autoApproveUpdate = {
    status: newStatus,
    adminNote,
    updatedAt: new Date().toISOString(),
    statusHistory
  };
  if (orderData.apiOrderId) autoApproveUpdate.apiOrderId = orderData.apiOrderId;

  await dbRef.update(autoApproveUpdate);

  // ── Actualizar botones de Telegram ──
  if (orderData.telegramMessageId) {
    const finalMarkup = {
      inline_keyboard: hasApi || orderData.productType === 'wallet-recharge' ? [
        [{ text: buttonText, callback_data: 'noop' }],
        [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]
      ] : [
        [{ text: buttonText, callback_data: `approve_${orderId}` }],
        [{ text: '❌ Rechazar', callback_data: `reject_${orderId}` }],
        [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]
      ]
    };
    try {
      await botConfig.bot.editMessageReplyMarkup(finalMarkup, { chat_id: botConfig.chatId, message_id: orderData.telegramMessageId });
    } catch(e) { console.error(`[${storeName}] Error actualizando markup en autoApprove:`, e.message); }
  }

  // ── Aplicar VIP, cashback, referidos, notificaciones ──
  if (newStatus === 'completed') {
    await applyVipRewards(orderData, appInstance, storeName);
    await applyWalletAndReferralRewards(orderData, appInstance, storeName);

    try {
      if (orderData.userId) {
        await notifyAndPushUser(appInstance, orderData.userId, {
          title: orderData.productType === 'wallet-recharge' ? 'Recarga Exitosa 💵' : 'Pedido Completado ✅',
          body: orderData.productType === 'wallet-recharge'
            ? `Tu recarga de monedero por $${parseFloat(orderData.priceUsd||0).toFixed(2)} ha sido procesada con éxito.`
            : `Tu pedido de ${orderData.productName} ha sido procesado con éxito.${adminNote ? ` Nota: ${adminNote}` : ''}`,
          type: orderData.productType === 'wallet-recharge' ? 'wallet' : 'order',
          url: `/index.html?view=tracking&order=${orderId}`,
          tag: 'order-' + orderId
        });
      }
    } catch(e) { console.error('Error enviando notificación en autoApprove:', e); }

    // Entrega de códigos
    if (adminNote && (adminNote.includes('Código entregado') || adminNote.includes('Códigos entregados'))) {
      const codeMsg = `🤖 <b>ENTREGA AUTOMÁTICA — #${orderId}</b>\n\n${adminNote}`;
      await botConfig.bot.sendMessage(botConfig.chatId, codeMsg, { parse_mode: 'HTML' }).catch(console.error);
    }
  }

  if (newStatus === 'rejected') {
    try {
      if (orderData.userId) {
        await notifyAndPushUser(appInstance, orderData.userId, {
          title: 'Pedido Rechazado ❌',
          body: `Tu pedido de ${orderData.productName || 'producto'} ha sido rechazado. Nota: ${adminNote || 'Rechazado por API'}`,
          type: 'order',
          url: `/index.html?view=tracking&order=${orderId}`,
          tag: 'order-' + orderId
        });
      }
    } catch (e) { console.error('Error enviando notificación de rechazo en autoApprove:', e); }
  }

  if (newStatus === 'processing') {
    try {
      if (orderData.userId) {
        await notifyAndPushUser(appInstance, orderData.userId, {
          title: 'Pedido en Proceso ⚙️',
          body: `Tu pedido de ${orderData.productName || 'producto'} ahora está: PROCESANDO ⚙️.`,
          type: 'order',
          url: `/index.html?view=tracking&order=${orderId}`,
          tag: 'order-' + orderId
        });
      }
    } catch (e) { console.error('Error enviando notificación de proceso en autoApprove:', e); }

    // Iniciar polling para verificar cuando la API termine (solo si tiene API)
    if (hasApi) {
      pollApiStatus(orderId, orderData, appInstance, storeName, botConfig.chatId, orderData.telegramMessageId || null);
    }
  }

  // (El mensaje de confirmación en texto fue eliminado para no spamear al admin con mensajes extra. El admin verá la tarjeta principal con el botón actualizado)

  console.log(`✅ [${storeName}] Pedido #${orderId} AUTO-APROBADO por banco. Status: ${newStatus}`);
  return true;
}

// ========================================
// 7. INICIAR LA ESCUCHA (LISTENERS)
// ========================================

const notifiedRectifications = new Set();

async function handleRectificationNotification(order, storeName, appInstance) {
   if (!order || !order.botProcessed) return;

   // Verificar si el pedido ha sido rectificado revisando el historial
   const isRectified = (order.statusHistory || []).some(h => h.note && h.note.toLowerCase().includes('rectificó'));
   if (!isRectified) return;

   // Solo notificar si llegó a un estado final tras la rectificación
   if (order.status === 'completed' || order.status === 'invalid-id') {
      const cacheKey = `${order.id}_${order.status}_${(order.statusHistory || []).length}`;
      if (notifiedRectifications.has(cacheKey)) return;
      notifiedRectifications.add(cacheKey);

      const storeConfig = bots[storeName];
      let msg = '';
      if (order.status === 'completed') {
         msg = `🚀 <b>PEDIDO AUTO-COMPLETADO (Rectificado) — #${order.id}</b>\n`;
         msg += `El cliente corrigió su ID a <code>${order.gameId}</code> y la recarga se procesó con éxito.\n`;
         msg += `📝 <b>Nota:</b> ${order.adminNote || 'Entregado'}`;
      } else if (order.status === 'invalid-id') {
         msg = `⚠️ <b>DATOS INVÁLIDOS DE NUEVO — #${order.id}</b>\n`;
         msg += `El cliente intentó corregir el ID a <code>${order.gameId}</code> pero la API lo rechazó otra vez.\n`;
         msg += `📝 <b>Error:</b> ${order.adminNote || 'ID Inválido'}`;
      }

      const options = {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]]
        }
      };

      try {
         await storeConfig.bot.sendMessage(storeConfig.chatId, msg, options);
         console.log(`✅ [${storeName}] Notificación de rectificación enviada para #${order.id}`);
      } catch (e) {
         console.error(`❌ [${storeName}] Error enviando rectificación a Telegram:`, e.message);
      }
   }
}

async function syncTelegramStatus(orderId, order, storeName) {
  if (!order || !order.telegramMessageId || !order.botProcessed) return;

  const storeConfig = bots[storeName];
  if (!storeConfig || !storeConfig.bot || !storeConfig.chatId) return;

  let inline_keyboard = [];
  if (order.status !== 'pending') {
    let stateText = '✅ COMPLETADO';
    if (order.status === 'processing') stateText = '⏳ PROCESANDO...';
    else if (order.status === 'rejected') {
      stateText = order.rejectReason ? `❌ RECHAZADO: ${order.rejectReason}` : '❌ RECHAZADO';
    }
    else if (order.status === 'invalid-id') stateText = '❌ ID INVÁLIDO';
    
    if (order.status === 'completed' && order.paymentMethodId === 'wallet') {
      stateText = '✅ Pagado con Monedero (Automático)';
    }

    inline_keyboard = [
       [{ text: stateText, callback_data: 'ignore' }],
       [{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]
    ];
  } else {
    if (order.paymentMethodId === 'wallet') {
      inline_keyboard = [
         [{ text: '⏳ Auto-Procesando...', callback_data: 'ignore' }],
         [{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]
      ];
    } else {
      inline_keyboard = [
         [
           { text: '✅ Aprobar', callback_data: `approve_${orderId}` },
           { text: '❌ Rechazar', callback_data: `reject_${orderId}` }
         ],
         [{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]
      ];
    }
  }

  try {
    await storeConfig.bot.editMessageReplyMarkup(
      { inline_keyboard }, 
      { chat_id: storeConfig.chatId, message_id: order.telegramMessageId }
    );
  } catch (e) {
    if (!e.message.includes('is not modified') && !e.message.includes('exactly the same')) {
      console.error(`❌ [${storeName}] Error sincronizando botones Telegram para #${orderId}:`, e.message);
    }
  }
}

async function processNewWithdrawal(withdrawalId, withdrawal, appInstance, storeName) {
  if (withdrawal.botProcessed) return;

  const storeConfig = bots[storeName];
  if (!storeConfig) return;

  const dbRef = appInstance.database().ref('withdrawals/' + withdrawalId);

  // 1. Marcar como procesado por el bot
  await dbRef.update({ botProcessed: true });

  // 2. Construir mensaje
  let typeStr = (withdrawal.type === 'tournament' || withdrawal.type === 'tournament_prize') ? '🏆 RETIRO DE TORNEO' : '🎁 RETIRO DE TIENDA (PTS)';
  let msg = `💰 <b>NUEVA SOLICITUD DE RETIRO</b>\n\n`;
  msg += `<b>Tipo:</b> ${typeStr}\n`;
  msg += `👤 <b>Usuario:</b> <code>${withdrawal.userName || 'N/A'}</code>\n`;
  msg += `📧 <b>Email:</b> ${withdrawal.userEmail || 'N/A'}\n\n`;
  
  msg += `💵 <b>MONTO A PAGAR:</b>\n`;
  if (withdrawal.type !== 'tournament' && withdrawal.type !== 'tournament_prize') {
    msg += `• Puntos descontados: ${withdrawal.amountPoints || 0} PTS\n`;
  }
  msg += `• A enviar: <b>$${parseFloat(withdrawal.amountUsd || 0).toFixed(2)} USD</b>`;
  if (withdrawal.amountBs) {
    msg += ` | <b>Bs. ${parseFloat(withdrawal.amountBs).toLocaleString('es-VE', {minimumFractionDigits: 2, maximumFractionDigits: 2})}</b>`;
  }
  msg += `\n\n`;
  
  msg += `🏦 <b>DATOS DE PAGO:</b>\n`;
  if (withdrawal.method === 'binance') {
    msg += `• Método: Binance Pay\n`;
    msg += `• Correo / Pay ID: <code>${withdrawal.details?.account || ''}</code>\n`;
  } else if (withdrawal.method === 'pagomovil') {
    msg += `• Método: Pago Móvil\n`;
    msg += `• Banco: ${withdrawal.details?.bank || ''}\n`;
    msg += `• Teléfono: <code>${withdrawal.details?.phone || ''}</code>\n`;
    msg += `• Cédula: <code>${withdrawal.details?.cedula || ''}</code>\n`;
  } else {
    msg += `• Método: ${withdrawal.method}\n`;
  }

  const inline_keyboard = [
    [
      { text: '✅ Aprobar', callback_data: `approve_w_${withdrawalId}` },
      { text: '❌ Rechazar', callback_data: `reject_w_${withdrawalId}` }
    ]
  ];

  try {
    const sentMsg = await storeConfig.bot.sendMessage(storeConfig.chatId, msg, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard }
    });
    
    // Guardar el ID del mensaje para poder actualizar los botones después
    await dbRef.update({ telegramMessageId: sentMsg.message_id });
    console.log(`✅ [${storeName}] Mensaje de retiro #${withdrawalId} enviado a Telegram.`);
  } catch (err) {
    console.error(`❌ [${storeName}] Error enviando mensaje de retiro a Telegram:`, err);
  }
}

async function processNewInscription(tournamentId, userId, pData, tData, appInstance, storeName) {
  if (pData.botProcessed) return;

  const storeConfig = bots[storeName];
  if (!storeConfig) return;

  const dbRef = appInstance.database().ref(`tournament_participants/${tournamentId}/${userId}`);

  // 1. Marcar como procesado
  await dbRef.update({ botProcessed: true });

  // Get exchange rate for Bs calculation
  let bsAmountStr = '';
  if (tData.entryFee) {
    try {
      const snap = await appInstance.database().ref('exchange_rate').once('value');
      const rates = snap.val() || {};
      const rate = rates.tournamentsUsdToBs || rates.usdToBs || 1;
      bsAmountStr = ` | Bs. ${(tData.entryFee * rate).toFixed(2)}`;
    } catch (e) { }
  }

  // Format mode
  const modeLabels = { solo: 'Solo', duo: 'Dúo', squad: 'Escuadra' };
  const modeText = modeLabels[tData.gameMode] || tData.gameMode || 'Solo';

  // Format Team members
  let membersText = '';
  if (pData.teamMembers && Object.keys(pData.teamMembers).length > 0) {
    membersText = Object.values(pData.teamMembers).map(tm => tm.gameName).join(', ');
  }

  // Get payment methods to map ID to Name
  let paymentMethodName = pData.paymentMethodName || pData.paymentMethod || 'N/A';
  if (pData.paymentMethod && pData.paymentMethod.startsWith('pm-')) {
    try {
      const pmSnap = await appInstance.database().ref('payment_methods').once('value');
      const pmData = pmSnap.val() || [];
      const pmItem = pmData.find(pm => pm && pm.id === pData.paymentMethod);
      if (pmItem && pmItem.name) {
        paymentMethodName = pmItem.name;
      }
    } catch (e) { }
  } else if (pData.paymentMethod === 'wallet') {
    paymentMethodName = 'Mi Billetera Virtual';
  } else if (pData.paymentMethod === 'pagomovil') {
    paymentMethodName = 'Pago Móvil / Transferencia';
  } else if (pData.paymentMethod === 'none') {
    paymentMethodName = 'Gratis';
  }

  // Check for duplicate references
  let duplicateOrders = [];
  if (pData.paymentRef) {
    const refToCheck = String(pData.paymentRef).trim();
    if (refToCheck) {
      try {
        // Check recent store orders
        const snap = await appInstance.database().ref('orders').orderByChild('createdAt').limitToLast(250).once('value');
        const allOrders = snap.val() || {};
        for (const [key, oldOrder] of Object.entries(allOrders)) {
          if (oldOrder.status !== 'rejected') {
            if (oldOrder.ocrNumbers && oldOrder.ocrNumbers.includes(refToCheck)) {
              if (!duplicateOrders.includes(`Pedido #${key}`)) duplicateOrders.push(`Pedido #${key}`);
            } else if (String(oldOrder.manualRef).trim() === refToCheck || String(oldOrder.paymentRef).trim() === refToCheck) {
              if (!duplicateOrders.includes(`Pedido #${key}`)) duplicateOrders.push(`Pedido #${key}`);
            }
          }
        }
      } catch(e) {}

      try {
        // Check participants in the same tournament
        const snap = await appInstance.database().ref(`tournament_participants/${tournamentId}`).once('value');
        const participants = snap.val() || {};
        for (const [uId, part] of Object.entries(participants)) {
          if (uId !== userId && part.paymentStatus !== 'rejected' && String(part.paymentRef).trim() === refToCheck) {
            duplicateOrders.push(`Inscripción de ${part.gameName || uId}`);
          }
        }
      } catch(e) {}
    }
  }

  // 2. Construir mensaje
  let msg = `🏆 <b>NUEVA INSCRIPCIÓN PENDIENTE</b> (${modeText})\n\n`;
  msg += `<b>Juego:</b> ${tData.productName || tData.title || 'N/A'}\n`;
  msg += `👤 <b>Jugador:</b> <code>${pData.gameName || 'N/A'}</code>\n`;
  
  if (membersText) {
    msg += `👤 <b>Miembros:</b> ${membersText}\n`;
  }

  const fee = tData.entryFee ? `$${tData.entryFee.toFixed(2)} USD${bsAmountStr}` : 'Gratis';
  msg += `💰 <b>Monto:</b> ${fee}\n`;
  msg += `🏦 <b>Método:</b> ${paymentMethodName}\n`;
  if (pData.paymentRef) msg += `🔢 <b>Referencia:</b> <code>${pData.paymentRef}</code>\n`;

  if (duplicateOrders.length > 0) {
    msg += `🚨 <b>¡ALERTA DE FRAUDE!</b> Esta referencia ya fue usada en: <b>${duplicateOrders.join(', ')}</b>\n`;
  }

  msg += `📱 <b>Contacto:</b> ${pData.email || 'N/A'}\n`;

  const actionId = Date.now().toString(36) + Math.random().toString(36).substring(2, 6);
  await appInstance.database().ref(`botActions/${actionId}`).set({
    tournamentId: tournamentId,
    userId: userId,
    createdAt: Date.now()
  });

  const inline_keyboard = [
    [
      { text: '✅ Aprobar', callback_data: `ai_${actionId}` },
      { text: '❌ Rechazar', callback_data: `ri_${actionId}` }
    ]
  ];

  try {
    const sentMsg = await storeConfig.bot.sendMessage(storeConfig.chatId, msg, {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard }
    });
    
    await dbRef.update({ telegramMessageId: sentMsg.message_id });
  } catch (err) {
    console.error(`❌ [${storeName}] Error enviando msj inscripción a Telegram:`, err);
  }
}

function startListening() {
  const stores = [
    { name: 'CandyStore', app: candyStoreApp },
    { name: 'RecargaShark', app: recargaSharkApp },
    { name: 'AccessPlay', app: accessPlayApp }
  ];

  stores.forEach(store => {
    if (store.name === 'AccessPlay') {
      const wRef = store.app.database().ref('withdrawals');
      wRef.on('child_added', (snapshot) => {
        const wData = snapshot.val();
        if (wData && wData.status === 'pending') {
          processNewWithdrawal(snapshot.key, wData, store.app, store.name).catch(console.error);
        }
      });

      const tpRef = store.app.database().ref('tournament_participants');
      
      const handleTournamentParticipants = (tournamentSnap) => {
        const tId = tournamentSnap.key;
        const participants = tournamentSnap.val() || {};
        
        Object.keys(participants).forEach(uid => {
          const p = participants[uid];
          if (p.paymentStatus === 'pending_payment' && !p.botProcessed) {
            // Fetch tournament data for context
            store.app.database().ref('tournaments/' + tId).once('value').then(tSnap => {
              const tData = tSnap.val();
              if (tData) {
                processNewInscription(tId, uid, p, tData, store.app, store.name).catch(console.error);
              }
            }).catch(console.error);
          }
        });
      };

      tpRef.on('child_added', handleTournamentParticipants);
      tpRef.on('child_changed', handleTournamentParticipants);

      // Recalcular contadores automáticamente (Mantiene sincronizado 0/48)
      tpRef.on('value', (snap) => {
        const allParticipants = snap.val() || {};
        store.app.database().ref('tournaments').once('value').then(tSnap => {
          const tournaments = tSnap.val() || {};
          const updates = {};
          let globalCount = 0;
          
          Object.keys(tournaments).forEach(tId => {
            const participants = allParticipants[tId] || {};
            let count = 0;
            Object.values(participants).forEach(p => {
              // Excluimos fantasmas/rechazados
              if (p.paymentStatus === 'approved' || p.paymentStatus === 'free') {
                const extraMembers = p.teamMembers ? Object.values(p.teamMembers).filter(tm => tm.gameId !== p.gameId).length : 0;
                const adds = 1 + extraMembers;
                count += adds;
                globalCount += adds;
              }
            });
            if (tournaments[tId].participantsCount !== count) {
              updates[`tournaments/${tId}/participantsCount`] = count;
            }
          });
          
          updates['tournament_metadata/participants'] = globalCount;
          
          if (Object.keys(updates).length > 0) {
            store.app.database().ref().update(updates).catch(console.error);
          }
        }).catch(console.error);
      });
    }

    const ref = store.app.database().ref('orders');
    
    // Escuchar nuevos pedidos añadidos
    ref.on('child_added', (snapshot) => {
      const orderData = snapshot.val();
      const orderId = snapshot.key;
      processNewOrder(orderId, store.name, store.app, 'child_added').catch(err => console.error(err));
      
      if (orderData && orderData.status === 'processing') {
          pollApiStatus(orderId, orderData, store.app, store.name).catch(console.error);
      }
    });

    // También escuchar por si el frontend añade la imagen después o si se rectifica
    ref.on('child_changed', async (snapshot) => {
      const orderData = snapshot.val();
      const orderId = snapshot.key;

      // DETECCIÓN DE RECTIFICACIÓN
      if (orderData && orderData.status === 'pending') {
         const rawHistory = orderData.statusHistory || [];
         const history = Array.isArray(rawHistory) ? rawHistory : Object.values(rawHistory);
         const lastHistory = history[history.length - 1];
         // Si el último evento fue una rectificación
         if (lastHistory && lastHistory.note && lastHistory.note.toLowerCase().includes('rectificó')) {
             console.log(`🔄 [${store.name}] Rectificación detectada para #${orderId}. Re-intentando API...`);
             try {
                 const apiRes = await processApiTopupFromTelegram(orderData, store.app);
                 
                 let newStatus = apiRes.status;
                 let newAdminNote = apiRes.dbNote;
                 if (apiRes.apiOrderId) orderData.apiOrderId = apiRes.apiOrderId;
                 
                 if (newStatus === 'no-api') {
                     // Es un producto manual sin API. Debe ir a processing para entrega manual.
                     newStatus = 'processing';
                     newAdminNote = 'Cliente rectificó datos. Requiere entrega manual.';
                 }

                 orderData.status = newStatus;
                 orderData.adminNote = newAdminNote;
                 
                 const newHistory = [...history, {
                     status: newStatus,
                     timestamp: new Date().toISOString(),
                     note: newAdminNote
                 }];
                 
                 const rectUpdate = {
                     status: newStatus,
                     adminNote: newAdminNote,
                     updatedAt: new Date().toISOString(),
                     statusHistory: newHistory
                 };
                 if (orderData.apiOrderId) rectUpdate.apiOrderId = orderData.apiOrderId;
                 
                 await ref.child(orderId).update(rectUpdate);
                 // Actualizamos telegram
                 await syncTelegramStatus(orderId, orderData, store.name);
                 return; // Evitar que el resto del child_changed procese si acabamos de actualizar
             } catch (e) {
                 console.error('❌ Error re-procesando rectificación:', e);
             }
         }
      }

      handleRectificationNotification(orderData, store.name, store.app).catch(err => console.error(err));
      processNewOrder(orderId, store.name, store.app, 'child_changed').catch(err => console.error(err));
      syncTelegramStatus(orderId, orderData, store.name).catch(err => console.error(err));
      
      if (orderData && orderData.status === 'processing') {
          pollApiStatus(orderId, orderData, store.app, store.name).catch(console.error);
      }
    });

    // =====================================
    // LISTENER PARA MENSAJES DE SOPORTE
    // =====================================
    const messagesRef = store.app.database().ref('messages');
    
    const handleSupportMessage = async (snapshot) => {
      const convData = snapshot.val();
      const sessionId = snapshot.key;
      
      if (!convData || !convData.messages || !Array.isArray(convData.messages)) return;
      
      const lastMsgIndex = convData.messages.length - 1;
      const lastMsg = convData.messages[lastMsgIndex];
      
      if (lastMsg && lastMsg.sender === 'user' && !lastMsg.telegramSent) {
         try {
           // Marcar como enviado en Firebase inmediatamente
           await messagesRef.child(sessionId).child('messages').child(lastMsgIndex.toString()).update({ telegramSent: true });
           
           const storeConfig = bots[store.name];
           if (storeConfig && storeConfig.bot && storeConfig.chatId) {
             const escapeHtml = (text) => String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
             const contactInfo = convData.contact || 'Desconocido';
             
             const commonOptions = {
               parse_mode: 'HTML',
               reply_markup: {
                 inline_keyboard: [[{ text: '🔍 Abrir Panel Admin', url: storeConfig.adminUrl }]]
               }
             };

             if (lastMsg.type === 'image' && lastMsg.mediaData) {
               try {
                 const base64Data = lastMsg.mediaData.replace(/^data:image\/\w+;base64,/, '');
                 const imageBuffer = Buffer.from(base64Data, 'base64');
                 const caption = `📷 <b>Nuevo Mensaje de Soporte (Foto)</b>\n\n<b>Contacto:</b> ${escapeHtml(contactInfo)}${lastMsg.text ? `\n<b>Mensaje:</b> ${escapeHtml(lastMsg.text)}` : ''}\n\n<i>Responde desde el Panel Admin</i>`;
                 const photoOptions = { ...commonOptions, caption };
                 await storeConfig.bot.sendPhoto(storeConfig.chatId, imageBuffer, photoOptions, {
                   filename: 'soporte.jpg',
                   contentType: lastMsg.mimeType || 'image/jpeg'
                 });
               } catch (photoErr) {
                 console.error(`⚠️ [${store.name}] Error enviando foto a TG:`, photoErr.message);
                 const tgMsg = `📷 <b>Nuevo Mensaje de Soporte (Foto adjunta)</b>\n\n<b>Contacto:</b> ${escapeHtml(contactInfo)}${lastMsg.text ? `\n<b>Mensaje:</b> ${escapeHtml(lastMsg.text)}` : ''}\n\n<i>(Foto visible en el Panel Admin)</i>`;
                 await storeConfig.bot.sendMessage(storeConfig.chatId, tgMsg, commonOptions);
               }
             } else if (lastMsg.type === 'audio' && lastMsg.mediaData) {
               try {
                 const base64Data = lastMsg.mediaData.replace(/^data:audio\/\w+;base64,/, '');
                 const audioBuffer = Buffer.from(base64Data, 'base64');
                 const caption = `🎙️ <b>Nuevo Mensaje de Voz de Soporte (${lastMsg.duration ? lastMsg.duration + 's' : 'Audio'})</b>\n\n<b>Contacto:</b> ${escapeHtml(contactInfo)}\n\n<i>Responde desde el Panel Admin</i>`;
                 const audioOptions = { ...commonOptions, caption };
                 await storeConfig.bot.sendAudio(storeConfig.chatId, audioBuffer, audioOptions, {
                   filename: 'soporte_audio.ogg',
                   contentType: lastMsg.mimeType || 'audio/ogg'
                 });
               } catch (audioErr) {
                 console.error(`⚠️ [${store.name}] Error enviando audio a TG:`, audioErr.message);
                 const tgMsg = `🎙️ <b>Nuevo Mensaje de Voz de Soporte (${lastMsg.duration ? lastMsg.duration + 's' : 'Audio'})</b>\n\n<b>Contacto:</b> ${escapeHtml(contactInfo)}\n\n<i>(Escúchalo en el Panel Admin)</i>`;
                 await storeConfig.bot.sendMessage(storeConfig.chatId, tgMsg, commonOptions);
               }
             } else {
               const tgMsg = `💬 <b>Nuevo Mensaje de Soporte</b>\n\n<b>Contacto:</b> ${escapeHtml(contactInfo)}\n<b>Mensaje:</b> ${escapeHtml(lastMsg.text || 'Sin texto')}\n\n<i>Responde desde el Panel Admin</i>`;
               await storeConfig.bot.sendMessage(storeConfig.chatId, tgMsg, commonOptions);
             }
             console.log(`💬✅ [${store.name}] Notificación de soporte enviada a Telegram.`);
           }
         } catch (e) {
           console.error(`❌ [${store.name}] Error enviando msj de soporte:`, e.message);
         }
      }
    };

    messagesRef.on('child_added', handleSupportMessage);
    messagesRef.on('child_changed', handleSupportMessage);

    console.log(`👂 Escuchando pedidos y mensajes en tiempo real: ${store.name}`);
  });

  console.log('🚀 CEREBRO CENTRAL EN LÍNEA Y ESPERANDO PEDIDOS...');

  // ========================================
  // 7.5 LISTENER DE NOTIFICACIONES BANCARIAS (Solo AccessPlay)
  // ========================================
  const bankNotifRef = accessPlayApp.database().ref('bank_notifications');
  const bankVaultRef = accessPlayApp.database().ref('bank_vault');
  const accessPlayBotConfig = bots['AccessPlay'];

  bankNotifRef.on('child_added', async (snapshot) => {
    const notifData = snapshot.val();
    const notifId = snapshot.key;

    // Ignorar notificaciones ya procesadas o viejas (más de 5 minutos al arrancar)
    if (!notifData || notifData.processed) return;
    if (notifData.receivedAt && (Date.now() - notifData.receivedAt) > 5 * 60 * 1000) {
      // Marcar como procesada silenciosamente para no reprocesar al reiniciar
      await bankNotifRef.child(notifId).update({ processed: true }).catch(() => {});
      return;
    }

    // Marcar como procesada inmediatamente para evitar doble procesamiento
    await bankNotifRef.child(notifId).update({ processed: true });

    console.log(`\n🏦 [AccessPlay] Nueva notificación bancaria recibida: ${notifId}`);

    // ── Parsear la notificación ──
    const parsed = parseBankNotification(notifData.title, notifData.text);
    if (!parsed) {
      console.log(`⚠️ [AccessPlay] No se pudo parsear la notificación bancaria. Texto: "${notifData.text}"`);
      // Notificar al admin que llegó algo pero no se reconoció el formato
      const unknownMsg = `⚠️ <b>NOTIFICACIÓN BANCARIA NO RECONOCIDA</b>\n\n` +
        `📝 Título: ${notifData.title || 'N/A'}\n` +
        `📝 Texto: ${notifData.text || 'N/A'}\n\n` +
        `<i>El formato no coincide con PagoMóvil, Transferencia BDV ni Transferencia de otros bancos.</i>`;
      await accessPlayBotConfig.bot.sendMessage(accessPlayBotConfig.chatId, unknownMsg, { parse_mode: 'HTML' }).catch(console.error);
      return;
    }

    console.log(`🏦 [AccessPlay] Pago parseado: Ref=${parsed.ref} Monto=Bs.${parsed.amountBs} Tipo=${parsed.type}`);

    // ── Verificar si la referencia ya fue usada (anti-duplicados) ──
    try {
      const vaultSnap = await bankVaultRef.orderByChild('ref').equalTo(parsed.ref).once('value');
      const vaultEntries = vaultSnap.val();
      if (vaultEntries) {
        const alreadyUsed = Object.values(vaultEntries).some(v => v.used === true);
        if (alreadyUsed) {
          console.log(`🚨 [AccessPlay] Ref ${parsed.ref} ya fue usada. Ignorando pago duplicado.`);
          const dupMsg = `🚨 <b>PAGO BANCARIO DUPLICADO DETECTADO</b>\n\n` +
            `🔢 Ref: <code>${parsed.ref}</code>\n` +
            `💰 Monto: Bs. ${parsed.amountBs.toFixed(2)}\n\n` +
            `<i>Esta referencia ya fue usada para aprobar un pedido anterior. Ignorando.</i>`;
          await accessPlayBotConfig.bot.sendMessage(accessPlayBotConfig.chatId, dupMsg, { parse_mode: 'HTML' }).catch(console.error);
          return;
        }
      }
    } catch(e) { console.error('Error verificando vault duplicados:', e); }

    // ── Buscar pedido(s) que coincida(n) ──
    let matchedOrderIds = [];
    let matchedFirstOrder = null;
    if (global.isAutomationEnabled) {
      try {
        // En lugar de buscar solo 'pending', buscamos los últimos 150 pedidos.
        // Esto evita re-usar una referencia bancaria si el admin ya aprobó el pedido manualmente ANTES de que llegara la notificación.
        const ordersSnap = await accessPlayApp.database().ref('orders').orderByChild('createdAt').limitToLast(150).once('value');
        const recentOrders = ordersSnap.val() || {};

        for (const [orderId, order] of Object.entries(recentOrders)) {
          // Excluir pagos de billetera/PIN y pedidos rechazados
          if (order.paymentMethodId === 'wallet' || order.paymentMethodId === 'pin-redemption' || order.status === 'rejected') continue;

          // Buscar si la referencia bancaria coincide con alguna ref del pedido
          const orderRefs = [];
          if (Array.isArray(order.ocrNumbers)) orderRefs.push(...order.ocrNumbers.map(r => String(r).trim()));
          if (order.manualRef) orderRefs.push(String(order.manualRef).trim());

          const refMatches = orderRefs.some(r => isReferenceMatch(r, parsed.ref));
          if (!refMatches) continue;

          const groupEntries = isValidGroupPurchaseId(order.groupPurchaseId)
            ? Object.entries(recentOrders).filter(([k, o]) => o && o.status !== 'rejected' && (k === orderId || isLegitimateGroupSibling(order, o)))
            : [[orderId, order]];
          const pendingEntries = groupEntries.filter(([, o]) => o.status === 'pending');

          // ¡Match encontrado!
          if (pendingEntries.length === 0) {
            console.log(`⚠️ [AccessPlay] Ref ${parsed.ref} coincide con #${orderId} pero ya estaba '${order.status}'. Guardando en vault como USADA.`);
            await bankVaultRef.push({
              ref: parsed.ref,
              amountBs: parsed.amountBs,
              type: parsed.type,
              name: parsed.name || null,
              phone: parsed.phone || null,
              matchedOrder: orderId,
              matchedGroup: isValidGroupPurchaseId(order.groupPurchaseId) ? order.groupPurchaseId : null,
              used: true, // ¡Clave para evitar doble recarga!
              timestamp: Date.now()
            }).catch(console.error);

            matchedOrderIds = ['ALREADY_PROCESSED'];
            break;
          }

          // Verificar monto contra el total esperado (nunca auto-aprobar si expectedBs <= 0)
          const siblingData = groupEntries.filter(([k]) => k !== orderId).map(([, o]) => o);
          const expectedBs = getExpectedPaymentBs(order, siblingData);
          if (expectedBs <= 0) {
            console.warn(`🚨 [Seguridad] Ref ${parsed.ref} coincide con #${orderId} pero expectedBs=${expectedBs} <= 0. Saltando auto-aprobación.`);
            break;
          }
          const minAcceptable = expectedBs * 0.99; // 1% menos permitido
          if (parsed.amountBs < minAcceptable) {
            console.log(`⚠️ [AccessPlay] Ref ${parsed.ref} coincide con #${orderId} pero monto insuficiente: Banco=Bs.${parsed.amountBs} vs Mínimo=Bs.${minAcceptable.toFixed(2)}`);

            const matchedMap = Object.fromEntries(pendingEntries.map(([id]) => [id, true]));
            for (const [pId, pOrder] of pendingEntries) {
              await accessPlayApp.database().ref('orders/' + pId).update({
                status: 'rejected',
                botProcessed: true,
                adminNote: `Rechazado auto: Pago insuficiente (Recibido Bs.${parsed.amountBs}, Esperado Bs.${expectedBs.toFixed(2)})`
              });
              if (pOrder.telegramMessageId) {
                const rejectMarkup = {
                  inline_keyboard: [
                    [{ text: '❌ RECHAZADO (Monto insuficiente)', callback_data: 'ignore' }],
                    [{ text: '🔍 Abrir Panel Admin', url: accessPlayBotConfig.adminUrl }]
                  ]
                };
                await accessPlayBotConfig.bot.editMessageReplyMarkup(rejectMarkup, { chat_id: accessPlayBotConfig.chatId, message_id: pOrder.telegramMessageId }).catch(console.error);
              }
            }

            await bankVaultRef.push({
              ref: parsed.ref,
              amountBs: parsed.amountBs,
              type: parsed.type,
              name: parsed.name || null,
              phone: parsed.phone || null,
              matchedOrder: pendingEntries[0][0],
              matchedGroup: isValidGroupPurchaseId(order.groupPurchaseId) ? order.groupPurchaseId : null,
              matchedUserId: order.userId || null,
              matchedScreenshot: order.screenshot || null,
              matchedImageHash: order.imageHash || null,
              matchedContact: order.customerContact || null,
              matchedOrders: matchedMap,
              rejectedReason: 'Monto insuficiente',
              used: true,
              timestamp: Date.now()
            }).catch(console.error);

            matchedOrderIds = ['REJECTED'];
            break;
          }

          matchedFirstOrder = order;
          matchedOrderIds = pendingEntries.map(([id]) => id);
          break;
        }
      } catch(e) {
        console.error('Error buscando órdenes pendientes para banco:', e);
      }
    }

    // ── Si encontramos match: AUTO-APROBAR ──
    if (matchedOrderIds[0] === 'REJECTED') return;
    if (matchedOrderIds[0] === 'ALREADY_PROCESSED') return;

    if (matchedOrderIds.length > 0) {
      console.log(`✅ [AccessPlay] Match encontrado: Ref ${parsed.ref} → Pedido(s) ${matchedOrderIds.map(id => '#' + id).join(', ')}`);

      // Guardar en vault como "usada"
      await bankVaultRef.push({
        ref: parsed.ref,
        amountBs: parsed.amountBs,
        type: parsed.type,
        name: parsed.name || null,
        phone: parsed.phone || null,
        matchedOrder: matchedOrderIds[0],
        matchedGroup: isValidGroupPurchaseId(matchedFirstOrder?.groupPurchaseId) ? matchedFirstOrder.groupPurchaseId : null,
        groupExpectedCount: Math.max(1, Math.min(10, parseInt(matchedFirstOrder?.groupPurchaseTotal, 10) || matchedOrderIds.length)),
        matchedUserId: matchedFirstOrder?.userId || null,
        matchedScreenshot: matchedFirstOrder?.screenshot || null,
        matchedImageHash: matchedFirstOrder?.imageHash || null,
        matchedContact: matchedFirstOrder?.customerContact || null,
        matchedOrders: Object.fromEntries(matchedOrderIds.map(id => [id, true])),
        used: true,
        timestamp: Date.now()
      }).catch(console.error);

      // Auto-aprobar cada pedido pendiente encontrado
      for (const mId of matchedOrderIds) {
        try {
          await autoApproveOrder(mId, 'AccessPlay', parsed);
        } catch(e) {
          console.error(`❌ [AccessPlay] Error en autoApproveOrder para #${mId}:`, e);
        }
      }
      return;
    }

    // ── Sin match: guardar como pago adelantado silenciosamente ──
    console.log(`⚠️ [AccessPlay] Sin match para Ref ${parsed.ref}. Guardando en bank_vault silenciosamente.`);

    await bankVaultRef.push({
      ref: parsed.ref,
      amountBs: parsed.amountBs,
      type: parsed.type,
      name: parsed.name || null,
      phone: parsed.phone || null,
      matchedOrder: null,
      used: false,
      timestamp: Date.now()
    });
  });

  console.log('🏦 Escuchando notificaciones bancarias para AccessPlay...');
}

// ========================================
// 8. ESCUCHAR BOTONES DE TELEGRAM (CALLBACKS)
// ========================================
const storeApps = { CandyStore: candyStoreApp, RecargaShark: recargaSharkApp, AccessPlay: accessPlayApp };
const telegramLocks = new Set(); // Candado anti doble-clic en Telegram

function resolveRejectMessage(reasonCode) {
  if (reasonCode === 'monto') return '💰 Monto Incompleto';
  if (reasonCode === 'duplicado') return '⚠️ Pago duplicado';
  if (reasonCode === 'captura') return '🖼️ Error captura no cargó, enviar el pago nuevamente';
  if (reasonCode === 'noref') return '🔍 Referencia de pago no encontrada';
  if (reasonCode === 'general') return '🚫 Pedido rechazado';
  return 'Pedido rechazado';
}

async function getGroupOrdersByGroupId(appInstance, groupId) {
  if (!isValidGroupPurchaseId(groupId)) return [];
  const snap = await appInstance.database().ref('orders').orderByChild('createdAt').limitToLast(150).once('value');
  const allOrders = snap.val() || {};
  const candidates = Object.entries(allOrders)
    .map(([key, val]) => ({ ...(val || {}), id: (val && val.id) || key }))
    .filter(o => o.groupPurchaseId === groupId)
    .sort((a, b) => (parseInt(a.groupPurchaseIndex, 10) || 0) - (parseInt(b.groupPurchaseIndex, 10) || 0));
  if (candidates.length === 0) return [];
  const anchor = candidates[0];
  return candidates.filter(o => o.id === anchor.id || isLegitimateGroupSibling(anchor, o));
}

async function rejectOrderFromTelegram(orderId, rejectMsg, storeName, botConfig, chatId, targetMessageId) {
  const appInstance = storeApps[storeName];
  if (!appInstance) return 'error';
  if (telegramLocks.has(orderId)) return 'locked';
  telegramLocks.add(orderId);

  try {
    const dbRef = appInstance.database().ref('orders/' + orderId);
    const snap = await dbRef.once('value');
    const orderData = snap.val();

    if (!orderData || orderData.status !== 'pending') {
      return 'already_processed';
    }

    const statusHistory = orderData.statusHistory || [];
    statusHistory.push({ status: 'rejected', timestamp: new Date().toISOString(), note: rejectMsg });

    await dbRef.update({
      status: 'rejected', adminNote: rejectMsg, rejectReason: rejectMsg,
      updatedAt: new Date().toISOString(), statusHistory
    });

    // Reembolso si pagó con monedero
    if (orderData.paymentMethodId === 'wallet' && orderData.userId && orderData.productType !== 'wallet-recharge') {
      try {
        const walletRef = appInstance.database().ref('users/' + orderData.userId + '/wallet');
        const walletSnap = await walletRef.once('value');
        const amountToRefund = parseFloat(orderData.priceUsd || 0);
        await walletRef.set((parseFloat(walletSnap.val() || 0)) + amountToRefund);
        await appInstance.database().ref('users/' + orderData.userId + '/transactions').push({
          id: Date.now().toString(), type: 'deposit', amount: amountToRefund,
          description: `Pago reembolsado por pedido rechazado (#${orderData.id})`, date: Date.now()
        });
        console.log(`💸 Reembolso de $${amountToRefund} aplicado a ${orderData.userId}`);
      } catch(e) { console.error('Error reembolsando monedero:', e); }
    }

    try {
      if (orderData.userId) {
        const isWallet = orderData.productType === 'wallet-recharge';
        await notifyAndPushUser(appInstance, orderData.userId, {
          title: isWallet ? 'Recarga Rechazada ❌' : 'Pedido Rechazado ❌',
          body: isWallet
            ? `Tu solicitud de recarga de monedero por $${parseFloat(orderData.priceUsd||0).toFixed(2)} ha sido rechazada. Nota: ${rejectMsg}`
            : `Tu pedido de ${orderData.productName} ha sido rechazado. Nota: ${rejectMsg}`,
          type: isWallet ? 'wallet' : 'order',
          url: `/index.html?view=tracking&order=${orderData.id}`,
          tag: 'order-' + orderData.id
        });
        console.log(`🔔 Notificación de rechazo enviada al usuario ${orderData.userId}`);
      }
    } catch(e) { console.error('Error enviando notificación de rechazo:', e); }

    if (targetMessageId) {
      const newMarkup = {
        inline_keyboard: [
          [{ text: `❌ ${rejectMsg.toUpperCase()}`, callback_data: 'noop' }],
          [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]
        ]
      };
      try { await botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: chatId, message_id: targetMessageId }); } catch(e) {
        console.error(`[${storeName}] Error editando markup en rejectreason:`, e.message);
      }
    }
    console.log(`❌ [${storeName}] Pedido #${orderId} RECHAZADO: ${rejectMsg}`);
    return 'rejected';
  } catch(e) {
    console.error(`[${storeName}] Error rechazando #${orderId}:`, e.message);
    return 'error';
  } finally {
    telegramLocks.delete(orderId);
  }
}

async function approveOrderFromTelegram(orderId, storeName, botConfig, chatId, targetMessageId) {
  const appInstance = storeApps[storeName];
  if (!appInstance) return 'error';
  if (telegramLocks.has(orderId)) return 'locked';
  telegramLocks.add(orderId);
  console.log(`[${storeName}] 🔒 Lock activado para:`, orderId);

  try {
    console.log(`[${storeName}] 📡 Consultando Firebase para el pedido:`, orderId);
    const dbRef = appInstance.database().ref('orders/' + orderId);
    const snap = await dbRef.once('value');
    const orderData = snap.val();

    if (!orderData || (orderData.status !== 'pending' && orderData.status !== 'processing')) {
      console.log(`[${storeName}] ⚠️ Pedido no existe o ya finalizado: #${orderId} (status: ${orderData?.status})`);
      if (targetMessageId) {
        try {
          await botConfig.bot.editMessageReplyMarkup(
            { inline_keyboard: [[{ text: '⚠️ Pedido ya procesado o no existe', callback_data: 'noop' }], [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]] },
            { chat_id: chatId, message_id: targetMessageId }
          );
        } catch(e) {}
      }
      return 'already_processed';
    }

    console.log(`[${storeName}] ✅ Procesando aprobación para:`, orderId);
    let newStatus = 'completed';
    let buttonText = '✅ PEDIDO APROBADO';
    let adminNote = 'Recarga exitosa';

    // Mostrar botón de cargando mientras procesa la API (solo si tiene apiProvider)
    const hasApi = orderData.apiProvider !== undefined && orderData.apiProvider !== null && orderData.apiProvider !== '' && orderData.apiProductId !== undefined && orderData.apiProductId !== null && orderData.apiProductId !== '';
    if (hasApi) {
      if (targetMessageId) {
        try {
          await botConfig.bot.editMessageReplyMarkup(
            { inline_keyboard: [[{ text: '⏳ Procesando recarga...', callback_data: 'noop' }], [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]] },
            { chat_id: chatId, message_id: targetMessageId }
          );
        } catch(e) {}
      }

      console.log(`[${storeName}] 🤖 Pedido tiene API configurada, intentando procesar...`);
      try {
        const apiRes = await processApiTopupFromTelegram(orderData, appInstance);
        console.log(`[${storeName}] 🤖 Respuesta API:`, apiRes);
        if (apiRes.status === 'no-api') {
          // Admin aprobó manualmente un producto sin API válida → completar directamente
          newStatus = 'completed';
          buttonText = '✅ PEDIDO APROBADO';
          adminNote = 'Recarga exitosa';
        } else {
          newStatus = apiRes.status;
          buttonText = apiRes.msg;
          adminNote = apiRes.dbNote || adminNote;
          if (apiRes.apiOrderId) orderData.apiOrderId = apiRes.apiOrderId;
        }
      } catch(e) { console.error(`[${storeName}] Error en API desde bot:`, e); }
    }

    const statusHistory = orderData.statusHistory || [];
    statusHistory.push({ status: newStatus, timestamp: new Date().toISOString(), note: adminNote });

    console.log(`[${storeName}] 💾 Actualizando BD a status:`, newStatus);
    const tgOrderUpdate = {
      status: newStatus, adminNote, updatedAt: new Date().toISOString(), statusHistory
    };
    if (orderData.apiOrderId) tgOrderUpdate.apiOrderId = orderData.apiOrderId;
    await dbRef.update(tgOrderUpdate);

    if (targetMessageId) {
      const finalMarkup = {
        inline_keyboard: [
          [{ text: buttonText, callback_data: 'noop' }],
          [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]
        ]
      };
      try {
        await botConfig.bot.editMessageReplyMarkup(finalMarkup, { chat_id: chatId, message_id: targetMessageId });
      } catch(e) { console.error(`[${storeName}] Error actualizando markup final:`, e.message); }
    }
    console.log(`✅ [${storeName}] Pedido #${orderId} aprobado: ${buttonText}`);

    if (newStatus === 'completed') {
      await applyVipRewards(orderData, appInstance, storeName);
      await applyWalletAndReferralRewards(orderData, appInstance, storeName);

      try {
        if (orderData.userId) {
          await notifyAndPushUser(appInstance, orderData.userId, {
            title: orderData.productType === 'wallet-recharge' ? 'Recarga Exitosa 💵' : 'Pedido Completado ✅',
            body: orderData.productType === 'wallet-recharge' ? `Tu recarga de monedero por $${parseFloat(orderData.priceUsd||0).toFixed(2)} ha sido procesada con éxito.` : `Tu pedido de ${orderData.productName} ha sido procesado con éxito.${adminNote ? ` Nota: ${adminNote}` : ''}`,
            type: orderData.productType === 'wallet-recharge' ? 'wallet' : 'order',
            url: `/index.html?view=tracking&order=${orderId}`,
            tag: 'order-' + orderId
          });
          console.log(`🔔 Notificación de aprobación enviada al usuario ${orderData.userId}`);
        }
      } catch(e) { console.error('Error enviando notificación de aprobación:', e); }
    }

    if (adminNote && (adminNote.includes('Código entregado') || adminNote.includes('Códigos entregados'))) {
      const codeMsg = `🤖 <b>ENTREGA DE CÓDIGO — #${orderId}</b>\n\n${adminNote}`;
      await botConfig.bot.sendMessage(chatId, codeMsg, { parse_mode: 'HTML' }).catch(console.error);
    }

    if (newStatus === 'rejected') {
      try {
        if (orderData.userId) {
          await notifyAndPushUser(appInstance, orderData.userId, {
            title: 'Pedido Rechazado ❌',
            body: `Tu pedido de ${orderData.productName || 'producto'} ha sido rechazado. Nota: ${adminNote || 'Rechazado por API'}`,
            type: 'order',
            url: `/index.html?view=tracking&order=${orderId}`,
            tag: 'order-' + orderId
          });
          console.log(`🔔 Notificación de RECHAZO (API) enviada al usuario ${orderData.userId}`);
        }
      } catch (e) {
        console.error('Error enviando notificación de rechazo (API):', e);
      }
    }

    if (newStatus === 'processing') {
      try {
        if (orderData.userId) {
          await notifyAndPushUser(appInstance, orderData.userId, {
            title: 'Pedido en Proceso ⚙️',
            body: `Tu pedido de ${orderData.productName || 'producto'} ahora está: PROCESANDO ⚙️.`,
            type: 'order',
            url: `/index.html?view=tracking&order=${orderId}`,
            tag: 'order-' + orderId
          });
          console.log(`🔔 Notificación de PROCESANDO enviada al usuario ${orderData.userId}`);
        }
      } catch (e) {
        console.error('Error enviando notificación de proceso:', e);
      }

      pollApiStatus(orderId, orderData, appInstance, storeName, chatId, targetMessageId);
    }
    return newStatus;
  } catch (e) {
    console.error(`[${storeName}] Error aprobando #${orderId}:`, e.message);
    if (targetMessageId) {
      try {
        await botConfig.bot.editMessageReplyMarkup(
          { inline_keyboard: [[{ text: '❌ Error interno — intenta de nuevo', callback_data: 'noop' }], [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]] },
          { chat_id: chatId, message_id: targetMessageId }
        );
      } catch(err) {}
    }
    return 'error';
  } finally {
    telegramLocks.delete(orderId);
    console.log(`[${storeName}] 🔓 Lock liberado para:`, orderId);
  }
}

Object.keys(bots).forEach(storeName => {
  const botConfig = bots[storeName];

  // ================= DEBUG MASTER =================
  botConfig.bot.on('message', (msg) => {
    console.log(`[DEBUG-MASTER] [${storeName}] 📩 Mensaje recibido de ${msg.chat.id}: ${msg.text || 'Sin texto'}`);
  });
  botConfig.bot.on('callback_query', (query) => {
    console.log(`[DEBUG-MASTER] [${storeName}] 👆 CLICK EN BOTÓN RECIBIDO: ${query.data}`);
  });
  // ================================================

  botConfig.bot.on('message', async (msg) => {
    // --- LÓGICA DE RECHAZO PERSONALIZADO (ForceReply) ---
    if (msg.reply_to_message && msg.reply_to_message.text && msg.text) {
      const match = msg.reply_to_message.text.match(/Escribe el motivo del rechazo para el pedido #([A-Za-z0-9-]+):/);
      if (match) {
        const orderId = match[1];
        const customReason = msg.text.trim();
        const appInstance = storeApps[storeName];
        try {
            const dbRef = appInstance.database().ref('orders/' + orderId);
            const snap = await dbRef.once('value');
            const orderData = snap.val();

            if (!orderData || orderData.status !== 'pending') {
              botConfig.bot.sendMessage(msg.chat.id, `⚠️ El pedido #${orderId} ya fue procesado o no existe.`);
              return;
            }

            const statusHistory = orderData.statusHistory || [];
            statusHistory.push({ status: 'rejected', timestamp: new Date().toISOString(), note: customReason });

            // Reembolso si pagó con monedero
            if (orderData.paymentMethodId === 'wallet' && orderData.userId && orderData.productType !== 'wallet-recharge') {
              try {
                const walletRef = appInstance.database().ref('users/' + orderData.userId + '/wallet');
                const walletSnap = await walletRef.once('value');
                const amountToRefund = parseFloat(orderData.priceUsd || 0);
                await walletRef.set((parseFloat(walletSnap.val() || 0)) + amountToRefund);
                await appInstance.database().ref('users/' + orderData.userId + '/transactions').push({
                  id: Date.now().toString(), type: 'deposit', amount: amountToRefund,
                  description: `Pago reembolsado por pedido rechazado (#${orderData.id})`, date: Date.now()
                });
                console.log(`💸 Reembolso de $${amountToRefund} aplicado a ${orderData.userId}`);
              } catch(e) { console.error('Error reembolsando monedero (custom reject):', e); }
            }

            await dbRef.update({
              status: 'rejected', adminNote: customReason, rejectReason: customReason,
              updatedAt: new Date().toISOString(), statusHistory
            });
            
            botConfig.bot.sendMessage(msg.chat.id, `✅ Pedido #${orderId} rechazado con motivo personalizado.`);
            
            if (orderData.telegramMessageId) {
                const newMarkup = {
                    inline_keyboard: [
                        [{ text: `❌ RECHAZADO: ${customReason.substring(0, 20)}${customReason.length > 20 ? '...' : ''}`, callback_data: 'noop' }],
                        [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]
                    ]
                };
                botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: msg.chat.id, message_id: orderData.telegramMessageId }).catch(()=>{});
            }
        } catch(e) {
            console.error(`[${storeName}] Error procesando rechazo personalizado:`, e);
        }
        return;
      }
    }

    if (msg.text && msg.text === '/reparar_referidos') {
      const chatId = msg.chat.id;
      if (chatId.toString() !== botConfig.chatId.toString()) return; // Solo admin
      
      const db = storeApps[storeName].database();
      botConfig.bot.sendMessage(chatId, "🔍 Iniciando escaneo de referidos atrasados...");

      try {
        const [usersSnap, ordersSnap] = await Promise.all([
          db.ref('users').once('value'),
          db.ref('orders').once('value')
        ]);
        
        const users = usersSnap.val() || {};
        const orders = ordersSnap.val() || {};
        
        const usersWithCompletedOrders = new Set();
        for (const orderId in orders) {
          if (orders[orderId].status === 'completed' && orders[orderId].userId) {
            usersWithCompletedOrders.add(orders[orderId].userId);
          }
        }

        let recompensasEntregadas = 0;

        for (const uid in users) {
          const user = users[uid];
          if (user.referredBy && !user.hasMadeFirstPurchase && usersWithCompletedOrders.has(uid)) {
            const refQuerySnap = await db.ref('users').orderByChild('referralCode').equalTo(user.referredBy).once('value');
            if (refQuerySnap.exists()) {
              const referrerUid = Object.keys(refQuerySnap.val())[0];
              let exito = false;
              
              await db.ref('users/' + referrerUid).transaction(refUser => {
                if (!refUser) return refUser;
                const role = refUser.role || 'cliente';
                if (!['cliente', 'influencer', 'partner'].includes(role)) return undefined;
                
                const maxRef = (role === 'influencer' || role === 'partner') ? (refUser.referralLimit || 100) : 10;
                if ((refUser.referralsCount || 0) >= maxRef) return undefined;
                
                refUser.points = (refUser.points || 0) + 12;
                refUser.referralsCount = (refUser.referralsCount || 0) + 1;
                refUser.referralsEarnedPoints = (refUser.referralsEarnedPoints || 0) + 12;
                if (role === 'influencer' && refUser.referralsCount >= 100) {
                  refUser.role = 'partner';
                }
                exito = true;
                return refUser;
              });

              if (exito) {
                await db.ref('users/' + referrerUid + '/transactions').push({
                  id: Date.now().toString(),
                  type: 'deposit',
                  amount: 0,
                  description: `Bono referido atrasado (${user.name || user.email || 'Amigo'} / Reintegro Comando): +12 PTS`,
                  date: Date.now()
                });
                await db.ref('users/' + uid).update({ hasMadeFirstPurchase: true });
                recompensasEntregadas++;
                botConfig.bot.sendMessage(chatId, `✅ Reintegro: +12 PTS a código ${user.referredBy} por invitar a ${user.email}`);
              } else {
                await db.ref('users/' + uid).update({ referredBy: null, hasMadeFirstPurchase: true });
              }
            }
          }
        }
        
        botConfig.bot.sendMessage(chatId, `🎉 ¡Terminado! Se entregaron ${recompensasEntregadas} bonos de referidos atrasados.`);
      } catch (e) {
        botConfig.bot.sendMessage(chatId, `❌ Error en reparación: ${e.message}`);
      }
    }

    if (msg.text && msg.text === '/apagar auto') {
      const chatId = msg.chat.id;
      if (chatId.toString() !== botConfig.chatId.toString()) return; // Solo admin
      global.isAutomationEnabled = false;
      botConfig.bot.sendMessage(chatId, `🛑 <b>AUTOMATIZACIÓN APAGADA</b> 🛑\n\nEl robot ya no aprobará ni rechazará pedidos automáticamente ni se conectará con Ujubii/TiendaGift. Todos los pedidos quedarán en "Pendiente" para que los apruebes manualmente mediante los botones de Telegram.`, { parse_mode: 'HTML' });
      return;
    }

    if (msg.text && msg.text === '/encender auto') {
      const chatId = msg.chat.id;
      if (chatId.toString() !== botConfig.chatId.toString()) return; // Solo admin
      global.isAutomationEnabled = true;
      botConfig.bot.sendMessage(chatId, `✅ <b>AUTOMATIZACIÓN ENCENDIDA</b> ✅\n\nEl robot vuelve a tomar el control. Aprobará, rechazará y despachará pedidos automáticamente.`, { parse_mode: 'HTML' });
      return;
    }

    if (msg.text && msg.text === '/reparar_gastos') {
      const chatId = msg.chat.id;
      if (chatId.toString() !== botConfig.chatId.toString()) return; // Solo admin
      
      const db = storeApps[storeName].database();
      botConfig.bot.sendMessage(chatId, "🔍 Calculando y reparando gastos de revendedores...");

      try {
        const [ordersSnap, usersSnap] = await Promise.all([
          db.ref('orders').once('value'),
          db.ref('users').once('value')
        ]);
        
        const orders = ordersSnap.val() || {};
        const users = usersSnap.val() || {};
        
        const spentMap = {};
        Object.values(orders).forEach(o => {
          if ((o.status === 'completed' || o.status === 'completado' || o.status === 'old') && o.productType !== 'wallet-recharge') {
            spentMap[o.userId] = (spentMap[o.userId] || 0) + (Number(o.priceUsd) || 0);
          }
        });
        
        const updates = {};
        let count = 0;
        for (const uid in users) {
          if (users[uid].role === 'revendedor' && spentMap[uid] && users[uid].totalSpent !== spentMap[uid]) {
            updates[uid + '/totalSpent'] = spentMap[uid];
            count++;
          }
        }
        
        if (count > 0) {
          await db.ref('users').update(updates);
          botConfig.bot.sendMessage(chatId, `🎉 ¡Listo! Se corrigieron los gastos de ${count} revendedores de forma segura, sin tocar puntos ni cashback de los demás clientes.`);
        } else {
          botConfig.bot.sendMessage(chatId, `ℹ️ Todos los revendedores ya estaban corregidos o no hay nada que actualizar.`);
        }
      } catch (e) {
        botConfig.bot.sendMessage(chatId, `❌ Error en reparación de gastos: ${e.message}`);
      }
    }

    // ── COMANDO /resumen ──
    if (msg.text && msg.text.startsWith('/resumen')) {
      const chatId = msg.chat.id;
      if (chatId.toString() !== botConfig.chatId.toString()) return; // Solo admin

      const parts = msg.text.trim().toLowerCase().split(/\s+/);
      const arg = parts[1] || '';

      let period = 'hoy';
      if (arg === 'ayer') period = 'ayer';
      else if (arg === 'semanal' || arg === 'semana') period = 'semanal';
      else if (arg === 'mensual' || arg === 'mes') period = 'mensual';

      const periodLabels = { hoy: 'del día', ayer: 'de ayer', semanal: 'semanal', mensual: 'mensual' };
      await botConfig.bot.sendMessage(chatId, `⏳ Generando resumen ${periodLabels[period]}...`);

      try {
        const msg = await generateSalesReport(storeName, period);
        if (msg) {
          await botConfig.bot.sendMessage(chatId, msg, { parse_mode: 'HTML' });
        } else {
          await botConfig.bot.sendMessage(chatId, '❌ No se pudo generar el resumen para esta tienda.');
        }
      } catch (e) {
        await botConfig.bot.sendMessage(chatId, `❌ Error generando resumen: ${e.message}`);
      }
      return;
    }

    if (msg.text && (msg.text === '/reparar_torneos' || msg.text === 'reparar_torneos')) {
      const chatId = msg.chat.id;
      if (chatId.toString() !== botConfig.chatId.toString()) return; // Solo admin
      
      // Asegurarse de que solo aplique para AccessPlay
      if (storeName !== 'AccessPlay') return;
      
      const db = storeApps[storeName].database();
      botConfig.bot.sendMessage(chatId, "🛠️ Iniciando el Bot de Limpieza de Bugs de Torneos...");

      try {
        // 1. Obtener todos los torneos
        const torneosSnap = await db.ref('tournaments').once('value');
        const torneos = torneosSnap.val() || {};
        
        // 2. Obtener inscripciones reales
        const participantesSnap = await db.ref('tournament_participants').once('value');
        const participantes = participantesSnap.val() || {};
        
        let completedCount = 0;
        let activeCount = 0;
        let globalParticipants = 0;
        let updates = {};
        let logs = [];
        let erroresEncontrados = 0;
        
        for (const tId in torneos) {
            const t = torneos[tId];
            
            // Contar torneos para las estadísticas globales
            if (t.status === 'completed' || t.status === 'completado') {
                completedCount++;
            } else if (t.status === 'registration_open' || t.status === 'ongoing' || t.status === 'in_progress' || t.status === 'upcoming' || t.status === 'active') {
                activeCount++;
            }
            
            // "Que no toque los torneos que estan en curso (jugándose)"
            if (t.status === 'in_progress' || t.status === 'ongoing') {
                continue;
            }
            
            // Contar inscripciones reales evitando "fantasmas" (rechazados) y contando miembros de equipo
            const inscripciones = participantes[tId] || {};
            let realCount = 0;
            
            Object.values(inscripciones).forEach(p => {
                if (p.paymentStatus === 'approved' || p.paymentStatus === 'free') {
                    // Contamos al líder + los miembros de su equipo (evitando doble conteo del líder si está en el array)
                    const extraMembers = p.teamMembers ? Object.values(p.teamMembers).filter(tm => tm.gameId !== p.gameId).length : 0;
                    realCount += 1 + extraMembers;
                    globalParticipants += 1 + extraMembers;
                }
            });
            
            const currentCount = t.participantsCount || 0;
            
            if (realCount !== currentCount) {
                logs.push(`- Torneo ${t.name || t.title || tId}: decía ${currentCount} -> ahora ${realCount}`);
                updates[`tournaments/${tId}/participantsCount`] = realCount;
                erroresEncontrados++;
            }
        }
        
        // Actualizar estadísticas globales correctas
        const metaSnap = await db.ref('tournament_metadata').once('value');
        const meta = metaSnap.val() || {};
        
        if ((meta.completed || 0) !== completedCount) {
            logs.push(`- Torneos Finalizados: decía ${meta.completed || 0} -> ahora ${completedCount}`);
            updates[`tournament_metadata/completed`] = completedCount;
            erroresEncontrados++;
        }
        
        if ((meta.active || 0) !== activeCount) {
            logs.push(`- Torneos Activos: decía ${meta.active || 0} -> ahora ${activeCount}`);
            updates[`tournament_metadata/active`] = activeCount;
            erroresEncontrados++;
        }
        
        // Aplicar actualizaciones masivas a Firebase
        if (Object.keys(updates).length > 0) {
            await db.ref().update(updates);
            
            let finalMsg = `✅ ¡Limpieza de Bugs Exitosa!\n\nSe corrigieron ${erroresEncontrados} errores de sincronización:\n`;
            finalMsg += logs.join('\n');
            botConfig.bot.sendMessage(chatId, finalMsg);
        } else {
            botConfig.bot.sendMessage(chatId, `✅ Todo estaba sincronizado perfectamente. No había bugs de conteo.`);
        }
      } catch (e) {
        botConfig.bot.sendMessage(chatId, `❌ Error crítico en el bot: ${e.message}`);
      }
    }

    // ── COMANDO /reiniciar juego (REINICIO TOTAL DE KAI SURVIVOR / ARCADE A 0) ──
    const incomingCmd = (msg.text || '').trim().toLowerCase();
    if (
      incomingCmd === '/reiniciar juego' ||
      incomingCmd === '/reiniciar_juego' ||
      incomingCmd === '/reset_juego' ||
      incomingCmd === '/reset_game' ||
      incomingCmd === 'reiniciar juego'
    ) {
      const chatId = msg.chat.id;
      // Solo admin de AccessPlay
      if (chatId.toString() !== botConfig.chatId.toString() && (!msg.from || msg.from.id.toString() !== botConfig.chatId.toString())) {
        return;
      }

      // Solo aplica para AccessPlay
      if (storeName !== 'AccessPlay') return;

      const db = storeApps[storeName].database();
      await botConfig.bot.sendMessage(chatId, "⏳ <b>Iniciando formateo total de Kai Survivor a 0 en Firebase...</b>", { parse_mode: 'HTML' });

      try {
        const usersSnap = await db.ref('users').once('value');
        const users = usersSnap.val() || {};
        const userCount = Object.keys(users).length;
        const updates = {};

        for (const u of Object.keys(users)) {
          updates[`users/${u}/arcadeCoins`] = 0;
          updates[`users/${u}/arcadeInventory`] = null;
          updates[`users/${u}/arcadeMatches`] = null;
          updates[`users/${u}/arcadeBestScore`] = null;
          updates[`users/${u}/arcadeBestTime`] = null;
        }

        updates['arcade/weeks'] = null;
        updates['arcade/active_matches'] = null;
        updates['arcade/rate_limit'] = null;
        updates['arcade/audit_claims'] = null;
        updates['arcade/matches'] = null;
        const now = Date.now();
        const RESET_VERSION = 'v5_silkroad_reset_202611_c';
        updates['arcade/global_reset_timestamp'] = now;
        updates['arcade/global_reset_version'] = RESET_VERSION;

        await db.ref().update(updates);

        const replyMsg =
          `🤖 <b>ROBOT DE TIENDA ACCESPLAY</b>\n\n` +
          `🎮 <b>¡REINICIO TOTAL DE KAI SURVIVOR COMPLETADO!</b> 📱✨\n\n` +
          `El juego ha sido formateado a 0 exitosamente como un teléfono de fábrica:\n` +
          `• 🏆 <b>Top Rankings Semanales:</b> Reiniciados a 0.\n` +
          `• 🪙 <b>Monedas Arcade:</b> ${userCount} cuentas reseteadas a 0 monedas.\n` +
          `• ⚔️ <b>Progresos y Equipamiento:</b> Implantes, armaduras Silkroad e inventarios borrados a 0.\n` +
          `• 🛡️ <b>Anti-Cheat:</b> Sesiones activas y cachés depurados.\n` +
          `• 🏷️ <b>Versión Global:</b> ${RESET_VERSION}\n\n` +
          `🚀 <i>¡Todos los jugadores comenzarán desde cero con la nueva actualización limpia!</i>`;

        await botConfig.bot.sendMessage(chatId, replyMsg, { parse_mode: 'HTML' });
        console.log(`✅ [AccessPlay] Reseteo total de Arcade completado. ${userCount} usuarios reseteados.`);
      } catch (err) {
        console.error(`❌ [AccessPlay] Error ejecutando reseteo total de Arcade:`, err);
        await botConfig.bot.sendMessage(chatId, `❌ Error ejecutando reseteo: ${err.message}`);
      }
      return;
    }
  });

  botConfig.bot.on('polling_error', (error) => {
    console.error(`[${storeName}] ⚠️ Polling error detectado:`, error.message);
  });

  botConfig.bot.on('callback_query', async (query) => {
    console.log(`[${storeName}] ➡️ Recibido callback_query:`, query.data);

    // ✅ FIX CRÍTICO: Responder a Telegram INMEDIATAMENTE para que el botón
    // no quede cargando. Hacemos todo el procesamiento DESPUÉS de esto.
    // Telegram requiere respuesta en <60s, pero con API calls y Firebase
    // podemos exceder ese límite. Responder ya elimina el spinner.
    try { await botConfig.bot.answerCallbackQuery(query.id); } catch(e) {
      console.warn(`[${storeName}] ⚠️ answerCallbackQuery inicial falló (puede ser query expirada):`, e.message);
    }

    try {
      const data = query.data || '';

      // Sin mensaje asociado (puede pasar con mensajes muy viejos)
      if (!query.message) {
        console.log(`[${storeName}] ⚠️ Callback sin mensaje asociado. Ignorado.`);
        return;
      }

      const chatId = query.message.chat.id;
      const messageId = query.message.message_id;

      // Verificar que el callback provenga exclusivamente del chat administrador configurado
      if (String(chatId) !== String(botConfig.chatId)) {
        console.warn(`🚨 [${storeName}] Callback bloqueado desde chat no autorizado: ${chatId}`);
        return;
      }

      // Botones informativos - ya se respondió arriba, solo salir
      if (data === 'ignore' || data === 'noop') return;

      // Datos desconocidos - ignorar silenciosamente
      if (
        !data.startsWith('approve_') &&
        !data.startsWith('reject_') &&
        !data.startsWith('rejectreason_') &&
        !data.startsWith('cancelreject_') &&
        !data.startsWith('approvegrp_') &&
        !data.startsWith('rejectgrp_') &&
        !data.startsWith('rjgrp_') &&
        !data.startsWith('cancelrjgrp_') &&
        !data.startsWith('ai_') &&
        !data.startsWith('ri_')
      ) {
        console.log(`[${storeName}] ⚠️ Callback data ignorado:`, data);
        return;
      }

      // ── INSCRIPCIONES PAGAS (TOURNAMENTS) ──
      if (data.startsWith('ai_') || data.startsWith('ri_')) {
        const isApprove = data.startsWith('ai_');
        const actionId = data.replace(isApprove ? 'ai_' : 'ri_', '');
        const appInstance = storeApps[storeName];
        
        const lockId = `tinsc_${actionId}`;
        if (telegramLocks.has(lockId)) {
          try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⏳ Procesando inscripción...' }); } catch(e){}
          return;
        }
        telegramLocks.add(lockId);

        try {
          const actionRef = appInstance.database().ref(`botActions/${actionId}`);
          const actionSnap = await actionRef.once('value');
          const actionData = actionSnap.val();

          if (!actionData) {
            try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⚠️ Acción expirada o inválida.', show_alert: true }); } catch(e){}
            return;
          }

          const tId = actionData.tournamentId;
          const uId = actionData.userId;

          const pRef = appInstance.database().ref(`tournament_participants/${tId}/${uId}`);
          const snap = await pRef.once('value');
          const pData = snap.val();

          console.log(`[${storeName}] Tournament data for ${tId}/${uId}:`, pData);
          if (!pData) {
            try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⚠️ Inscripción no encontrada.', show_alert: true }); } catch(e){}
            return;
          }

          if (pData.paymentStatus !== 'pending' && pData.paymentStatus !== 'pending_payment') {
            console.log(`[${storeName}] ⚠️ pData is already processed. Status:`, pData.paymentStatus);
            // Update the button to reflect the current state if it was already processed externally
            const stateText = (pData.paymentStatus === 'approved' || pData.paymentStatus === 'free') ? '✅ INSCRITO' : '❌ RECHAZADO';
            const newMarkup = { inline_keyboard: [[{ text: stateText, callback_data: 'noop' }]] };
            try { await botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: chatId, message_id: messageId }); } catch(e){}
            try { await botConfig.bot.answerCallbackQuery(query.id, { text: `Inscripción ya estaba procesada.` }); } catch(e){}
            return;
          }

          if (isApprove) {
            await pRef.update({ paymentStatus: 'approved' });
            
            // Increment participantsCount in tournament
            const extraMembers = pData.teamMembers ? Object.values(pData.teamMembers).filter(tm => tm.gameId !== pData.gameId).length : 0;
            const countAddition = 1 + extraMembers;
            await appInstance.database().ref('tournaments/' + tId + '/participantsCount').transaction(c => (c || 0) + countAddition);
            await appInstance.database().ref('tournament_metadata/participants').transaction(c => (c || 0) + countAddition);
            
            if (pData.uid) {
              await notifyAndPushUser(appInstance, pData.uid, {
                title: 'Inscripción Aprobada ✅',
                body: `Tu pago ha sido verificado y tu cupo está asegurado en el torneo.`,
                type: 'tournament',
                url: '/usuario.html#tournaments',
                tag: 'tournament-' + tId
              });
            }
          } else {
            await pRef.update({ paymentStatus: 'rejected' });
            if (pData.uid) {
              await notifyAndPushUser(appInstance, pData.uid, {
                title: 'Inscripción Rechazada ❌',
                body: `Hubo un problema con el pago de tu inscripción. Por favor contacta a soporte.`,
                type: 'tournament',
                url: '/usuario.html#tournaments',
                tag: 'tournament-' + tId
              });
            }
          }

          const stateText = isApprove ? '✅ INSCRITO' : '❌ RECHAZADO';
          const newMarkup = { inline_keyboard: [[{ text: stateText, callback_data: 'noop' }]] };
          try { await botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: chatId, message_id: messageId }); } catch(e){}
          try { await botConfig.bot.answerCallbackQuery(query.id, { text: `Inscripción ${stateText}` }); } catch(e){}
        } catch(e) {
          console.error(`[${storeName}] Error procesando inscripción:`, e);
        } finally {
          telegramLocks.delete(lockId);
        }
        return;
      }

      // ── RETIROS (WITHDRAWALS) ──
      if (data.startsWith('approve_w_') || data.startsWith('reject_w_')) {
        const isApprove = data.startsWith('approve_w_');
        const wId = data.replace(isApprove ? 'approve_w_' : 'reject_w_', '');
        const appInstance = storeApps[storeName];

        if (telegramLocks.has(wId)) {
          try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⏳ Procesando retiro...' }); } catch(e){}
          return;
        }
        telegramLocks.add(wId);

        try {
          const wRef = appInstance.database().ref('withdrawals/' + wId);
          const snap = await wRef.once('value');
          const wData = snap.val();

          if (!wData || wData.status !== 'pending') {
            try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⚠️ Retiro ya procesado.', show_alert: true }); } catch(e){}
            return;
          }

          if (isApprove) {
            await wRef.update({ status: 'completed', processedAt: Date.now() });
            
            // Notificar
            if (wData.userId) {
              await notifyAndPushUser(appInstance, wData.userId, {
                title: 'Retiro Aprobado ✅',
                body: `Tu solicitud de retiro de $${wData.amountUsd} USD ha sido completada y enviada a tu cuenta.`,
                type: 'withdrawal',
                url: '/usuario.html',
                tag: 'withdrawal-' + wId
              });
            }
          } else {
            // Rechazado (Reembolso)
            await wRef.update({ status: 'rejected', processedAt: Date.now() });
            if (wData.userId) {
              if (wData.type === 'tournament' || wData.type === 'tournament_prize') {
                const wTournRef = appInstance.database().ref('users/' + wData.userId + '/withdrawnTournamentEarnings');
                const tSnap = await wTournRef.once('value');
                await wTournRef.set(Math.max(0, (parseFloat(tSnap.val()) || 0) - (parseFloat(wData.amountUsd) || 0)));
              } else {
                const uPointsRef = appInstance.database().ref('users/' + wData.userId + '/points');
                const pSnap = await uPointsRef.once('value');
                await uPointsRef.set((parseFloat(pSnap.val()) || 0) + (parseFloat(wData.amountPoints) || 0));
                
                await appInstance.database().ref('users/' + wData.userId + '/transactions').push({
                  id: Date.now().toString(), type: 'deposit', amount: 0,
                  description: `Devolución por retiro rechazado (+${wData.amountPoints} PTS)`,
                  date: Date.now()
                });
              }

              await notifyAndPushUser(appInstance, wData.userId, {
                title: 'Retiro Rechazado ❌',
                body: `Tu solicitud de retiro fue rechazada. Los fondos han sido devueltos a tu saldo disponible.`,
                type: 'withdrawal',
                url: '/usuario.html',
                tag: 'withdrawal-' + wId
              });
            }
          }

          // Actualizar mensaje de Telegram
          const stateText = isApprove ? '✅ APROBADO' : '❌ RECHAZADO';
          const newMarkup = { inline_keyboard: [[{ text: stateText, callback_data: 'noop' }]] };
          try { await botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: chatId, message_id: messageId }); } catch(e){}

          try { await botConfig.bot.answerCallbackQuery(query.id, { text: `Retiro ${stateText}` }); } catch(e){}
        } catch(e) {
          console.error(`[${storeName}] Error procesando retiro #${wId}:`, e.message);
        } finally {
          telegramLocks.delete(wId);
        }
        return;
      }

      // ── CANCELAR RECHAZO (individual o grupo) ──
      if (data.startsWith('cancelreject_') || data.startsWith('cancelrjgrp_')) {
        const appInstance = storeApps[storeName];
        let orderId = '';
        if (data.startsWith('cancelreject_')) {
          orderId = data.replace('cancelreject_', '');
        } else {
          const rest = data.substring('cancelrjgrp_'.length);
          const lastIdx = rest.lastIndexOf('_');
          orderId = lastIdx !== -1 ? rest.substring(lastIdx + 1) : '';
        }
        let restoredOrder = { id: orderId };
        if (orderId && appInstance) {
          try {
            const oSnap = await appInstance.database().ref('orders/' + orderId).once('value');
            if (oSnap.val()) restoredOrder = { ...oSnap.val(), id: orderId };
          } catch(e) {}
        }
        const newMarkup = buildOrderPendingMarkup(restoredOrder, botConfig);
        try {
          await botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: chatId, message_id: messageId });
        } catch(e) { console.error(`[${storeName}] Error editando markup en cancelreject:`, e.message); }
        return;
      }

      // ── APROBAR TODO EL GRUPO (Compra Múltiple) ──
      if (data.startsWith('approvegrp_')) {
        const groupId = data.substring('approvegrp_'.length);
        const appInstance = storeApps[storeName];
        const grpLock = `grp_${groupId}`;
        if (telegramLocks.has(grpLock)) {
          try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⏳ Ya se está aprobando este grupo...' }); } catch(e){}
          return;
        }
        telegramLocks.add(grpLock);
        try {
          const groupOrders = await getGroupOrdersByGroupId(appInstance, groupId);
          const pendingOrders = groupOrders.filter(o => o.status === 'pending' || o.status === 'processing');
          if (pendingOrders.length === 0) {
            await botConfig.bot.sendMessage(chatId, `⚠️ Todos los pedidos del grupo <code>${escapeTelegramHtml(groupId)}</code> ya fueron procesados.`, { parse_mode: 'HTML' }).catch(console.error);
            return;
          }
          let approvedCount = 0;
          for (const gOrder of pendingOrders) {
            const res = await approveOrderFromTelegram(gOrder.id, storeName, botConfig, chatId, gOrder.telegramMessageId || (gOrder.id === groupOrders[0]?.id ? messageId : null));
            if (res === 'completed' || res === 'processing') approvedCount++;
          }
          await botConfig.bot.sendMessage(
            chatId,
            `✅✅ <b>Compra Múltiple Procesada — Grupo #${escapeTelegramHtml(groupId)}</b>\n📦 Pedidos procesados: <b>${approvedCount} de ${groupOrders.length}</b>`,
            { parse_mode: 'HTML' }
          ).catch(console.error);
        } catch(e) {
          console.error(`[${storeName}] Error aprobando grupo ${groupId}:`, e.message);
        } finally {
          telegramLocks.delete(grpLock);
        }
        return;
      }

      // ── MOSTRAR MOTIVOS DE RECHAZO DE GRUPO ──
      if (data.startsWith('rejectgrp_')) {
        const rest = data.substring('rejectgrp_'.length);
        const lastIdx = rest.lastIndexOf('_');
        const groupId = lastIdx !== -1 ? rest.substring(0, lastIdx) : rest;
        const originOrderId = lastIdx !== -1 ? rest.substring(lastIdx + 1) : '';
        const newMarkup = {
          inline_keyboard: [
            [{ text: '💰 Monto Incompleto (Todo el grupo)', callback_data: `rjgrp_${groupId}_monto` }],
            [{ text: '⚠️ Pago duplicado (Todo el grupo)', callback_data: `rjgrp_${groupId}_duplicado` }],
            [{ text: '🖼️ Error captura (Todo el grupo)', callback_data: `rjgrp_${groupId}_captura` }],
            [{ text: '🔍 Referencia no encontrada (Todo el grupo)', callback_data: `rjgrp_${groupId}_noref` }],
            [{ text: '🚫 Rechazar todo el grupo', callback_data: `rjgrp_${groupId}_general` }],
            [{ text: '🔙 Cancelar', callback_data: `cancelrjgrp_${groupId}_${originOrderId}` }]
          ]
        };
        try {
          await botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: chatId, message_id: messageId });
        } catch(e) { console.error(`[${storeName}] Error mostrando opciones de rechazo grupal:`, e.message); }
        return;
      }

      // ── EJECUTAR RECHAZO DE TODO EL GRUPO ──
      if (data.startsWith('rjgrp_')) {
        const rest = data.substring('rjgrp_'.length);
        const lastIdx = rest.lastIndexOf('_');
        const groupId = rest.substring(0, lastIdx);
        const reasonCode = rest.substring(lastIdx + 1);
        const rejectMsg = resolveRejectMessage(reasonCode);
        const appInstance = storeApps[storeName];
        const grpLock = `grp_${groupId}`;
        if (telegramLocks.has(grpLock)) return;
        telegramLocks.add(grpLock);
        try {
          const groupOrders = await getGroupOrdersByGroupId(appInstance, groupId);
          const pendingOrders = groupOrders.filter(o => o.status === 'pending');
          let rejectedCount = 0;
          for (const gOrder of pendingOrders) {
            const res = await rejectOrderFromTelegram(gOrder.id, rejectMsg, storeName, botConfig, chatId, gOrder.telegramMessageId || null);
            if (res === 'rejected') rejectedCount++;
          }
          await botConfig.bot.sendMessage(
            chatId,
            `❌❌ <b>Grupo #${escapeTelegramHtml(groupId)} Rechazado</b>\n📦 Pedidos rechazados: <b>${rejectedCount}</b>\n📝 Motivo: ${escapeTelegramHtml(rejectMsg)}`,
            { parse_mode: 'HTML' }
          ).catch(console.error);
        } catch(e) {
          console.error(`[${storeName}] Error rechazando grupo ${groupId}:`, e.message);
        } finally {
          telegramLocks.delete(grpLock);
        }
        return;
      }

      // ── MOTIVO DE RECHAZO INDIVIDUAL ──
      if (data.startsWith('rejectreason_')) {
        const rest = data.substring('rejectreason_'.length);
        const lastUnderscore = rest.lastIndexOf('_');
        const orderId = rest.substring(0, lastUnderscore);
        const reasonCode = rest.substring(lastUnderscore + 1);

        if (reasonCode === 'custom') {
           const forceReplyMarkup = {
             force_reply: true,
             input_field_placeholder: 'Escribe el motivo...'
           };
           try {
             await botConfig.bot.sendMessage(chatId, `⚠️ Escribe el motivo del rechazo para el pedido #${orderId}:\n*(Responde directamente a este mensaje)*`, { reply_markup: forceReplyMarkup, parse_mode: 'Markdown' });
           } catch(e) { console.error('Error enviando force_reply:', e); }
           return;
        }

        const rejectMsg = resolveRejectMessage(reasonCode);
        const result = await rejectOrderFromTelegram(orderId, rejectMsg, storeName, botConfig, chatId, messageId);
        if (result === 'already_processed') {
          try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⚠️ Este pedido ya fue procesado.', show_alert: true }); } catch(e){}
        }
        return;
      }

      // ── APROBAR / RECHAZAR INDIVIDUAL ──
      const action = data.split('_')[0];
      const orderId = data.substring(action.length + 1);
      const appInstance = storeApps[storeName];

      if (action === 'approve') {
        if (telegramLocks.has(orderId)) {
          console.log(`[${storeName}] ⏳ Bloqueado por telegramLocks:`, orderId);
          try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⏳ Ya se está procesando este pedido...' }); } catch(e){}
          return;
        }
        await approveOrderFromTelegram(orderId, storeName, botConfig, chatId, messageId);
        return;
      }

      if (action === 'reject') {
        if (telegramLocks.has(orderId)) {
          try { await botConfig.bot.answerCallbackQuery(query.id, { text: '⏳ Ya se está procesando este pedido...' }); } catch(e){}
          return;
        }
        telegramLocks.add(orderId);
        try {
          const snap = await appInstance.database().ref('orders/' + orderId).once('value');
          const orderData = snap.val();
          if (!orderData || (orderData.status !== 'pending' && orderData.status !== 'processing')) {
            try {
              await botConfig.bot.editMessageReplyMarkup(
                { inline_keyboard: [[{ text: '⚠️ Pedido ya procesado o no existe', callback_data: 'noop' }], [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]] },
                { chat_id: chatId, message_id: messageId }
              );
            } catch(e) {}
            return;
          }
          console.log(`[${storeName}] ❌ Mostrando opciones de rechazo para:`, orderId);
          const newMarkup = {
            inline_keyboard: [
              [{ text: '💰 Monto Incompleto', callback_data: `rejectreason_${orderId}_monto` }],
              [{ text: '⚠️ Pago duplicado', callback_data: `rejectreason_${orderId}_duplicado` }],
              [{ text: '🖼️ Error captura no cargó, enviar el pago nuevamente', callback_data: `rejectreason_${orderId}_captura` }],
              [{ text: '🔍 Referencia de pago no encontrada', callback_data: `rejectreason_${orderId}_noref` }],
              [{ text: '✏️ Rechazo Personalizado', callback_data: `rejectreason_${orderId}_custom` }],
              [{ text: '🚫 Pedido rechazado', callback_data: `rejectreason_${orderId}_general` }],
              [{ text: '🔙 Cancelar', callback_data: `cancelreject_${orderId}` }]
            ]
          };
          await botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: chatId, message_id: messageId });
        } catch(e) {
          console.error(`[${storeName}] Error mostrando opciones de rechazo para #${orderId}:`, e.message);
        } finally {
          telegramLocks.delete(orderId);
        }
      }
    } catch (criticalError) {
      console.error(`[${storeName}] 💥 ERROR CRÍTICO en callback_query:`, criticalError.message);
    }
  });
});

function isRecargasAmericaApi(api) {
  if (!api) return false;
  const baseUrl = (api.baseUrl || '').toLowerCase();
  const name = (api.name || '').toLowerCase();
  const mapping = api.mapping || {};
  const authType = (mapping.authType || '').toLowerCase();
  const provider = (mapping.provider || '').toLowerCase();

  return baseUrl.includes('recargasamerica')
    || name.includes('recargas')
    || authType === 'bearer'
    || provider === 'recargasamerica';
}

function getRecargasAmericaBaseUrl(api) {
  let b = (api.baseUrl || '').trim().replace(/\/+$/, '');
  if (!b.endsWith('/api/v1') && b.includes('panel.recargasamerica.com')) {
    b += '/api/v1';
  }
  return b;
}

// Función para procesar la API de Recargas directamente desde Node.js
async function processApiTopupFromTelegram(order, appInstance) {
  const apiConfigsSnap = await appInstance.database().ref('api_configs').once('value');
  const apiConfigs = apiConfigsSnap.val() || [];
  
  const apiIdx = parseInt(order.apiProvider);
  if (isNaN(apiIdx) || !apiConfigs[apiIdx] || !apiConfigs[apiIdx].enabled) {
    return { status: 'no-api', msg: '⚠️ SIN API CONFIGURADA', dbNote: 'Producto sin API activa. Requiere entrega manual.' };
  }
  
  const api = apiConfigs[apiIdx];
  const apiProductId = parseInt(order.apiProductId);
  if (isNaN(apiProductId)) {
    return { status: 'no-api', msg: '⚠️ SIN ID DE PRODUCTO API', dbNote: 'Producto sin ID de servicio API. Requiere entrega manual.' };
  }
  
  const isRA = isRecargasAmericaApi(api);

  // ══════════════════════════════════════════════════════════
  // CASO 1: RECARGAS AMERICAS (POST /api/v1/buy/catalog)
  // ══════════════════════════════════════════════════════════
  if (isRA) {
    const cleanBaseUrl = getRecargasAmericaBaseUrl(api);
    
    // Idempotency-Key única y persistente en la orden (UUID v4)
    const idempotencyKey = order.idempotencyKey || (typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${order.id}-${Date.now()}`);
    if (!order.idempotencyKey && order.id) {
      order.idempotencyKey = idempotencyKey;
      appInstance.database().ref(`orders/${order.id}/idempotencyKey`).set(idempotencyKey).catch(() => {});
    }

    let playerId = '';
    let zoneId = '';
    if (order.gameId) {
      if (order.productType === 'game-id-zone') {
        const match = String(order.gameId).match(/ID:\s*(.+?)\s*\|\s*Zona:\s*(.+)/i);
        if (match) {
          playerId = match[1].trim();
          zoneId = match[2].trim();
        } else {
          playerId = String(order.gameId).trim();
        }
      } else {
        playerId = String(order.gameId).trim();
      }
    } else if (order.accountEmail) {
      playerId = String(order.accountEmail).trim();
    }

    const raPayload = {
      product_id: apiProductId,
      quantity: 1,
      player_id: playerId
    };
    if (zoneId) {
      raPayload.zone_id = zoneId;
    }

    console.log(`[API-RA] 🚀 Enviando recarga a Recargas Americas para pedido #${order.id}:`, JSON.stringify(raPayload));

    return new Promise((resolve) => {
      const url = new URL(`${cleanBaseUrl}/buy/catalog`);
      const postData = JSON.stringify(raPayload);
      const options = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${api.apiKey || ''}`,
          'Idempotency-Key': idempotencyKey,
          'Content-Length': Buffer.byteLength(postData)
        },
        timeout: 25000 // 25 segundos
      };

      const req = https.request(url, options, (res) => {
        let dataStr = '';
        res.on('data', chunk => dataStr += chunk);
        res.on('end', () => {
          let data;
          try {
            data = JSON.parse(dataStr);
          } catch(e) {
            console.error(`[API-RA] ❌ Error parseando respuesta (HTTP ${res.statusCode}):`, dataStr);
            return resolve({
              status: 'processing',
              msg: '⚠️ ERROR LEYENDO RESPUESTA API',
              dbNote: 'Error procesando recarga automática. Requiere revisión manual.'
            });
          }

          console.log(`[API-RA] 📥 Respuesta de Recargas Americas (HTTP ${res.statusCode}):`, JSON.stringify(data));

          if (data.success && data.data) {
            const raData = data.data;
            const raOrderId = raData.order_id || null;
            const raStatus = String(raData.status || '').toUpperCase();

            if (raOrderId && order.id) {
              order.apiOrderId = raOrderId;
              appInstance.database().ref(`orders/${order.id}/apiOrderId`).set(raOrderId).catch(() => {});
            }

            if (raStatus === 'COMPLETED') {
              let note = 'Recarga exitosa';
              if (Array.isArray(raData.delivery) && raData.delivery.length > 0) {
                const codes = raData.delivery.map(d => {
                  if (d.key) return `PIN: ${d.key}` + (d.serial ? ` (Serial: ${d.serial})` : '');
                  if (d.username && d.password) return `Usuario: ${d.username} | Clave: ${d.password}`;
                  return JSON.stringify(d);
                }).join('\n');
                note = `Código entregado:\n${codes}`;
              }
              return resolve({
                status: 'completed',
                apiOrderId: raOrderId,
                msg: '✅ RECARGA EXITOSA (API)',
                dbNote: note
              });
            } else if (raStatus === 'PROCESSING_API' || raStatus === 'PROCESSING_PROVIDER' || raStatus === 'QUEUED' || raStatus === 'PROCESSING') {
              return resolve({
                status: 'processing',
                apiOrderId: raOrderId,
                msg: '⏳ API PROCESANDO...',
                dbNote: 'Procesando recarga automática. Esperando confirmación...'
              });
            } else {
              return resolve({
                status: 'processing',
                apiOrderId: raOrderId,
                msg: `⏳ API ESTADO: ${raStatus}`,
                dbNote: 'Procesando recarga automática...'
              });
            }
          } else {
            // Error reportado por Recargas Americas
            const errCode = String(data.code || '').toUpperCase();
            const errMsg = data.error || data.message || 'Error desconocido';
            const raOrderId = data.data?.order_id || null;

            if (raOrderId && order.id) {
              order.apiOrderId = raOrderId;
              appInstance.database().ref(`orders/${order.id}/apiOrderId`).set(raOrderId).catch(() => {});
            }

            if (errCode === 'PROVIDER_ERROR' || (data.data && data.data.needs_review)) {
              return resolve({
                status: 'processing',
                apiOrderId: raOrderId,
                msg: '⏳ EN REVISIÓN (Proveedor)',
                dbNote: 'Orden en revisión por el sistema. Esperando confirmación...'
              });
            } else if (errCode === 'DUPLICATE_REQUEST' || res.statusCode === 409) {
              return resolve({
                status: 'processing',
                apiOrderId: raOrderId,
                msg: '⏳ YA REGISTRADA (409)',
                dbNote: 'Solicitud ya registrada previamente. Consultando estado...'
              });
            } else if (errCode === 'PURCHASE_FAILED' || errMsg.toLowerCase().includes('saldo')) {
              return resolve({
                status: 'processing',
                msg: '⚠️ PAUSADO: Sin Saldo API',
                dbNote: 'El sistema se encuentra en mantenimiento temporal. Requiere revisión manual.'
              });
            } else if (errCode === 'IP_NOT_ALLOWED' || res.statusCode === 403) {
              return resolve({
                status: 'processing',
                msg: '⚠️ IP NO PERMITIDA',
                dbNote: 'Error de configuración del sistema. Requiere revisión manual.'
              });
            } else if (errCode === 'MISSING_FIELD' || errCode === 'PRODUCT_INACTIVE' || errCode === 'NOT_FOUND' || errCode === 'INVALID_PLAYER' || errCode === 'INVALID_ACCOUNT' || errCode === 'REJECTED') {
              return resolve({
                status: 'invalid-id',
                msg: `❌ RECHAZADO API: ${errCode}`,
                dbNote: 'El ID de jugador no existe o está mal escrito.'
              });
            } else {
              const isAccountError = /id|cuenta|player|jugador|not found|invalido|inválido|no existe|cancel|rechaz/i.test(errMsg);
              if (isAccountError) {
                return resolve({
                  status: 'invalid-id',
                  msg: `❌ RECHAZADO API: ${errCode || res.statusCode}`,
                  dbNote: 'El ID de jugador no existe o está mal escrito.'
                });
              }
              return resolve({
                status: 'processing',
                msg: `⚠️ ERROR API (${errCode || res.statusCode})`,
                dbNote: 'Error procesando recarga automatizada. Requiere revisión manual.'
              });
            }
          }
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({ status: 'processing', msg: '⏳ TIMEOUT API', dbNote: 'El sistema tardó demasiado en responder. Requiere verificación de estado.' });
      });

      req.on('error', (e) => {
        resolve({ status: 'processing', msg: '⚠️ API CAÍDA', dbNote: 'Fallo de conexión temporal con el sistema de recargas.' });
      });

      req.write(postData);
      req.end();
    });
  }

  // ══════════════════════════════════════════════════════════
  // CASO 2: TIENDAGIFTVEN Y OTRAS APIS LEGACY (POST /comprar)
  // ══════════════════════════════════════════════════════════
  const baseUrl = api.baseUrl.endsWith('/') ? api.baseUrl.slice(0, -1) : api.baseUrl;
  const rectificationCount = (order.statusHistory || []).filter(h => h.note && h.note.includes('rectificó')).length;
  const finalMerchantRef = rectificationCount > 0 ? `${order.id}_R${rectificationCount}` : order.id;

  const payload = {
    producto_id: apiProductId,
    merchant_ref: finalMerchantRef,
    cantidad: 1
  };

  if (order.gameId) {
    if (order.productType === 'game-id-zone') {
      const match = order.gameId.match(/ID:\s*(.+?)\s*\|\s*Zona:\s*(.+)/i);
      if (match) {
        payload.id_juego = match[1].trim();
        payload.input2 = match[2].trim();
      } else {
        payload.id_juego = order.gameId;
      }
    } else {
      payload.id_juego = order.gameId;
    }
  }

  return new Promise((resolve) => {
    const url = new URL(`${baseUrl}/comprar`);
    const options = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': api.apiKey || ''
      },
      timeout: 15000 // 15 segundos máximo
    };
    
    const req = https.request(url, options, (res) => {
      let dataStr = '';
      res.on('data', chunk => dataStr += chunk);
      res.on('end', () => {
        try {
          const data = JSON.parse(dataStr);
          if (data.ok && data.estado === 'completado') {
             let note = 'Recarga exitosa';
             if (data.codigo) note = 'Código entregado: ' + data.codigo;
             if (data.codigos && data.codigos.length > 0) note = 'Códigos entregados:\n' + data.codigos.join('\n');
             resolve({ status: 'completed', msg: '✅ RECARGA EXITOSA (API)', dbNote: note });
          } else if (data.ok && data.estado === 'procesando') {
             resolve({ status: 'processing', msg: '⏳ API PROCESANDO...', dbNote: 'Procesando en API externa...' });
          } else {
             const errorStr = (data.error || '').toLowerCase();
             if (errorStr.includes('ya fue usado') || errorStr.includes('already used')) {
                resolve({ status: 'completed', msg: '✅ APROBADO (Ya usado)', dbNote: 'Recarga exitosa' });
             } else if (errorStr.includes('saldo') || errorStr.includes('balance') || errorStr.includes('pin') || errorStr.includes('stock')) {
                resolve({ status: 'processing', msg: '⚠️ PAUSADO: Sin Saldo/Stock', dbNote: 'El sistema se encuentra en mantenimiento temporal. Requiere revisión manual.' });
             } else {
                resolve({ status: 'invalid-id', msg: `❌ RECHAZADO API: ${data.error}`, dbNote: 'El ID de jugador no existe o está mal escrito.' });
             }
          }
        } catch(e) {
          resolve({ status: 'processing', msg: '⚠️ API ERROR (Manual)', dbNote: 'Error leyendo API. Requiere revisión manual.' });
        }
      });
    });
    
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 'processing', msg: '⏳ TIMEOUT API', dbNote: 'La API externa tardó demasiado. Requiere revisión manual.' });
    });
    
    req.on('error', (e) => {
      resolve({ status: 'processing', msg: '⚠️ API CAÍDA', dbNote: 'Fallo de conexión. Requiere revisión manual.' });
    });
    
    req.write(JSON.stringify(payload));
    req.end();
  });
}

async function updateOrderAndTelegram(dbRef, newStatus, adminNote, buttonText, botConfig, chatId, messageId, storeName, orderId) {
    const snap = await dbRef.once('value');
    const orderData = snap.val();
    if (!orderData) return;
    
    // Evitar enviar duplicados si ya fue completado por el frontend
    if (orderData.status === 'completed' || orderData.status === 'invalid-id' || orderData.status === 'rejected') {
        console.log(`⏩ [${storeName}] Pedido #${orderId} ya estaba en ${orderData.status}. Omitiendo actualización de Telegram.`);
        return;
    }
    
    const statusHistory = orderData.statusHistory || [];
    statusHistory.push({
        status: newStatus,
        timestamp: new Date().toISOString(),
        note: adminNote
    });

    await dbRef.update({
        status: newStatus,
        adminNote: adminNote,
        updatedAt: new Date().toISOString(),
        statusHistory: statusHistory
    });

    const newMarkup = {
        inline_keyboard: [
            [{ text: buttonText, callback_data: 'noop' }],
            [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]
        ]
    };
    try {
        let currentMsgId = messageId;
        if (!currentMsgId) {
            const snap = await dbRef.child('telegramMessageId').once('value');
            currentMsgId = snap.val();
        }

        if (botConfig.chatId && currentMsgId) {
            await botConfig.bot.editMessageReplyMarkup(newMarkup, { chat_id: botConfig.chatId, message_id: currentMsgId });
            console.log(`✅ [${storeName}] Pedido #${orderId} actualizado tras polling: ${buttonText}`);
        }

        if (adminNote && (adminNote.includes('Código entregado') || adminNote.includes('Códigos entregados'))) {
            const targetChat = chatId || botConfig.chatId;
            const codeMsg = `🤖 <b>ENTREGA AUTOMÁTICA — #${orderId}</b>\n\n${adminNote}`;
            await botConfig.bot.sendMessage(targetChat, codeMsg, { parse_mode: 'HTML' }).catch(console.error);
        }

        // Aplicar puntos y cashback VIP cuando el pedido se completa por polling API
        if (newStatus === 'completed') {
            const appInstance = storeApps[storeName];
            if (appInstance) {
                await applyVipRewards(orderData, appInstance, storeName);
                await applyWalletAndReferralRewards(orderData, appInstance, storeName);
            }
        }

        // --- ENVIAR NOTIFICACIÓN AL USUARIO ---
        if (newStatus === 'completed' || newStatus === 'rejected' || newStatus === 'invalid-id' || newStatus === 'processing') {
            const appInstance = storeApps[storeName];
            if (appInstance && orderData.userId) {
                const statusLabels = { processing: 'Procesando ⚙️', completed: 'Completado ✅', rejected: 'Rechazado ❌', 'invalid-id': 'ID Inválido ⚠️' };
                const statusText = statusLabels[newStatus] || newStatus.toUpperCase();
                
                let title = 'Actualización de Pedido 📦';
                let type = 'order';
                let body = `Tu pedido de ${orderData.productName || 'producto'} ahora está: ${statusText}.`;
                
                if (newStatus === 'completed' && orderData.productType === 'wallet-recharge') {
                    title = 'Recarga Exitosa 💵';
                    body = `Tu recarga de monedero por $${parseFloat(orderData.priceUsd||0).toFixed(2)} ha sido procesada con éxito.`;
                    type = 'wallet';
                } else if (newStatus === 'rejected') {
                    title = 'Pedido Rechazado ❌';
                    body = `Tu pedido de ${orderData.productName || 'producto'} ha sido rechazado. Nota: ${adminNote || 'Sin nota'}`;
                } else if (newStatus === 'invalid-id') {
                    title = 'ID Inválido ⚠️';
                    body = `El ID proporcionado para ${orderData.productName || 'tu pedido'} es inválido. Nota: ${adminNote || 'Verifica tu ID'}`;
                } else if (newStatus === 'completed') {
                    title = 'Pedido Completado ✅';
                    body = `Tu pedido de ${orderData.productName || 'producto'} ha sido procesado con éxito.${adminNote ? ` Nota: ${adminNote}` : ''}`;
                }

                await notifyAndPushUser(appInstance, orderData.userId, {
                    title,
                    body,
                    type,
                    url: `/index.html?view=tracking&order=${orderId}`,
                    tag: 'order-' + orderId
                });
                console.log(`🔔 Notificación de ${newStatus} enviada al usuario ${orderData.userId} desde background polling`);
            }
        }
    } catch(e) {
        console.error(`❌ [${storeName}] Error editando/enviando msj en polling para #${orderId}`, e.message);
    }
}

const activePolls = new Set();

async function pollApiStatus(orderId, orderData, appInstance, storeName, chatId, messageId) {
  if (activePolls.has(orderId)) return;
  
  // Si no tiene ID de producto API válido, es un producto manual, no hacer polling
  if (orderData.apiProductId === undefined || orderData.apiProductId === null || orderData.apiProductId === '') return;

  const apiConfigsSnap = await appInstance.database().ref('api_configs').once('value');
  const apiConfigs = apiConfigsSnap.val() || [];
  const apiIdx = parseInt(orderData.apiProvider);
  if (isNaN(apiIdx) || !apiConfigs[apiIdx]) return;
  
  activePolls.add(orderId);
  const api = apiConfigs[apiIdx];
  const botConfig = bots[storeName];
  const dbRef = appInstance.database().ref('orders/' + orderId);

  const isRA = isRecargasAmericaApi(api);

  // ══════════════════════════════════════════════════════════
  // POLLING RECARGAS AMERICAS (GET /api/v1/catalog/orders/{order_id})
  // ══════════════════════════════════════════════════════════
  if (isRA) {
    let apiOrderId = orderData.apiOrderId;
    if (!apiOrderId) {
      const snap = await dbRef.child('apiOrderId').once('value');
      if (snap.exists()) {
        apiOrderId = snap.val();
        orderData.apiOrderId = apiOrderId;
      }
    }

    if (!apiOrderId) {
      console.warn(`[${storeName}] ⚠️ Pedido #${orderId} de Recargas Americas no tiene apiOrderId para consultar. Cancelando polling.`);
      activePolls.delete(orderId);
      return;
    }

    const cleanBaseUrl = getRecargasAmericaBaseUrl(api);
    let attempts = 0;
    const maxRaAttempts = 30; // 30 intentos * 10s = 300s (5 minutos)

    console.log(`[${storeName}] 🔄 Iniciando polling en Recargas Americas para orden #${orderId} (Ref: ${apiOrderId})...`);

    const pollInterval = setInterval(async () => {
      attempts++;
      try {
        const pollUrl = new URL(`${cleanBaseUrl}/catalog/orders/${encodeURIComponent(apiOrderId)}`);
        const options = {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${api.apiKey || ''}`,
            'Content-Type': 'application/json'
          },
          timeout: 10000
        };

        const req = https.request(pollUrl, options, (res) => {
          let dataStr = '';
          res.on('data', chunk => dataStr += chunk);
          res.on('end', async () => {
            try {
              const pollData = JSON.parse(dataStr);
              if (pollData.success && pollData.data) {
                const status = String(pollData.data.status || '').toUpperCase();
                console.log(`[${storeName}] 🔄 Recargas Americas #${orderId} (${apiOrderId}) -> Estado: ${status} (Intento ${attempts}/${maxRaAttempts})`);

                if (status === 'COMPLETED') {
                  clearInterval(pollInterval);
                  activePolls.delete(orderId);

                  let note = 'Recarga exitosa';
                  if (Array.isArray(pollData.data.delivery) && pollData.data.delivery.length > 0) {
                    const codes = pollData.data.delivery.map(d => {
                      if (d.key) return `PIN: ${d.key}` + (d.serial ? ` (Serial: ${d.serial})` : '');
                      if (d.username && d.password) return `Usuario: ${d.username} | Clave: ${d.password}`;
                      return JSON.stringify(d);
                    }).join('\n');
                    note = `Código entregado:\n${codes}`;
                  }
                  await updateOrderAndTelegram(dbRef, 'completed', note, '✅ APROBADO Y COMPLETADO', botConfig, chatId, messageId, storeName, orderId);

                } else if (status === 'REFUNDED_API_ERROR' || status === 'REFUNDED' || status === 'CANCELLED' || status === 'REJECTED' || status === 'FAILED') {
                  clearInterval(pollInterval);
                  activePolls.delete(orderId);
                  console.log(`[${storeName}] ⚠️ Recargas Americas canceló/reembolsó #${orderId} (${apiOrderId}). Marcando como ID Inválido con nota estándar.`);
                  await updateOrderAndTelegram(dbRef, 'invalid-id', 'El ID de jugador no existe o está mal escrito.', '⚠️ ID INVÁLIDO (API)', botConfig, chatId, messageId, storeName, orderId);

                } else if (status === 'PROCESSING_API' || status === 'PROCESSING_PROVIDER' || status === 'QUEUED' || status === 'PROCESSING' || pollData.data.needs_review) {
                  if (attempts >= maxRaAttempts) {
                    clearInterval(pollInterval);
                    activePolls.delete(orderId);
                    await updateOrderAndTelegram(dbRef, 'processing', 'El pedido sigue procesándose en el sistema. Requiere verificación manual.', '⚠️ PROCESANDO (Timeout)', botConfig, chatId, messageId, storeName, orderId);
                  }
                } else {
                  if (attempts >= maxRaAttempts) {
                    clearInterval(pollInterval);
                    activePolls.delete(orderId);
                    await updateOrderAndTelegram(dbRef, 'processing', 'El pedido sigue procesándose en el sistema.', '⚠️ PROCESANDO (Timeout)', botConfig, chatId, messageId, storeName, orderId);
                  }
                }
              } else {
                console.warn(`[${storeName}] ⚠️ Recargas Americas polling error #${orderId}:`, pollData);
                if (attempts >= maxRaAttempts) {
                  clearInterval(pollInterval);
                  activePolls.delete(orderId);
                  await updateOrderAndTelegram(dbRef, 'processing', 'El pedido está en revisión en el sistema.', '⚠️ ERROR API (Manual)', botConfig, chatId, messageId, storeName, orderId);
                }
              }
            } catch (errParse) {
              console.error(`[${storeName}] Error parseando JSON en polling RA para #${orderId}:`, errParse);
              if (attempts >= maxRaAttempts) {
                clearInterval(pollInterval);
                activePolls.delete(orderId);
                await updateOrderAndTelegram(dbRef, 'processing', 'El pedido está en revisión en el sistema.', '⚠️ ERROR API (Manual)', botConfig, chatId, messageId, storeName, orderId);
              }
            }
          });
        });

        req.on('error', (e) => {
          console.error(`[${storeName}] Error de red en polling RA para #${orderId}:`, e.message);
          if (attempts >= maxRaAttempts) {
            clearInterval(pollInterval);
            activePolls.delete(orderId);
            updateOrderAndTelegram(dbRef, 'processing', 'Fallo de red temporal en el sistema de recargas.', '⚠️ ERROR RED', botConfig, chatId, messageId, storeName, orderId).catch(console.error);
          }
        });
        req.end();
      } catch (e) {
        if (attempts >= maxRaAttempts) {
          clearInterval(pollInterval);
          activePolls.delete(orderId);
        }
      }
    }, 10000);
    return;
  }

  // ══════════════════════════════════════════════════════════
  // POLLING TIENDAGIFTVEN Y OTRAS (GET /recargas/status?...)
  // ══════════════════════════════════════════════════════════
  const baseUrl = api.baseUrl.endsWith('/') ? api.baseUrl.slice(0, -1) : api.baseUrl;
  const rectificationCount = (orderData.statusHistory || []).filter(h => h.note && h.note.includes('rectificó')).length;
  const finalMerchantRef = rectificationCount > 0 ? `${orderId}_R${rectificationCount}` : orderId;

  let attempts = 0;
  const maxAttempts = 60; // 60 * 5 = 300 seconds (5 minutos)

  const pollInterval = setInterval(async () => {
    attempts++;
    try {
      const url = new URL(`${baseUrl}/recargas/status?merchant_ref=${finalMerchantRef}`);
      const options = {
        method: 'GET',
        headers: { 'X-API-Key': api.apiKey || '' }
      };

      const req = https.request(url, options, (res) => {
        let dataStr = '';
        res.on('data', chunk => dataStr += chunk);
        res.on('end', async () => {
          try {
            const pollData = JSON.parse(dataStr);
            const estadoStr = String(pollData.estado || pollData.status || '').toLowerCase();
            
            if (pollData.ok && (estadoStr === 'completado' || estadoStr === 'completed')) {
              clearInterval(pollInterval);
              activePolls.delete(orderId);
              let note = 'Aprobado y entregado automáticamente (luego de procesar)';
              if (pollData.codigo) note = 'Código entregado: ' + pollData.codigo;
              if (pollData.codigos && pollData.codigos.length > 0) note = 'Códigos entregados:\n' + pollData.codigos.join('\n');
              
              await updateOrderAndTelegram(dbRef, 'completed', note, '✅ APROBADO Y COMPLETADO', botConfig, chatId, messageId, storeName, orderId);

            } else if (pollData.ok && (estadoStr === 'procesando' || estadoStr === 'processing')) {
              if (attempts >= maxAttempts) {
                clearInterval(pollInterval);
                activePolls.delete(orderId);
                await updateOrderAndTelegram(dbRef, 'processing', 'La API no dio respuesta final tras 5 minutos. Requiere revisión manual.', '⚠️ PROCESANDO (Timeout)', botConfig, chatId, messageId, storeName, orderId);
              }
            } else {
              clearInterval(pollInterval);
              activePolls.delete(orderId);
              let errorMsg = pollData.error || pollData.msg || pollData.estado || 'Rechazado';
              const errorLower = String(errorMsg).toLowerCase();
              if (errorLower.includes('ya fue usado') || errorLower.includes('already used')) {
                await updateOrderAndTelegram(dbRef, 'completed', 'Recarga exitosa', '✅ APROBADO (Ya usado)', botConfig, chatId, messageId, storeName, orderId);
              } else {
                let clientNote = 'El ID de jugador no existe o está mal escrito.';
                if (errorLower.includes('saldo') || errorLower.includes('balance') || errorLower.includes('pin') || errorLower.includes('stock')) {
                    clientNote = 'El sistema se encuentra en mantenimiento temporal. Requiere revisión manual.';
                    await updateOrderAndTelegram(dbRef, 'processing', clientNote, `⚠️ PAUSADO: Sin Saldo/Stock`, botConfig, chatId, messageId, storeName, orderId);
                    
                    // Alerta admin
                    const alertMsg = `⚠️ <b>ALERTA DE FONDOS / STOCK</b> ⚠️\n\nEl pedido #${orderId} no pudo ser procesado porque el proveedor indicó falta de saldo o pines.\n\n<b>Error:</b> ${errorMsg}\n\nEl pedido quedó en "PROCESANDO". Complétalo manualmente.`;
                    await botConfig.bot.sendMessage(botConfig.chatId, alertMsg, { parse_mode: 'HTML' });
                } else {
                    clientNote = 'El ID de jugador no existe o está mal escrito.';
                    await updateOrderAndTelegram(dbRef, 'invalid-id', clientNote, `❌ RECHAZADO API: ${errorMsg}`, botConfig, chatId, messageId, storeName, orderId);
                }
              }
            }
          } catch (e) {
            if (attempts >= maxAttempts) {
              clearInterval(pollInterval);
              activePolls.delete(orderId);
              await updateOrderAndTelegram(dbRef, 'processing', 'Marcado para revisión manual tras 5 min (Error API).', '⚠️ ERROR API (Manual)', botConfig, chatId, messageId, storeName, orderId);
            }
          }
        });
      });

      req.on('error', (e) => {
        if (attempts >= maxAttempts) {
           clearInterval(pollInterval);
           activePolls.delete(orderId);
           updateOrderAndTelegram(dbRef, 'completed', 'Marcado completado automático (Error Red).', '✅ APROBADO (Error Red)', botConfig, chatId, messageId, storeName, orderId).catch(console.error);
        }
      });
      req.end();

    } catch(e) {
      if (attempts >= maxAttempts) {
         clearInterval(pollInterval);
         activePolls.delete(orderId);
      }
    }
  }, 5000);
}

/**
 * Borra cualquier webhook activo en todos los bots.
 * IMPORTANTE: Si un bot tiene webhook, los callback_queries van al webhook
 * y el polling NUNCA los recibe. Esto congela los botones de Telegram.
 */
async function clearAllWebhooks() {
  console.log('\n🔗 Verificando y borrando webhooks activos...');
  for (const [storeName, botConfig] of Object.entries(bots)) {
    try {
      const info = await botConfig.bot.getWebHookInfo();
      if (info && info.url && info.url.length > 0) {
        console.log(`⚠️  [${storeName}] Webhook ACTIVO detectado: ${info.url}`);
        await botConfig.bot.deleteWebHook();
        console.log(`✅ [${storeName}] Webhook eliminado. Ahora usa polling correctamente.`);
      } else {
        console.log(`✅ [${storeName}] Sin webhook. Polling activo.`);
      }
    } catch(e) {
      console.error(`❌ [${storeName}] Error verificando webhook:`, e.message);
    }
  }
  console.log('🔗 Verificación de webhooks completada.\n');
}

/**
 * Repara los botones congelados en Telegram.
 * Busca pedidos 'pending' que ya tienen telegramMessageId y les
 * vuelve a aplicar los botones Aprobar/Rechazar.
 * Esto descongela los mensajes viejos que quedaron sin responder.
 */
async function repairFrozenButtons() {
  console.log('\n🔧 Reparando botones congelados en Telegram...');
  const stores = [
    { name: 'CandyStore', app: candyStoreApp },
    { name: 'RecargaShark', app: recargaSharkApp },
    { name: 'AccessPlay', app: accessPlayApp }
  ];

  let totalRepaired = 0;

  for (const store of stores) {
    const botConfig = bots[store.name];
    if (!botConfig || !botConfig.chatId) continue;

    try {
      const ordersRef = store.app.database().ref('orders');
      const snapshot = await ordersRef.once('value');
      const allOrders = snapshot.val();
      if (!allOrders) continue;

      for (const [orderId, orderData] of Object.entries(allOrders)) {
        // Solo reparar pedidos pending que ya tienen mensaje de Telegram
        if (orderData.status !== 'pending' || !orderData.telegramMessageId || !orderData.botProcessed) continue;
        // Saltar pedidos de monedero (no necesitan botones manuales)
        if (orderData.paymentMethodId === 'wallet') continue;

        try {
          const repairMarkup = {
            inline_keyboard: [
              [
                { text: '✅ Aprobar', callback_data: `approve_${orderId}` },
                { text: '❌ Rechazar', callback_data: `reject_${orderId}` }
              ],
              [{ text: '🔍 Abrir Panel Admin', url: botConfig.adminUrl }]
            ]
          };
          await botConfig.bot.editMessageReplyMarkup(
            repairMarkup,
            { chat_id: botConfig.chatId, message_id: orderData.telegramMessageId }
          );
          totalRepaired++;
          console.log(`🔧 [${store.name}] Botón reparado: #${orderId} (msg ${orderData.telegramMessageId})`);
          // Pequeña pausa para no saturar la API de Telegram
          await new Promise(r => setTimeout(r, 300));
        } catch(e) {
          if (!e.message.includes('not modified') && !e.message.includes('message to edit not found')) {
            console.warn(`⚠️  [${store.name}] No se pudo reparar #${orderId}:`, e.message);
          }
        }
      }
    } catch(err) {
      console.error(`❌ [${store.name}] Error durante reparación de botones:`, err.message);
    }
  }

  if (totalRepaired > 0) {
    console.log(`🔧 Reparación completada. ${totalRepaired} botón(es) restaurados.\n`);
  } else {
    console.log('🔧 No se encontraron botones que reparar.\n');
  }
}

// ========================================
// 12. RESUMEN DE VENTAS (Automático + Comando /resumen)
// ========================================

// Utilidad: obtener la fecha actual en hora Venezuela (UTC-4)
function getVETNow() {
  const now = new Date();
  const vetOffset = -4 * 60;
  return new Date(now.getTime() + (vetOffset - now.getTimezoneOffset()) * 60000);
}

// Utilidad: calcular rangos de fecha en hora Venezuela
function getDateRange(period) {
  const vetNow = getVETNow();
  const todayStr = vetNow.toISOString().split('T')[0];
  
  let startOfRange, endOfRange, label;
  
  switch (period) {
    case 'ayer': {
      const ayer = new Date(vetNow);
      ayer.setDate(ayer.getDate() - 1);
      const ayerStr = ayer.toISOString().split('T')[0];
      startOfRange = new Date(ayerStr + 'T00:00:00-04:00').getTime();
      endOfRange = new Date(ayerStr + 'T23:59:59-04:00').getTime();
      label = ayer.toLocaleDateString('es-VE', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      break;
    }
    case 'semanal': {
      // Últimos 7 días (incluyendo hoy)
      const hace7 = new Date(vetNow);
      hace7.setDate(hace7.getDate() - 6);
      const hace7Str = hace7.toISOString().split('T')[0];
      startOfRange = new Date(hace7Str + 'T00:00:00-04:00').getTime();
      endOfRange = new Date(todayStr + 'T23:59:59-04:00').getTime();
      const inicioLabel = hace7.toLocaleDateString('es-VE', { day: 'numeric', month: 'short' });
      const finLabel = vetNow.toLocaleDateString('es-VE', { day: 'numeric', month: 'short', year: 'numeric' });
      label = `${inicioLabel} al ${finLabel} (7 días)`;
      break;
    }
    case 'mensual': {
      // Desde el día 1 del mes actual hasta hoy
      const inicioMes = new Date(vetNow.getFullYear(), vetNow.getMonth(), 1);
      const inicioMesStr = inicioMes.toISOString().split('T')[0];
      startOfRange = new Date(inicioMesStr + 'T00:00:00-04:00').getTime();
      endOfRange = new Date(todayStr + 'T23:59:59-04:00').getTime();
      const mesNombre = vetNow.toLocaleDateString('es-VE', { month: 'long', year: 'numeric' });
      const diasTranscurridos = vetNow.getDate();
      label = `${mesNombre} (${diasTranscurridos} días)`;
      break;
    }
    default: { // 'hoy'
      startOfRange = new Date(todayStr + 'T00:00:00-04:00').getTime();
      endOfRange = new Date(todayStr + 'T23:59:59-04:00').getTime();
      label = vetNow.toLocaleDateString('es-VE', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      break;
    }
  }
  
  return { startOfRange, endOfRange, label };
}

// Función principal: generar reporte de ventas para una tienda y rango de fechas
async function generateSalesReport(storeName, period) {
  const appInstance = storeApps[storeName];
  const botConfig = bots[storeName];

  if (!appInstance || !botConfig) return null;

  const { startOfRange, endOfRange, label } = getDateRange(period);
  const vetNow = getVETNow();

  // Obtener tasa de cambio ACTUAL
  let currentRate = 1;
  try {
    const rateSnap = await appInstance.database().ref('exchange_rate').once('value');
    const rates = rateSnap.val() || {};
    currentRate = rates.usdToBs || 1;
  } catch(e) {}

  // Obtener pedidos
  const ordersSnap = await appInstance.database().ref('orders')
    .orderByChild('createdAt')
    .once('value');
  
  const allOrders = ordersSnap.val() || {};

  let totalOrders = 0;
  let completedOrders = 0;
  let rejectedOrders = 0;
  let pendingOrders = 0;
  let totalRevenueUsd = 0;
  let totalCostUsd = 0;
  let totalRevenueBs = 0;    // Bs REALES cobrados (con la tasa del momento)
  let totalCostBs = 0;       // Costos en Bs (usando la tasa real de cada pedido)
  const productBreakdown = {};

  // Tracking de tasas de cambio
  const ratesUsed = [];       // Array de tasas efectivas usadas
  let minRate = Infinity;
  let maxRate = 0;

  for (const [orderId, order] of Object.entries(allOrders)) {
    if (!order.createdAt) continue;

    const orderTime = new Date(order.createdAt).getTime();
    if (isNaN(orderTime) || orderTime < startOfRange || orderTime > endOfRange) continue;
    if (order.productType === 'wallet-recharge') continue;

    totalOrders++;

    if (order.status === 'completed') {
      completedOrders++;
      const priceUsd = parseFloat(order.priceUsd || 0);
      const costUsd = parseFloat(order.costUsd || 0);
      const priceBs = parseFloat(order.priceBs || 0);

      // Calcular la tasa efectiva de ESTE pedido (la que estaba al momento de la venta)
      let orderRate = currentRate;
      if (priceBs > 0 && priceUsd > 0) {
        orderRate = priceBs / priceUsd;
      }

      totalRevenueUsd += priceUsd;
      totalCostUsd += costUsd;
      totalRevenueBs += priceBs > 0 ? priceBs : (priceUsd * currentRate);
      totalCostBs += costUsd * orderRate; // Costo en Bs usando la tasa del momento de la venta

      // Registrar la tasa usada
      if (priceUsd > 0) {
        ratesUsed.push({ rate: orderRate, amountUsd: priceUsd });
        if (orderRate < minRate) minRate = orderRate;
        if (orderRate > maxRate) maxRate = orderRate;
      }

      const productKey = order.productName || 'Producto Desconocido';
      if (!productBreakdown[productKey]) {
        productBreakdown[productKey] = { count: 0, revenue: 0, cost: 0 };
      }
      productBreakdown[productKey].count++;
      productBreakdown[productKey].revenue += priceUsd;
      productBreakdown[productKey].cost += costUsd;
    } else if (order.status === 'rejected') {
      rejectedOrders++;
    } else {
      pendingOrders++;
    }
  }

  // Calcular ganancia REAL en Bs (usando las tasas de cada pedido)
  const profitUsd = totalRevenueUsd - totalCostUsd;
  const profitBs = totalRevenueBs - totalCostBs;

  // Tasa promedio ponderada (por volumen USD)
  let weightedAvgRate = currentRate;
  if (ratesUsed.length > 0) {
    const totalWeightedRate = ratesUsed.reduce((sum, r) => sum + (r.rate * r.amountUsd), 0);
    const totalUsd = ratesUsed.reduce((sum, r) => sum + r.amountUsd, 0);
    weightedAvgRate = totalUsd > 0 ? (totalWeightedRate / totalUsd) : currentRate;
  }

  // Calcular impacto del cambio de tasa
  // "¿Cuánto habría ganado si TODO se hubiera vendido a la tasa actual?"
  const revenueBsAtCurrentRate = totalRevenueUsd * currentRate;
  const rateImpactBs = totalRevenueBs - revenueBsAtCurrentRate;

  // Título según el periodo
  const titleMap = {
    'hoy': 'RESUMEN DEL DÍA',
    'ayer': 'RESUMEN DE AYER',
    'semanal': 'RESUMEN SEMANAL',
    'mensual': 'RESUMEN MENSUAL'
  };
  const title = titleMap[period] || 'RESUMEN DE VENTAS';
  const pedidosLabel = period === 'hoy' || period === 'ayer' ? 'Pedidos del día' : 'Pedidos del período';

  // Construir mensaje
  let msg = `📊 <b>${title}</b>\n`;
  msg += `${botConfig.emoji} <b>${storeName.toUpperCase()}</b>\n`;
  msg += `📅 ${label}\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n\n`;

  msg += `📦 <b>${pedidosLabel}:</b> ${totalOrders}\n`;
  msg += `   ✅ Completados: ${completedOrders}\n`;
  msg += `   ❌ Rechazados: ${rejectedOrders}\n`;
  if (pendingOrders > 0) {
    msg += `   ⏳ Pendientes: ${pendingOrders}\n`;
  }
  msg += `\n`;

  msg += `💰 <b>Ventas Totales:</b>\n`;
  msg += `   💵 $${totalRevenueUsd.toFixed(2)} USD\n`;
  msg += `   🇻🇪 Bs. ${totalRevenueBs.toFixed(2)}\n\n`;

  msg += `📉 <b>Costos (Proveedor):</b>\n`;
  msg += `   💵 $${totalCostUsd.toFixed(2)} USD\n`;
  msg += `   🇻🇪 Bs. ${totalCostBs.toFixed(2)}\n\n`;

  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🏆 <b>GANANCIA NETA:</b>\n`;
  msg += `   💵 <b>$${profitUsd.toFixed(2)} USD</b>\n`;
  msg += `   🇻🇪 <b>Bs. ${profitBs.toFixed(2)}</b>\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━━\n`;

  // Sección de tasas de cambio
  if (ratesUsed.length > 0) {
    msg += `\n💱 <b>Tasas de Cambio:</b>\n`;
    msg += `   📌 Actual: Bs. ${currentRate}\n`;
    msg += `   📊 Promedio ponderado: Bs. ${weightedAvgRate.toFixed(2)}\n`;
    
    if (minRate !== maxRate && minRate !== Infinity) {
      msg += `   📉 Mínima: Bs. ${minRate.toFixed(2)}\n`;
      msg += `   📈 Máxima: Bs. ${maxRate.toFixed(2)}\n`;
    }

    // Impacto del cambio de tasa
    if (Math.abs(rateImpactBs) > 0.01) {
      const impactIcon = rateImpactBs > 0 ? '🟢' : '🔴';
      const impactSign = rateImpactBs > 0 ? '+' : '';
      msg += `\n   ${impactIcon} <b>Impacto cambiario:</b> ${impactSign}Bs. ${rateImpactBs.toFixed(2)}\n`;
      if (rateImpactBs > 0) {
        msg += `   <i>(Ganaste más Bs porque vendiste antes de que bajara la tasa)</i>\n`;
      } else {
        msg += `   <i>(Perdiste Bs porque vendiste con tasa más baja que la actual)</i>\n`;
      }
    }
  }

  // Desglose por producto (top 10)
  const sortedProducts = Object.entries(productBreakdown)
    .sort((a, b) => b[1].revenue - a[1].revenue)
    .slice(0, 10);

  if (sortedProducts.length > 0) {
    msg += `\n📋 <b>Desglose por Producto:</b>\n`;
    for (const [name, data] of sortedProducts) {
      const productProfit = data.revenue - data.cost;
      msg += `   • ${name}: x${data.count} → $${data.revenue.toFixed(2)} (Ganancia: $${productProfit.toFixed(2)})\n`;
    }
  }

  msg += `\n⏰ ${vetNow.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' })} VET`;

  return msg;
}

// Enviar resumen automático del día a TODAS las tiendas (para el cron de 11:59 PM)
async function sendDailySummary() {
  console.log('\n📊 [Resumen Diario] Generando resumen de ventas del día...');

  const storeNames = ['AccessPlay', 'CandyStore', 'RecargaShark'];

  for (const storeName of storeNames) {
    try {
      const msg = await generateSalesReport(storeName, 'hoy');
      if (msg) {
        await bots[storeName].bot.sendMessage(bots[storeName].chatId, msg, { parse_mode: 'HTML' });
        console.log(`📊 [Resumen Diario] Resumen enviado a ${storeName}.`);
      }
    } catch (e) {
      console.error(`❌ [Resumen Diario] Error generando resumen para ${storeName}:`, e.message);
    }
  }
}

// Programar el resumen diario a las 11:59 PM hora Venezuela (UTC-4)
function scheduleDailySummary() {
  const now = new Date();
  
  // Convertimos 'now' (UTC) a hora VET (restando 4 horas)
  const vetTime = new Date(now.getTime() - (4 * 60 * 60 * 1000));
  
  // Creamos el target basado en el día actual en VET
  let targetVet = new Date(vetTime);
  targetVet.setUTCHours(23, 59, 0, 0); // Usamos setUTCHours para setear 11:59 pero interpretado como VET
  
  // Si las 11:59 PM VET de hoy ya pasaron, lo programamos para mañana
  if (targetVet.getTime() <= vetTime.getTime()) {
    targetVet.setDate(targetVet.getDate() + 1);
  }
  
  // Convertimos el targetVet de vuelta a UTC sumando 4 horas
  const target = new Date(targetVet.getTime() + (4 * 60 * 60 * 1000));
  
  const msUntilTarget = target.getTime() - now.getTime();
  const hoursUntil = (msUntilTarget / (1000 * 60 * 60)).toFixed(1);
  
  console.log(`📊 Resumen diario programado para las 11:59 PM VET (en ${hoursUntil} horas).`);
  
  setTimeout(() => {
    sendDailySummary().catch(console.error);
    
    setInterval(() => {
      sendDailySummary().catch(console.error);
    }, 24 * 60 * 60 * 1000);
  }, msUntilTarget);
}

// ========================================
// SERVIDOR HTTP — Proxy relay para APIs con whitelist de IP
// ========================================
// Este servidor permite que Vercel reenvíe solicitudes a APIs externas
// que requieren IP fija/whitelistada, usando la IP de Render como intermediario.
const http = require('http');

const PROXY_SECRET = process.env.PROXY_SECRET || '';
const HTTP_PORT = process.env.PORT || 10000;

const proxyServer = http.createServer(async (req, res) => {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Proxy-Secret');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  // Health check endpoint (para que Render no duerma el servicio)
  if (req.url === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', timestamp: Date.now() }));
    return;
  }

  // Proxy forward endpoint
  if (req.url === '/api/proxy-forward' && req.method === 'POST') {
    // Validar secreto compartido
    const secret = req.headers['x-proxy-secret'] || '';
    if (!PROXY_SECRET || secret !== PROXY_SECRET) {
      console.error(`❌ [ProxyForward] Secreto inválido. Recibido: '${secret}', Esperado: '${PROXY_SECRET}'`);
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Acceso denegado: secreto invalido' }));
      return;
    }

    // Leer el body
    let bodyStr = '';
    req.on('data', chunk => bodyStr += chunk);
    req.on('end', async () => {
      try {
        const body = JSON.parse(bodyStr);
        const { url: targetUrl, method: targetMethod, headers: targetHeaders, body: targetBody } = body;

        if (!targetUrl) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Falta la URL destino' }));
          return;
        }

        const parsedUrl = new URL(targetUrl);
        const options = {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
          path: parsedUrl.pathname + parsedUrl.search,
          method: targetMethod || 'GET',
          headers: targetHeaders || { 'Content-Type': 'application/json' },
          timeout: 20000
        };

        const protocol = parsedUrl.protocol === 'https:' ? https : http;

        const proxyReq = protocol.request(options, (proxyRes) => {
          let dataStr = '';
          proxyRes.on('data', chunk => dataStr += chunk);
          proxyRes.on('end', () => {
            res.writeHead(proxyRes.statusCode, { 'Content-Type': 'application/json' });
            res.end(dataStr);
          });
        });

        proxyReq.on('timeout', () => {
          proxyReq.destroy();
          res.writeHead(504, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Timeout: la API externa tardó demasiado' }));
        });

        proxyReq.on('error', (e) => {
          console.error('❌ [ProxyForward] Error:', e.message);
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Error de conexión: ${e.message}` }));
        });

        if ((targetMethod === 'POST' || targetMethod === 'PUT') && targetBody) {
          proxyReq.write(typeof targetBody === 'string' ? targetBody : JSON.stringify(targetBody));
        }

        proxyReq.end();
      } catch (e) {
        console.error('❌ [ProxyForward] Parse error:', e.message);
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Error parseando solicitud: ${e.message}` }));
      }
    });
    return;
  }

  // Ruta no encontrada
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Ruta no encontrada' }));
});

console.log(`[DEBUG] Intentando iniciar servidor HTTP... process.env.PORT = ${process.env.PORT}`);
try {
  proxyServer.listen(HTTP_PORT, '0.0.0.0', () => {
    console.log(`🌐 Servidor HTTP proxy escuchando en puerto ${HTTP_PORT} (0.0.0.0)`);
  }).on('error', (err) => {
    console.error(`❌ [DEBUG] ERROR EN LISTEN:`, err);
  });
} catch (e) {
  console.error(`❌ [DEBUG] CATCH ERROR EN LISTEN:`, e);
}
console.log(`[DEBUG] Llamada a listen() completada. `);

// Iniciar el sistema:
// 1. Borrar webhooks (para asegurarse de que el polling funcione)
// 2. Limpiar pedidos maliciosos (XSS)
// 3. Reparar botones congelados en mensajes viejos
// 4. Iniciar los listeners en tiempo real
// 5. Iniciar limpieza periódica del baúl bancario
(async () => {
  // === FIX DEL FILTRO FANTASMA DE TELEGRAM ===
  try {
    console.log('\n🔧 [FIX] Eliminando el filtro atascado en Telegram para AccessPlay...');
    const https = require('https');
    
    // Forzamos a Telegram a borrar el historial de allowed_updates (enviando "[]" en JSON)
    // Esto resetea el bot a su estado de fábrica y permite que entren los callback_query
    await new Promise((resolve) => {
      https.get('https://api.telegram.org/bot' + process.env.ACCESSPLAY_BOT_TOKEN + '/getUpdates?allowed_updates=%5B%5D', res => {
        let d = ''; res.on('data', c => d += c);
        res.on('end', () => {
          console.log('🔧 [FIX] Filtro reseteado exitosamente:', d);
          resolve();
        });
      }).on('error', e => resolve());
    });
    
    // Hacer lo mismo para CandyStore y RecargaShark por si acaso
    if (process.env.CANDYSTORE_BOT_TOKEN) {
      await new Promise((resolve) => {
        https.get('https://api.telegram.org/bot' + process.env.CANDYSTORE_BOT_TOKEN + '/getUpdates?allowed_updates=%5B%5D', res => resolve()).on('error', e => resolve());
      });
    }
    if (process.env.RECARGASHARK_BOT_TOKEN) {
      await new Promise((resolve) => {
        https.get('https://api.telegram.org/bot' + process.env.RECARGASHARK_BOT_TOKEN + '/getUpdates?allowed_updates=%5B%5D', res => resolve()).on('error', e => resolve());
      });
    }
    
  } catch(e) {}
  // ============================================

  await clearAllWebhooks();
  await cleanupMaliciousOrders();

  // ── INICIAR POLLING DESPUÉS de limpiar webhooks ──
  // Esperar 5 segundos para que la instancia anterior de Render muera
  // y evitar el error 409 Conflict que congela los botones.
  console.log('⏳ Esperando 5 segundos antes de iniciar polling (evitar conflicto 409)...');
  await new Promise(r => setTimeout(r, 5000));

  for (const [storeName, botConfig] of Object.entries(bots)) {
    botConfig.bot.startPolling();
    console.log(`✅ [${storeName}] Polling iniciado correctamente.`);
  }
  console.log('✅ Todos los bots están escuchando callback_query (botones).\n');

  await repairFrozenButtons();
  startListening();

  // ── Limpieza periódica del baúl de pagos bancarios (cada 1 hora) ──
  setInterval(async () => {
    try {
      const cutoff = Date.now() - (24 * 60 * 60 * 1000); // 24 horas
      const db = accessPlayApp.database();

      // Limpiar bank_vault (entries > 24h)
      const vaultSnap = await db.ref('bank_vault').once('value');
      const vaultData = vaultSnap.val();
      if (vaultData) {
        const updates = {};
        let cleaned = 0;
        for (const [key, entry] of Object.entries(vaultData)) {
          if (entry.timestamp && entry.timestamp < cutoff) {
            updates[key] = null; // null = eliminar en Firebase
            cleaned++;
          }
        }
        if (cleaned > 0) {
          await db.ref('bank_vault').update(updates);
          console.log(`🧹 [Vault] Limpieza: ${cleaned} entries antiguas eliminadas del baúl bancario.`);
        }
      }

      // Limpiar bank_notifications (procesadas y > 24h)
      const notifSnap = await db.ref('bank_notifications').once('value');
      const notifData = notifSnap.val();
      if (notifData) {
        const updates = {};
        let cleaned = 0;
        for (const [key, entry] of Object.entries(notifData)) {
          if (entry.receivedAt && entry.receivedAt < cutoff) {
            updates[key] = null;
            cleaned++;
          }
        }
        if (cleaned > 0) {
          await db.ref('bank_notifications').update(updates);
          console.log(`🧹 [BankNotif] Limpieza: ${cleaned} notificaciones antiguas eliminadas.`);
        }
      }
    } catch(e) {
      console.error('❌ Error en limpieza periódica del baúl bancario:', e.message);
    }
  }, 60 * 60 * 1000); // Cada 1 hora

  console.log('🧹 Limpieza periódica del baúl bancario programada (cada 1 hora).');

  // ── Resumen diario de ventas (11:59 PM VET) ──
  scheduleDailySummary();
})();
