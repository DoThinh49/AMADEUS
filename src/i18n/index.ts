import { AppLanguage, Emotion } from '../types/amadeus';
import { PT_UI_TEXT } from './pt';
import { EN_UI_TEXT } from './en';
import { JA_UI_TEXT } from './ja';
import { VI_UI_TEXT } from './vi';

export function normalizeAppLang(lang?: string): AppLanguage {
  const l = (lang || 'vi').toLowerCase().trim();
  if (l.startsWith('vi')) return 'vi';
  if (l.startsWith('en')) return 'en';
  if (l.startsWith('ja') || l.startsWith('jp')) return 'ja';
  if (l.startsWith('pt')) return 'pt';
  return 'vi';
}

export function getBcp47Lang(lang?: string): 'vi-VN' | 'pt-BR' | 'en-US' | 'ja-JP' {
  const code = normalizeAppLang(lang);
  if (code === 'en') return 'en-US';
  if (code === 'ja') return 'ja-JP';
  if (code === 'pt') return 'pt-BR';
  return 'vi-VN';
}

export const EMOTION_LABELS: Record<AppLanguage, Record<Emotion, string>> = {
  vi: {
    neutral: 'BÌNH THƯỜNG / LẮNG NGHE',
    happy: 'VUI VẺ / CƯỜI',
    smile: 'MỈM CƯỜI NHẸ',
    wink: 'NHÁY MẮT',
    annoyed: 'BỰC BỘI / CÁU',
    stern: 'NGHIÊM TÚC / CỨNG RẮN',
    serious: 'NGHIÊM TÚC',
    blushing: 'ĐỎ MẶT / NGẠI',
    flustered: 'LÚNG TÚNG / BỐI RỐI',
    tsundere: 'TSUNDERE / CHỐNG CHẾ',
    thinking: 'SUY NGHĨ',
    analytical: 'PHÂN TÍCH / KHOA HỌC',
    worried: 'LO LẮNG',
    sad: 'BUỒN BÃ',
    holding_back_tears: 'KÌM NƯỚC MẮT',
    surprised: 'NGẠC NHIÊN',
    disdain: 'MỈA MAI / XEM THƯỜNG',
    smug: 'TỰ ĐẮC / TỰ TIN',
    look_side: 'NHÌN LẢNG ĐI',
    eyes_closed: 'NHẮM MẮT',
    puzzled: 'BĂN KHOĂN / KHÓ HIỂU',
    desperate: 'HOẢNG HỐT',
  },
  pt: {
    neutral: 'NEUTRA / ATENTA',
    happy: 'FELIZ / SORRINDO',
    smile: 'SORRISO SUAVE',
    wink: 'PISCADELA',
    annoyed: 'IRRITADA',
    stern: 'SÉRIA / FIRME',
    serious: 'SÉRIA',
    blushing: 'CORADA / TÍMIDA',
    flustered: 'DESCONCERTADA',
    tsundere: 'TSUNDERE / ORGULHOSA',
    thinking: 'PENSATIVA',
    analytical: 'ANALÍTICA / CIENTÍFICA',
    worried: 'PREOCUPADA',
    sad: 'MELANCÓLICA',
    holding_back_tears: 'SEGURANDO LÁGRIMAS',
    surprised: 'SURPRESA',
    disdain: 'DESDÉM / SARCASMO',
    smug: 'CONFIANTE / PRESUNÇOSA',
    look_side: 'OLHAR LATERAL',
    eyes_closed: 'OLHOS FECHADOS',
    puzzled: 'INTRIGADA',
    desperate: 'AFLITA',
  },
  en: {
    neutral: 'NEUTRAL / ATTENTIVE',
    happy: 'HAPPY / SMILING',
    smile: 'GENTLE SMILE',
    wink: 'WINKING',
    annoyed: 'ANNOYED',
    stern: 'STERN / FIRM',
    serious: 'SERIOUS',
    blushing: 'BLUSHING / SHY',
    flustered: 'FLUSTERED',
    tsundere: 'TSUNDERE / PROUD',
    thinking: 'THINKING',
    analytical: 'ANALYTICAL / SCIENTIFIC',
    worried: 'WORRIED',
    sad: 'MELANCHOLIC',
    holding_back_tears: 'HOLDING BACK TEARS',
    surprised: 'SURPRISED',
    disdain: 'DISDAIN / SARCASM',
    smug: 'SMUG / CONFIDENT',
    look_side: 'LOOKING AWAY',
    eyes_closed: 'EYES CLOSED',
    puzzled: 'PUZZLED',
    desperate: 'DISTRESSED',
  },
  ja: {
    neutral: '通常 / 傾聴',
    happy: '笑顔 / 喜び',
    smile: '微笑み',
    wink: 'ウインク',
    annoyed: '苛立ち / 怒り',
    stern: '真剣 / 毅然',
    serious: 'シリアス',
    blushing: '赤面 / 照れ',
    flustered: '動揺 / 焦り',
    tsundere: 'ツンデレ / 強がり',
    thinking: '思案中',
    analytical: '分析 / 科学的考察',
    worried: '心配 / 懸念',
    sad: '憂鬱',
    holding_back_tears: '涙を堪える',
    surprised: '驚き',
    disdain: '呆れ / 皮肉',
    smug: '得意げ / ドヤ顔',
    look_side: '視線を逸らす',
    eyes_closed: '目を閉じる',
    puzzled: '困惑',
    desperate: '切迫',
  },
};

export const UI_TEXT = {
  vi: VI_UI_TEXT,
  pt: PT_UI_TEXT,
  en: EN_UI_TEXT,
  ja: JA_UI_TEXT,
} as const;

export function getUiText(lang?: string) {
  return UI_TEXT[normalizeAppLang(lang)];
}
