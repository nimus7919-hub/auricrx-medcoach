require('dotenv').config({ path: require('path').join(__dirname, '.env'), quiet: true });
// Log privacy: no prompts, replies, request bodies or health data in the logs (see log-privacy.js).
const logPrivacy = require('./log-privacy');
logPrivacy.installLogPrivacy();
const express = require('express');
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { z } = require('zod');
const OpenAI = require('openai');
const { explicitAiLanguage, guessMessageLanguage, normalizeAiLanguage, healthSafetyPrompt, errorBody } = require('./ai-language');
const { resolveSuccessLanguage, successText, renderSuccessPage } = require('./success-page');
const readingGuard = require('./health-readings-guard');

const app = express();
const port = process.env.PORT || 4000;

// --- Security middleware ---
// Temporarily disable CSP for admin page to fix button functionality
app.use(helmet({
  contentSecurityPolicy: false
}));
app.use(logPrivacy.requestLogger());
app.use(express.json({ limit: "1mb" }));

// --- CORS allowlist ---
const ALLOW_ORIGINS = [
  "https://auricrx-medcoach.onrender.com", // deployed server
  "http://localhost:8081",                 // Expo dev app
  "http://localhost:19006",                // Expo web
  "http://localhost:19000",                // Expo dev tools
  "http://localhost:3000",                 // React dev server
  "http://localhost:8080",                 // Alternative port
  "http://127.0.0.1:8081",                // Alternative localhost
  "http://127.0.0.1:19006",               // Alternative localhost
  // later add your production mobile/web domain
];

// Temporary: Allow all origins for debugging
app.use(cors({
  origin: true, // Allow all origins temporarily
  credentials: true
}));

// Original CORS (commented out for debugging)
/*
app.use(cors({
  origin: function (origin, callback) {
    console.log('CORS request from origin:', origin);
    if (!origin || ALLOW_ORIGINS.includes(origin)) {
      console.log('CORS: Allowing origin:', origin);
      callback(null, true);
    } else {
      console.log('CORS: Blocking origin:', origin);
      callback(new Error("Not allowed by CORS"));
    }
  }
}));
*/

// --- Rate limiter for /ask ---
const askLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // limit each IP to 10 requests/min
  standardHeaders: true,
  legacyHeaders: false,
  message: errorBody('RATE_LIMITED'),
});
app.use(["/ask", "/ask-stream", "/api/ai"], askLimiter);

// Operational endpoints are unavailable in production and fail closed without a key.
function requireDevelopmentAdmin(req, res, next) {
  if (process.env.NODE_ENV === 'production') return res.status(404).end();
  const adminKey = process.env.ADMIN_CLEANUP_KEY;
  if (!adminKey || req.headers['x-admin-key'] !== adminKey) return res.status(401).end();
  next();
}
require('./profeco').install(app, require('./neon').neonClient);
app.use(['/debug', '/admin', '/api/admin', '/test-tools'], requireDevelopmentAdmin);

const HEALTH_SAFETY_PROMPT = "You are a general health-information assistant, not a doctor. Do not diagnose, name likely conditions, or tell users to start, stop or change medicines or doses. Encourage consulting a licensed professional. If emergency signs appear, tell the user to call 911. Answer in the user's language. Use only information actually provided in the conversation. " + readingGuard.READINGS_PROMPT_RULE;

require('./compliance')(app, require('./neon').neonClient, () => stripe);
const inactiveCleanup = require('./inactive-account-cleanup');
const revenueCatWebhook = require('./revenuecat-webhook');

// --- Your routes here ---


const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// --- Startup diagnostics ---
if (process.env.GOOGLE_PLACES_API_KEY) {
  console.log(`🔐 GOOGLE_PLACES_API_KEY detected (len=${process.env.GOOGLE_PLACES_API_KEY.length})`);
} else {
  console.warn('⚠️  GOOGLE_PLACES_API_KEY NOT set – pharmacy endpoint will serve mock data.');
}
console.log('🟢 Node version:', process.version);

// --- Simple in-memory cache (TTL) for nearby pharmacies to reduce API calls ---
const pharmacyCache = new Map(); // key: `${lat.toFixed(3)}:${lon.toFixed(3)}` -> { data, ts }
const PHARMACY_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min

// --- FX rates cache (dynamic) ---
let fxRates = { base: 'USD', ts: 0, rates: { USD: 1 } };
const FX_TTL_MS = 6 * 60 * 60 * 1000; // 6h
async function refreshFxRates(force = false) {
  const now = Date.now();
  if (!force && now - fxRates.ts < FX_TTL_MS && Object.keys(fxRates.rates || {}).length > 1) return fxRates;
  const src = process.env.FX_RATES_SOURCE || 'https://open.er-api.com/v6/latest/USD';
  try {
    const r = await fetch(src);
    if (!r.ok) throw new Error('fx_http_' + r.status);
    const j = await r.json();
    const rates = j.rates || j.data || {};
    if (!rates.USD) rates.USD = 1;
    fxRates = { base: 'USD', ts: now, rates };
    console.log('✅ FX rates refreshed', Object.keys(rates).length, 'currencies');
  } catch (e) {
    console.warn('FX refresh failed, using cached/fallback:', e.message);
    if (!fxRates.rates) fxRates = { base: 'USD', ts: now, rates: { USD: 1 } };
  }
  return fxRates;
}

function haversineMi(lat1, lon1, lat2, lon2) {
  const R = 3958.8; // miles
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Function to get detailed place information using Google Places API (New) - Place Details
async function getPlaceDetails(placeId, apiKey) {
  try {
    const url = `https://places.googleapis.com/v1/places/${placeId}`;
    
    console.log('🔍 Places API (New) - Place Details for:', placeId);
    console.log('🌐 Places API (New) Place Details Endpoint:', url);
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'id,displayName,formattedAddress,nationalPhoneNumber,internationalPhoneNumber,websiteUri,rating,regularOpeningHours'
      }
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      console.error('❌ Place Details API HTTP Error:', {
        status: response.status,
        statusText: response.statusText,
        errorBody: errorText
      });
      throw new Error(`Place Details API HTTP ${response.status}: ${errorText}`);
    }
    
    const data = await response.json();
    console.log('📥 Places API (New) - Place Details Response:', {
      apiName: 'Places API (New)',
      endpoint: 'Place Details',
      place_id: placeId,
      name: data.displayName?.text,
      nationalPhoneNumber: data.nationalPhoneNumber,
      internationalPhoneNumber: data.internationalPhoneNumber,
      websiteUri: data.websiteUri,
      rating: data.rating,
      hasPhoneNumber: !!(data.nationalPhoneNumber || data.internationalPhoneNumber),
      fullResponse: data
    });
    
    if (data) {
      return {
        phone: data.nationalPhoneNumber || data.internationalPhoneNumber,
        website: data.websiteUri,
        rating: data.rating,
        openingHours: data.regularOpeningHours?.weekdayDescriptions
      };
    }
    
    return { phone: null, website: null, rating: null, openingHours: null };
  } catch (error) {
    console.error('❌ Place Details API failed:', error.message);
    return { phone: null, website: null, rating: null, openingHours: null };
  }
}

async function fetchNearbyPharmacies(lat, lon, limit = 10, lang = 'en', { useCache = true } = {}) {
  console.log('🔥 THIS IS THE PHARMACY SEARCH FUNCTION - IF YOU SEE THIS, THE SERVER IS WORKING!');
  const key = `${lat.toFixed(3)}:${lon.toFixed(3)}`;
  const now = Date.now();

  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  console.log('🔑 API Key status:', apiKey ? 'Present' : 'Missing');
  if (!apiKey) { throw new Error('places_unavailable');
  }

    const radius = 5000; // meters (~3.1 mi) adjust as needed
    let legacyError = null;
    try {
      const url = `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${lat},${lon}&radius=${radius}&type=pharmacy&language=${encodeURIComponent(lang)}&key=${apiKey}`;
      console.log('🔍 SKIPPING Legacy Places API (nearbysearch) - Using Places API (New) only');
      console.log('🔥 SKIPPING LEGACY API - GOING STRAIGHT TO PLACES API (NEW)!');
      console.log(`Places API (legacy) fetch: lat=${lat.toFixed(4)} lon=${lon.toFixed(4)} lang=${lang} limit=${limit}`);
      // Skip legacy API entirely - go straight to Places API (New)
      throw new Error('SKIP_LEGACY_API');
      if (json.status === 'OK' || json.status === 'ZERO_RESULTS') {
        const places = (json.results || []).slice(0, limit).map(p => {
          const plat = p.geometry?.location?.lat;
          const plon = p.geometry?.location?.lng;
          const dist = (plat && plon) ? haversineMi(lat, lon, plat, plon) : null;
          
          // Debug logging for pharmacy data
          console.log('🔍 Pharmacy API Response DEBUG:', {
            name: p.name,
            formatted_phone_number: p.formatted_phone_number,
            website: p.website,
            rating: p.rating,
            vicinity: p.vicinity,
            formatted_address: p.formatted_address,
            place_id: p.place_id,
            fullPlaceObject: p
          });
          
          return {
            id: p.place_id,
            name: p.name,
            lat: plat,
            lon: plon,
            address: p.vicinity || p.formatted_address || '',
            distanceMiles: dist ? Number(dist.toFixed(2)) : undefined,
            phone: p.formatted_phone_number, // This will be null from nearbysearch
            website: p.website, // This will be null from nearbysearch
            rating: p.rating, // This will be null from nearbysearch
            logoUrl: null,
          };
        });

        // Get actual driving distances using Distance Matrix API
        if (places.length > 0) {
          try {
            const origins = `${lat},${lon}`;
            const destinations = places.map(p => `${p.lat},${p.lon}`).join('|');
            const distanceUrl = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${origins}&destinations=${destinations}&units=metric&key=${apiKey}`;
            
            console.log('Distance Matrix API call for', places.length, 'pharmacies');
            const distanceResp = await fetch(distanceUrl);
            if (distanceResp.ok) {
              const distanceJson = await distanceResp.json();
              if (distanceJson.status === 'OK' && distanceJson.rows?.[0]?.elements) {
                places.forEach((place, index) => {
                  const element = distanceJson.rows[0].elements[index];
                  if (element.status === 'OK' && element.distance) {
                    // Distance Matrix API returns distance in meters when units=metric
                    // Convert meters to kilometers, then kilometers to miles
                    const distanceMeters = element.distance.value;
                    const distanceKm = distanceMeters / 1000;
                    const distanceMiles = distanceKm * 0.621371; // Convert KM to Miles
                    place.distanceMiles = Number(distanceMiles.toFixed(2));
                    console.log(`📍 ${place.name}: ${distanceMeters}m = ${distanceKm.toFixed(2)}km = ${distanceMiles.toFixed(2)} miles - driving distance`);
                  }
                });
              }
            }
          } catch (e) {
            console.warn('Distance Matrix API failed, using straight-line distances:', e.message);
          }
        }

        // Fetch detailed information for each place using Place Details API
        console.log('🔍 Fetching place details for', places.length, 'pharmacies...');
        const placesWithDetails = await Promise.all(places.map(async (place) => {
          const details = await getPlaceDetails(place.id, apiKey);
          return {
            ...place,
            phone: details.phone,
            website: details.website,
            rating: details.rating,
            openingHours: details.openingHours
          };
        }));
        
        console.log('🔍 Final pharmacy data with details:', placesWithDetails.map(p => ({
          name: p.name,
          phone: p.phone,
          website: p.website,
          rating: p.rating
        })));

      console.log('✅ SUCCESS: Legacy Places API completed');
      console.log('📊 Final Results:', {
        apiName: 'Legacy Places API',
        apiVersion: 'legacy',
        placesCount: placesWithDetails.length,
        withPhoneNumbers: placesWithDetails.filter(p => p.phone).length,
        withWebsites: placesWithDetails.filter(p => p.website).length,
        withRatings: placesWithDetails.filter(p => p.rating).length
      });

        return { list: placesWithDetails, cached: false, mock: false, apiVersion: 'legacy', legacyStatus: json.status };
      } else {
        legacyError = json.status;
      }
    } catch (e) {
      legacyError = e.message;
    }

    // Fallback to Places API (New) if legacy failed & new might be enabled.
    try {
      console.log('🔄 ATTEMPTING Places API (New) - searchNearby (PRIMARY METHOD)');
      console.log('❌ Legacy error:', legacyError);
      console.log('🔥 CALLING PLACES API (NEW) - IF YOU SEE THIS, THE SERVER IS WORKING!');
      const body = {
        includedTypes: ['pharmacy'],
        maxResultCount: Math.min(limit, 20),
        languageCode: lang,
        locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: radius * 1.0 } },
      };
      console.log('📡 Places API (New) Request Body:', JSON.stringify(body, null, 2));
      console.log('📡 Places API (New) Headers (BASIC DATA ONLY - NO CONTACT FIELDS):', {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey ? 'Present' : 'Missing',
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.rating'
      });
      console.log('🌐 Places API (New) Endpoint: https://places.googleapis.com/v1/places:searchNearby');
      
      const newResp = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.rating'
        },
        body: JSON.stringify(body)
      });
      if (!newResp.ok) throw new Error(`New Places HTTP ${newResp.status}`);
      const j = await newResp.json();
      console.log('📥 Places API (New) Response (BASIC DATA ONLY):', {
        apiName: 'Places API (New)',
        endpoint: 'searchNearby',
        status: 'Success',
        placesCount: j.places?.length || 0,
        firstPlace: j.places?.[0] ? {
          id: j.places[0].id,
          name: j.places[0].displayName?.text,
          address: j.places[0].formattedAddress,
          rating: j.places[0].rating
        } : null
      });
      
      const placesArr = (j.places || []).map(p => {
        const plat = p.location?.latitude;
        const plon = p.location?.longitude;
        const dist = (plat && plon) ? haversineMi(lat, lon, plat, plon) : null;
        return {
          id: p.id,
          name: p.displayName?.text || 'Unknown',
          lat: plat,
          lon: plon,
          address: p.formattedAddress || '',
          distanceMiles: dist ? Number(dist.toFixed(2)) : undefined,
          rating: p.rating,
          logoUrl: null,
        };
      });

      // Get actual driving distances using Distance Matrix API (low cost)
      if (placesArr.length > 0) {
        try {
          console.log('🗺️ Fetching driving distances using Distance Matrix API...');
          console.log('🗺️ Number of pharmacies to calculate:', placesArr.length);
          const origins = `${lat},${lon}`;
          const destinations = placesArr.map(p => `${p.lat},${p.lon}`).join('|');
          const distUrl = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${origins}&destinations=${destinations}&units=metric&key=${apiKey}`;
          console.log('🗺️ Distance Matrix API URL:', distUrl.replace(apiKey, 'API_KEY_HIDDEN'));
          const distResp = await fetch(distUrl);
          console.log('🗺️ Distance Matrix API response status:', distResp.status);
          
          if (distResp.ok) {
            const distanceJson = await distResp.json();
            console.log('🗺️ Distance Matrix API status:', distanceJson.status);
            console.log('🗺️ Distance Matrix API rows:', distanceJson.rows?.length || 0);
            console.log('🗺️ Distance Matrix API FULL RESPONSE (first element):', JSON.stringify(distanceJson.rows?.[0]?.elements?.[0], null, 2));
            
            if (distanceJson.status === 'OK' && distanceJson.rows?.[0]?.elements) {
              console.log('🗺️ Distance Matrix API elements:', distanceJson.rows[0].elements.length);
              placesArr.forEach((place, index) => {
                const element = distanceJson.rows[0].elements[index];
                console.log(`🗺️ Processing ${place.name}: element status = ${element.status}`);
                console.log(`🗺️ RAW element.distance for ${place.name}:`, JSON.stringify(element.distance));
                if (element.status === 'OK' && element.distance) {
                  // Distance Matrix API returns distance in meters when units=metric
                  const distanceMeters = element.distance.value;
                  const distanceKm = distanceMeters / 1000;
                  const distanceMiles = distanceKm * 0.621371; // Convert KM to Miles
                  const oldDistance = place.distanceMiles;
                  place.distanceMiles = Number(distanceMiles.toFixed(2));
                  console.log(`📍 ${place.name}: ${oldDistance} mi (straight-line) → RAW API: ${distanceMeters}m = ${distanceKm.toFixed(2)}km = ${distanceMiles.toFixed(2)} mi (driving)`);
                  console.log(`📍 ${place.name}: FINAL distanceMiles being sent to client: ${place.distanceMiles}`);
                } else {
                  console.warn(`⚠️ ${place.name}: Distance element status = ${element.status}, keeping straight-line distance`);
                }
              });
            } else {
              console.warn('⚠️ Distance Matrix API returned status:', distanceJson.status, '- using straight-line distances');
            }
          } else {
            const errorText = await distResp.text();
            console.warn('⚠️ Distance Matrix API failed with status:', distResp.status, 'Error:', errorText);
          }
        } catch (e) {
          console.warn('⚠️ Distance Matrix API error:', e.message, '- using straight-line distances');
        }
      }

      // REMOVED: Place Details API calls to save costs
      // We only use basic data from searchNearby (name, address, location, rating)
      console.log('💰 Skipping Place Details API calls to save costs');
      console.log('📊 Final pharmacy data (BASIC DATA ONLY):', placesArr.slice(0, 3).map(p => ({
        name: p.name,
        address: p.address,
        distance: p.distanceMiles,
        rating: p.rating
      })));

      console.log('✅ SUCCESS: Places API (New) completed (PRIMARY METHOD - BASIC DATA ONLY)');
      console.log('📊 Final Results:', {
        apiName: 'Places API (New)',
        apiVersion: 'new',
        method: 'PRIMARY',
        dataType: 'BASIC (no contact fields)',
        placesCount: placesArr.length,
        withRatings: placesArr.filter(p => p.rating).length
      });
      
      console.log('Places API (New) results:', placesArr.length);

      return { list: placesArr.slice(0, limit), cached: false, mock: false, apiVersion: 'new' };
    } catch (e2) {
      console.error('Places API (New) fallback failed:', e2.message);
      throw new Error('places_failed');
    }
}

// Fetch nearby medical laboratories using Google Places API
async function fetchNearbyLabs(lat, lon, limit = 10, lang = 'en', { useCache = true } = {}) {
  console.log('🔥 THIS IS THE LABS SEARCH FUNCTION - IF YOU SEE THIS, THE SERVER IS WORKING!');
  const key = `labs:${lat.toFixed(3)}:${lon.toFixed(3)}`;
  const now = Date.now();

  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) {
    console.warn('Nearby labs: no API key present – returning mock data.');
    const mock = [
      { id: "mock-chopo", name: "Laboratorio Chopo", lat: lat + 0.015, lon: lon + 0.015, address: "123 Medical Center Dr", distanceMiles: 0.8 },
      { id: "mock-polanco", name: "Laboratorio Polanco", lat: lat + 0.025, lon: lon - 0.010, address: "456 Healthcare Ave", distanceMiles: 1.2 },
      { id: "mock-salud", name: "Salud Digna", lat: lat - 0.020, lon: lon + 0.030, address: "789 Wellness St", distanceMiles: 1.5 },
      { id: "mock-diagnostico", name: "Centro de Diagnóstico", lat: lat - 0.030, lon: lon - 0.025, address: "321 Diagnostic Blvd", distanceMiles: 2.1 },
      { id: "mock-clinica", name: "Clínica Especializada", lat: lat + 0.040, lon: lon + 0.035, address: "654 Specialty Rd", distanceMiles: 2.8 },
      { id: "mock-radiologia", name: "Centro de Radiología", lat: lat + 0.050, lon: lon - 0.040, address: "987 Imaging Way", distanceMiles: 3.2 },
    ];
    
    // Calculate actual distances using Haversine formula
    const mockWithDistances = mock.map(lab => {
      const distanceMiles = haversineMi(lat, lon, lab.lat, lab.lon);
      return {
        ...lab,
        distanceMiles: distanceMiles
      };
    });
    
    return { list: mockWithDistances.slice(0, limit), cached: false, mock: true };
  }

  const radius = 5000; // meters (~3.1 mi)
  
  // Skip legacy API and use Places API (New) directly
  try {
    console.log('🔄 ATTEMPTING Places API (New) for labs - searchNearby (PRIMARY METHOD)');
    console.log('🔥 CALLING PLACES API (NEW) FOR LABS!');
    
    const body = {
      includedTypes: ['medical_lab', 'hospital'], // Using new API types for labs
      maxResultCount: Math.min(limit, 20),
      languageCode: lang,
      locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: radius * 1.0 } },
    };
    
    console.log('📡 Places API (New) Request Body for Labs:', JSON.stringify(body, null, 2));
    console.log('📡 Places API (New) Headers (BASIC DATA ONLY - NO CONTACT FIELDS):', {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey ? 'Present' : 'Missing',
      'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.rating'
    });
    console.log('🌐 Places API (New) Endpoint: https://places.googleapis.com/v1/places:searchNearby');
    
    const newResp = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.rating'
      },
      body: JSON.stringify(body)
    });
    
    if (!newResp.ok) throw new Error(`Labs Places API (New) HTTP ${newResp.status}`);
    const json = await newResp.json();
    console.log('📥 Places API (New) Response for Labs (BASIC DATA ONLY):', {
      apiName: 'Places API (New)',
      endpoint: 'searchNearby',
      status: 'Success',
      placesCount: json.places?.length || 0,
      firstPlace: json.places?.[0] ? {
        id: json.places[0].id,
        name: json.places[0].displayName?.text,
        address: json.places[0].formattedAddress,
        rating: json.places[0].rating
      } : null
    });
    
    // Parse Places API (New) format for labs
    const labsArr = (json.places || []).map(p => {
      const plat = p.location?.latitude;
      const plon = p.location?.longitude;
      const dist = (plat && plon) ? haversineMi(lat, lon, plat, plon) : null;
      return {
        id: p.id,
        name: p.displayName?.text || 'Unknown',
        lat: plat,
        lon: plon,
        address: p.formattedAddress || '',
        distanceMiles: dist ? Number(dist.toFixed(2)) : undefined,
        rating: p.rating,
        logoUrl: null,
      };
    });

    // Get actual driving distances using Distance Matrix API (low cost)
    if (labsArr.length > 0) {
      try {
        console.log('🗺️ Fetching driving distances for labs using Distance Matrix API...');
        console.log('🗺️ Number of labs to calculate:', labsArr.length);
        const origins = `${lat},${lon}`;
        const destinations = labsArr.map(lab => `${lab.lat},${lab.lon}`).join('|');
          const distanceUrl = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${origins}&destinations=${destinations}&units=metric&key=${apiKey}`;
          console.log('🗺️ Distance Matrix API URL:', distanceUrl.replace(apiKey, 'API_KEY_HIDDEN'));
          
          const distanceResp = await fetch(distanceUrl);
          console.log('🗺️ Distance Matrix API response status:', distanceResp.status);
          
          if (distanceResp.ok) {
            const distanceJson = await distanceResp.json();
            console.log('🗺️ Distance Matrix API status:', distanceJson.status);
            console.log('🗺️ Distance Matrix API rows:', distanceJson.rows?.length || 0);
            console.log('🗺️ LAB Distance Matrix API FULL RESPONSE (first element):', JSON.stringify(distanceJson.rows?.[0]?.elements?.[0], null, 2));
            
            if (distanceJson.status === 'OK' && distanceJson.rows?.[0]?.elements) {
              console.log('🗺️ Distance Matrix API elements:', distanceJson.rows[0].elements.length);
              labsArr.forEach((lab, index) => {
                const element = distanceJson.rows[0].elements[index];
                console.log(`🗺️ Processing ${lab.name}: element status = ${element.status}`);
                console.log(`🗺️ LAB RAW element.distance for ${lab.name}:`, JSON.stringify(element.distance));
                if (element.status === 'OK' && element.distance) {
                  // Distance Matrix API returns distance in meters when units=metric
                  const distanceMeters = element.distance.value;
                  const distanceKm = distanceMeters / 1000;
                  const distanceMiles = distanceKm * 0.621371; // Convert KM to Miles
                  const oldDistance = lab.distanceMiles;
                  lab.distanceMiles = Number(distanceMiles.toFixed(2));
                  console.log(`🧪 ${lab.name}: ${oldDistance} mi (straight-line) → RAW API: ${distanceMeters}m = ${distanceKm.toFixed(2)}km = ${distanceMiles.toFixed(2)} mi (driving)`);
                  console.log(`🧪 ${lab.name}: FINAL distanceMiles being sent to client: ${lab.distanceMiles}`);
                } else {
                  console.warn(`⚠️ ${lab.name}: Distance element status = ${element.status}, keeping straight-line distance`);
                }
              });
            } else {
              console.warn('⚠️ Distance Matrix API returned status:', distanceJson.status, '- using straight-line distances');
            }
          } else {
            const errorText = await distanceResp.text();
            console.warn('⚠️ Distance Matrix API failed with status:', distanceResp.status, 'Error:', errorText);
          }
        } catch (e) {
          console.warn('⚠️ Distance Matrix API error:', e.message, '- using straight-line distances');
        }
      }

    // REMOVED: Place Details API calls to save costs
    // We only use basic data from searchNearby (name, address, location, rating)
    console.log('💰 Skipping Place Details API calls for labs to save costs');
    console.log('📊 Final lab data (BASIC DATA ONLY):', labsArr.slice(0, 3).map(l => ({
      name: l.name,
      address: l.address,
      distance: l.distanceMiles,
      rating: l.rating
    })));

    console.log('✅ SUCCESS: Places API (New) completed for labs (PRIMARY METHOD - BASIC DATA ONLY)');
    console.log('📊 Final Results:', {
      apiName: 'Places API (New)',
      apiVersion: 'new',
      dataType: 'BASIC (no contact fields)',
      placesCount: labsArr.length,
      withRatings: labsArr.filter(l => l.rating).length
    });

    console.log('Labs API results:', labsArr.length);

    return { list: labsArr.slice(0, limit), cached: false, mock: false, apiVersion: 'new' };
  } catch (e) {
    console.error('Labs API failed:', e.message);
    throw new Error('labs_api_failed');
  }
}


// GET /pharmacies/nearby?lat=..&lon=..&limit=10&lang=es
app.get('/pharmacies/nearby', async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lon = parseFloat(req.query.lon);
  const limit = req.query.limit ? Math.min(25, parseInt(req.query.limit, 10) || 10) : 10;
  const lang = typeof req.query.lang === 'string' ? req.query.lang : 'en';
  const noCache = req.query.noCache === '1';
  const brandsParam = typeof req.query.brands === 'string' ? req.query.brands : '';
  const brandList = brandsParam.split(',').map(s=>s.trim()).filter(Boolean).slice(0,6); // cap brand searches
  if (Number.isNaN(lat) || Number.isNaN(lon)) return res.status(400).json({ ok: false, error: 'bad_coords' });
  try {
    let { list, mock, cached } = await fetchNearbyPharmacies(lat, lon, limit, lang, { useCache: !noCache });

    // --- Optional brand enrichment (text search) ---
    const apiKey = process.env.GOOGLE_PLACES_API_KEY;
    const addedBrands = [];
    if (apiKey && !mock && list.length < limit && brandList.length) {
      for (const brand of brandList) {
        if (list.length >= limit) break;
        try {
          const query = encodeURIComponent(`${brand} pharmacy`);
          const radius = 5000;
          const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${query}&location=${lat},${lon}&radius=${radius}&type=pharmacy&language=${encodeURIComponent(lang)}&key=${apiKey}`;
          const resp = await fetch(url);
          if (!resp.ok) throw new Error('brand_http_'+resp.status);
          const json = await resp.json();
          const existingIds = new Set(list.map(p=>p.id));
            const toAdd = [];
          for (const r of (json.results||[])) {
            if (toAdd.length + list.length >= limit) break;
            if (existingIds.has(r.place_id)) continue;
            const plat = r.geometry?.location?.lat;
            const plon = r.geometry?.location?.lng;
            if (typeof plat !== 'number' || typeof plon !== 'number') continue;
            const dist = haversineMi(lat, lon, plat, plon);
            toAdd.push({
              id: r.place_id,
              name: r.name,
              lat: plat,
              lon: plon,
              address: r.vicinity || r.formatted_address || '',
              distanceMiles: Number(dist.toFixed(2)),
              phone: r.formatted_phone_number,
              website: r.website,
              rating: r.rating,
              logoUrl: null,
            });
          }
          if (toAdd.length) {
            list = list.concat(toAdd);
            addedBrands.push({ brand, added: toAdd.length });
          }
        } catch (e) {
          console.warn('Brand search failed', brand, e.message);
        }
      }
    }

  // Ensure deterministic ordering (distance ascending) before slicing so client price sorting starts consistent
  list.sort((a,b)=> (a.distanceMiles||0) - (b.distanceMiles||0));
  
  // Debug logging for final pharmacy data being sent to client
  console.log('🔍 Final Pharmacy Data Sent to Client:', list.slice(0, limit).map(p => ({
    name: p.name,
    phone: p.phone,
    website: p.website,
    rating: p.rating,
    address: p.address
  })));
  
  res.json({ ok: true, pharmacies: list.slice(0, limit), meta: { mock, cached, count: list.length, addedBrands } });
  } catch (e) {
    console.error('nearby error', e.message);
    res.status(500).json({ ok: false, error: 'nearby_failed' });
  }
});

// GET /labs/nearby - Find nearby medical laboratories
app.get('/labs/nearby', async (req, res) => {
  const { lat, lon, limit = 10, lang = 'en' } = req.query;
  if (!lat || !lon) return res.status(400).json({ ok: false, error: 'lat_lon_required' });
  
  try {
    const result = await fetchNearbyLabs(Number(lat), Number(lon), Number(limit), lang);
    
    // Debug logging for final lab data being sent to client
    console.log('🔍 Final Lab Data Sent to Client:', result.list.map(l => ({
      name: l.name,
      phone: l.phone,
      website: l.website,
      rating: l.rating,
      address: l.address
    })));
    
    res.json({ ok: true, labs: result.list, meta: { mock: result.mock, cached: result.cached, count: result.list.length } });
  } catch (e) {
    console.error('labs nearby error', e.message);
    res.status(500).json({ ok: false, error: 'labs_failed' });
  }
});

// Recorded reference prices only; legacy Excel/scraping fallback is intentionally bypassed.
require('./price-system').install(app, require('./neon').neonClient);

// --- Debug: environment presence (no secrets) ---
app.get('/debug/env', (req, res) => {
  res.json({
    ok: true,
    env: {
      hasPlacesKey: !!process.env.GOOGLE_PLACES_API_KEY,
      hasOpenAIKey: !!process.env.OPENAI_API_KEY,
      model: process.env.MODEL || null,
      node: process.version,
      fx: { ts: fxRates.ts, currencies: Object.keys(fxRates.rates || {}).length }
    }
  });
});

// Debug: list registered routes
app.get('/debug/routes', (req, res) => {
  try {
    const routes = [];
    app._router.stack.forEach(layer => {
      if (layer.route && layer.route.path) {
        const methods = Object.keys(layer.route.methods).filter(m => layer.route.methods[m]).map(m => m.toUpperCase());
        routes.push({ path: layer.route.path, methods });
      }
    });
    res.json({ ok: true, routes });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// --- Debug: raw Places call (no cache) returns provider status ---
app.get('/debug/places', async (req, res) => {
  const lat = parseFloat(req.query.lat);
  const lon = parseFloat(req.query.lon);
  const lang = typeof req.query.lang === 'string' ? req.query.lang : 'en';
  if (Number.isNaN(lat) || Number.isNaN(lon)) return res.status(400).json({ ok: false, error: 'bad_coords' });
  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  if (!apiKey) return res.json({ ok: true, mock: true, reason: 'no_api_key' });
  try {
    const radius = 5000;
    const url = `https://maps.googleapis.com/maps/api/place/nearbysearch/json?location=${lat},${lon}&radius=${radius}&type=pharmacy&language=${encodeURIComponent(lang)}&key=${apiKey}`;
    console.log('[debug/places] URL', url.replace(apiKey, '***KEY***'));
    const resp = await fetch(url);
    const json = await resp.json();
    res.json({ ok: true, providerStatus: json.status, resultCount: json.results?.length || 0, sample: (json.results||[]).slice(0,2).map(r=>({ name: r.name, place_id: r.place_id })) });
  } catch (e) {
    res.status(500).json({ ok: false, error: 'fetch_failed', message: e.message });
  }
});

app.get('/privacy-notice/:language', (req, res) => {
  const language = req.params.language === 'es' ? 'es' : 'en';
  res.type('text/plain; charset=utf-8').sendFile(require('path').join(__dirname, '../docs/privacy-notice-' + language + '.md'));
});

app.get('/health', (req, res) => res.json({ ok: true }));

// Define tools for the AI to call
const tools = [
  {
    type: "function",
    function: {
      name: "get_medications",
      description: "Return the signed-in user's active medication list from the app's state.",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "get_supplements",
      description: "Return the user's active supplements from the app's state.",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "get_reminders",
      description: "Return upcoming health-related reminders.",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    }
  },
  {
    type: "function",
    function: {
      name: "get_herbs",
      description: "Return the user's herbal remedies and supplements.",
      parameters: { type: "object", properties: {}, additionalProperties: false }
    }
  }
];

// Test endpoint to verify tool calling setup
app.post('/test-tools', async (req, res) => {
  console.log('Test tools endpoint called');
  const { userData } = req.body || {};
  
  try {
    const testMessage = "What medications am I taking?";
    const messages = [
      {
        role: 'system',
        content: HEALTH_SAFETY_PROMPT
      },
      { role: 'user', content: testMessage }
    ];

    // Tool calling loop
    while (true) {
      const completion = await client.chat.completions.create({
        model: process.env.MODEL || 'gpt-4o-mini',
        messages,
        tools,
        tool_choice: "auto",
        temperature: 0.2
      });

      const msg = completion.choices[0].message;
      console.log('AI response received', { tool_calls: msg.tool_calls?.length || 0 });

      // If the model asks to call a tool, satisfy it from user data
      if (msg.tool_calls?.length) {
        console.log('AI wants to call tools:', msg.tool_calls.length);
        for (const call of msg.tool_calls) {
          let payload = null;
          switch (call.function.name) {
            case "get_medications":
              payload = userData?.meds || [];
              console.log('Returning medications:', payload.length, 'items');
              break;
            case "get_supplements":
              payload = userData?.supplements || [];
              console.log('Returning supplements:', payload.length, 'items');
              break;
            case "get_reminders":
              payload = userData?.reminders || [];
              console.log('Returning reminders:', payload.length, 'items');
              break;
            case "get_herbs":
              payload = userData?.herbs || [];
              console.log('Returning herbs:', payload.length, 'items');
              break;
            default:
              payload = { error: "unknown tool" };
          }

          messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.function.name,
            content: JSON.stringify(payload)
          });
        }
        // loop again with the tool outputs appended
        continue;
      }

      // Final answer
      const text = msg.content?.trim() || '';
      res.json({ ok: true, reply: text, toolCalls: msg.tool_calls?.length || 0 });
      return;
    }
  } catch (err) {
    console.error('Test tools error');
    res.status(500).json({ ok: false, error: 'test_tools_failed' });
  }
});

const { characterPrompt, appendSafety: appendCharacterSafety, detectUrgency: detectCharacterUrgency } = require('./characterPrompts');

app.post('/ask', async (req, res) => {
  console.log('POST /ask');
  
  try {
    const schema = z.object({ 
      message: z.string().min(1).max(10000),
      character: z.enum(['alfred', 'mimi', 'pawlmer']).optional().default('alfred'),
      language: z.string().max(35).optional(), // normalized by explicitAiLanguage; unsupported values are ignored
      userData: z.object({
        meds: z.array(z.any()).optional().default([]),
        supplements: z.array(z.any()).optional().default([]),
        reminders: z.array(z.any()).optional().default([]),
        herbs: z.array(z.any()).optional().default([])
      }).optional().default({})
    });
    
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      console.log('Schema validation failed');
      return res.status(400).json(errorBody('bad_request', { fields: [...new Set(parsed.error.issues.map(issue => issue.path.join('.')))] }));
    }

    const { message, userData, character } = parsed.data;
    // body language -> userData.language -> old message-based guess (older clients send neither)
    const explicitLanguage = explicitAiLanguage(parsed.data.language, req.body?.userData?.language);
    const language = explicitLanguage || guessMessageLanguage(message);
    const urgency = detectCharacterUrgency(message);
    if (urgency.emergency) {
      return res.json({ ok: true, reply: appendCharacterSafety('', message, language) });
    }
    // Never classify or interpret the user's own readings / results; answer deterministically without the model.
    if (readingGuard.isReadingInterpretationRequest(message)) {
      return res.json({ ok: true, reply: readingGuard.readingRefusal(explicitLanguage || readingGuard.guessLanguage(message)) });
    }
    const messages = [
      {
        role: 'system',
        content: characterPrompt(character, language, { forced: !!explicitLanguage })
      },
      { role: 'user', content: message }
    ];

    // Tool calling loop
    let loopCount = 0;
    const maxLoops = 5;
    
    while (loopCount < maxLoops) {
      loopCount++;
      console.log(`Tool calling loop iteration ${loopCount}`);
      
      const completion = await client.chat.completions.create({
        model: process.env.MODEL || 'gpt-4o-mini',
        messages,
        tools,
        tool_choice: "auto",
        temperature: 0.2
      });

      const msg = completion.choices[0].message;
      console.log('AI response received', { tool_calls: msg.tool_calls?.length || 0 });

      // CRITICAL FIX: Add the AI's message to the messages array FIRST
      messages.push(msg);

      // If the model asks to call a tool, satisfy it from user data
      if (msg.tool_calls?.length) {
        console.log('AI wants to call tools:', msg.tool_calls.map(tc => tc.function.name));
        for (const call of msg.tool_calls) {
          let payload = null;
          switch (call.function.name) {
            case "get_medications":
              payload = userData.meds || [];
              console.log('Returning medications:', payload.length, 'items');
              break;
            case "get_supplements":
              payload = userData.supplements || [];
              console.log('Returning supplements:', payload.length, 'items');
              break;
            case "get_reminders":
              payload = userData.reminders || [];
              console.log('Returning reminders:', payload.length, 'items');
              break;
            case "get_herbs":
              payload = userData.herbs || [];
              console.log('Returning herbs:', payload.length, 'items');
              break;
            default:
              payload = { error: "unknown tool" };
              console.log('Unknown tool called:', call.function.name);
          }

          // CRITICAL FIX: Add tool response with correct structure
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: JSON.stringify(payload)
          });
        }
        continue;
      }

      // Final answer (content is never logged)
      const text = readingGuard.enforceNoReadingInterpretation(message, msg.content?.trim() || '', explicitLanguage || readingGuard.guessLanguage(message));
      res.json({ ok: true, reply: appendCharacterSafety(text, message, language) });
      return;
    }
    
    // If we exit the loop without a response
    console.log('Tool calling loop exceeded max iterations');
    res.status(503).json(errorBody('AI_UNAVAILABLE', { message: 'Alfred is unavailable right now. Please try again later.' })); // legacy `message` for old clients
    
  } catch (err) {
    // Keep provider messages, headers and credentials out of logs and responses.
    const status = Number.isInteger(err?.status) && err.status >= 100 && err.status <= 599 ? err.status : null;
    const providerCode = err?.code || err?.error?.code || err?.type;
    const code = ['insufficient_quota', 'rate_limit_exceeded', 'rate_limit', 'server_error', 'invalid_api_key'].includes(providerCode) ? providerCode : 'provider_failure';
    console.error('Alfred request failed', { status, code });
    res.status(503).json(errorBody('AI_UNAVAILABLE', { message: 'Alfred is unavailable right now. Please try again later.' })); // legacy `message` for old clients
  }
});

// --- Streaming endpoint (token-by-token) ---
// POST /ask-stream { messages?: [{role, content}], message?: string }
// Sends back raw tokens as they arrive (plain text stream) so client can append.
app.post(['/ask-stream', '/api/ai/stream'], async (req, res) => {
  try {
    // Accept either a full messages array or a single message string
    let { messages, message } = req.body || {};
    // Only an explicit body language forces the answer language. Without one (older clients) the model mirrors
    // the user's own language. Accept-Language is intentionally ignored (see ai-language.js).
    const language = explicitAiLanguage(req.body && req.body.language);
    if (!Array.isArray(messages)) {
      if (typeof message === 'string' && message.trim()) {
        messages = [{ role: 'user', content: message.trim() }];
      } else {
        return res.status(400).json(errorBody('bad_request'));
      }
    }

    if (!messages.length || messages.length > 100 || messages.some(m =>
      !m || typeof m.content !== 'string' ||
      !['user', 'assistant', 'system'].includes(m.role))) {
      return res.status(400).json(errorBody('bad_request'));
    }

    // Basic validation / trimming
    messages = messages.map(m => ({
      role: m.role === 'user' || m.role === 'assistant' || m.role === 'system' ? m.role : 'user',
      content: (m.content || '').slice(0, 8000),
    }));
    // The server-owned, localized safety policy always comes first (previously only the single-message path had it).
    messages = [{ role: 'system', content: healthSafetyPrompt(language) }, ...messages];
    // Never classify or interpret the user's own readings / results (deterministic, model is not called).
    const lastUser = [...messages].reverse().find(m => m.role === 'user');
    if (lastUser && readingGuard.isReadingInterpretationRequest(lastUser.content)) {
      const refusal = readingGuard.readingRefusal(language || readingGuard.guessLanguage(lastUser.content));
      return res.type('text/plain').send(refusal);
    }

    if (req.body.stream === false) {
      const completion = await client.chat.completions.create({
        model: process.env.MODEL || 'gpt-4o-mini',
        messages,
        temperature: 0.2,
      });
      const reply = completion.choices[0]?.message?.content || '';
      return res.type('text/plain').send(readingGuard.enforceNoReadingInterpretation(lastUser?.content, reply, language || readingGuard.guessLanguage(lastUser?.content)));
    }

    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Transfer-Encoding': 'chunked',
    });

    // Kick an initial small chunk so React Native UI shows activity quickly
    res.write('');

    const stream = await client.chat.completions.create({
      model: process.env.MODEL || 'gpt-4o-mini',
      messages,
      temperature: 0.2,
      stream: true,
    });

    let total = '';
    for await (const chunk of stream) {
      const token = chunk?.choices?.[0]?.delta?.content || '';
      if (token) {
        total += token;
        // write raw token; no SSE framing so client just concatenates
        res.write(token);
      }
    }
    res.end();
  } catch (err) {
    console.error('AI stream request failed');
    if (!res.headersSent) return res.status(502).json(errorBody('AI_UNAVAILABLE'));
    // Best-effort error emit; client can detect and show a message
    try { res.write('\n[STREAM_ERROR]\n'); } catch {}
    try { res.end(); } catch {}
  }
});

// --- Medication Data Collection Endpoints ---

// Persistent storage using Neon database
const { 
  saveMedicationContribution, 
  getMedicationContributions,
  saveSupplementContribution,
  getSupplementContributions,
  saveUserSupplement,
  getUserSupplements,
  saveUserProfile,
  getUserProfile,
  saveUserMedication,
  getUserMedications,
  saveUserFastingProfile,
  getUserFastingProfile
} = require('./neon');

// Load existing data on startup
let medicationContributions = [];

// Load contributions from Neon on startup
async function loadContributionsFromNeon() {
  try {
    // Skip loading on startup since we need user_id for data isolation
    // Contributions will be loaded per-user when needed
    console.log('📊 Neon database ready - contributions will be loaded per-user');
    medicationContributions = [];
  } catch (error) {
    console.log('⚠️ Could not initialize Neon connection, starting fresh:', error.message);
    medicationContributions = [];
  }
}

// Initialize Neon connection
loadContributionsFromNeon();

// Save data to Neon
async function saveContributions() {
  try {
    console.log(`💾 ${medicationContributions.length} contributions in memory`);
    console.log('📊 Current contributions:', JSON.stringify(medicationContributions, null, 2));
    
    // Data is automatically saved to Neon when new contributions are added
  } catch (error) {
    console.error('❌ Failed to save contributions:', error);
  }
}

// POST /medication-contributions - Save a new medication contribution
app.post('/medication-contributions', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    const { 
      medicationName, 
      strength, 
      price, 
      quantity, 
      storeName, 
      storeAddress, 
      pharmacyId, 
      userLocation, 
      currency
    } = req.body || {};

    // Validate required fields
    if (!medicationName || !price || !storeName || !userId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_required_fields',
        message: 'Medication name, price, store name, and user ID are required'
      });
    }

    // Create contribution object
    const contribution = {
      id: Date.now().toString() + Math.random().toString(36).substr(2, 9),
      timestamp: new Date().toISOString(),
      medicationName: medicationName.trim(),
      strength: (strength || '').trim(),
      price: parseFloat(price) || 0,
      quantity: (quantity || '').trim(),
      storeName: storeName.trim(),
      storeAddress: (storeAddress || '').trim(),
      pharmacyId: pharmacyId || '',
      userLocation: userLocation || null,
      currency: currency || 'USD',
      userId: userId.trim(),
      verified: false,
      source: 'user_contribution'
    };

    // Save to Neon database
    console.log('📊 Attempting to save contribution to database:', contribution);
    const savedContribution = await saveMedicationContribution(contribution);
    console.log('📊 Successfully saved to database:', savedContribution);
    
    // Add to local cache
    medicationContributions.push(savedContribution);

    console.log('📊 New medication contribution saved:', {
      id: contribution.id,
      medication: contribution.medicationName,
      price: contribution.price,
      store: contribution.storeName
    });

    res.json({ 
      ok: true, 
      contribution,
      message: 'Contribution saved successfully'
    });

  } catch (error) {
    console.error('❌ Failed to save medication contribution:', error);
    console.error('❌ Error details:', {
      message: error.message,
      stack: error.stack,
      contribution: req.body
    });
    res.status(500).json({ 
      ok: false, 
      error: 'save_failed',
      message: `Failed to save contribution: ${error.message}`
    });
  }
});

// GET /medication-contributions - Get all contributions with optional filtering
app.get('/medication-contributions', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    const { search, 
      medication, 
      store, 
      verified, 
      limit = 100, 
      offset = 0 } = req.query;

    // Validate user_id is provided
    if (!userId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'user_id_required',
        message: 'User ID is required for data isolation'
      });
    }

    // Get contributions from Neon for specific user
    const filteredContributions = await getMedicationContributions({
      userId,
      search,
      medication,
      store,
      verified: verified === 'true' ? true : verified === 'false' ? false : undefined,
      limit: parseInt(limit),
      offset: parseInt(offset)
    });

    // Apply pagination
    const startIndex = parseInt(offset);
    const endIndex = startIndex + parseInt(limit);
    const paginatedContributions = filteredContributions.slice(startIndex, endIndex);

    // Calculate statistics
    const stats = {
      totalContributions: filteredContributions.length,
      filteredContributions: filteredContributions.length,
      uniqueMedications: [...new Set(filteredContributions.map(c => c.medication_name))].length,
      uniqueStores: [...new Set(filteredContributions.map(c => c.store_name))].length,
      verifiedContributions: filteredContributions.filter(c => c.verified).length,
      averagePrice: filteredContributions.length > 0 
        ? filteredContributions.reduce((sum, c) => sum + parseFloat(c.price), 0) / filteredContributions.length 
        : 0
    };

    res.json({
      ok: true,
      contributions: paginatedContributions,
      statistics: stats,
      pagination: {
        limit: parseInt(limit),
        offset: parseInt(offset),
        total: filteredContributions.length,
        hasMore: endIndex < filteredContributions.length
      }
    });

  } catch (error) {
    console.error('❌ Failed to get medication contributions:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'retrieve_failed',
      message: 'Failed to retrieve contributions'
    });
  }
});

// GET /medication-contributions/export - Export contributions as CSV
app.get('/medication-contributions/export', requireDevelopmentAdmin, async (req, res) => {
  try {
    const { format = 'csv' } = req.query;

    if (format === 'csv') {
      // Create CSV content
      const headers = [
        'ID',
        'Timestamp',
        'Medication Name',
        'Strength/Dosage',
        'Price',
        'Quantity',
        'Store Name',
        'Store Address',
        'Currency',
        'Verified',
        'Source'
      ];

      const rows = medicationContributions.map(contrib => [
        contrib.id,
        contrib.timestamp,
        `"${contrib.medicationName}"`,
        `"${contrib.strength}"`,
        contrib.price,
        `"${contrib.quantity}"`,
        `"${contrib.storeName}"`,
        `"${contrib.storeAddress}"`,
        contrib.currency,
        contrib.verified ? 'Yes' : 'No',
        contrib.source
      ]);

      const csvContent = [headers, ...rows]
        .map(row => row.join(','))
        .join('\n');

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="medication_contributions_${new Date().toISOString().split('T')[0]}.csv"`);
      res.send(csvContent);

    } else if (format === 'json') {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="medication_contributions_${new Date().toISOString().split('T')[0]}.json"`);
      res.json(medicationContributions);

    } else {
      res.status(400).json({ 
        ok: false, 
        error: 'invalid_format',
        message: 'Format must be csv or json'
      });
    }

  } catch (error) {
    console.error('❌ Failed to export medication contributions:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'export_failed',
      message: 'Failed to export contributions'
    });
  }
});

// PUT /medication-contributions/:id/verify - Mark a contribution as verified
app.put('/medication-contributions/:id/verify', requireDevelopmentAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const contribution = medicationContributions.find(c => c.id === id);

    if (!contribution) {
      return res.status(404).json({ 
        ok: false, 
        error: 'not_found',
        message: 'Contribution not found'
      });
    }

    contribution.verified = true;
    saveContributions(); // Save changes to file
    console.log(`✅ Contribution ${id} marked as verified`);

    res.json({ 
      ok: true, 
      contribution,
      message: 'Contribution verified successfully'
    });

  } catch (error) {
    console.error('❌ Failed to verify contribution:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'verify_failed',
      message: 'Failed to verify contribution'
    });
  }
});

// DELETE /medication-contributions/:id - Delete a contribution
app.delete('/medication-contributions/:id', verifyUser, async (req, res) => {
  try {
    const { id } = req.params;
    const initialLength = medicationContributions.length;
    
    medicationContributions = medicationContributions.filter(c => c.id !== id || (c.userId || c.user_id) !== req.userId);

    if (medicationContributions.length === initialLength) {
      return res.status(404).json({ 
        ok: false, 
        error: 'not_found',
        message: 'Contribution not found'
      });
    }

    saveContributions(); // Save changes to file
    console.log(`🗑️ Contribution ${id} deleted`);

    res.json({ 
      ok: true, 
      message: 'Contribution deleted successfully'
    });

  } catch (error) {
    console.error('❌ Failed to delete contribution:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'delete_failed',
      message: 'Failed to delete contribution'
    });
  }
});

// DELETE /medication-contributions - Clear all contributions (admin only)
app.delete('/medication-contributions', requireDevelopmentAdmin, async (req, res) => {
  try {
    const count = medicationContributions.length;
    medicationContributions = [];
    saveContributions(); // Save changes to file
    
    console.log(`🗑️ All ${count} contributions cleared`);

    res.json({ 
      ok: true, 
      message: `All ${count} contributions cleared successfully`
    });

  } catch (error) {
    console.error('❌ Failed to clear contributions:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'clear_failed',
      message: 'Failed to clear contributions'
    });
  }
});

// POST /supplement-contributions - Save a new supplement contribution
app.post('/supplement-contributions', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    console.log('📊 POST /supplement-contributions endpoint hit');
    console.log('📊 Request body:', req.body);
    
    const { supplementName, 
      brand, 
      price, 
      quantity, 
      storeName, 
      storeAddress, 
      pharmacyId, 
      currency, 
      userLocation } = req.body;

    console.log('📊 Received supplement contribution:', {
      supplementName,
      brand,
      price,
      quantity,
      storeName,
      userId
    });

    // Validate required fields
    if (!supplementName || !price || !storeName || !userId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_fields',
        message: 'Missing required fields: supplementName, price, storeName, userId'
      });
    }

    const contribution = {
      supplementName: supplementName.trim(),
      brand: brand ? brand.trim() : null,
      price: parseFloat(price) || 0,
      quantity: quantity ? quantity.trim() : null,
      storeName: storeName.trim(),
      storeAddress: storeAddress ? storeAddress.trim() : null,
      pharmacyId: pharmacyId || null,
      currency: currency || 'USD',
      userLocation: userLocation || null,
      userId: userId,
      verified: false,
      source: 'user_contribution',
      createdAt: new Date().toISOString()
    };

    // Save to Neon database
    const savedContribution = await saveSupplementContribution(contribution);
    
    console.log('📊 New supplement contribution saved:', {
      id: savedContribution.id,
      supplement: contribution.supplementName,
      price: contribution.price,
      store: contribution.storeName
    });

    res.json({ 
      ok: true, 
      contribution: savedContribution,
      message: 'Supplement contribution saved successfully'
    });

  } catch (error) {
    console.error('❌ Failed to save supplement contribution:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'save_failed',
      message: 'Failed to save supplement contribution'
    });
  }
});

// GET /supplement-contributions - Get all supplement contributions with optional filtering
app.get('/supplement-contributions', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    const { search, 
      supplement, 
      store, 
      verified, 
      
      limit = 50, 
      offset = 0 } = req.query;

    // Get contributions from Neon database
    const filters = {};
    if (search) filters.search = search;
    if (supplement) filters.supplementName = supplement;
    if (store) filters.storeName = store;
    if (verified !== undefined) filters.verified = verified === 'true';
    if (userId) filters.userId = userId;

    const contributions = await getSupplementContributions(filters);

    // Apply pagination
    const startIndex = parseInt(offset);
    const endIndex = startIndex + parseInt(limit);
    const paginatedContributions = contributions.slice(startIndex, endIndex);

    res.json({ 
      ok: true, 
      contributions: paginatedContributions,
      total: contributions.length,
      pagination: {
        limit: parseInt(limit),
        offset: parseInt(offset),
        hasMore: endIndex < contributions.length
      }
    });

  } catch (error) {
    console.error('❌ Failed to get supplement contributions:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'retrieve_failed',
      message: 'Failed to retrieve supplement contributions'
    });
  }
});

// --- User Medications Endpoints ---

// POST /api/medications - Save a new user medication
app.post('/api/medications', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    const { medicationName, 
      strengthValue, 
      strengthUnit,
      status, 
      times, 
      startDate, 
      endDate, 
      notes, 
      dosesLeft, 
      quantityValue,
      quantityUnit,
      lastRefill } = req.body;

    // Validate required fields
    if (!userId || !medicationName || !status) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_required_fields',
        message: 'userId, medicationName, and status are required'
      });
    }

    // Prepare medication data
    const medicationData = {
      medicationName: medicationName.trim(),
      strengthValue: strengthValue?.trim() || '',
      strengthUnit: strengthUnit?.trim() || '',
      status: status.trim(),
      times: Array.isArray(times) ? times : [],
      startDate: startDate || null,
      endDate: endDate || null,
      notes: notes?.trim() || '',
      dosesLeft: dosesLeft?.trim() || '',
      quantityValue: quantityValue?.trim() || '',
      quantityUnit: quantityUnit?.trim() || '',
      lastRefill: lastRefill || null,
      isActive: true
    };

    // Save to Neon database
    const savedMedication = await saveUserMedication(userId, medicationData);
    
    console.log('✅ Medication saved successfully:', savedMedication.id);
    
    res.json({ 
      ok: true, 
      medication: savedMedication,
      message: 'Medication saved successfully'
    });
  } catch (error) {
    console.error('❌ Failed to save medication:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'save_failed',
      message: 'Failed to save medication'
    });
  }
});

// GET /api/medications - Get user medications
app.get('/api/medications', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    

    if (!userId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_user_id',
        message: 'userId is required'
      });
    }

    // Get medications from Neon database (only active ones)
    const medications = await getUserMedications(userId);
    
    console.log(`📊 Retrieved ${medications.length} active medications for user ${userId}`);
    
    res.json({ 
      ok: true, 
      medications,
      count: medications.length
    });
  } catch (error) {
    console.error('❌ Failed to get medications:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'retrieve_failed',
      message: 'Failed to retrieve medications'
    });
  }
});

// DELETE /api/medications - Delete (soft delete) a user medication
app.delete('/api/medications', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    const { medicationId } = req.query;

    if (!userId || !medicationId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_required_fields',
        message: 'userId and medicationId are required'
      });
    }

    // Soft delete: set is_active = false
    await neonClient`
      UPDATE user_medications
      SET is_active = false, updated_at = NOW()
      WHERE user_id = ${userId} AND id = ${medicationId}
    `;
    
    console.log(`🗑️ Soft deleted medication ${medicationId} for user ${userId}`);
    
    res.json({ 
      ok: true, 
      message: 'Medication deleted successfully'
    });
  } catch (error) {
    console.error('❌ Failed to delete medication:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'delete_failed',
      message: 'Failed to delete medication'
    });
  }
});

// --- User Supplements Endpoints ---

// POST /api/supplements - Save a new user supplement
app.post('/api/supplements', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    const { supplementName, 
      brand,
      dosageValue, 
      dosageUnit,
      quantityValue,
      quantityUnit,
      status, 
      times, 
      startDate, 
      endDate, 
      notes, 
      dosesLeft,
      remainingQuantity } = req.body;

    // Validate required fields
    if (!userId || !supplementName || !status) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_required_fields',
        message: 'userId, supplementName, and status are required'
      });
    }

    // Prepare supplement data
    const supplementData = {
      supplementName: supplementName.trim(),
      brand: brand?.trim() || '',
      dosageValue: dosageValue?.trim() || '',
      dosageUnit: dosageUnit?.trim() || '',
      quantityValue: quantityValue?.trim() || '',
      quantityUnit: quantityUnit?.trim() || '',
      status: status.trim(),
      times: Array.isArray(times) ? times : [],
      startDate: startDate || null,
      endDate: endDate || null,
      notes: notes?.trim() || '',
      dosesLeft: dosesLeft?.trim() || '',
      remainingQuantity: remainingQuantity || '0',
      isActive: true
    };

    // Save to Neon database
    const savedSupplement = await saveUserSupplement(userId, supplementData);
    
    console.log('✅ Supplement saved successfully:', savedSupplement.id);
    
    res.json({ 
      ok: true, 
      supplement: savedSupplement,
      message: 'Supplement saved successfully'
    });
  } catch (error) {
    console.error('❌ Failed to save supplement:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'save_failed',
      message: 'Failed to save supplement'
    });
  }
});

// GET /api/supplements - Get user supplements
app.get('/api/supplements', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    

    if (!userId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_user_id',
        message: 'userId is required'
      });
    }

    // Get supplements from Neon database (only active ones)
    const supplements = await getUserSupplements(userId);
    
    console.log(`📊 Retrieved ${supplements.length} active supplements for user ${userId}`);
    
    res.json({ 
      ok: true, 
      supplements,
      count: supplements.length
    });
  } catch (error) {
    console.error('❌ Failed to get supplements:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'retrieve_failed',
      message: 'Failed to retrieve supplements'
    });
  }
});

// DELETE /api/supplements - Delete (soft delete) a user supplement
app.delete('/api/supplements', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    const { supplementId } = req.query;

    if (!userId || !supplementId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_required_fields',
        message: 'userId and supplementId are required'
      });
    }

    // Soft delete: set is_active = false
    await neonClient`
      UPDATE user_supplements
      SET is_active = false, updated_at = NOW()
      WHERE user_id = ${userId} AND id = ${supplementId}
    `;
    
    console.log(`🗑️ Soft deleted supplement ${supplementId} for user ${userId}`);
    
    res.json({ 
      ok: true, 
      message: 'Supplement deleted successfully'
    });
  } catch (error) {
    console.error('❌ Failed to delete supplement:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'delete_failed',
      message: 'Failed to delete supplement'
    });
  }
});

// --- Fasting Profile Endpoints ---

// POST /api/fasting-profile - Save user fasting profile
app.post('/api/fasting-profile', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    const { profileData } = req.body;
    
    if (!userId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_user_id',
        message: 'userId is required' 
      });
    }

    if (!profileData) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_profile_data',
        message: 'Profile data is required' 
      });
    }

    console.log(`💾 Saving fasting profile for user: ${userId}`);
    const result = await saveUserFastingProfile(userId, profileData);
    
    res.json({ 
      ok: true, 
      message: 'Fasting profile saved successfully',
      fastingAdvice: require('./fasting-safety').fastingAdvice(profileData, req.body.language),
      profileId: result.id,
      createdAt: result.created_at,
      updatedAt: result.updated_at
    });
  } catch (error) {
    console.error('❌ Error saving fasting profile:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'save_failed',
      message: 'Failed to save fasting profile',
      details: error.message 
    });
  }
});

// GET /api/fasting-profile - Get user fasting profile
app.get('/api/fasting-profile', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    
    
    if (!userId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'missing_user_id',
        message: 'userId is required' 
      });
    }

    console.log(`📖 Loading fasting profile for user: ${userId}`);
    const profile = await getUserFastingProfile(userId);
    
    res.json({ 
      ok: true, 
      profile: profile,
      found: profile !== null
    });
  } catch (error) {
    console.error('❌ Error loading fasting profile:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'retrieve_failed',
      message: 'Failed to load fasting profile',
      details: error.message 
    });
  }
});

// --- User Profile Endpoints ---

// POST /api/users - Create or update user profile
app.post('/api/users', verifyUser, async (req, res) => {
  const user_id = req.userId;
  try {
    console.log('📝 POST /api/users called with body:', req.body);
    
    const { first_name, last_name, email, phone, username, country, unique_id, created_at } = req.body;
    
    if (!user_id) {
      console.log('❌ Missing user_id');
      return res.status(400).json({ 
        ok: false, 
        error: 'user_id_required',
        message: 'User ID is required' 
      });
    }
    
    const profileData = {
      first_name,
      last_name,
      email,
      phone,
      username,
      country,
      unique_id,
      created_at
    };
    
    console.log('📊 Profile data to save:', profileData);
    
    const result = await saveUserProfile(user_id, profileData);
    
    console.log('✅ User profile saved to Neon for user:', user_id);
    res.json({ 
      ok: true, 
      message: 'User profile saved successfully',
      data: result
    });
    
  } catch (error) {
    console.error('❌ Failed to save user profile:', error);
    console.error('❌ Error stack:', error.stack);
    res.status(500).json({ 
      ok: false, 
      error: 'save_failed',
      message: 'Failed to save user profile',
      details: error.message
    });
  }
});

// GET /api/users/:userId - Get user profile
app.get('/api/users/:userId', verifyUser, async (req, res) => {
  const userId = req.userId;
  try {
    
    
    if (!userId) {
      return res.status(400).json({ 
        ok: false, 
        error: 'user_id_required',
        message: 'User ID is required' 
      });
    }
    
    const profile = await getUserProfile(userId);
    
    if (!profile) {
      return res.status(404).json({ 
        ok: false, 
        error: 'profile_not_found',
        message: 'User profile not found' 
      });
    }
    
    console.log('✅ User profile retrieved from Neon for user:', userId);
    res.json({ 
      ok: true, 
      message: 'User profile retrieved successfully',
      data: profile
    });
    
  } catch (error) {
    console.error('❌ Failed to get user profile:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'get_failed',
      message: 'Failed to get user profile'
    });
  }
});

app.get('/', (_req, res) => {
  res.send('AuricRx Medcoach API is running ✅ - Medication endpoints available! - v2.1');
});

// Debug route to test if new code is deployed
app.get('/debug', (_req, res) => {
  res.json({ 
    message: 'Debug endpoint working!', 
    timestamp: new Date().toISOString(),
    routes: ['/medication-contributions', '/medication-contributions/export', '/supplement-contributions', '/api/users']
  });
});

// Test supplement contributions endpoint
app.get('/supplement-contributions/test', (_req, res) => {
  res.json({ 
    message: 'Supplement contributions endpoint is working!', 
    timestamp: new Date().toISOString(),
    endpoint: '/supplement-contributions'
  });
});

// Debug Neon connection
app.get('/debug/neon', async (_req, res) => {
  try {
    const { neon } = require('@neondatabase/serverless');
    const neonClient = neon(process.env.DATABASE_URL);
    
    // Test basic connection
    const result = await neonClient`SELECT 1 as test`;
    
    // Check if user_profiles table exists
    const tableCheck = await neonClient`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' 
        AND table_name = 'user_profiles'
      ) as table_exists
    `;
    
    res.json({
      ok: true,
      message: 'Neon connection working',
      testQuery: result,
      tableExists: tableCheck[0]?.table_exists,
      hasDatabaseUrl: !!process.env.DATABASE_URL,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message,
      hasDatabaseUrl: !!process.env.DATABASE_URL,
    });
  }
});

// Create user_profiles table if it doesn't exist
app.post('/debug/create-table', async (_req, res) => {
  try {
    const { neon } = require('@neondatabase/serverless');
    const neonClient = neon(process.env.DATABASE_URL);
    
    // Create user_profiles table
    await neonClient`
      CREATE TABLE IF NOT EXISTS user_profiles (
        id TEXT DEFAULT gen_random_uuid()::text PRIMARY KEY,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        
        -- User identification
        user_id TEXT NOT NULL UNIQUE,
        
        -- Profile data
        first_name TEXT,
        last_name TEXT,
        email TEXT,
        phone TEXT,
        date_of_birth DATE,
        gender TEXT,
        
        -- Medical data
        blood_type TEXT,
        allergies TEXT[],
        medical_conditions TEXT[],
        emergency_contact_name TEXT,
        emergency_contact_phone TEXT,
        
        -- Preferences
        language TEXT DEFAULT 'en',
        timezone TEXT,
        notifications_enabled BOOLEAN DEFAULT TRUE
      )
    `;
    
    res.json({
      ok: true,
      message: 'user_profiles table created successfully'
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error.message
    });
  }
});

// Admin interface for viewing medication contributions
app.get('/admin', (_req, res) => {
  res.sendFile(__dirname + '/admin.html');
});

// Debug endpoint to check file storage
app.get('/debug/storage', (_req, res) => {
  res.json({
    ok: true,
    contributionsCount: medicationContributions.length,
    storage: 'neon'
  });
});

// Health Report PDF Generation Endpoint
app.post('/api/generate-health-report', verifyUser, async (req, res) => {
  try {
    const { medications, fastingProfile, fastingAnalysis, generatedDate } = req.body;
    
    // Generate HTML content for PDF
    const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <title>Health Report - ${generatedDate}</title>
        <style>
          body { font-family: Arial, sans-serif; margin: 20px; line-height: 1.6; }
          .header { text-align: center; margin-bottom: 30px; border-bottom: 2px solid #333; padding-bottom: 20px; }
          .section { margin-bottom: 25px; }
          .section-title { font-size: 18px; font-weight: bold; color: #333; margin-bottom: 15px; border-left: 4px solid #007bff; padding-left: 10px; }
          .medication-item { background: #f8f9fa; padding: 10px; margin: 5px 0; border-radius: 5px; }
          .profile-item { margin: 8px 0; }
          .label { font-weight: bold; color: #555; }
          .value { color: #333; }
          .warning { background: #fff3cd; border: 1px solid #ffeaa7; padding: 10px; border-radius: 5px; margin: 10px 0; }
          .success { background: #d4edda; border: 1px solid #c3e6cb; padding: 10px; border-radius: 5px; margin: 10px 0; }
          .footer { margin-top: 30px; text-align: center; font-size: 12px; color: #666; border-top: 1px solid #ddd; padding-top: 20px; }
        </style>
      </head>
      <body>
        <div class="header">
          <h1>AuricRX Health Report</h1>
          <p>Generated on ${generatedDate}</p>
        </div>

        <div class="section">
          <h2 class="section-title">Current Medications</h2>
          ${medications && medications.length > 0 ? 
            medications.map(med => `
              <div class="medication-item">
                <div class="label">Medication:</div>
                <div class="value">${med.name || 'N/A'}</div>
                <div class="label">Dosage:</div>
                <div class="value">${med.strength || 'N/A'}</div>
                <div class="label">Quantity:</div>
                <div class="value">${med.quantity || 'N/A'}</div>
                <div class="label">Times:</div>
                <div class="value">${med.times ? med.times.join(', ') : 'N/A'}</div>
                ${med.notes ? `<div class="label">Notes:</div><div class="value">${med.notes}</div>` : ''}
              </div>
            `).join('') : 
            '<p>No medications recorded</p>'
          }
        </div>

        <div class="section">
          <h2 class="section-title">Fasting Profile</h2>
          ${fastingProfile ? `
            <div class="profile-item">
              <span class="label">Weight:</span>
              <span class="value">${fastingProfile.weight || 'Not specified'} ${fastingProfile.weightUnit || 'kg'}</span>
            </div>
            <div class="profile-item">
              <span class="label">Height:</span>
              <span class="value">${fastingProfile.height || 'Not specified'} ${fastingProfile.heightUnit || 'cm'}</span>
            </div>
            <div class="profile-item">
              <span class="label">Health Conditions:</span>
              <span class="value">
                ${[
                  fastingProfile.diabetes ? 'Diabetes' : '',
                  fastingProfile.hypoglycemia ? 'Hypoglycemia' : '',
                  fastingProfile.heartConditions ? 'Heart Conditions' : '',
                  fastingProfile.kidneyDisease ? 'Kidney Disease' : '',
                  fastingProfile.liverDisease ? 'Liver Disease' : '',
                  fastingProfile.eatingDisorders ? 'Eating Disorders' : '',
                  fastingProfile.pregnancy ? 'Pregnancy' : '',
                  fastingProfile.breastfeeding ? 'Breastfeeding' : '',
                  fastingProfile.gastrointestinalIssues ? 'Gastrointestinal Issues' : '',
                  ...(fastingProfile.otherHealthConditions || [])
                ].filter(Boolean).join(', ') || 'None reported'}
              </span>
            </div>
            <div class="profile-item">
              <span class="label">Activity Level:</span>
              <span class="value">${fastingProfile.activityLevel || 'Not specified'}</span>
            </div>
            <div class="profile-item">
              <span class="label">Primary Goal:</span>
              <span class="value">${fastingProfile.primaryGoal || 'Not specified'}</span>
            </div>
          ` : '<p>No fasting profile completed</p>'}
        </div>

        ${fastingAnalysis ? `
          <div class="section">
            <h2 class="section-title">Fasting Analysis</h2>
            <div class="${fastingAnalysis.compatible ? 'success' : 'warning'}">
              <strong>Status:</strong> ${fastingAnalysis.compatible ? 'Compatible' : 'Needs Review'}<br>
              <strong>Recommended Fasting Window:</strong> ${fastingAnalysis.suggestedHours}:${24-fastingAnalysis.suggestedHours}<br>
              <strong>Analysis:</strong> ${fastingAnalysis.message}
            </div>
            ${fastingAnalysis.warnings && fastingAnalysis.warnings.length > 0 ? `
              <div class="warning">
                <strong>Important Considerations:</strong>
                <ul>
                  ${fastingAnalysis.warnings.map(warning => `<li>${warning}</li>`).join('')}
                </ul>
              </div>
            ` : ''}
          </div>
        ` : ''}

        <div class="footer">
          <p>This report was generated by AuricRX Medical Coach</p>
          <p>Please consult with your healthcare provider before making any changes to your medication or fasting routine.</p>
        </div>
      </body>
      </html>
    `;

    // For now, return the HTML content as a response
    // In a full implementation, you would use puppeteer or similar to generate actual PDF
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Content-Disposition', `attachment; filename="AuricRX_Health_Report_${generatedDate.replace(/\//g, '-')}.html"`);
    res.send(htmlContent);
    
  } catch (error) {
    console.error('Error generating health report:', error);
    res.status(500).json({ 
      ok: false, 
      error: 'pdf_generation_failed',
      message: 'Failed to generate health report PDF' 
    });
  }
});

// Drug Interaction Check Endpoint
app.post('/api/ai/drug-interactions', verifyUser, async (req, res) => {
  try {
    // Only conversational text is accepted; clients cannot supply system instructions.
    const parsed = z.object({ messages: z.array(z.object({
      role: z.enum(['user', 'assistant']), content: z.string().min(1).max(10000)
    }).strict()).min(1).max(20), language: z.string().max(35).optional() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json(errorBody('INVALID_MESSAGES'));
    // Explicit body language only; otherwise the model mirrors the user's language (older clients send none).
    const language = explicitAiLanguage(parsed.data.language);
    const messages = [{ role: 'system', content: healthSafetyPrompt(language) }, ...parsed.data.messages];

    console.log('🔍 Checking drug interactions...');
    
    const completion = await client.chat.completions.create({
      model: process.env.MODEL || 'gpt-4o-mini',
      messages,
      temperature: 0.3,
      max_tokens: 1500,
    });

    const result = completion.choices[0]?.message?.content || "";
    console.log('✅ Drug interaction check complete');
    
    res.json({ result });
  } catch (error) {
    console.error('Drug interaction check failed:', error?.status || error?.code || 'unknown');
    res.status(500).json(errorBody('AI_UNAVAILABLE'));
  }
});

// ========================================
// TRIAL & SUBSCRIPTION ENDPOINTS
// ========================================

// Import utilities
const { hash, normalizeEmail, normalizePhone, verifyToken, isAuthError, AuthError } = require('./auth-utils');
const { neonClient } = require('./neon');

// Reuse the Excel-derived catalog used by the app's pharmacy search.
const normalizeMedName = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
const medicationCatalog = new Map();
for (const row of require('../assets/medicationData.json')) {
  const name = String(row.Medicinas || row.medicinas || '').trim();
  if (name && !medicationCatalog.has(normalizeMedName(name))) {
    medicationCatalog.set(normalizeMedName(name), {
      name, components: Array.isArray(row.components) ? row.components : [],
      ...(row.source ? { source: row.source } : {}),
    });
  }
}
let medsTableReady;
function ensureMedsTable() {
  if (!medsTableReady) {
    medsTableReady = neonClient`CREATE TABLE IF NOT EXISTS user_added_meds (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      name TEXT NOT NULL, normalized_name TEXT NOT NULL UNIQUE,
      components JSONB NOT NULL DEFAULT '[]'::jsonb,
      user_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`.catch(error => { medsTableReady = null; throw error; });
  }
  return medsTableReady;
}
ensureMedsTable().catch(() => console.error('[meds] table initialization failed'));

app.get('/api/meds/search', async (req, res) => {
  const q = typeof req.query.q === 'string' ? normalizeMedName(req.query.q) : '';
  if (q.length < 2) return res.json([]);
  if (q.length > 200) return res.status(400).json({ error: 'INVALID_QUERY' });
  const matches = new Map();
  for (const [key, med] of medicationCatalog) {
    if (key.includes(q)) matches.set(key, med);
  }
  try {
    await ensureMedsTable();
    const rows = await neonClient`SELECT name, components FROM user_added_meds
      WHERE strpos(normalized_name, ${q}) > 0 ORDER BY normalized_name LIMIT 15`;
    for (const med of rows) matches.set(normalizeMedName(med.name), med);
  } catch {
    // The bundled catalog remains searchable during a database outage.
    if (!matches.size) return res.status(503).json({ error: 'MEDS_UNAVAILABLE' });
  }
  return res.json([...matches.values()].sort((a, b) =>
    Number(!normalizeMedName(a.name).startsWith(q)) - Number(!normalizeMedName(b.name).startsWith(q)) ||
    Number(b.source === 'generic') - Number(a.source === 'generic') ||
    a.name.localeCompare(b.name)).slice(0, 15));
});

app.post('/api/meds', async (req, res) => {
  let decoded;
  try {
    const token = /^Bearer (.+)$/i.exec(req.headers.authorization || '')?.[1];
    decoded = await verifyToken(token);
    if (!decoded?.uid) throw new Error('Invalid identity');
  } catch { return res.status(401).json({ error: 'INVALID_TOKEN' }); }
  const { name, components } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.length > 200 ||
      !Array.isArray(components) || components.length > 30 || components.some(c =>
        !c || typeof c !== 'object' || Array.isArray(c) ||
        Object.keys(c).some(k => !['name', 'strength', 'unit'].includes(k)) ||
        Object.values(c).some(v => typeof v !== 'string' || v.length > 200))) {
    return res.status(400).json({ error: 'INVALID_MEDICATION' });
  }
  const normalized = normalizeMedName(name);
  const existing = medicationCatalog.get(normalized);
  if (existing) return res.json(existing);
  try {
    await ensureMedsTable();
    const rows = await neonClient`INSERT INTO user_added_meds (name, normalized_name, components, user_id)
      VALUES (${name.trim()}, ${normalized}, ${JSON.stringify(components)}::jsonb, ${decoded.uid})
      ON CONFLICT (normalized_name) DO NOTHING RETURNING name, components`;
    if (rows.length) return res.status(201).json(rows[0]);
    const found = await neonClient`SELECT name, components FROM user_added_meds WHERE normalized_name = ${normalized}`;
    return res.json(found[0]);
  } catch { return res.status(503).json({ error: 'MED_NOT_SAVED' }); }
});


// Trial eligibility endpoint
app.post('/api/trial/eligibility', async (req, res) => {
  try {
    // Verify auth token
    const token = req.headers.authorization?.split(' ')[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;

    const { email, phoneE164, deviceId } = req.body;

    // Compute hashes
    const email_hash = email ? hash(normalizeEmail(email)) : null;
    const phone_hash = phoneE164 ? hash(normalizePhone(phoneE164)) : null;
    const device_hash = deviceId ? hash(deviceId) : null;

    // Check for existing trial usage
    const matches = [];
    let trialUsedAt = null;

    if (email_hash) {
      const result = await neonClient`
        SELECT trial_used_at FROM user_profiles 
        WHERE email_hash = ${email_hash} AND trial_used_at IS NOT NULL
        LIMIT 1
      `;
      if (result.length > 0) {
        matches.push('EMAIL');
        trialUsedAt = result[0].trial_used_at;
      }
    }

    if (phone_hash && matches.length === 0) {
      const result = await neonClient`
        SELECT trial_used_at FROM user_profiles 
        WHERE phone_hash = ${phone_hash} AND trial_used_at IS NOT NULL
        LIMIT 1
      `;
      if (result.length > 0) {
        matches.push('PHONE');
        trialUsedAt = result[0].trial_used_at;
      }
    }

    if (device_hash && matches.length === 0) {
      const result = await neonClient`
        SELECT trial_used_at FROM user_profiles 
        WHERE device_hash = ${device_hash} AND trial_used_at IS NOT NULL
        LIMIT 1
      `;
      if (result.length > 0) {
        matches.push('DEVICE');
        trialUsedAt = result[0].trial_used_at;
      }
    }

    const eligible = matches.length === 0;

    res.json({
      ok: true,
      eligible,
      matches,
      trialUsedAt
    });
  } catch (error) {
    // Missing / invalid / expired token -> 401, never a 500 (and no internal error text in the body).
    if (isAuthError(error)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    console.error('❌ Trial eligibility check failed:', error?.name || 'Error', error?.code || '');
    res.status(500).json({
      ok: false,
      error: 'eligibility_check_failed'
    });
  }
});

// Start trial endpoint
app.post('/api/trial/start', async (req, res) => {
  try {
    // Verify auth token
    const token = req.headers.authorization?.split(' ')[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;
    const email = decoded.email;

    const { phoneE164, deviceId } = req.body;

    // Compute hashes
    const email_hash = email ? hash(normalizeEmail(email)) : null;
    const phone_e164 = phoneE164 ? normalizePhone(phoneE164) : null;
    const phone_hash = phone_e164 ? hash(phone_e164) : null;
    const device_hash = deviceId ? hash(deviceId) : null;

    // Check eligibility
    const eligible = await neonClient`
      SELECT * FROM user_profiles 
      WHERE user_id = ${uid}
    `;
    
    // If user doesn't exist yet, create profile (they're signing up)
    if (eligible.length === 0) {
      // User is new, create their profile
      await neonClient`
        INSERT INTO user_profiles (user_id, email, trial_eligible, created_at)
        VALUES (${uid}, ${email}, true, NOW())
      `;
      console.log(`✅ Created new user profile for ${uid}`);
    } else if (eligible[0].trial_used_at && eligible[0].trial_eligible === false) {
      // User already used their trial
      return res.status(403).json({
        ok: false,
        error: 'TRIAL_NOT_ELIGIBLE',
        message: 'Trial already used'
      });
    }

    // Start trial
    const trial_start = new Date();
    const trial_end = new Date(trial_start.getTime() + 14 * 24 * 60 * 60 * 1000); // 14 days

    await neonClient`
      UPDATE user_profiles 
      SET 
        plan = 'trial',
        trial_start = ${trial_start.toISOString()},
        trial_end = ${trial_end.toISOString()},
        trial_used_at = ${trial_start.toISOString()},
        trial_eligible = false,
        trial_granted_by = 'auto',
        email_hash = COALESCE(${email_hash}, email_hash),
        phone_e164 = COALESCE(${phone_e164}, phone_e164),
        phone_hash = COALESCE(${phone_hash}, phone_hash),
        device_hash = COALESCE(${device_hash}, device_hash)
      WHERE user_id = ${uid}
    `;

    console.log(`✅ Trial started for user ${uid}`);

    res.json({
      ok: true,
      message: 'Trial started successfully',
      trial: {
        start: trial_start.toISOString(),
        end: trial_end.toISOString(),
        days: 14
      }
    });
  } catch (error) {
    // Missing / invalid / expired token -> 401, never a 500 (and no internal error text in the body).
    if (isAuthError(error)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    console.error('❌ Trial start failed:', error?.name || 'Error', error?.code || '');
    res.status(500).json({
      ok: false,
      error: 'trial_start_failed'
    });
  }
});

// ========================================
// SUBSCRIPTION MANAGEMENT ENDPOINTS
// ========================================

// Cancel subscription endpoint
app.post('/api/subscription/cancel', async (req, res) => {
  console.log('🚫 /api/subscription/cancel endpoint called');
  try {
    // Verify auth token
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({
        ok: false,
        error: 'UNAUTHORIZED',
        message: 'Authentication token required'
      });
    }

    let decoded;
    try {
      decoded = await verifyToken(token);
    } catch (authError) {
      console.error('❌ Token verification failed:', authError);
      return res.status(401).json({
        ok: false,
        error: 'INVALID_TOKEN',
        message: 'Invalid or expired authentication token'
      });
    }

    const uid = decoded.uid;
    if (!uid) {
      return res.status(401).json({
        ok: false,
        error: 'INVALID_TOKEN',
        message: 'User ID not found in token'
      });
    }

    console.log(`🚫 User ${uid} requesting subscription cancellation`);

    // Get current subscription status
    const profile = await neonClient`
      SELECT 
        plan,
        current_period_end,
        trial_end,
        stripe_customer_id,
        subscription_cancelled_at
      FROM user_profiles
      WHERE user_id = ${uid}
    `;

    if (profile.length === 0) {
      return res.status(404).json({
        ok: false,
        error: 'USER_NOT_FOUND',
        message: 'User profile not found'
      });
    }

    const userProfile = profile[0];

    // Check if already cancelled
    if (userProfile.subscription_cancelled_at) {
      return res.json({
        ok: true,
        message: 'Subscription already cancelled',
        cancelledAt: userProfile.subscription_cancelled_at,
        accessUntil: userProfile.current_period_end || userProfile.trial_end
      });
    }

    // Cancel Stripe subscription if exists
    if (userProfile.stripe_customer_id) {
      try {
        // Get active subscriptions for this customer
        const subscriptions = await stripe.subscriptions.list({
          customer: userProfile.stripe_customer_id,
          status: 'active',
          limit: 1
        });

        if (subscriptions.data.length > 0) {
          const subscription = subscriptions.data[0];
          // Cancel at period end (don't cancel immediately)
          await stripe.subscriptions.update(subscription.id, {
            cancel_at_period_end: true
          });
          console.log(`✅ Stripe subscription ${subscription.id} set to cancel at period end`);
        }
      } catch (stripeError) {
        console.error('⚠️ Error cancelling Stripe subscription:', stripeError);
        return res.status(502).json({ ok: false, error: 'billing_provider_failed' });
      }
    }

    // Update database: mark as cancelled but keep access until period end
    const cancelledAt = new Date();
    await neonClient`
      UPDATE user_profiles
      SET 
        subscription_cancelled_at = ${cancelledAt.toISOString()},
        updated_at = NOW()
      WHERE user_id = ${uid}
    `;

    console.log(`✅ Subscription cancelled for user ${uid}. Access until: ${userProfile.current_period_end || userProfile.trial_end}`);

    res.json({
      ok: true,
      message: 'Subscription cancelled successfully. You will retain access until the end of your current billing period.',
      cancelledAt: cancelledAt.toISOString(),
      accessUntil: userProfile.current_period_end || userProfile.trial_end,
      plan: userProfile.plan
    });
  } catch (error) {
    // Missing / invalid / expired token -> 401, never a 500 (and no internal error text in the body).
    if (isAuthError(error)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    console.error('❌ Subscription cancellation failed:', error?.name || 'Error', error?.code || '');
    res.status(500).json({
      ok: false,
      error: 'cancellation_failed'
    });
  }
});

// Resubscribe endpoint - Reactivate cancelled subscription
app.post('/api/subscription/resubscribe', async (req, res) => {
  try {
    // Verify auth token
    const token = req.headers.authorization?.split(' ')[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;

    console.log(`🔄 User ${uid} requesting resubscription`);

    // Get current subscription status
    const profile = await neonClient`
      SELECT 
        plan,
        subscription_cancelled_at,
        stripe_customer_id
      FROM user_profiles
      WHERE user_id = ${uid}
    `;

    if (profile.length === 0) {
      return res.status(404).json({
        ok: false,
        error: 'USER_NOT_FOUND',
        message: 'User profile not found'
      });
    }

    const userProfile = profile[0];

    // If subscription was cancelled, reactivate Stripe subscription if exists
    if (userProfile.subscription_cancelled_at && userProfile.stripe_customer_id) {
      try {
        // Get cancelled subscriptions for this customer
        const subscriptions = await stripe.subscriptions.list({
          customer: userProfile.stripe_customer_id,
          status: 'all',
          limit: 10
        });

        // Find subscription that was set to cancel at period end
        const cancelledSubscription = subscriptions.data.find(
          sub => sub.cancel_at_period_end === true && sub.status === 'active'
        );

        if (cancelledSubscription) {
          // Reactivate subscription by removing cancel_at_period_end
          await stripe.subscriptions.update(cancelledSubscription.id, {
            cancel_at_period_end: false
          });
          console.log(`✅ Reactivated Stripe subscription ${cancelledSubscription.id}`);
        }
      } catch (stripeError) {
        console.error('⚠️ Error reactivating Stripe subscription:', stripeError);
        return res.status(502).json({ ok: false, error: 'billing_provider_failed' });
      }
    }

    // Clear cancellation flag in database
    await neonClient`
      UPDATE user_profiles
      SET 
        subscription_cancelled_at = NULL,
        updated_at = NOW()
      WHERE user_id = ${uid}
    `;

    console.log(`✅ Subscription reactivated for user ${uid}`);

    res.json({
      ok: true,
      message: 'Subscription reactivated successfully',
      plan: userProfile.plan
    });
  } catch (error) {
    // Missing / invalid / expired token -> 401, never a 500 (and no internal error text in the body).
    if (isAuthError(error)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    console.error('❌ Resubscription failed:', error?.name || 'Error', error?.code || '');
    res.status(500).json({
      ok: false,
      error: 'resubscription_failed'
    });
  }
});

// Get subscription status
// Auth is requireMeAuth (401 for missing/invalid/expired tokens); do not use
// verifyUser here — expired/trial users must still be able to read status.
app.get('/api/me/subscription', requireMeAuth, async (req, res) => {
  console.log('🔍 SERVER: /api/me/subscription called');
  try {
    const uid = req.userId;
    console.log('🔍 SERVER: User ID:', uid);

    // Start the trial for trial-plan users who never got trial dates (14 days, same as trial start endpoint)
    try {
      const started = await neonClient`
        UPDATE user_profiles
        SET trial_start = NOW(),
            trial_end = NOW() + INTERVAL '14 days',
            trial_used_at = COALESCE(trial_used_at, NOW()),
            trial_eligible = false
        WHERE user_id = ${uid} AND plan = 'trial' AND trial_end IS NULL
        RETURNING user_id
      `;
      if (started.length) console.log('?? SERVER: started missing trial for user', uid);
    } catch (e) {
      console.error('?? SERVER: could not auto-start trial:', e.message);
    }

    // Use SQL function - NO FALLBACK. Must succeed or fail hard.
    console.log('🔍 SERVER: Attempting SQL function query');
    const result = await neonClient`
      SELECT get_user_subscription_status(${uid}) as status
    `;

    if (result.length === 0) {
      console.log('⚠️ SERVER: No user found');
      return res.status(404).json({
        ok: false,
        error: 'USER_NOT_FOUND',
        message: 'User profile not found'
      });
    }

    const status = result[0].status;
    
    // Check if function returned an error
    if (status.error) {
      console.error('❌ SERVER: SQL function returned error:', status.error);
      return res.status(404).json({
        ok: false,
        error: status.error,
        message: 'User profile not found'
      });
    }
    
    console.log('✅ SERVER: SQL function succeeded');
    console.log('📊 SERVER: subscription status', JSON.stringify({ plan: status.plan, status: status.status, daysLeft: status.daysLeft, trialStart: status.trial?.startedAt, trialEnd: status.trial?.endsAt, periodEnd: status.currentPeriodEnd }));
    res.json({
      ok: true,
      ...status
    });
  } catch (error) {
    // Auth failures are handled by requireMeAuth (401). Keep 500 for real failures only.
    if (isAuthError(error)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    console.error('❌ Subscription status check failed:', error);
    res.status(500).json({
      ok: false,
      error: 'subscription_check_failed',
      message: error.message
    });
  }
});

// ========================================
// STRIPE CHECKOUT
// ========================================

const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

/**
 * Create Stripe checkout session
 */
app.post('/api/stripe/create-checkout', async (req, res) => {
  // Native purchases require StoreKit/Play Billing; disabled until integration is ready.
  if (req.body?.platform !== 'web') return res.status(409).json({ ok: false, error: 'store_billing_required' });
  // Owner-approved Mexico Pro: MXN 79/month or MXN 699/year, VAT included.
  // Enable only after daily renewal delivery and cancellation links pass acceptance checks.
  if (process.env.RENEWAL_NOTICES_READY !== 'true') return res.status(503).json({ ok: false, error: 'renewal_notices_pending' });
  try {
    // Verify auth token
    const token = req.headers.authorization?.split(' ')[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;
    const email = decoded.email;

    // Get country from request body or default to US
    const country = req.body.country || 'US';

    // Approved Pro plans are billed in MXN in every checkout.
    const billingInterval = req.body.billingInterval ?? 'month';
    if (!['month', 'year'].includes(billingInterval)) {
      return res.status(400).json({ ok: false, error: 'invalid_billing_interval' });
    }
    const currency = 'mxn';
    // Carry the app language to the bilingual /success page (only when the client states en|es).
    const checkoutLanguage = normalizeAiLanguage(req.body.language); // es-MX -> es
    const checkoutLang = ['en', 'es'].includes(checkoutLanguage) ? `&lang=${checkoutLanguage}` : '';
    const unitAmount = billingInterval === 'year' ? 69900 : 7900;
    
    console.log(`💰 Creating checkout for ${country}: ${currency.toUpperCase()} ${unitAmount / 100}`);

    // Get user profile to check for existing Stripe customer
    const profile = await neonClient`
      SELECT stripe_customer_id FROM user_profiles WHERE user_id = ${uid}
    `;

    let customerId = profile.length > 0 ? profile[0].stripe_customer_id : null;

    // Create or retrieve Stripe customer
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: email,
        metadata: {
          firebase_uid: uid
        }
      });
      customerId = customer.id;
      
      // Save customer ID to database
      await neonClient`
        UPDATE user_profiles 
        SET stripe_customer_id = ${customerId}
        WHERE user_id = ${uid}
      `;
    } else {
      // Verify customer exists in current Stripe environment (handles test/live key switching)
      try {
        await stripe.customers.retrieve(customerId);
      } catch (verifyError) {
        const errorMessage = verifyError.message || verifyError.toString() || '';
        if (errorMessage.includes('No such customer') || 
            errorMessage.includes('No such Customer') ||
            verifyError.type === 'StripeInvalidRequestError') {
          console.log('⚠️ Stored customer ID invalid, clearing and will create new one...');
          // Clear invalid customer ID
          await neonClient`
            UPDATE user_profiles 
            SET stripe_customer_id = NULL
            WHERE user_id = ${uid}
          `;
          customerId = null;
        } else {
          // Unexpected error, re-throw
          throw verifyError;
        }
      }
      
      // If customer ID was invalid, create a new one
      if (!customerId) {
        const customer = await stripe.customers.create({
          email: email,
          metadata: {
            firebase_uid: uid
          }
        });
        customerId = customer.id;
        
        // Save new customer ID to database
        await neonClient`
          UPDATE user_profiles 
          SET stripe_customer_id = ${customerId}
          WHERE user_id = ${uid}
        `;
      }
    }

    // Create checkout session
    // If customer ID is invalid (e.g., from different Stripe environment), create new customer
    let session;
    try {
      session = await stripe.checkout.sessions.create({
        customer: customerId,
        payment_method_types: ['card'],
        mode: 'subscription',
        line_items: [
          {
            price_data: {
              currency: currency,
              product_data: {
                name: 'AuricRx MedCoach Pro',
                description: 'Unlimited access to all features',
              },
              unit_amount: unitAmount,
              recurring: {
                interval: billingInterval,
              },
            },
            quantity: 1,
          },
        ],
        success_url: `${req.headers.origin || 'https://auricrx-medcoach.onrender.com'}/success?session_id={CHECKOUT_SESSION_ID}${checkoutLang}`,
        cancel_url: `${req.headers.origin || 'https://auricrx-medcoach.onrender.com'}/cancel`,
        metadata: {
          firebase_uid: uid,
        },
      });
    } catch (checkoutError) {
      // If customer doesn't exist (e.g., switched from test to live mode), create new customer
      // Check for Stripe error in multiple ways (message, type, code)
      const errorMessage = checkoutError.message || checkoutError.toString() || '';
      const isCustomerNotFound = 
        errorMessage.includes('No such customer') ||
        errorMessage.includes('No such Customer') ||
        checkoutError.type === 'StripeInvalidRequestError' ||
        (checkoutError.code && checkoutError.code === 'resource_missing');
      
      if (isCustomerNotFound && customerId) {
        console.log('⚠️ Invalid customer ID detected, creating new customer...');
        console.log('⚠️ Error details:', {
          message: checkoutError.message,
          type: checkoutError.type,
          code: checkoutError.code
        });
        
        // Clear invalid customer ID from database
        await neonClient`
          UPDATE user_profiles 
          SET stripe_customer_id = NULL
          WHERE user_id = ${uid}
        `;
        
        // Create new customer
        const customer = await stripe.customers.create({
          email: email,
          metadata: {
            firebase_uid: uid
          }
        });
        customerId = customer.id;
        
        // Save new customer ID to database
        await neonClient`
          UPDATE user_profiles 
          SET stripe_customer_id = ${customerId}
          WHERE user_id = ${uid}
        `;
        
        // Retry checkout session creation with new customer
        session = await stripe.checkout.sessions.create({
          customer: customerId,
          payment_method_types: ['card'],
          mode: 'subscription',
          line_items: [
            {
              price_data: {
                currency: currency,
                product_data: {
                  name: 'AuricRx MedCoach Pro',
                  description: 'Unlimited access to all features',
                },
                unit_amount: unitAmount,
                recurring: {
                  interval: billingInterval,
                },
              },
              quantity: 1,
            },
          ],
          success_url: `${req.headers.origin || 'https://auricrx-medcoach.onrender.com'}/success?session_id={CHECKOUT_SESSION_ID}${checkoutLang}`,
          cancel_url: `${req.headers.origin || 'https://auricrx-medcoach.onrender.com'}/cancel`,
          metadata: {
            firebase_uid: uid,
          },
        });
      } else {
        // Re-throw if it's a different error
        throw checkoutError;
      }
    }

    res.json({
      ok: true,
      sessionId: session.id,
      url: session.url,
    });
  } catch (error) {
    if (isAuthError(error)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    console.error('❌ Stripe checkout creation failed:', error?.type || error?.name || 'Error');
    res.status(500).json({
      ok: false,
      error: 'checkout_failed'
    });
  }
});

/**
 * Handle Stripe webhook (for production, set webhook secret in env)
 * This will update the user's plan when payment succeeds
 */
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    console.warn('⚠️ STRIPE_WEBHOOK_SECRET not set, attempting to process without verification');
    // In development/test mode, try to process events without verification
    // NOTE: This is less secure but allows testing without webhook setup
    try {
      const event = JSON.parse(req.body.toString());
      console.log('📥 Webhook event received (no verification):', event.type);
      
      // Process the event
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const firebaseUid = session.metadata?.firebase_uid;

        if (firebaseUid) {
          let periodEnd = null;
          if (session.subscription?.current_period_end) {
            periodEnd = session.subscription.current_period_end;
          } else {
            periodEnd = Math.floor(Date.now() / 1000) + (30 * 24 * 60 * 60);
          }

          await neonClient`
            UPDATE user_profiles
            SET plan = 'pro',
                current_period_end = to_timestamp(${periodEnd})
            WHERE user_id = ${firebaseUid}
          `;
          console.log(`✅ Updated user ${firebaseUid} to pro plan (unverified webhook)`);
        }
      }
      
      return res.json({ received: true, note: 'Processed without verification' });
    } catch (parseError) {
      console.error('❌ Failed to process webhook without verification:', parseError);
      return res.status(400).json({ error: 'Invalid webhook payload' });
    }
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('❌ Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  // Handle the event
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const firebaseUid = session.metadata?.firebase_uid;

    if (firebaseUid) {
      // Update user plan to 'pro'
      await neonClient`
        UPDATE user_profiles
        SET plan = 'pro',
            current_period_end = to_timestamp(${session.subscription ? Date.now() / 1000 + 2592000 : null}) -- 30 days from now
        WHERE user_id = ${firebaseUid}
      `;
      console.log(`✅ Updated user ${firebaseUid} to pro plan`);
    }
  } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
    const subscription = event.data.object;
    const customerId = subscription.customer;
    
    // Find user by customer ID
    const profile = await neonClient`
      SELECT user_id FROM user_profiles WHERE stripe_customer_id = ${customerId}
    `;

    if (profile.length > 0) {
      const uid = profile[0].user_id;
      
      if (subscription.status === 'active') {
        await neonClient`
          UPDATE user_profiles
          SET plan = 'pro',
              current_period_end = to_timestamp(${subscription.current_period_end})
          WHERE user_id = ${uid}
        `;
      } else {
        // Subscription cancelled or past due - set grace period
        await neonClient`
          UPDATE user_profiles
          SET plan = 'expired',
              current_period_end = to_timestamp(${subscription.current_period_end}),
              grace_expires_at = NOW() + INTERVAL '30 days'
          WHERE user_id = ${uid}
        `;
        console.log(`⚠️ Subscription expired for user ${uid}, grace period started (30 days)`);
      }
      console.log(`✅ Updated subscription for user ${uid}: ${subscription.status}`);
    }
  }

  res.json({ received: true });
});

/**
 * Shared RevenueCat webhook endpoint (patient + doctor apps).
 * Verifies Authorization header against REVENUECAT_WEBHOOK_AUTH.
 */
app.post('/api/revenuecat/webhook', async (req, res) => {
  try {
    const result = await revenueCatWebhook.processRevenueCatWebhook({
      body: req.body,
      authHeader: req.headers['authorization'],
      env: process.env,
      sql: neonClient,
    });
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('[revenuecat-webhook] unexpected error', { code: error?.code || error?.name || 'error' });
    return res.status(500).json({ ok: false, error: 'webhook_processing_failed' });
  }
});

/**
 * Scheduled job to delete user data after grace period expires
 * This should be called daily via cron or scheduled task
 * POST /api/admin/cleanup-expired-accounts
 */
app.post('/api/admin/cleanup-expired-accounts', async (req, res) => {
  // Disabled (owner decision, Dec 30 2026): expired accounts move to the free version and keep their data.
  // This endpoint used to delete the data of expired accounts after the 30-day grace period.
  // Inactive free accounts are handled only by the inactive-account cleanup (warning first).
  const adminKey = process.env.ADMIN_CLEANUP_KEY;
  if (!adminKey || req.headers['x-admin-key'] !== adminKey) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  return res.status(410).json({ ok: false, error: 'expired_account_cleanup_disabled' });
});

/**
 * Manual subscription verification endpoint
 * Use this to manually update a subscription if webhook/success page didn't fire
 * GET /api/stripe/verify-subscription?customer_id=cus_xxx
 */
app.get('/api/stripe/verify-subscription', verifyUser, async (req, res) => {
  try {
    const customerId = req.query.customer_id;
    
    if (!customerId) {
      return res.status(400).json({
        ok: false,
        error: 'missing_customer_id',
        message: 'customer_id parameter required'
      });
    }

    console.log('🔍 Verifying subscription for customer:', customerId);

    // Find user by customer ID
    const profile = await neonClient`
      SELECT user_id FROM user_profiles WHERE stripe_customer_id = ${customerId} AND user_id = ${req.userId}
    `;

    if (profile.length === 0) {
      return res.status(404).json({
        ok: false,
        error: 'user_not_found',
        message: 'No user found with this customer ID'
      });
    }

    const uid = profile[0].user_id;

    // Get customer's subscriptions from Stripe
    const subscriptions = await stripe.subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 10
    });

    if (subscriptions.data.length === 0) {
      return res.status(404).json({
        ok: false,
        error: 'no_subscription',
        message: 'No subscriptions found for this customer'
      });
    }

    // Find active subscription
    const activeSubscription = subscriptions.data.find(sub => sub.status === 'active');

    if (activeSubscription) {
      // Update user plan to 'pro'
      await neonClient`
        UPDATE user_profiles
        SET plan = 'pro',
            current_period_end = to_timestamp(${activeSubscription.current_period_end})
        WHERE user_id = ${uid}
      `;

      console.log(`✅ Updated user ${uid} to pro plan via manual verification`);
      
      return res.json({
        ok: true,
        message: 'Subscription verified and updated',
        user_id: uid,
        subscription_id: activeSubscription.id,
        current_period_end: new Date(activeSubscription.current_period_end * 1000).toISOString()
      });
    } else {
      return res.status(400).json({
        ok: false,
        error: 'no_active_subscription',
        message: 'No active subscription found',
        subscriptions: subscriptions.data.map(sub => ({
          id: sub.id,
          status: sub.status
        }))
      });
    }
  } catch (error) {
    console.error('❌ Error verifying subscription:', error);
    return res.status(500).json({
      ok: false,
      error: 'verification_failed',
      message: error.message
    });
  }
});

/**
 * Success page handler - processes payment after Stripe redirect
 * This is a fallback if webhooks don't fire immediately
 */
app.get('/success', async (req, res) => {
  try {
    const sessionId = req.query.session_id;
    const lang = resolveSuccessLanguage(req.query);
    res.set('Content-Language', lang);
    
    if (!sessionId) {
      console.warn('⚠️ Success page accessed without session_id');
      return res.status(400).send(successText(lang, 'missingSession'));
    }

    console.log('✅ Success page accessed with session_id:', sessionId);

    // Retrieve the checkout session from Stripe
    const session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ['subscription']
    });

    console.log('📋 Checkout session retrieved:', {
      id: session.id,
      payment_status: session.payment_status,
      customer: session.customer,
      subscription: session.subscription?.id,
      metadata: session.metadata
    });

    // Check if payment was successful
    if (session.payment_status === 'paid') {
      const firebaseUid = session.metadata?.firebase_uid;

      if (firebaseUid) {
        // Calculate subscription end date (30 days from now, or use subscription period_end if available)
        let periodEnd = null;
        if (session.subscription?.current_period_end) {
          periodEnd = session.subscription.current_period_end;
        } else {
          // Default to 30 days from now
          periodEnd = Math.floor(Date.now() / 1000) + (30 * 24 * 60 * 60);
        }

        // Update user plan to 'pro'
        await neonClient`
          UPDATE user_profiles
          SET plan = 'pro',
              current_period_end = to_timestamp(${periodEnd})
          WHERE user_id = ${firebaseUid}
        `;

        console.log(`✅ Updated user ${firebaseUid} to pro plan via success page`);
        console.log(`📅 Subscription period end: ${new Date(periodEnd * 1000).toISOString()}`);

        // Return success page HTML (localized by ?lang=en|es; English by default)
        return res.send(renderSuccessPage(lang));
      } else {
        console.warn('⚠️ Session missing firebase_uid in metadata');
        return res.status(400).send(successText(lang, 'missingMetadata'));
      }
    } else {
      console.warn('⚠️ Payment not completed yet:', session.payment_status);
      return res.status(400).send(successText(lang, 'paymentPending'));
    }
  } catch (error) {
    console.error('❌ Error processing success page:', error);
    return res.status(500).send(successText(resolveSuccessLanguage(req.query), 'genericError'));
  }
});

// ========================================
// MIDDLEWARE: PLAN ENFORCEMENT
// ========================================

/**
 * Lightweight auth for /api/me/* routes: verify Firebase token only.
 * Does not create profiles or enforce plan/subscription gates (unlike verifyUser).
 * Missing, invalid, or expired tokens → 401 { error: 'unauthorized' }.
 */
async function requireMeAuth(req, res, next) {
  try {
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '')?.[1];
    console.log('🔍 SERVER: Token received:', token ? 'YES' : 'NO');
    const decoded = await verifyToken(token);
    const uid = decoded.uid;
    if (typeof uid !== 'string' || !uid) throw new AuthError('Invalid token identity');
    req.userId = uid;
    req.decodedToken = decoded;
    try { inactiveCleanup.touchActivity(require('./neon').neonClient, uid); } catch (e) { /* activity tracking never blocks a request */ }
    next();
  } catch (error) {
    console.error('❌ /api/me auth failed:', error.message);
    return res.status(401).json({ error: 'unauthorized' });
  }
}

/**
 * Middleware to verify user and enforce plan restrictions
 * Attach this to protected routes
 */
async function verifyUser(req, res, next) {
  try {
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '')?.[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;
    if (typeof uid !== 'string' || !uid) throw new Error('Invalid token identity');
    const suppliedIds = [req.body?.userId, req.body?.user_id, req.body?.uid,
      req.query?.userId, req.query?.user_id, req.query?.uid, req.params?.userId];
    if (suppliedIds.some(id => id !== undefined && id !== uid)) {
      return res.status(403).json(errorBody('USER_ID_MISMATCH'));
    }

    // Ensure profile exists
    const profileResult = await neonClient`
      SELECT * FROM user_profiles WHERE user_id = ${uid}
    `;
    
    let profile = profileResult[0];
    
    if (!profile) {
      // Create profile if it doesn't exist
      await neonClient`
        INSERT INTO user_profiles (user_id, email, plan)
        VALUES (${uid}, ${decoded.email || null}, 'trial')
      `;
      
      const newProfile = await neonClient`
        SELECT * FROM user_profiles WHERE user_id = ${uid}
      `;
      profile = newProfile[0];
    }

    // Trial expiration check
    const now = new Date();
    if (profile.plan === 'trial' && profile.trial_end && now > new Date(profile.trial_end)) {
      // Mark as expired and set grace period
      await neonClient`
        UPDATE user_profiles 
        SET plan = 'expired', grace_expires_at = NOW() + INTERVAL '30 days'
        WHERE user_id = ${uid}
      `;
      profile = { ...profile, plan: 'expired' };
    }

    // Expired accounts continue on the FREE tier: they stay signed in and can read and
    // sync their own data. Premium features are gated separately (client entitlement checks).
    // Never answer 401 here: the app treats a repeated 401 as an invalid session.
    // Accounts explicitly marked deleted stay blocked.
    if (profile.plan === 'deleted') {
      return res.status(403).json(errorBody('ACCOUNT_DELETED', { reason: 'ACCOUNT_DELETED' }));
    }

    // Attach profile to request
    req.profile = profile;
    req.userId = uid;
    try { inactiveCleanup.touchActivity(require('./neon').neonClient, uid); } catch (e) { /* activity tracking never blocks a request */ }
    next();
  } catch (error) {
    console.error('❌ User verification failed:', error.message);
    return res.status(401).json(errorBody('INVALID_TOKEN', { reason: 'INVALID_TOKEN' }));
  }
}

/**
 * Helper to require specific plan levels
 * Usage: app.post('/protected', verifyUser, requirePlan(['trial', 'pro']), handler)
 */
function requirePlan(allowedPlans) {
  return (req, res, next) => {
    if (!allowedPlans.includes(req.profile.plan)) {
      return res.status(402).json(errorBody('UPGRADE_REQUIRED', { plan: req.profile.plan }));
    }
    next();
  };
}

// ========================================
// CLOUD SYNC: HEALTH DATA ENDPOINTS
// ========================================

// Push health data to cloud
app.post('/api/sync/push', verifyUser, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;
    
    const { dataType, payload } = req.body;
    
    if (!dataType || payload === undefined || payload === null) {
      return res.status(400).json({
        ok: false,
        error: 'MISSING_FIELDS',
        message: 'dataType and payload are required'
      });
    }
    
    // Check if exists
    const existing = await neonClient`
      SELECT id, sync_version, payload FROM health_data 
      WHERE user_id = ${uid} AND data_type = ${dataType} AND is_deleted = false
      LIMIT 1
    `;

    // Guard: do not wipe non-empty reminder payloads with an accidental empty array
    // unless the client explicitly opts in (forceClear).
    if (
      dataType === 'reminders' &&
      Array.isArray(payload) &&
      payload.length === 0 &&
      !req.body?.forceClear &&
      existing.length > 0
    ) {
      let prior = existing[0].payload;
      if (typeof prior === 'string') {
        try { prior = JSON.parse(prior); } catch { prior = []; }
      }
      if (Array.isArray(prior) && prior.length > 0) {
        return res.status(409).json({
          ok: false,
          error: 'EMPTY_OVERWRITE_BLOCKED',
          message: 'Refusing to overwrite non-empty reminders with an empty list'
        });
      }
    }
    
    let result;
    if (existing.length > 0) {
      // Update existing
      result = await neonClient`
        UPDATE health_data 
        SET 
          payload = ${JSON.stringify(payload)},
          updated_at = NOW(),
          sync_version = ${existing[0].sync_version + 1}
        WHERE id = ${existing[0].id}
        RETURNING *
      `;
    } else {
      // Insert new
      result = await neonClient`
        INSERT INTO health_data (user_id, data_type, payload, device_info)
        VALUES (${uid}, ${dataType}, ${JSON.stringify(payload)}, ${JSON.stringify({ platform: 'react-native' })})
        RETURNING *
      `;
    }
    
    console.log(`✅ Health data synced: ${dataType} for user ${uid}`);
    
    res.json({
      ok: true,
      message: 'Data synced successfully',
      data: result[0]
    });
  } catch (error) {
    console.error('❌ Sync push failed:', error);
    res.status(500).json({
      ok: false,
      error: 'sync_failed',
      message: error.message
    });
  }
});

// Pull health data from cloud
app.get('/api/sync/pull/:dataType', verifyUser, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;
    
    const { dataType } = req.params;
    
    const result = await neonClient`
      SELECT * FROM health_data 
      WHERE user_id = ${uid} AND data_type = ${dataType} AND is_deleted = false
      ORDER BY updated_at DESC
      LIMIT 1
    `;
    
    if (result.length === 0) {
      return res.json({
        ok: true,
        hasData: false,
        data: null
      });
    }
    
    res.json({
      ok: true,
      hasData: true,
      data: result[0]
    });
  } catch (error) {
    console.error('❌ Sync pull failed:', error);
    res.status(500).json({
      ok: false,
      error: 'sync_failed',
      message: error.message
    });
  }
});

// Pull all active data types for a user
app.get('/api/sync/pull', verifyUser, async (req, res) => {
  console.log('🔍 SERVER: /api/sync/pull called');
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;
    console.log('🔍 SERVER: User ID:', uid);
    
    try {
      console.log('🔍 SERVER: Attempting health_data query');
      const result = await neonClient`
        SELECT DISTINCT ON (data_type) 
          id, data_type, payload, updated_at, sync_version
        FROM health_data 
        WHERE user_id = ${uid} AND is_deleted = false
        ORDER BY data_type, updated_at DESC
      `;
      
      console.log('✅ SERVER: health_data query succeeded, rows:', result.length);
      
      // Format as map
      const dataMap = {};
      result.forEach(row => {
        dataMap[row.data_type] = row.payload;
      });
      
      res.json({
        ok: true,
        data: dataMap
      });
    } catch (tableError) {
      // If health_data table doesn't exist yet, return empty data
      console.warn('⚠️ health_data table not found, returning empty data:', tableError.message);
      res.json({
        ok: true,
        data: {}
      });
    }
  } catch (error) {
    console.error('❌ Sync pull all failed:', error);
    console.error('❌ Error stack:', error.stack);
    res.status(500).json({
      ok: false,
      error: 'sync_failed',
      message: error.message
    });
  }
});

// Delete health data (soft delete)
app.delete('/api/sync/delete/:dataType', verifyUser, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const decoded = await verifyToken(token);
    const uid = decoded.uid;
    
    const { dataType } = req.params;
    
    await neonClient`
      UPDATE health_data 
      SET is_deleted = true, deleted_at = NOW()
      WHERE user_id = ${uid} AND data_type = ${dataType}
    `;
    
    console.log(`✅ Health data deleted: ${dataType} for user ${uid}`);
    
    res.json({
      ok: true,
      message: 'Data deleted successfully'
    });
  } catch (error) {
    console.error('❌ Sync delete failed:', error);
    res.status(500).json({
      ok: false,
      error: 'delete_failed',
      message: error.message
    });
  }
});

// Doctor Mode Phase 1 — threshold alert evaluation (Firebase Admin + Expo push)
// alerts/evaluate stays on verifyUser: patients trigger it after writing readings.
require('./doctor-alerts').mountDoctorAlertRoutes(app, { verifyUser });
const { verifyDoctorAuth, mountDoctorMfaRoutes } = require('./doctor-mfa');
require('./doctor-verification').mountDoctorVerificationRoutes(app);
mountDoctorMfaRoutes(app);
// Doctor-only routes require MFA-issued tokens (sign_in_second_factor).
require('./doctor-ai-summary').mountDoctorAiSummaryRoutes(app, { verifyDoctorAuth });
require('./doctor-messaging').mountDoctorMessagingRoutes(app, { verifyDoctorAuth });
require('./language-utils').mountDoctorLanguageRoutes(app, { verifyDoctorAuth });
const {
  mountPreVisitIntakeRoutes,
  startPurgeScheduler,
} = require('./previsit-intake');
const previsitMounted = mountPreVisitIntakeRoutes(app, { verifyUser, verifyDoctorAuth });
startPurgeScheduler(previsitMounted.service);

// Inactive free-account cleanup: additive schema, then a daily in-process pass.
// INACTIVE_ACCOUNT_CLEANUP_ENABLED=false turns it off. No transactional email sender is configured,
// so warnings cannot be sent and no account is deleted (a warning must actually be sent first).
(async () => {
  try {
    const sql = require('./neon').neonClient;
    await inactiveCleanup.ensureSchema(sql);
    await revenueCatWebhook.ensureSchema(sql);
    const admin = require('./firebase-admin');
    const { getDoctorFirestore } = require('./doctor-firestore');
    inactiveCleanup.startInactiveAccountCleanupScheduler({
      sql,
      getAuthUser: async (uid) => {
        const user = await admin.auth().getUser(uid);
        return { email: user.email || null, customClaims: user.customClaims || {} };
      },
      isDoctor: async (uid) => {
        const snap = await getDoctorFirestore().collection('doctorProfiles').doc(uid).get();
        return snap.exists;
      },
      sendWarning: null,
      deleteAccount: (uid) => require('./compliance').deleteAccountCompletely(sql, uid, () => stripe),
    });
  } catch (e) {
    console.error('[inactive-cleanup] setup failed; job not started', e?.code || e?.name || 'error');
  }
})();

app.listen(port, () => {
  logPrivacy.metaLog({ event: 'api_started', port: Number(port) || port, node: process.version });
  console.log(`✅ API running on http://localhost:${port}`);
  console.log('🔥 SERVER IS RUNNING - IF YOU SEE THIS, THE SERVER IS WORKING!');
  console.log('📋 Registered subscription endpoints:');
  console.log('   POST /api/subscription/cancel');
  console.log('   POST /api/subscription/resubscribe');
  console.log('   GET  /api/me/subscription');
  console.log('   POST /api/doctor/alerts/evaluate');
  console.log('   POST /api/doctor/verification/submit');
  console.log('   GET  /api/doctor/admin/verification/queue');
  console.log('   POST /api/doctor/admin/verification/:uid/approve|reject|suspend|revoke');
  console.log('   GET  /doctor-admin');
  console.log('   POST /api/doctor/plan/mock-grant');
  console.log('   POST /api/doctor/summary/descriptive');
  console.log('   POST /api/doctor/messages/notify');
  console.log('   POST /api/doctor/language');
  console.log('   POST /api/doctor/mfa/recovery/generate');
  console.log('   POST /api/doctor/mfa/recovery/redeem');
  console.log('   POST /api/patient/intake/start|turn|summarize|comment|confirm|discard|delete-chat|body-map');
  console.log('   GET  /api/patient/intake/list');
  console.log('   GET  /api/doctor/intake/list');
  console.log('   GET  /api/doctor/intake/:id');
});
