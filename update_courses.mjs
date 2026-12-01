/**
 * 골프존 주간 자동 업데이트 & Gemini AI 신규 코스 태깅 스크립트 (Node.js 20+, 무의존성)
 *
 * 주요 기능:
 * 1. 골프존 전체 코스 목록 조회 (/course/search/list)
 * 2. 기존 JSON과 비교해 신규 코스(또는 18홀 정보 누락 코스)만 18홀 실측 데이터 수집
 * 3. 전체 코스의 실력등급별 평균 타수(/grade/average) 주간 최신화
 * 4. 신규 코스 중 AI 미검수 코스에 한해 Gemini API(Google Search Grounding)로 투어·설계가 태그 자동 분류
 *    - 기존 표준 태그를 우선 사용하되, 검증된 공식 투어/대회/랭킹(예: LIV골프, 아시안투어, LET, 올림픽 등)은 신규 태그로 자동 확장
 * 5. 결과를 golfzon_courses_detailed.json에 저장
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_FILE = path.resolve(process.cwd(), 'golfzon_courses_detailed.json');
const GOLFZON_API_KEY = process.env.GOLFZON_API_KEY || 'c9IrBTgJG4zm5zkJ636xf23CL0defXAh';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

const BASE_URL = 'https://lobby.golfzon.com/v1/dotcom/courses';
const GZ_HEADERS = {
  'Apikey': GOLFZON_API_KEY,
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
};

// 기존 표준 태그 (일관성 유지를 위해 우선 사용)
const STANDARD_TAGS = [
  '메이저', 'PGA', 'LPGA', 'DP월드투어', 'JGTO', 'JLPGA',
  'KPGA', 'KLPGA', '세계 100대', '대한민국 베스트'
];

// 자주 나오는 변형 표기를 기존 표준 태그로 정규화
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
  if (!cleaned || cleaned.length > 16) return '';
  if (TAG_SYNONYMS[cleaned]) return TAG_SYNONYMS[cleaned];
  // 설계가 분류 전용 태그가 일반 tags에 중복 진입하는 것 방지
  if (['세계적인 거장 설계', '해외 유명 설계가', '국내 유명 설계가'].includes(cleaned)) return '';
  return cleaned;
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
 * Gemini API (Google Search Grounding)로 신규 코스의 투어·랭킹·설계가 자동 분류
 * - 기존 표준 태그를 우선 사용하되, 필요한 공식 투어/대회/랭킹 태그가 있으면 신규 태그 생성 허용
 */
async function classifyCourseWithGemini(course, knownTags) {
  if (!GEMINI_API_KEY) return null;

  if (course.region === '가상CC') {
    return { tags: [], architect: '', architectType: '', isWorldMaster: false, note: '', aiChecked: true };
  }

  const prompt = `당신은 골프 코스 데이터 분류 전문가입니다.
Google 검색을 사용해 아래 골프존 등록 코스의 공식 투어 개최 이력, 공신력 있는 코스 랭킹, 설계가를 확인하세요.

- 코스명: ${course.name}
- 지역: ${course.region}

분류 규칙:
1. 확실하게 검증된 사실만 포함하세요. 근거가 불확실하면 빈 배열/빈 문자열로 두세요.
2. tags 배열에는 먼저 아래 기존 표준 태그 중 해당하는 것을 우선 사용하세요:
   ${JSON.stringify(knownTags)}
3. 기존 목록에 없더라도 공신력 있는 주요 투어·국제대회·공식 랭킹(예: "LIV골프", "아시안투어", "LET", "올림픽", "라이더컵", "프레지던츠컵", "아시아 100대" 등) 개최/선정 이력이 확실하면 간결한 한글/영문 태그명(10자 이내, # 제외)으로 새 태그를 추가할 수 있습니다. 단, 지역명·단순 수식어(예: 명문, 오션뷰, 산악형 등)는 태그로 넣지 마세요.
4. architectType은 설계가가 해외 유명 설계가면 "foreign", 국내 유명 설계가면 "domestic", 알 수 없으면 ""로 설정하세요.
5. isWorldMaster는 올드 톰 모리스, 알리스터 매켄지, 해리 콜트, 피트 다이, 잭 니클라우스, 톰 파지오, 카일 필립스, 로버트 트렌트 존스, 빌 쿠어 & 벤 크렌쇼 등 세계적 거장 설계가일 때만 true로 설정하세요.
6. 반드시 아래 JSON 형식만 출력하고 다른 설명은 붙이지 마세요:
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
      aiChecked: true
    };
  } catch (err) {
    console.warn(`⚠️ AI 태깅 실패 (${course.name}):`, err.message);
    return null;
  }
}

async function main() {
  console.log('🚀 골프존 코스 DB 주간 자동 업데이트를 시작합니다...');
  const existingMap = await loadExistingCourses();
  console.log(`📦 기존 DB 로드 완료: ${existingMap.size}개 코스`);

  const latestList = await fetchCourseList();
  if (latestList.length === 0) {
    throw new Error('골프존 API에서 코스 목록을 가져오지 못했습니다. 기존 파일을 유지합니다.');
  }
  console.log(`📋 최신 목록 수집 완료: ${latestList.length}개 코스`);

  const mergedCourses = [];
  const newCourses = [];
  const needHoleFetch = [];
  const knownTagSet = new Set(STANDARD_TAGS);

  for (const latest of latestList) {
    const prev = existingMap.get(latest.id);
    if (prev) {
      if (Array.isArray(prev.accolade?.tags)) {
        prev.accolade.tags.forEach((t) => {
          const clean = sanitizeTag(t);
          if (clean) knownTagSet.add(clean);
        });
      }
      const merged = {
        ...prev,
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

  let aiTaggedCount = 0;
  if (GEMINI_API_KEY && newCourses.length > 0) {
    const aiTargets = newCourses.filter((c) => !c.accolade?.aiChecked).slice(0, 20);
    console.log(`🤖 신규 코스 ${aiTargets.length}개에 대해 Gemini AI 자동 태깅 시작...`);
    for (const course of aiTargets) {
      const accolade = await classifyCourseWithGemini(course, Array.from(knownTagSet));
      if (accolade) {
        course.accolade = accolade;
        accolade.tags.forEach((t) => knownTagSet.add(t));
        aiTaggedCount++;
        console.log(`   ✨ ${course.name} -> tags:[${accolade.tags.join(', ')}], architect:"${accolade.architect}"`);
      }
      await sleep(600);
    }
  } else if (!GEMINI_API_KEY && newCourses.length > 0) {
    console.log('ℹ️ GEMINI_API_KEY가 설정되지 않아 신규 코스 AI 태깅을 건너뜁니다.');
  }

  await fs.writeFile(DATA_FILE, JSON.stringify(mergedCourses), 'utf-8');
  console.log(`✅ 저장 완료! 총 ${mergedCourses.length}개 코스 (신규 ${newCourses.length} · 타수 갱신 ${gradeUpdated} · AI 태깅 ${aiTaggedCount})`);
}

main().catch((err) => {
  console.error('❌ 주간 업데이트 실패:', err);
  process.exit(1);
});