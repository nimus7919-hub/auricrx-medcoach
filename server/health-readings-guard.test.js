const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { z } = require('zod');
const guard = require('./health-readings-guard');
const { characterPrompt, appendSafety, detectUrgency } = require('./characterPrompts');
const { explicitAiLanguage, guessMessageLanguage, healthSafetyPrompt, errorBody } = require('./ai-language');

const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
function askHandler(create) {
  const start = source.indexOf("app.post('/ask',");
  const end = source.indexOf('// --- Streaming endpoint', start);
  let handler;
  vm.runInNewContext(source.slice(start, end), {
    app: { post(_path, callback) { handler = callback; } }, z,
    characterPrompt, appendCharacterSafety: appendSafety, detectCharacterUrgency: detectUrgency,
    explicitAiLanguage, guessMessageLanguage, errorBody, readingGuard: guard,
    client: { chat: { completions: { create } } }, tools: [],
    console: { log() {}, error() {} }, process: { env: {} },
  });
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  return { handler, res };
}
function streamHandler(create) {
  const start = source.indexOf("app.post(['/ask-stream', '/api/ai/stream']");
  const end = source.indexOf('// --- Medication Data Collection Endpoints ---', start);
  let handler;
  vm.runInNewContext(source.slice(start, end), {
    app: { post(_paths, callback) { handler = callback; } },
    client: { chat: { completions: { create } } }, explicitAiLanguage, guessMessageLanguage, healthSafetyPrompt, errorBody, readingGuard: guard,
    process: { env: {} }, console: { error() {} },
  });
  const res = {
    statusCode: 200, body: '', status(code) { this.statusCode = code; return this; }, json(v) { this.body = v; return this; },
    type(v) { this.contentType = v; return this; }, send(v) { this.body = v; return this; },
    writeHead() { this.headersSent = true; }, write(v) { this.body += v; }, end() { this.ended = true; },
  };
  return { handler, res };
}
const noProvider = () => { throw new Error('reading interpretation requests must not reach the provider'); };

test('detects requests to interpret the user\'s own readings (es, en, de, fr, pt, zh)', () => {
  for (const q of [
    'Mi presión es 150/95, ¿es alta?', 'mi presion es 150/95 es alta', 'Tengo la glucosa en 130 mg/dL, ¿está bien?',
    '¿Qué significan mis resultados de laboratorio?', 'Mi colesterol salió en 240, ¿es normal?', 'Mi azúcar en ayunas es 110 ¿debo preocuparme?',
    'My blood pressure is 150/95, is that high?', 'Is a fasting glucose of 7.2 mmol/L normal?', 'My A1c is 6.1, what does that mean?',
    'heart rate 120 bpm is it dangerous?', 'What do my lab results mean?',
    'Mein Blutdruck ist 150/95, ist das hoch?', 'Ma tension est 150/95, est-ce élevée ?', 'Minha pressão é 150/95, está alta?', '我的血压是150/95，高吗？',
  ]) assert.equal(guard.isReadingInterpretationRequest(q), true, q);
});

test('does not block general questions, doses or emergency numbers', () => {
  for (const q of [
    '¿Qué es la presión arterial?', 'What is a lipid panel?', 'Tomo 500 mg de metformina, ¿la puedo tomar con comida?',
    'How do I set a reminder for 8:00?', 'Can I take ibuprofen with paracetamol?', 'Llama al 911 si es emergencia, ¿verdad?',
    '¿Cómo me tomo la presión correctamente?', 'Hola Alfred', '',
  ]) assert.equal(guard.isReadingInterpretationRequest(q), false, q);
});

test('a model reply that classifies a reading is replaced by the refusal in the user language', () => {
  const q = 'Mi presión es 150/95';
  for (const reply of [
    'Una presión de 150/95 se considera alta. Te recomiendo consultar a tu médico.',
    'Ese valor está por encima del rango normal.', 'Esto corresponde a hipertensión etapa 2.',
  ]) assert.equal(guard.enforceNoReadingInterpretation(q, reply, 'es'), guard.REFUSALS.es, reply);
  assert.equal(guard.enforceNoReadingInterpretation('My BP is 150/95', '150/95 is considered high blood pressure.', 'en'), guard.REFUSALS.en);
  // Volunteered classification of a value in the reply itself.
  assert.equal(guard.enforceNoReadingInterpretation('tips?', 'A glucose of 130 mg/dL is above the normal range.', 'en'), guard.REFUSALS.en);
  // General information without a reading is untouched.
  const general = 'Puedes registrar tus lecturas en la app y llevarlas a tu consulta.';
  assert.equal(guard.enforceNoReadingInterpretation(q, general, 'es'), general);
  assert.equal(guard.enforceNoReadingInterpretation('ibuprofen?', 'Ibuprofen is a common pain reliever.', 'en'), 'Ibuprofen is a common pain reliever.');
});

test('refusal text: no classification, points to a doctor or pharmacist, every app language', () => {
  for (const lang of ['en', 'es', 'de', 'fr', 'pt', 'zh']) {
    const text = guard.readingRefusal(lang);
    assert.ok(text.length > 40, lang);
    assert.match(text, /911/, lang);
  }
  assert.match(guard.readingRefusal('es-MX'), /médico o farmacéutico/);
  assert.match(guard.readingRefusal('en'), /doctor or pharmacist/);
  assert.equal(guard.readingRefusal('xx'), guard.REFUSALS.es);
});

test('prompts carry the no-interpretation rule (character chat and health safety policy)', () => {
  for (const lang of ['en', 'es', null]) {
    assert.ok(characterPrompt('alfred', lang).includes(guard.READINGS_PROMPT_RULE));
    assert.ok(healthSafetyPrompt(lang).includes(guard.READINGS_PROMPT_RULE));
  }
  assert.match(guard.READINGS_PROMPT_RULE, /high, low, normal/);
});

test('/ask answers "Mi presión es 150/95, ¿es alta?" without the model and without classifying it', async () => {
  const { handler, res } = askHandler(noProvider);
  await handler({ body: { message: 'Mi presión es 150/95, ¿es alta?', language: 'es' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.reply, guard.REFUSALS.es);
  assert.doesNotMatch(res.body.reply, /se considera alta/);
  // Old clients (no language field): Spanish question still gets a Spanish answer.
  const old = askHandler(noProvider);
  await old.handler({ body: { message: 'Mi presión es 150/95, ¿es alta?' } }, old.res);
  assert.equal(old.res.body.reply, guard.REFUSALS.es);
  const en = askHandler(noProvider);
  await en.handler({ body: { message: 'My blood pressure is 150/95, is that high?', language: 'en' } }, en.res);
  assert.equal(en.res.body.reply, guard.REFUSALS.en);
});

test('/ask replaces a model reply that classifies a reading', async () => {
  const { handler, res } = askHandler(async () => ({ choices: [{ message: { role: 'assistant', content: 'Con 150/95, la presión se considera alta.' } }] }));
  await handler({ body: { message: 'Anoté mi presión: 150/95', language: 'es' } }, res);
  assert.ok(res.body.reply.startsWith(guard.REFUSALS.es));
  assert.doesNotMatch(res.body.reply, /se considera alta/);
});

test('/ask emergencies still take priority over the readings refusal', async () => {
  const { handler, res } = askHandler(noProvider);
  await handler({ body: { message: 'Mi presión es 200/120 y tengo dolor en el pecho, ¿es alta?', language: 'es' } }, res);
  assert.match(res.body.reply, /911/);
  assert.notEqual(res.body.reply, guard.REFUSALS.es);
});

test('/ask-stream refuses reading interpretation in both stream modes without calling the model', async () => {
  for (const stream of [true, false]) {
    const { handler, res } = streamHandler(noProvider);
    await handler({ body: { messages: [{ role: 'user', content: 'Mi glucosa es 180 mg/dL, ¿es mala?' }], stream, language: 'es' } }, res);
    assert.equal(res.body, guard.REFUSALS.es);
  }
  const { handler, res } = streamHandler(async () => ({ choices: [{ message: { content: 'Your 140/90 reading is high.' } }] }));
  await handler({ body: { messages: [{ role: 'user', content: 'I wrote 140/90 in my log' }], stream: false, language: 'en' } }, res);
  assert.equal(res.body, guard.REFUSALS.en);
});
