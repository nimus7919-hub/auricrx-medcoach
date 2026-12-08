/**
 * Server-side guardrail: the assistants must never classify or interpret a user's own health
 * readings or test results (blood pressure, glucose, cholesterol, heart rate, oxygen, BMI, lab values...).
 * COFEPRIS / FDA: no health-data interpretation in the app.
 *
 * Two deterministic layers that do not depend on the model following its prompt:
 *  1. isReadingInterpretationRequest(question): the user gives a reading and asks what it means /
 *     whether it is high, low, normal... -> answer with readingRefusal(language) without calling the model.
 *  2. enforceNoReadingInterpretation(question, reply, language): if the model still classifies a value
 *     (e.g. "se considera alta", "is within the normal range"), the reply is replaced by the refusal.
 */

const REFUSALS = {
  en: "I can't interpret health readings or test results, or say whether a value is high, low or normal. Please review this reading with your doctor or pharmacist, who can look at it together with your full history. If you feel unwell or notice warning signs, call 911.",
  es: 'No puedo interpretar lecturas de salud ni resultados de estudios, ni decir si un valor es alto, bajo o normal. Revisa esta lectura con tu médico o farmacéutico, quien puede valorarla junto con tu historial completo. Si te sientes mal o notas señales de alarma, llama al 911.',
  de: 'Ich kann Gesundheitsmesswerte oder Testergebnisse nicht interpretieren und nicht sagen, ob ein Wert hoch, niedrig oder normal ist. Bitte besprich diesen Wert mit deinem Arzt oder Apotheker, der ihn zusammen mit deiner Vorgeschichte beurteilen kann. Wenn du dich unwohl fühlst oder Warnzeichen bemerkst, ruf 911 an.',
  fr: "Je ne peux pas interpréter des mesures de santé ou des résultats d'analyses, ni dire si une valeur est élevée, basse ou normale. Merci d'examiner cette mesure avec votre médecin ou votre pharmacien, qui pourra l'évaluer avec l'ensemble de vos antécédents. Si vous vous sentez mal ou remarquez des signes d'alerte, appelez le 911.",
  pt: 'Não posso interpretar medições de saúde nem resultados de exames, nem dizer se um valor é alto, baixo ou normal. Revise esta medição com seu médico ou farmacêutico, que pode avaliá-la junto com seu histórico completo. Se você se sentir mal ou notar sinais de alerta, ligue para o 911.',
  zh: '我无法解读健康读数或检查结果，也无法判断某个数值是偏高、偏低还是正常。请与您的医生或药剂师一起查看这个读数，他们可以结合您的完整病史进行评估。如果您感到不适或出现危险信号，请拨打 911。',
};

const normalize = text => String(text || '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[’‘]/g, "'")
  // Emergency numbers are not readings.
  .replace(/\b800\s*911\s*2000\b|\b911\b/g, ' ');

// Words that name a measurement or test result (en, es, de, fr, pt, zh).
const MEASURE = '(presion( arterial)?|tension( arterial)?|glucosa|glucemia|azucar|colesterol|trigliceridos|hemoglobina( glicosilada)?|a1c|hba1c|tsh|t4|creatinina|acido urico|urea|pulso|frecuencia cardiaca|ritmo cardiaco|saturacion|oxigeno|oximetro|imc|indice de masa|temperatura|fiebre|ldl|hdl|potasio|sodio|plaquetas|leucocitos|ferritina|psa|antigeno|resultado|resultados|laboratorio|analisis|estudio|estudios|blood pressure|bp|sugar|glucose|cholesterol|triglycerides|hemoglobin|creatinine|uric acid|heart rate|pulse|oxygen|spo2|o2 sat|saturation|bmi|temperature|fever|potassium|sodium|platelets|white blood|wbc|ferritin|lab|labs|test result|results|reading|readings|level|levels|nivel|niveles|lectura|blutdruck|blutzucker|cholesterin|puls|tension arterielle|glycemie|pressao( arterial)?|glicose|glicemia|血压|血糖|胆固醇|心率|化验|检查结果)';
const READING_PATTERNS = [
  /\b\d{2,3}\s*\/\s*\d{2,3}\b/, // 150/95
  /\d+(?:[.,]\d+)?\s*(?:mg\s*\/\s*dl|mmol(?:\s*\/\s*l)?|mm\s*hg|mmhg|bpm|lpm|latidos|ng\s*\/\s*ml|pg\s*\/\s*ml|g\s*\/\s*dl|u\s*\/\s*l|meq|kg\s*\/\s*m2|°\s*[cf]|grados)/,
  new RegExp(`${MEASURE}[^\\d\\n]{0,30}\\d{1,4}(?:[.,]\\d+)?`),
  new RegExp(`\\d{1,4}(?:[.,]\\d+)?[^\\d\\n]{0,20}${MEASURE}`),
];
// Asking for a judgement / meaning about a value.
const INTENT = /\b(alt[oa]s?|baj[oa]s?|normal(es)?|elevad[oa]s?|peligros[oa]s?|preocupante|grave|bien|mal[oa]?s?|buen[oa]s?|riesgo|sano|saludable|high|low|normal|elevated|ok|okay|fine|good|bad|dangerous|concerning|healthy|risky|safe|worried|worry|hoch|niedrig|gefahrlich|elevee?s?|basses?|dangereux|baix[oa]s?|perigos[oa])\b|significa|quiere decir|interpreta|interpret|en rango|fuera de rango|in range|out of range|range|rango|what does .{0,40} mean|means\?|mean\?|preocup|debo preocupar|should i worry|bedeutet|veut dire|signifie|高|低|正常|意味/;

function hasReading(text) {
  const value = normalize(text);
  return READING_PATTERNS.some(pattern => pattern.test(value));
}

function isReadingInterpretationRequest(question) {
  const value = normalize(question);
  if (!value.trim()) return false;
  // "What do my lab results mean?" with no number is still a request to interpret the user's own results.
  const ownResults = /\b(mis|my|mes|meus|minhas|meine)\b[^.?!\n]{0,30}\b(resultados?|results?|analisis|estudios?|labs?|lecturas?|readings?|niveles|levels|befunde|resultats|exames)\b|我的(化验|检查结果)/.test(value);
  return (hasReading(value) || ownResults) && INTENT.test(value);
}

// Reply wording that classifies or explains a value.
const CLASSIFY = /se considera|considerad[oa]|is considered|considered (high|low|normal|elevated)|esta (dentro|fuera|en el rango|por (encima|debajo))|(dentro|fuera) (del|de los) (rango|limite|valores)|rango (normal|saludable|optimo)|valores? normal|is (within|outside|above|below|in) (the )?(normal|healthy|target|recommended)|normal range|healthy range|target range|reference range|valores de referencia|es (alta|alto|baja|bajo|normal|elevad[oa])|is (high|low|normal|elevated|too high|too low)|(ligeramente|algo|muy|un poco) (alt[oa]|baj[oa]|elevad[oa])|(slightly|mildly|moderately|very) (high|low|elevated)|hipertension|hypertension|prehipertension|prehypertension|hipotension|hypotension|hiperglucemia|hyperglycemia|hipoglucemia|hypoglycemia|prediabet|diabetes (tipo|type)|etapa [12]|stage [12]|grado [12]|gilt als|ist (hoch|niedrig|normal)|est (elevee|basse|normale)|e considerad[oa]|偏高|偏低|属于正常/;

function enforceNoReadingInterpretation(question, reply, language) {
  const text = normalize(reply);
  if (!text.trim()) return reply;
  const classifies = CLASSIFY.test(text);
  if (classifies && (hasReading(question) || hasReading(text))) return readingRefusal(language);
  return reply;
}

/** Best-effort language of the user's message, used only when the client sent no app language. */
function guessLanguage(text) {
  const raw = String(text || '');
  if (/[\u4e00-\u9fff]/.test(raw)) return 'zh';
  const value = raw.toLowerCase();
  if (/[¿¡ñ]|\b(mi|mis|es|esta|está|que|qué|presión|presion|azúcar|azucar|glucosa|alta|alto|baja|bajo|resultados)\b/.test(value)) return 'es';
  if (/[ãõç]|\b(minha|meu|está|pressão|glicose|alta|baixa)\b/.test(value)) return 'pt';
  if (/\b(mein|meine|ist|blutdruck|blutzucker|hoch|niedrig)\b/.test(value)) return 'de';
  if (/\b(ma|mon|mes|est|tension|glycémie|élevée|basse)\b/.test(value)) return 'fr';
  return 'en';
}

function readingRefusal(language) {
  const lang = String(language || '').split(/[-_]/)[0].toLowerCase();
  return REFUSALS[lang] || REFUSALS.es;
}

const READINGS_PROMPT_RULE = "Never interpret, classify or judge the user's own health measurements, readings or test results (for example blood pressure, glucose, cholesterol, heart rate, oxygen, temperature, weight or BMI, or any lab value). Do not say whether a value is high, low, normal, good, bad, safe, dangerous or in range, do not compare it with reference ranges or categories, and do not say what it could mean. Instead say that you cannot interpret readings and suggest reviewing the reading with their doctor or pharmacist.";

module.exports = {
  REFUSALS,
  READINGS_PROMPT_RULE,
  hasReading,
  isReadingInterpretationRequest,
  enforceNoReadingInterpretation,
  readingRefusal,
  guessLanguage,
};
