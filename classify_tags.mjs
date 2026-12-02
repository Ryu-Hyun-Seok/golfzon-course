/**
 * 골프존 코스 태그·설계가 AI 자동 분류 스크립트 (Node.js 20+, 무의존성)
 *
 * 역할:
 * - 골프존 API를 호출하지 않고, 이미 저장된 golfzon_courses_detailed.json만 읽어 처리
 * - Gemini API (Google Search Grounding)로 미검토 코스의 투어·랭킹 태그 및 설계가를 조사
 * - 정규화된 v2 스키마(태그별 코스 ID 목록 / 설계가별 코스 ID 목록 / 설계가 그룹 목록)로 course_tags.json에 저장
 * - manualVerified: true 또는 aiChecked: true인 코스는 덮어쓰지 않고 보존
 */

import fs from 'node:fs/promises';
import path from 'node:path';

const DATA_FILE = path.resolve(process.cwd(), 'golfzon_courses_detailed.json');
const TAGS_FILE = path.resolve(process.cwd(), 'course_tags.json');

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const MODEL_CANDIDATES = [
  ...(process.env.GEMINI_MODEL ? [process.env.GEMINI_MODEL] : []),
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash'
];
let activeModelIdx = 0;
let useSearchGrounding = process.env.USE_GOOGLE_SEARCH !== 'false';
const AI_BATCH_LIMIT = Math.max(1, Number(process.env.AI_BATCH_LIMIT || 30));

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

// 동일 투어·랭킹의 중복 표기만 통합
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

function sanitizeTag(raw) {
  const cleaned = String(raw || '').replace(/^#+/, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 18) return '';
  if (TAG_SYNONYMS[cleaned]) return TAG_SYNONYMS[cleaned];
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
 * 정규화된 v2 태그·설계가 DB에 단일 코스 분류 결과 반영
 */
function upsertNormalizedClassification(tagsDb, courseId, courseName, entry) {
  const idNum = Number(courseId);
  const idKey = String(idNum);
  if (!idNum) return;

  // 재분류 시 기존 연결 정리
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

  // 1) 태그별 소속 코스 ID 추가
  const cleanTags = Array.isArray(entry.tags)
    ? [...new Set(entry.tags.map(sanitizeTag).filter(Boolean))]
    : [];
  cleanTags.forEach((tag) => {
    if (!Array.isArray(tagsDb.tags[tag])) tagsDb.tags[tag] = [];
    if (!tagsDb.tags[tag].includes(idNum)) tagsDb.tags[tag].push(idNum);
  });

  // 2) 설계가별 소속 코스 ID & 설계가 그룹 목록 추가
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

  // 3) 코스 검토 메타 정보 기록
  tagsDb.courseMeta[idKey] = {
    name: courseName || entry.name || '',
    note: typeof entry.note === 'string' ? entry.note.trim().slice(0, 120) : '',
    aiChecked: Boolean(entry.aiChecked),
    aiCheckedAt: entry.aiCheckedAt || new Date().toISOString().slice(0, 10),
    ...(entry.manualVerified ? { manualVerified: true } : {})
  };
}

async function loadCoursesJson() {
  const text = await fs.readFile(DATA_FILE, 'utf-8');
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('golfzon_courses_detailed.json이 비어 있거나 올바른 배열 형식이 아닙니다.');
  }
  return parsed;
}

async function loadCourseTags() {
  const fallback = createEmptyTagsDb();
  try {
    const text = await fs.readFile(TAGS_FILE, 'utf-8');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return fallback;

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

    // 구버전(v1) 자동 마이그레이션
    if (parsed.courses && typeof parsed.courses === 'object') {
      Object.entries(parsed.courses).forEach(([idKey, entry]) => {
        upsertNormalizedClassification(fallback, Number(idKey), entry?.name || '', entry || {});
      });
    }
    return fallback;
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn('⚠️ 기존 course_tags.json 로드 경고:', err.message);
    }
    return fallback;
  }
}

/**
 * Gemini API로 단일 코스의 투어·랭킹 태그 및 설계가 조사
 * - 유료 키: Google Search Grounding 사용
 * - 무료 키(429 발생 시): 검색 도구 없이 모델 기본 지식(엄격 검증 모드)으로 자동 전환
 */
async function reviewCourseWithGemini(course, existingTags) {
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
아래 골프존 등록 코스의 실제 골프장 정보를 정확하게 검증하여 분류하세요.

- 코스명: ${course.name}
- 지역: ${course.region}

[검토 항목 및 엄격한 기준]
1. 설계가 조사:
   - 실제 골프장의 코스 설계가(또는 주요 리뉴얼 설계가)를 한글 이름으로 "architect"에 기입하세요.
   - 확실히 아는 사실이 아니면 절대 추측하지 말고 반드시 ""로 비워두세요.
   - "architectType":
     * 해외 설계가(또는 해외 설계회사)면 "foreign"
     * 국내 설계가(또는 국내 설계회사)면 "domestic"
     * 확인 불가면 ""
   - "isWorldMaster":
     * 골프 코스 설계 역사·국제적 평가상 세계적인 거장(World Master) 반열에 속하는 설계가일 때만 true, 아니면 false.

2. 공식 투어 · 국제대회 · 공신력 있는 랭킹 태그 ("tags"):
   - 기존 DB에서 사용 중인 태그 표기(참고용, 제한 목록 아님): ${JSON.stringify(existingTags)}
   - 위 태그와 같은 의미라면 표기를 통일해 사용하되, 확실히 검증된 공식 투어·국제대회·공신력 있는 랭킹이 있다면 간결한 명칭(15자 이내, # 제외)으로 추가하세요.
   - 지역명이나 주관적 수식어(예: 명문, 오션뷰, 산악형, 가성비 등)는 tags에 넣지 마세요.
   - 조금이라도 불확실하거나 애매한 투어 이력은 절대 추측하지 말고 빈 배열 []로 두세요.

3. 한 줄 요약 ("note"):
   - 확인된 설계가 및 주요 투어/랭킹 근거를 1줄(100자 이내)로 요약하세요. 확실한 특이사항이 없으면 "".

반드시 아래 JSON 객체만 출력하고 다른 설명이나 마크다운은 붙이지 마세요:
{"tags":[],"architect":"","architectType":"","isWorldMaster":false,"note":""}`;

  let rateLimitRetried = false;

  while (activeModelIdx < MODEL_CANDIDATES.length) {
    const currentModel = MODEL_CANDIDATES[activeModelIdx];
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

    const requestBody = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1 }
    };
    if (useSearchGrounding) {
      requestBody.tools = [{ google_search: {} }];
    }

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody)
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const shortErr = errBody.replace(/\s+/g, ' ').slice(0, 220);

        // 무료 티어에서 Google Search Grounding이 429로 차단된 경우 자동 해제 후 즉시 재시도
        if (res.status === 429 && useSearchGrounding) {
          useSearchGrounding = false;
          console.log('ℹ️ 무료 API 키에서는 Google Search Grounding이 제한(429)되므로, 일반 모델 호출(엄격 검증 모드)로 자동 전환합니다.');
          continue;
        }

        // 일반 호출에서 일시적 RPM 제한(429)이 걸린 경우 5초 대기 후 1회 재시도
        if (res.status === 429 && !rateLimitRetried) {
          rateLimitRetried = true;
          console.warn(`⏳ [${currentModel}] 분당 요청 제한(429) 감지 — 5초 대기 후 재시도합니다...`);
          await sleep(5000);
          continue;
        }

        console.warn(`⚠️ Gemini API 오류 [${currentModel}] (${course.name}): HTTP ${res.status} ${shortErr}`);
        if (res.status === 404 && activeModelIdx + 1 < MODEL_CANDIDATES.length) {
          activeModelIdx++;
          console.log(`🔄 사용 가능한 다음 모델(${MODEL_CANDIDATES[activeModelIdx]})로 자동 전환합니다...`);
          continue;
        }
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
      console.warn(`⚠️ AI 검토 실패 [${currentModel}] (${course.name}):`, err.message);
      return null;
    }
  }
  return null;
}

async function main() {
  console.log('🤖 golfzon_courses_detailed.json 기반 태그·설계가 AI 분류를 시작합니다...');

  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY 환경 변수가 설정되어 있지 않습니다. GitHub Secrets를 확인해 주세요.');
  }

  const courses = await loadCoursesJson();
  const tagsDb = await loadCourseTags();
  const existingTagSet = new Set([...tagsDb.tagOrder, ...Object.keys(tagsDb.tags)]);

  // 기존 golfzon_courses_detailed.json 안에 남아있던 accolade 데이터가 있으면 v2 DB로 자동 이관
  let migratedCount = 0;
  for (const c of courses) {
    const idKey = String(c.id);
    if (c.accolade && !tagsDb.courseMeta[idKey]) {
      upsertNormalizedClassification(tagsDb, c.id, c.name, c.accolade);
      if (Array.isArray(c.accolade.tags)) {
        c.accolade.tags.forEach((t) => {
          const clean = sanitizeTag(t);
          if (clean) existingTagSet.add(clean);
        });
      }
      migratedCount++;
    }
  }
  if (migratedCount > 0) {
    console.log(`🔄 기존 코스 JSON의 AI 결과 ${migratedCount}건을 course_tags.json으로 이관했습니다.`);
  }

  // 아직 검토되지 않은 코스만 선별 (manualVerified 또는 aiChecked는 보존)
  const unreviewed = courses.filter((c) => {
    const meta = tagsDb.courseMeta[String(c.id)];
    return !(meta?.manualVerified || meta?.aiChecked);
  });

  console.log(`📦 전체 코스: ${courses.length}개 · 미검토 코스: ${unreviewed.length}개 · 이번 실행 한도: ${AI_BATCH_LIMIT}개`);

  const targets = unreviewed.slice(0, AI_BATCH_LIMIT);
  let reviewedCount = 0;

  for (const course of targets) {
    const result = await reviewCourseWithGemini(course, Array.from(existingTagSet));
    if (result) {
      upsertNormalizedClassification(tagsDb, course.id, course.name, result);
      result.tags.forEach((t) => existingTagSet.add(t));
      reviewedCount++;
      console.log(`   ✨ [${reviewedCount}/${targets.length}] ${course.name} (${course.id}) -> tags:[${result.tags.join(', ')}] | architect:"${result.architect}" (${result.architectType || '-'}${result.isWorldMaster ? ', 거장' : ''})`);
    }
    await sleep(1500);
  }

  tagsDb.updatedAt = new Date().toISOString().slice(0, 10);
  await fs.writeFile(TAGS_FILE, JSON.stringify(tagsDb, null, 2), 'utf-8');

  const remaining = Math.max(0, unreviewed.length - reviewedCount);
  console.log(`✅ course_tags.json 저장 완료! 이번 검토: ${reviewedCount}개 · 남은 미검토: ${remaining}개 · 태그 ${Object.keys(tagsDb.tags).length}종 · 설계가 ${Object.keys(tagsDb.architects).length}명`);
}

main().catch((err) => {
  console.error('❌ 태그 분류 실패:', err.message || err);
  process.exit(1);
});
