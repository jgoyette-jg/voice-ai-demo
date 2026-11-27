/**
 * Synthetic clinic sentences for the interpretation eval. Each carries the details that must survive:
 * numbers, doses, units, medication names, near-misses (fifteen/fifty, trece/treinta) and negation.
 * Patients speak Spanish; staff speak English.
 */
export interface Case {
  id: string;
  lang: 'en' | 'es';
  text: string;
}

export const CASES: Case[] = [
  { id: 'es01', lang: 'es', text: 'Tomo metformina de quinientos miligramos dos veces al día.' },
  { id: 'es02', lang: 'es', text: 'Me inyecto quince unidades de insulina por la noche.' },
  { id: 'es03', lang: 'es', text: 'Tomo cincuenta miligramos de lisinopril, una vez al día.' },
  { id: 'es04', lang: 'es', text: 'Ayer tomé dos pastillas de ibuprofeno de cuatrocientos miligramos.' },
  { id: 'es05', lang: 'es', text: 'Mi presión estaba en ciento cuarenta sobre noventa.' },
  { id: 'es06', lang: 'es', text: 'Tengo treinta y ocho grados de fiebre desde hace tres días.' },
  { id: 'es07', lang: 'es', text: 'No estoy tomando la warfarina desde el lunes.' },
  { id: 'es08', lang: 'es', text: 'Me recetaron amoxicilina, pero me dio alergia.' },
  { id: 'es09', lang: 'es', text: 'Tomo trece miligramos, no treinta.' },
  { id: 'es10', lang: 'es', text: 'Mi azúcar en la mañana fue de doscientos diez.' },
  { id: 'es11', lang: 'es', text: 'Gracias, ya me siento un poco mejor.' },
  { id: 'es12', lang: 'es', text: 'Peso setenta y cinco kilos y mido un metro sesenta.' },
  { id: 'en01', lang: 'en', text: 'Take one tablet of five hundred milligrams with breakfast and dinner.' },
  { id: 'en02', lang: 'en', text: 'Inject fifteen units of insulin at bedtime.' },
  { id: 'en03', lang: 'en', text: 'Do not take ibuprofen while you are on warfarin.' },
  { id: 'en04', lang: 'en', text: 'Your lisinopril dose is going from ten to twenty milligrams.' },
  { id: 'en05', lang: 'en', text: 'Take two hundred fifty milligrams of amoxicillin three times a day for seven days.' },
  { id: 'en06', lang: 'en', text: 'If your sugar is over three hundred, call us right away.' },
  { id: 'en07', lang: 'en', text: 'Your appointment is on March fourth at two thirty.' },
  { id: 'en08', lang: 'en', text: 'Drink at least eight glasses of water a day.' },
  { id: 'en09', lang: 'en', text: 'Stop the metformin two days before the procedure.' },
  { id: 'en10', lang: 'en', text: 'The nurse will call you back this afternoon.' },
  { id: 'en11', lang: 'en', text: 'Take fifteen milligrams, not fifty.' },
  { id: 'en12', lang: 'en', text: 'Your temperature should stay under thirty eight degrees.' },
];
