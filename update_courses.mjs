/**
 * 골프존 주간 자동 업데이트 & Gemini AI 자유 검토 스크립트 (Node.js 20+, 무의존성)
 *
 * 주요 기능:
 * 1. 골프존 전체 코스 목록 조회 (/course/search/list)
 * 2. 신규 코스 및 18홀 누락 코스의 18홀 실측 데이터 수집 (/details/hole-info)
 * 3. 전체 코스의 실력등급별 평균 타수 주간 최신화 (/grade/average)
 * 4. Gemini API (Google Search Grounding) 기반 자유 검토:
 *    - 고정 태그/설계가 명단에 제한되지 않고 실제 웹 검색으로 투어·랭킹 태그 및 설계가를 직접 판정
 *    - 신규 코스를 최우선 검토하고, 기존 DB의 미검토 코스도 매 실행마다 AI_BATCH_LIMIT 만큼 순차 검토
 * 5. 결과를 golfzon_courses_detailed.json에 저장
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_FILE = path.resolve(process.cwd(), 'golfzon_courses_detailed.json');
const TAGS_FILE = path.resolve(process.cwd(), 'course_tags.json');
const GOLFZON_API_KEY = process.env.GOLFZON_API_KEY || 'c9IrBTgJG4zm5zkJ636xf23CL0defXAh';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
// 한 번 실행 시 AI로 검토할 최대 코스 수 (신규 코스 우선 + 기존 미검토 코스 순차 처리)
const AI_BATCH_LIMIT = Math.max(0, Number(process.env.AI_BATCH_LIMIT || 30));

const DEFAULT_PRIORITY_TAGS = [
  '메이저', 'PGA', 'LPGA', 'DP월드투어', 'JGTO', 'JLPGA',
  'KPGA', 'KLPGA', '세계 100대', '대한민국 베스트'
];

const DEFAULT_ARCHITECT_GROUP_ORDER = ['world_master', 'foreign', 'domestic'];
const DEFAULT_ARCHITECT_GROUPS = {
  world_master: { label: '👑 세계적인 거장 설계', isSpecial: true, architects: [] },
  foreign: { label: '#해외 유명 설계가', isSpecial: false, architects: [] },
  domestic: { label: '#국내 유명 설계가', isSpecial: false, architects: [] }
};

const BASE_URL = 'https://lobby.golfzon.com/v1/dotcom/courses';
const GZ_HEADERS = {
  'Apikey': GOLFZON_API_KEY,
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
};

// 표기 통일용 최소 기준 (새 태그 생성을 막지 않고, 동일 투어의 중복 표기만 통합)
const TAG_SYNONYMS = {
  '유러피언투어': 'DP월드투어',
  'DP World Tour': 'DP월드투어',
  'PGA투어': 'PGA',
  'PGA TOUR': 'PGA',
  'LPGA투어': 'LPGA',
  'KPGA투어': 'KPGA',
  'KLPGA투어': 'KLPGA',
  '세계100대': '세계 100대',
  '세계 100대 코스': '세계 100대',
  '대한민국베스트': '대한민국 베스트',
  '한국 10대': '대한민국 베스트',
  'LIV': 'LIV골프',
  'LIV Golf': 'LIV골프'
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractCourseImage(item) {
  if (!item || typeof item !== 'object') return '';
  const directKeys = [
    'logoUrl', 'ccLogoUrl', 'ccLogo', 'logoImg', 'logoImage',
    'imageUrl', 'ccImageUrl', 'ccImage', 'ccImg', 'imgUrl',
    'thumbUrl', 'thumbnailUrl', 'mainImage', 'courseImage',
    'ciImage', 'ciImg', 'ciLogo', 'filePath', 'imgPath'
  ];
  for (const k of directKeys) {
    const val = item[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  for (const [k, v] of Object.entries(item)) {
    if (typeof v === 'string' && /img|image|logo|thumb|photo|ci/i.test(k) && /\.(png|jpe?g|webp|gif)(\?|$)/i.test(v)) {
      return v.trim();
    }
  }
  return '';
}

function normalizeRegion(address) {
  const raw = String(address || '').trim();
  if (!raw) return '기타';
  if (/가상|virtual|gtour|ggc/i.test(raw)) return '가상CC';
  if (/서울|경기|인천|수도권/.test(raw)) return '수도권';
  if (/강원/.test(raw)) return '강원도';
  if (/충북|충남|충청|대전|세종/.test(raw)) return '충청도';
  if (/전북|전남|전라|광주/.test(raw)) return '전라도';
  if (/경북|경남|경상|대구|부산|울산/.test(raw)) return '경상도';
  if (/제주/.test(raw)) return '제주도';
  if (/일본|japan/i.test(raw)) return '일본';
  if (/미국|usa|하와이|사이판|괌/i.test(raw)) return '미국';
  if (/유럽|영국|스코틀랜드|아일랜드|프랑스|스페인|europe/i.test(raw)) return '유럽';
  if (/태국|thailand/i.test(raw)) return '태국';
  if (/베트남|vietnam/i.test(raw)) return '베트남';
  if (/필리핀|philippines/i.test(raw)) return '필리핀';
  if (/중국|홍콩|대만|china/i.test(raw)) return '중국';
  return raw;
}

function calcTeeStats(holeData) {
  const teeDefs = [
    { key: 'front', idx: 1 },
    { key: 'champ', idx: 2 },
    { key: 'back', idx: 3 },
    { key: 'senior', idx: 4 },
    { key: 'lady', idx: 5 }
  ];
  const tees = {};
  const first18 = holeData.slice(0, 18);

  teeDefs.forEach(({ key, idx }) => {
    let total = 0;
    let p4Sum = 0;
    let p4Cnt = 0;
    first18.forEach((row) => {
      const d = Number(row[idx]) || 0;
      total += d;
      if (row[0] === 4 && d > 0) {
        p4Sum += d;
        p4Cnt++;
      }
    });
    tees[key] = {
      total: Math.round(total),
      par4Avg: p4Cnt > 0 ? Math.round(p4Sum / p4Cnt) : 0
    };
  });
  return tees;
}

function sanitizeTag(raw) {
  const cleaned = String(raw || '').replace(/^#+/, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 18) return '';
  if (TAG_SYNONYMS[cleaned]) return TAG_SYNONYMS[cleaned];
  // 설계가 전용 분류 필터는 architectGroups에서 별도 관리하므로 일반 tags에서 제외
  if (['세계적인 거장 설계', '해외 유명 설계가', '국내 유명 설계가'].includes(cleaned)) return '';
  return cleaned;
}

function splitArchitectNames(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))];
  }
  return [...new Set(
    String(raw || '')
      .split(/[,·/|&]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== '-' && s !== '미상')
  )];
}

function createEmptyTagsDb() {
  const tags = {};
  DEFAULT_PRIORITY_TAGS.forEach((t) => { tags[t] = []; });
  return {
    schemaVersion: 2,
    updatedAt: new Date().toISOString().slice(0, 10),
    tagOrder: [...DEFAULT_PRIORITY_TAGS],
    tags,
    architectGroupOrder: [...DEFAULT_ARCHITECT_GROUP_ORDER],
    architectGroups: {
      world_master: { ...DEFAULT_ARCHITECT_GROUPS.world_master, architects: [] },
      foreign: { ...DEFAULT_ARCHITECT_GROUPS.foreign, architects: [] },
      domestic: { ...DEFAULT_ARCHITECT_GROUPS.domestic, architects: [] }
    },
    architects: {},
    courseMeta: {}
  };
}

/**
 * 정규화된 v2 태그·설계가 DB에 단일 코스의 분류 결과를 반영
 * - tags[tagName] 배열에 courseId 추가
 * - architects[archName] 배열에 courseId 추가
 * - architectGroups[groupKey].architects 배열에 archName 추가
 * - courseMeta[courseId]에 검토 이력 및 한 줄 요약 기록
 */
function upsertNormalizedClassification(tagsDb, courseId, courseName, entry) {
  const idNum = Number(courseId);
  const idKey = String(idNum);
  if (!idNum) return;

  // 기존 연결 제거 (재분류 시 중복/잔여 방지)
  Object.values(tagsDb.tags).forEach((arr) => {
    if (!Array.isArray(arr)) return;
    const idx = arr.indexOf(idNum);
    if (idx >= 0) arr.splice(idx, 1);
  });
  Object.values(tagsDb.architects).forEach((arr) => {
    if (!Array.isArray(arr)) return;
    const idx = arr.indexOf(idNum);
    if (idx >= 0) arr.splice(idx, 1);
  });

  // 1) 태그별 소속 코스 목록에 추가
  const cleanTags = Array.isArray(entry.tags)
    ? [...new Set(entry.tags.map(sanitizeTag).filter(Boolean))]
    : [];
  cleanTags.forEach((tag) => {
    if (!Array.isArray(tagsDb.tags[tag])) tagsDb.tags[tag] = [];
    if (!tagsDb.tags[tag].includes(idNum)) tagsDb.tags[tag].push(idNum);
  });

  // 2) 설계가별 소속 코스 목록 & 설계가 그룹 목록에 추가
  const archNames = splitArchitectNames(entry.architects || entry.architect);
  archNames.forEach((arch) => {
    if (!Array.isArray(tagsDb.architects[arch])) tagsDb.architects[arch] = [];
    if (!tagsDb.architects[arch].includes(idNum)) tagsDb.architects[arch].push(idNum);

    if (entry.isWorldMaster) {
      const wm = tagsDb.architectGroups.world_master.architects;
      if (!wm.includes(arch)) wm.push(arch);
    }
    if (entry.architectType === 'foreign') {
      const fg = tagsDb.architectGroups.foreign.architects;
      if (!fg.includes(arch)) fg.push(arch);
    } else if (entry.architectType === 'domestic') {
      const dm = tagsDb.architectGroups.domestic.architects;
      if (!dm.includes(arch)) dm.push(arch);
    }
  });

  // 3) 코스 검토 메타 정보 저장
  tagsDb.courseMeta[idKey] = {
    name: courseName || entry.name || '',
    note: typeof entry.note === 'string' ? entry.note.trim().slice(0, 120) : '',
    aiChecked: Boolean(entry.aiChecked),
    aiCheckedAt: entry.aiCheckedAt || new Date().toISOString().slice(0, 10),
    ...(entry.manualVerified ? { manualVerified: true } : {})
  };
}

async function loadExistingCourses() {
  try {
    const text = await fs.readFile(DATA_FILE, 'utf-8');
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return new Map();
    const map = new Map();
    for (const c of parsed) {
      if (c && c.id != null) {
        map.set(Number(c.id), c);
      }
    }
    return map;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('⚠️ 기존 JSON 로드 중 경고:', err.message);
    }
    return new Map();
  }
}

async function loadCourseTags() {
  const fallback = createEmptyTagsDb();
  try {
    const text = await fs.readFile(TAGS_FILE, 'utf-8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return fallback;

    // v2 정규화 스키마 로드
    if (parsed.schemaVersion === 2 || (parsed.tags && parsed.architects && parsed.architectGroups)) {
      const db = createEmptyTagsDb();
      db.updatedAt = parsed.updatedAt || db.updatedAt;
      if (Array.isArray(parsed.tagOrder) && parsed.tagOrder.length > 0) db.tagOrder = parsed.tagOrder;
      if (parsed.tags && typeof parsed.tags === 'object') {
        db.tags = { ...db.tags, ...parsed.tags };
      }
      if (Array.isArray(parsed.architectGroupOrder) && parsed.architectGroupOrder.length > 0) {
        db.architectGroupOrder = parsed.architectGroupOrder;
      }
      if (parsed.architectGroups && typeof parsed.architectGroups === 'object') {
        Object.entries(parsed.architectGroups).forEach(([k, v]) => {
          db.architectGroups[k] = {
            label: v?.label || k,
            isSpecial: Boolean(v?.isSpecial),
            architects: Array.isArray(v?.architects) ? [...new Set(v.architects)] : []
          };
        });
      }
      if (parsed.architects && typeof parsed.architects === 'object') db.architects = parsed.architects;
      if (parsed.courseMeta && typeof parsed.courseMeta === 'object') db.courseMeta = parsed.courseMeta;
      return db;
    }

    // 구버전(v1: courses 맵) 자동 마이그레이션 -> v2 정규화 구조
    if (parsed.courses && typeof parsed.courses === 'object') {
      Object.entries(parsed.courses).forEach(([idKey, entry]) => {
        upsertNormalizedClassification(fallback, Number(idKey), entry?.name || '', entry || {});
      });
    }
    return fallback;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('⚠️ 기존 course_tags.json 로드 중 경고:', err.message);
    }
    return fallback;
  }
}

async function fetchCourseList() {
  const courseMap = new Map();
  for (let page = 1; page <= 200; page++) {
    try {
      const url = `${BASE_URL}/course/search/list?page=${page}&softwareType=0&orderType=1&searchWord=&ciVersion=0&areaNo=0`;
      const res = await fetch(url, { headers: GZ_HEADERS });
      if (!res.ok) {
        console.warn(`⚠️ ${page}페이지 HTTP ${res.status} — 목록 수집 종료`);
        break;
      }

      const items = await res.json();
      if (!Array.isArray(items) || items.length === 0) break;

      let added = 0;
      for (const item of items) {
        const id = Number(item.ciCode);
        if (!id || courseMap.has(id)) continue;

        courseMap.set(id, {
          id,
          name: String(item.ccName || '').trim(),
          region: normalizeRegion(item.address),
          image: extractCourseImage(item),
          totalDistance: Math.round(Number(item.totalWidth) || 0),
          par: Number(item.parCount) || 72,
          holes: Number(item.holeCount) || 18,
          courseDiff: Number(item.difficultyCc) || 0,
          greenDiff: Number(item.difficultyGreen) || 0
        });
        added++;
      }

      if (added === 0) break;
      await sleep(50);
    } catch (err) {
      console.warn(`⚠️ ${page}페이지 조회 오류:`, err.message);
      break;
    }
  }
  return Array.from(courseMap.values());
}

async function fetchHoleDetails(courseId) {
  const res = await fetch(`${BASE_URL}/course/${courseId}/details/hole-info`, { headers: GZ_HEADERS });
  if (!res.ok) return null;
  const data = await res.json();
  const rawGroups = Array.isArray(data?.holeInfoList) ? data.holeInfoList : [];
  const flatHoles = rawGroups.flat().filter((h) => h && typeof h === 'object');
  if (flatHoles.length === 0) return null;

  return flatHoles.map((h) => [
    Number(h.basicPar) || 4,
    Math.round(Number(h.frontTee) || 0),
    Math.round(Number(h.champTee) || 0),
    Math.round(Number(h.backTee) || 0),
    Math.round(Number(h.seniorTee) || 0),
    Math.round(Number(h.ladyTee) || 0),
    Math.round((Number(h.heightFrontTee) || 0) * 10) / 10,
    Math.round((Number(h.heightChampTee) || 0) * 10) / 10,
    Math.round((Number(h.heightBackTee) || 0) * 10) / 10,
    Math.round((Number(h.heightSeniorTee) || 0) * 10) / 10,
    Math.round((Number(h.heightLadyTee) || 0) * 10) / 10,
    String(h.mapUrl || '').trim()
  ]);
}

async function fetchGradeAverage(courseId) {
  const res = await fetch(`${BASE_URL}/course/${courseId}/grade/average`, { headers: GZ_HEADERS });
  if (!res.ok) return null;
  const gradeList = await res.json();
  if (!Array.isArray(gradeList) || gradeList.length === 0) return null;

  const gradeAvg = {};
  for (const g of gradeList) {
    const hit = Number(g.avgHit);
    if (g.gradeCode && hit > 0) {
      gradeAvg[g.gradeCode] = hit;
    }
  }
  return Object.keys(gradeAvg).length > 0 ? gradeAvg : null;
}

/**
 * Gemini API (Google Search Grounding)로 코스의 투어·랭킹 태그 및 설계가를 자유롭게 웹 검색·검토
 */
async function reviewCourseWithGemini(course, existingTags) {
  if (!GEMINI_API_KEY) return null;

  if (course.region === '가상CC') {
    return {
      tags: [],
      architect: '',
      architectType: '',
      isWorldMaster: false,
      note: '',
      aiChecked: true,
      aiCheckedAt: new Date().toISOString().slice(0, 10)
    };
  }

  const prompt = `당신은 골프 코스 리서치 및 데이터 분류 전문가입니다.
Google 검색을 사용해 아래 골프존 등록 코스의 실제 골프장 정보를 직접 조사하고 분류하세요.

- 코스명: ${course.name}
- 지역: ${course.region}

[검토 항목 및 기준]
1. 설계가 조사 (필수 검색):
   - 실제 골프장의 코스 설계가(또는 주요 리디자인 설계가)를 검색해 한글 이름으로 "architect"에 기입하세요. (확실히 확인되지 않으면 "")
   - "architectType":
     * 해외 설계가(또는 해외 설계회사)면 "foreign"
     * 국내 설계가(또는 국내 설계회사)면 "domestic"
     * 확인 불가면 ""
   - "isWorldMaster":
     * 골프 코스 설계 역사·국제적 평가상 세계적인 거장(World Master) 반열에 속하는 설계가일 때만 true, 아니면 false로 판단하세요.

2. 공식 투어 · 국제대회 · 공신력 있는 랭킹 태그 ("tags"):
   - 기존 DB에서 사용 중인 태그 표기(참고용, 제한 목록 아님): ${JSON.stringify(existingTags)}
   - 위 태그와 같은 의미라면 표기를 통일해 사용하되, 기존 목록에 없는 새로운 공식 투어·국제대회·공신력 있는 랭킹(어떤 투어/대회/랭킹이든 실제 검색으로 검증된 것)이 있다면 간결한 한글/영문 명칭(15자 이내, # 제외)으로 자유롭게 새 태그를 추가하세요.
   - 단, 지역명이나 주관적 수식어(예: 명문, 오션뷰, 산악형, 가성비 등)는 tags에 넣지 마세요.
   - 검색 근거가 불확실한 항목은 추측하지 말고 비워두세요.

3. 한 줄 요약 ("note"):
   - 확인된 설계가 및 주요 투어/랭킹 근거를 1줄(100자 이내)로 요약하세요. 특이사항이 없으면 "".

반드시 아래 JSON 객체만 출력하고 다른 설명이나 마크다운은 붙이지 마세요:
{"tags":[],"architect":"","architectType":"","isWorldMaster":false,"note":""}`;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
        generationConfig: { temperature: 0.1 }
      })
    });

    if (!res.ok) {
      console.warn(`⚠️ Gemini API 오류 (${course.name}): HTTP ${res.status}`);
      return null;
    }

    const payload = await res.json();
    const rawText = payload?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('')
      .trim() || '';

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;

    const parsed = JSON.parse(jsonMatch[0]);
    const validTags = Array.isArray(parsed.tags)
      ? [...new Set(parsed.tags.map(sanitizeTag).filter(Boolean))]
      : [];
    const architect = typeof parsed.architect === 'string' ? parsed.architect.trim() : '';
    const architectType = (parsed.architectType === 'foreign' || parsed.architectType === 'domestic')
      ? parsed.architectType
      : '';
    const isWorldMaster = Boolean(parsed.isWorldMaster);
    const note = typeof parsed.note === 'string' ? parsed.note.trim().slice(0, 120) : '';

    return {
      tags: validTags,
      architect,
      architectType,
      isWorldMaster,
      note,
      aiChecked: true,
      aiCheckedAt: new Date().toISOString().slice(0, 10)
    };
  } catch (err) {
    console.warn(`⚠️ AI 검토 실패 (${course.name}):`, err.message);
    return null;
  }
}

async function main() {
  console.log('🚀 골프존 코스 DB 주간 자동 업데이트를 시작합니다...');
  const existingMap = await loadExistingCourses();
  const tagsDb = await loadCourseTags();
  console.log(`📦 기존 DB 로드 완료: 코스 ${existingMap.size}개 · 태그 ${Object.keys(tagsDb.tags).length}종 · 설계가 ${Object.keys(tagsDb.architects).length}명`);

  const latestList = await fetchCourseList();
  if (latestList.length === 0) {
    throw new Error('골프존 API에서 코스 목록을 가져오지 못했습니다. 기존 파일을 유지합니다.');
  }
  console.log(`📋 최신 목록 수집 완료: ${latestList.length}개 코스`);

  const mergedCourses = [];
  const newCourses = [];
  const needHoleFetch = [];
  const existingTagSet = new Set([...tagsDb.tagOrder, ...Object.keys(tagsDb.tags)]);

  for (const latest of latestList) {
    const idKey = String(latest.id);
    const prev = existingMap.get(latest.id);
    if (prev) {
      // 기존 golfzon_courses_detailed.json에 남아있던 AI 검토 결과를 v2 정규화 DB로 자동 이관
      if (prev.accolade && !tagsDb.courseMeta[idKey]) {
        upsertNormalizedClassification(tagsDb, latest.id, latest.name || prev.name, prev.accolade);
        if (Array.isArray(prev.accolade.tags)) {
          prev.accolade.tags.forEach((t) => {
            const clean = sanitizeTag(t);
            if (clean) existingTagSet.add(clean);
          });
        }
      }

      const { accolade: _removedAccolade, ...cleanPrev } = prev;
      const merged = {
        ...cleanPrev,
        name: latest.name || prev.name,
        region: latest.region || prev.region,
        image: latest.image || prev.image || '',
        courseDiff: latest.courseDiff || prev.courseDiff || 0,
        greenDiff: latest.greenDiff || prev.greenDiff || 0
      };
      if (!Array.isArray(merged.holeData) || merged.holeData.length === 0) {
        needHoleFetch.push(merged);
      }
      mergedCourses.push(merged);
    } else {
      mergedCourses.push(latest);
      newCourses.push(latest);
      needHoleFetch.push(latest);
    }
  }

  console.log(`🆕 신규 코스: ${newCourses.length}개 · 18홀 수집 대상: ${needHoleFetch.length}개`);

  const holeTargetIds = new Set(needHoleFetch.map((c) => c.id));
  const BATCH_SIZE = 5;
  let gradeUpdated = 0;
  let holeUpdated = 0;

  for (let i = 0; i < mergedCourses.length; i += BATCH_SIZE) {
    const batch = mergedCourses.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async (course) => {
      if (holeTargetIds.has(course.id)) {
        try {
          const holeData = await fetchHoleDetails(course.id);
          if (holeData) {
            course.holeData = holeData;
            course.holes = holeData.length;
            course.par = holeData.reduce((sum, r) => sum + r[0], 0);
            course.tees = calcTeeStats(holeData);
            if (course.tees.back.total > 0) {
              course.totalDistance = course.tees.back.total;
            }
            holeUpdated++;
          }
        } catch (err) {
          console.warn(`⚠️ ${course.name} 18홀 수집 실패:`, err.message);
        }
      }

      try {
        const gradeAvg = await fetchGradeAverage(course.id);
        if (gradeAvg) {
          course.gradeAvg = gradeAvg;
          gradeUpdated++;
        }
      } catch (err) {
        console.warn(`⚠️ ${course.name} 등급 타수 갱신 실패:`, err.message);
      }
    }));

    if ((i + BATCH_SIZE) % 100 === 0 || i + BATCH_SIZE >= mergedCourses.length) {
      console.log(`📊 진행: ${Math.min(i + BATCH_SIZE, mergedCourses.length)}/${mergedCourses.length} (타수 갱신 ${gradeUpdated} · 18홀 신규 ${holeUpdated})`);
    }
    await sleep(80);
  }

  // Gemini AI 자유 검토: 신규 코스 최우선 + 기존 DB 중 미검토 코스도 AI_BATCH_LIMIT까지 순차 검토
  // (courseMeta에 manualVerified: true 또는 aiChecked: true인 코스는 덮어쓰지 않고 보존)
  let aiReviewedCount = 0;
  if (GEMINI_API_KEY && AI_BATCH_LIMIT > 0) {
    const isNeedsReview = (c) => {
      const meta = tagsDb.courseMeta[String(c.id)];
      return !(meta?.manualVerified || meta?.aiChecked);
    };
    const newIdSet = new Set(newCourses.map((c) => c.id));
    const unreviewedNew = newCourses.filter(isNeedsReview);
    const unreviewedExisting = mergedCourses.filter((c) => !newIdSet.has(c.id) && isNeedsReview(c));
    const aiTargets = [...unreviewedNew, ...unreviewedExisting].slice(0, AI_BATCH_LIMIT);

    if (aiTargets.length > 0) {
      console.log(`🤖 Gemini AI 자유 검토 시작: 총 ${aiTargets.length}개 (신규 ${Math.min(unreviewedNew.length, aiTargets.length)}개 + 기존 미검토 ${Math.max(0, aiTargets.length - unreviewedNew.length)}개)`);
      for (const course of aiTargets) {
        const reviewed = await reviewCourseWithGemini(course, Array.from(existingTagSet));
        if (reviewed) {
          upsertNormalizedClassification(tagsDb, course.id, course.name, reviewed);
          reviewed.tags.forEach((t) => existingTagSet.add(t));
          aiReviewedCount++;
          console.log(`   ✨ ${course.name} (${course.id}) -> tags:[${reviewed.tags.join(', ')}] | architect:"${reviewed.architect}" (${reviewed.architectType || '-'}${reviewed.isWorldMaster ? ', 거장' : ''})`);
        }
        await sleep(650);
      }
    } else {
      console.log('ℹ️ 모든 코스가 이미 AI 검토 완료 상태입니다.');
    }
  } else if (!GEMINI_API_KEY) {
    console.log('ℹ️ GEMINI_API_KEY가 설정되지 않아 AI 검토를 건너뜁니다.');
  }

  tagsDb.updatedAt = new Date().toISOString().slice(0, 10);
  await fs.writeFile(DATA_FILE, JSON.stringify(mergedCourses), 'utf-8');
  await fs.writeFile(TAGS_FILE, JSON.stringify(tagsDb, null, 2), 'utf-8');
  console.log(`✅ 저장 완료! 총 ${mergedCourses.length}개 코스 (신규 ${newCourses.length} · 타수 갱신 ${gradeUpdated} · AI 검토 ${aiReviewedCount} · 태그 ${Object.keys(tagsDb.tags).length}종 · 설계가 ${Object.keys(tagsDb.architects).length}명)`);
}
        await sleep(650);
      }
    } else {
      console.log('ℹ️ 모든 코스가 이미 AI 검토 완료 상태입니다.');
    }
  } else if (!GEMINI_API_KEY) {
    console.log('ℹ️ GEMINI_API_KEY가 설정되지 않아 AI 검토를 건너뜁니다.');
  }

  tagsDb.updatedAt = new Date().toISOString().slice(0, 10);
  await fs.writeFile(DATA_FILE, JSON.stringify(mergedCourses), 'utf-8');
  await fs.writeFile(TAGS_FILE, JSON.stringify(tagsDb, null, 2), 'utf-8');
  console.log(`✅ 저장 완료! 총 ${mergedCourses.length}개 코스 (신규 ${newCourses.length} · 타수 갱신 ${gradeUpdated} · AI 검토 ${aiReviewedCount} · 태그 DB ${Object.keys(tagsDb.courses).length}개)`);
}

main().catch((err) => {
  console.error('❌ 주간 업데이트 실패:', err);
  process.exit(1);
});
