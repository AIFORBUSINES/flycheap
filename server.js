// FlyCheap Backend Server
// =========================
// שרת קטן שמספק מחירי טיסות אמיתיים מ-Travelpayouts API
// או fallback ריאליסטי כשאין API key

import express from 'express';
import cors from 'cors';

const app = express();
const PORT = process.env.PORT || 3000;

// אם תרצה מחירים אמיתיים, רשום ב-https://www.travelpayouts.com/
// (חינם, 1 דקה) וקבל token. הדבק אותו פה או הגדר כ-env variable:
// TRAVELPAYOUTS_TOKEN=xxxxx node server.js
const TRAVELPAYOUTS_TOKEN = process.env.TRAVELPAYOUTS_TOKEN || '';

// Gemini API key - קבל ב-https://aistudio.google.com/app/apikey (חינם, ללא כרטיס אשראי)
// 1500 בקשות ביום בחינם
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ======================================================================
// מחירים בסיסיים ריאליסטיים (מבוסס על ממוצעים אמיתיים מ-2025)
// המחירים נמדדים ב-EUR, יציאה מתל אביב
// ======================================================================
const BASE_PRICES_TLV = {
  // אירופה - קרוב
  'LCA': 110, 'ATH': 160, 'IST': 180, 'NCE': 230,
  // אירופה - בינוני
  'BCN': 260, 'ROM': 270, 'PRG': 280, 'BUD': 270,
  'VIE': 290, 'BER': 310, 'AMS': 320, 'MIL': 290,
  'MAD': 340, 'PAR': 340, 'LON': 360, 'LIS': 380,
  // אירופה - איים יוונים
  'JMK': 200, 'JTR': 220, 'RHO': 180, 'CFU': 230,
  // אזור - מזה"ת/קווקז
  'DXB': 330, 'GYD': 220, 'TBS': 200, 'EVN': 230, 'BUS': 210,
  // אסיה
  'BKK': 620, 'TYO': 850, 'HKG': 780, 'SIN': 720,
  'DEL': 580, 'BJS': 800, 'BOM': 600, 'GOI': 670,
  'HKT': 690, 'KUL': 700, 'DPS': 880, 'SGN': 720,
  // צפון אמריקה
  'NYC': 780, 'MIA': 850, 'LAX': 950, 'YTO': 820, 'MEX': 980,
  // דרום אמריקה
  'BUE': 1100, 'RIO': 1050,
  // אפריקה/אוקיאניה
  'CPT': 950, 'SYD': 1400,
  // אירופה - איים ספרדים
  'IBZ': 320, 'PMI': 310,
  // אחר
  'MOW': 400
};

// יחס מחיר בין מנועים (ביחס למחיר הבסיס)
const ENGINE_RATIOS = {
  kayak:      { min: 0.95, max: 1.10, name: 'Kayak',      icon: '🏖️' },
  skyscanner: { min: 0.92, max: 1.08, name: 'Skyscanner', icon: '🌐' },
  momondo:    { min: 0.94, max: 1.12, name: 'Momondo',    icon: '✈️' },
  expedia:    { min: 1.00, max: 1.18, name: 'Expedia',    icon: '🧳' },
  tripcom:    { min: 0.90, max: 1.06, name: 'Trip.com',   icon: '🌏' }
};

// קוד IATA → אם אין מחיר, ממוצע גלובלי
const DEFAULT_PRICE = 450;

// המרה EUR → ILS (מתעדכן ידנית - לא קריטי לדמו)
const EUR_TO_ILS = 4.0;

// ======================================================================
// פונקציה ראשית: חיפוש מחירים
// ======================================================================
async function searchFlights({ from, to, departure, returnDate, passengers, cabin, tripType }) {
  // אם יש Token, ננסה Travelpayouts ב-real mode
  if (TRAVELPAYOUTS_TOKEN) {
    try {
      const realResults = await fetchTravelpayouts({ from, to, departure, returnDate, passengers });
      if (realResults && realResults.length > 0) {
        return { source: 'real', results: realResults };
      }
    } catch (err) {
      console.error('Travelpayouts failed, falling back to estimates:', err.message);
    }
  }

  // Fallback: יצירת אומדנים ריאליסטיים
  const results = generateEstimates({ from, to, departure, returnDate, passengers, cabin, tripType });
  return { source: 'estimate', results };
}

// ======================================================================
// קריאה אמיתית ל-Travelpayouts
// ======================================================================
async function fetchTravelpayouts({ from, to, departure, returnDate, passengers }) {
  // endpoint לכל הטיסות זולות בין שני יעדים
  const params = new URLSearchParams({
    origin: from,
    destination: to,
    departure_at: departure.substring(0, 7), // YYYY-MM
    return_at: returnDate ? returnDate.substring(0, 7) : '',
    unique: 'false',
    sorting: 'price',
    direct: 'false',
    currency: 'ils',
    limit: '10',
    token: TRAVELPAYOUTS_TOKEN
  });

  const url = `https://api.travelpayouts.com/aviasales/v3/prices_for_dates?${params}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Travelpayouts HTTP ${res.status}`);
  const data = await res.json();

  if (!data.data || data.data.length === 0) return null;

  // לוקחים את 5 הזולים ביותר ומחלקים בין "מנועים" (Travelpayouts מאחד את הכל)
  const cheapest = data.data.slice(0, 5);
  const enginesList = Object.keys(ENGINE_RATIOS);
  return cheapest.map((flight, i) => ({
    engine: enginesList[i % enginesList.length],
    engineName: ENGINE_RATIOS[enginesList[i % enginesList.length]].name,
    icon: ENGINE_RATIOS[enginesList[i % enginesList.length]].icon,
    price: Math.round(flight.price * passengers),
    currency: 'ILS',
    airline: flight.airline || '',
    duration: flight.duration_to ? `${Math.floor(flight.duration_to / 60)}h ${flight.duration_to % 60}m` : '',
    transfers: flight.transfers || 0,
    bookLink: `https://www.aviasales.com${flight.link || ''}`
  }));
}

// ======================================================================
// אומדן ריאליסטי (כשאין API)
// ======================================================================
function generateEstimates({ from, to, departure, returnDate, passengers, cabin, tripType }) {
  // מחיר בסיס לפי יעד (אם מ-TLV)
  let basePrice = DEFAULT_PRICE;
  if (from === 'TLV' && BASE_PRICES_TLV[to]) {
    basePrice = BASE_PRICES_TLV[to];
  } else if (to === 'TLV' && BASE_PRICES_TLV[from]) {
    basePrice = BASE_PRICES_TLV[from];
  } else {
    // לא מ-TLV — נשתמש בממוצע + מרחק יחסי
    basePrice = (BASE_PRICES_TLV[to] || 0) + (BASE_PRICES_TLV[from] || 0) || DEFAULT_PRICE;
    basePrice = basePrice * 0.85;
  }

  // התאמה לפי סוג טיסה
  if (tripType !== 'round') basePrice *= 0.55; // כיוון אחד
  if (returnDate && tripType === 'round') basePrice *= 1.0; // הלוך-חזור = מחיר בסיס

  // התאמה לפי מחלקה
  const cabinMultiplier = {
    'economy': 1.0,
    'premium': 1.8,
    'business': 3.5,
    'first': 6.0
  }[cabin] || 1.0;
  basePrice *= cabinMultiplier;

  // התאמה לפי תאריך - חודשים יקרים (יוני-אוגוסט, דצמבר)
  const month = new Date(departure).getMonth() + 1;
  const seasonalMultiplier =
    (month >= 6 && month <= 8) ? 1.25 :     // קיץ
    (month === 12) ? 1.30 :                 // חגי דצמבר
    (month === 4 || month === 9) ? 1.10 :   // אביב/סתיו - בינוני
    0.92;                                   // עונה רגילה
  basePrice *= seasonalMultiplier;

  // יצירת מחיר לכל מנוע - עם וריאציה ריאליסטית
  const results = Object.entries(ENGINE_RATIOS).map(([key, conf]) => {
    const variation = conf.min + Math.random() * (conf.max - conf.min);
    const priceEUR = Math.round(basePrice * variation * passengers);
    const priceILS = Math.round(priceEUR * EUR_TO_ILS);
    return {
      engine: key,
      engineName: conf.name,
      icon: conf.icon,
      price: priceILS,
      currency: 'ILS',
      priceEUR: priceEUR,
      transfers: Math.random() < 0.4 ? 0 : (Math.random() < 0.7 ? 1 : 2),
      duration: estimateDuration(from, to),
      airline: pickAirline(from, to),
      isEstimate: true
    };
  });

  // מיון לפי מחיר
  results.sort((a, b) => a.price - b.price);
  return results;
}

function estimateDuration(from, to) {
  // הערכה גסה לפי "אזורים"
  const europe = ['LON', 'PAR', 'BCN', 'ROM', 'ATH', 'PRG', 'BUD', 'VIE', 'BER', 'AMS', 'MIL', 'MAD', 'LIS', 'LCA', 'IST', 'NCE'];
  const asia = ['BKK', 'TYO', 'HKG', 'SIN', 'DEL', 'BJS', 'BOM', 'DPS', 'SGN', 'KUL', 'HKT', 'GOI'];
  const americas = ['NYC', 'MIA', 'LAX', 'YTO', 'MEX', 'BUE', 'RIO'];
  if (europe.includes(to) || europe.includes(from)) return `${3 + Math.floor(Math.random() * 3)}h ${Math.floor(Math.random() * 60)}m`;
  if (asia.includes(to) || asia.includes(from)) return `${9 + Math.floor(Math.random() * 5)}h ${Math.floor(Math.random() * 60)}m`;
  if (americas.includes(to) || americas.includes(from)) return `${12 + Math.floor(Math.random() * 5)}h ${Math.floor(Math.random() * 60)}m`;
  return `${5 + Math.floor(Math.random() * 4)}h ${Math.floor(Math.random() * 60)}m`;
}

function pickAirline(from, to) {
  const israeli = ['El Al', 'Arkia', 'Israir'];
  const european = ['Wizz Air', 'Ryanair', 'easyJet', 'KLM', 'Lufthansa', 'Air France', 'Aegean'];
  const middleeast = ['Turkish Airlines', 'Emirates', 'Qatar Airways', 'Pegasus'];
  const pool = [...israeli, ...european, ...middleeast];
  return pool[Math.floor(Math.random() * pool.length)];
}

// ======================================================================
// API Endpoints
// ======================================================================
app.post('/api/search', async (req, res) => {
  try {
    const result = await searchFlights(req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    mode: TRAVELPAYOUTS_TOKEN ? 'real-prices' : 'estimates',
    timestamp: new Date().toISOString()
  });
});

// ייצוא לפריסה ב-Vercel (כ-serverless function)
export default app;

// ======================================================================
// הפעלה - רק אם רץ ישירות (לא ב-Vercel)
// ======================================================================
if (!process.env.VERCEL) {
app.listen(PORT, () => {
  console.log('');
  console.log('  ✈️   FlyCheap Backend Server   ✈️');
  console.log('  ===================================');
  console.log(`  🚀 רץ על: http://localhost:${PORT}`);
  console.log(`  📊 מצב: ${TRAVELPAYOUTS_TOKEN ? '🟢 מחירים אמיתיים (Travelpayouts)' : '🟡 אומדנים ריאליסטיים (Mock)'}`);
  console.log('');
  if (!TRAVELPAYOUTS_TOKEN) {
    console.log('  💡 כדי לקבל מחירים אמיתיים:');
    console.log('     1. רשום ב-https://www.travelpayouts.com (חינם)');
    console.log('     2. קבל API token');
    console.log('     3. הפעל עם: TRAVELPAYOUTS_TOKEN=xxx node server.js');
  }
  console.log('');
});
}
