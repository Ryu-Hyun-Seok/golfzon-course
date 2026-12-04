/**
 * 골프존 코스 실측 데이터 주간 수집 스크립트 (Node.js 20+, 무의존성)
 *
 * 역할 (태그 분류와 완전 분리):
 * 1. 골프존 전체 코스 목록 조회 (/course/search/list)
 * 2. 신규 코스 및 18홀 누락 코스의 18홀 실측 데이터 수집 (/details/hole-info)
 * 3. 전체 코스의 실력등급별 평균 타수 주간 최신화 (/grade/average)
 * 4. 결과를 golfzon_courses_detailed.json에 저장
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import dns from 'node:dns';
import https from 'node:https';

// GitHub Actions(Linux)에서 IPv6 우선 시도로 인한 10초 연결 타임아웃 방지
dns.setDefaultResultOrder('ipv4first');

const DATA_FILE = path.resolve(process.cwd(), 'golfzon_courses_detailed.json');
const GOLFZON_API_KEY = process.env.GOLFZON_API_KEY || 'c9IrBTgJG4zm5zkJ636xf23CL0defXAh';
const BASE_URL = 'https://lobby.golfzon.com/v1/dotcom/courses';

const GZ_HEADERS = {
  'Apikey': GOLFZON_API_KEY,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8',
  'Origin': 'https://www.golfzon.com',
  'Referer': 'https://www.golfzon.com/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function httpsGetJson(url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: GZ_HEADERS, family: 4, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          resolve({ ok: false, status: res.statusCode, data: null });
          return;
        }
        try {
          resolve({ ok: true, status: res.statusCode, data: JSON.parse(body) });
        } catch (parseErr) {
          reject(new Error(`JSON 파싱 실패: ${parseErr.message}`));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`HTTPS_TIMEOUT_${timeoutMs}ms`)));
    req.on('error', reject);
  });
}

async function golfzonFetchJson(url, label = 'API', maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: GZ_HEADERS,
        signal: AbortSignal.timeout(20000)
      });
      if (!res.ok) return { ok: false, status: res.status, data: null };
      return { ok: true, status: res.status, data: await res.json() };
    } catch (fetchErr) {
      const cause = fetchErr?.cause ? (fetchErr.cause.code || fetchErr.cause.message || String(fetchErr.cause)) : fetchErr.name;
      console.warn(`⚠️ [${label}] fetch ${attempt}/${maxRetries} 실패: ${fetchErr.message} (${cause}) -> https(IPv4) 폴백 시도`);
      try {
        return await httpsGetJson(url, 20000);
      } catch (httpsErr) {
        lastErr = httpsErr;
        console.warn(`⚠️ [${label}] https 폴백 ${attempt}/${maxRetries} 실패: ${httpsErr?.code || httpsErr?.message}`);
      }
    }
    if (attempt < maxRetries) await sleep(2000 * attempt);
  }
  throw lastErr || new Error(`${label} 요청 실패`);
}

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

async function loadExistingCourses() {
  try {
    const text = await fs.readFile(DATA_FILE, 'utf-8');
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return new Map();
    const map = new Map();
    for (const c of parsed) {
      if (c && c.id != null) map.set(Number(c.id), c);
    }
    return map;
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('⚠️ 기존 JSON 로드 경고:', err.message);
    return new Map();
  }
}

async function fetchCourseList() {
  const courseMap = new Map();
  for (let page = 1; page <= 200; page++) {
    try {
      const url = `${BASE_URL}/course/search/list?page=${page}&softwareType=0&orderType=1&searchWord=&ciVersion=0&areaNo=0`;
      const res = await golfzonFetchJson(url, `목록 ${page}페이지`);
      if (!res.ok) {
        console.warn(`⚠️ ${page}페이지 HTTP ${res.status} — 목록 수집 종료`);
        break;
      }

      const items = res.data;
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
      console.warn(`⚠️ ${page}페이지 최종 조회 오류: ${err.message}`);
      break;
    }
  }
  return Array.from(courseMap.values());
}

async function fetchHoleDetails(courseId) {
  const res = await golfzonFetchJson(`${BASE_URL}/course/${courseId}/details/hole-info`, `18홀 ${courseId}`);
  if (!res.ok) return null;
  const rawGroups = Array.isArray(res.data?.holeInfoList) ? res.data.holeInfoList : [];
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
  const res = await golfzonFetchJson(`${BASE_URL}/course/${courseId}/grade/average`, `타수 ${courseId}`);
  if (!res.ok) return null;
  const gradeList = res.data;
  if (!Array.isArray(gradeList) || gradeList.length === 0) return null;

  const gradeAvg = {};
  for (const g of gradeList) {
    const hit = Number(g.avgHit);
    if (g.gradeCode && hit > 0) gradeAvg[g.gradeCode] = hit;
  }
  return Object.keys(gradeAvg).length > 0 ? gradeAvg : null;
}

async function fetchPopularTop10() {
  try {
    const res = await golfzonFetchJson(`${BASE_URL}/course/top10`, '인기 Top10');
    if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) return null;
    const rankMap = new Map();
    for (const item of res.data) {
      const id = Number(item.ciCode);
      const rank = Number(item.rank);
      if (id > 0 && rank >= 1 && rank <= 10) {
        rankMap.set(id, rank);
      }
    }
    return rankMap.size > 0 ? rankMap : null;
  } catch (err) {
    console.warn(`⚠️ 인기 Top10 조회 실패 (기존 순위 유지): ${err.message}`);
    return null;
  }
}

async function main() {
  console.log('🚀 골프존 코스 실측 DB 업데이트를 시작합니다...');
  const existingMap = await loadExistingCourses();
  console.log(`📦 기존 DB 로드 완료: ${existingMap.size}개 코스`);

  const latestList = await fetchCourseList();
  if (latestList.length === 0) {
    throw new Error('골프존 API에서 코스 목록을 가져오지 못했습니다. 기존 파일을 유지합니다.');
  }
  console.log(`📋 최신 목록 수집 완료: ${latestList.length}개 코스`);

  const popularRankMap = await fetchPopularTop10();
  if (popularRankMap) {
    console.log(`🔥 인기 Top 10 수집 완료: ${popularRankMap.size}개 코스`);
  }

  const mergedCourses = [];
  const newCourses = [];
  const needHoleFetch = [];

  for (const latest of latestList) {
    const prev = existingMap.get(latest.id);
    const courseObj = prev
      ? {
          ...prev,
          name: latest.name || prev.name,
          region: latest.region || prev.region,
          image: latest.image || prev.image || '',
          courseDiff: latest.courseDiff || prev.courseDiff || 0,
          greenDiff: latest.greenDiff || prev.greenDiff || 0
        }
      : { ...latest };

    if (popularRankMap) {
      const rank = popularRankMap.get(courseObj.id);
      if (rank) courseObj.popularRank = rank;
      else delete courseObj.popularRank;
    }

    if (prev) {
      if (!Array.isArray(courseObj.holeData) || courseObj.holeData.length === 0) {
        needHoleFetch.push(courseObj);
      }
    } else {
      newCourses.push(courseObj);
      needHoleFetch.push(courseObj);
    }
    mergedCourses.push(courseObj);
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
            if (course.tees.back.total > 0) course.totalDistance = course.tees.back.total;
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

  await fs.writeFile(DATA_FILE, JSON.stringify(mergedCourses), 'utf-8');
  console.log(`✅ golfzon_courses_detailed.json 저장 완료! 총 ${mergedCourses.length}개 코스 (신규 ${newCourses.length} · 타수 갱신 ${gradeUpdated})`);
}

main().catch((err) => {
  console.error('❌ 코스 DB 업데이트 실패:', err.message || err);
  process.exit(1);
});
