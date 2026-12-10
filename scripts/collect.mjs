// 보건의료 제도 모니터 - 뉴스 수집 스크립트 (GitHub Actions에서 실행)
// - 검색어 목록은 index.html 의 `const CATS = [...]` 를 그대로 읽어 씁니다 (한 곳만 고치면 됨).
// - Google 뉴스 RSS를 검색해 data/feed.json 에 합쳐 저장합니다 (최신 400건 유지).
// - 복지부·심평원·건보공단 공지사항 목록도 함께 읽어 '실무 정보'(q: "notice")로 저장합니다.
// - 복지부 보도자료(q: "press")·고시/지침 게시판도 정부 원문으로 직접 읽습니다 (2026-12-03 보완: 건정심 결정 원문 누락 방지).
// - ANTHROPIC_API_KEY 가 설정돼 있으면 Claude로 상단 요약(data/brief.json)을 새로 만듭니다.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FEED = path.join(ROOT, "data", "feed.json");
const BRIEF = path.join(ROOT, "data", "brief.json");
const KEEP = 400;
const LEGACY = { fee2: "fee", hira2: "hira" };

// ---------- 검색어: index.html 에서 읽기 ----------
async function loadCats() {
  const html = await fs.readFile(path.join(ROOT, "index.html"), "utf8");
  const m = /const CATS = (\[[\s\S]*?\n\]);/.exec(html);
  if (!m) throw new Error("index.html 에서 CATS 목록을 찾지 못했습니다");
  return Function(`"use strict"; return (${m[1]});`)();
}

// ---------- RSS ----------
function decodeEnt(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39|#x27);/g, (m, e) => ({ nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", "#x27": "'" }[e]))
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n))
    .trim();
}
const pad = (n) => String(n).padStart(2, "0");
function kstDate(d) {
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  return `${k.getUTCFullYear()}-${pad(k.getUTCMonth() + 1)}-${pad(k.getUTCDate())}`;
}
function parseRss(xml) {
  const out = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  const pick = (blk, tag) => {
    const r = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(blk);
    return r ? decodeEnt(r[1]) : "";
  };
  let m;
  while ((m = re.exec(xml)) && out.length < 15) {
    const blk = m[1];
    const t = pick(blk, "title"), l = pick(blk, "link");
    if (!t || !/^https?:\/\//.test(l)) continue;
    const su = (/<source[^>]*url="([^"]*)"/.exec(blk) || [])[1] || "";
    const pd = new Date(pick(blk, "pubDate"));
    out.push({ t, l, s: pick(blk, "source"), su, d: isNaN(pd) ? "" : kstDate(pd) });
  }
  return out;
}
async function search(q) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(q + " when:30d")}&hl=ko&gl=KR&ceid=KR:ko`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (health-policy-monitor)" }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseRss(await res.text());
}

// ---------- 기관 공지사항 (실무 정보) ----------
// 각 기관 게시판 목록 HTML에서 제목·날짜·링크를 읽습니다. 사이트 구조가 바뀌면 이 부분만 고치면 됩니다.
const NOISE = /채용|기간제|파견근무|합격자|면접|인턴|공무직|직원 모집|근로자|개인정보 목적 외 이용|당첨자|이벤트|경품|공모전|당선작|대학수학능력|수능/;
const stripTags = (s) => decodeEnt(String(s || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
// 보건의료·건강보험 관련 글만 남기는 필터 (복지부 보도자료·고시 게시판은 연금·아동 등도 섞여 있음)
const HEALTH_RE = /건강|건정심|수가|의료|요양|진료|병원|의원|약제|약국|의약품|심평원|건보|공단|비대면|간호|보건|검체|급여|만성질환|고혈압|당뇨|필수의료|의사|전공의|의대|환자|질병|감염|백신|예방접종|응급|분만|치료|암|정신|재활|통합돌봄|돌봄|간병|포괄수가|도수치료|청구|주치의|상급종합|헬스|바이오|AI|금연|흡연|음주|협진|한의|치과|약사|의료인|면허/;
// '보건복지부'라는 부처 이름 자체에 '보건'이 들어 있어 모든 글이 걸리므로 부처명은 빼고 검사
const HEALTH = { test: (t) => HEALTH_RE.test(String(t || "").replace(/보건복지부|복지부/g, "")) };
// 복지부 게시판 공통 목록 파서 (보도자료·고시/지침 게시판)
function mohwRows(html){
  const out = [];
  for (const tr of html.split(/<tr[\s>]/).slice(1)){
    const a = /<a href="(\/board\.es\?[^"]*act=view[^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(tr);
    const d = /data-label="등록일">\s*(\d{4}-\d{2}-\d{2})/.exec(tr);
    if (!a || !d) continue;
    out.push({ t: stripTags(a[2].replace(/<span class="sr_only">[^<]*<\/span>/g, "")), d: d[1], l: "https://www.mohw.go.kr" + decodeEnt(a[1]) });
  }
  return out;
}
// 복지부 사진 게시판(포토뉴스·현장앨범) 목록 파서
function mohwGallery(html){
  const out = [];
  for (const li of html.split(/<li[\s>]/).slice(1)){
    const a = /<a href="(\/gallery\.es\?[^"]*act=view[^"]*)"/.exec(li);
    const t = /<strong class="title">([\s\S]*?)<\/strong>/.exec(li);
    const d = /(\d{4}-\d{2}-\d{2})/.exec(li);
    if (!a || !t || !d) continue;
    out.push({ t: stripTags(t[1].replace(/<span class="sr_only">[^<]*<\/span>/g, "")), d: d[1], l: "https://www.mohw.go.kr" + decodeEnt(a[1]).replace(/&(vlist_no_npage|keyField|orderby)=[^&]*/g, "") });
  }
  return out;
}
// 복지부 법률/시행령/시행규칙 공포 목록 (원문 링크는 국가법령정보센터)
function mohwLaw(html){
  const out = [];
  for (const tr of html.split(/<tr[\s>]/).slice(1)){
    const a = /<a href="([^"]+)"[^>]*class="txt_title"[^>]*>([\s\S]*?)<\/a>/.exec(tr);
    const no = /data-label="공포번호">([^<]*)</.exec(tr);
    const d = /data-label="공포일자">[\s\S]*?(\d{4}-\d{2}-\d{2})/.exec(tr);
    const ef = /data-label="시행일">[\s\S]*?(\d{4}-\d{2}-\d{2})/.exec(tr);
    if (!a || !d) continue;
    out.push({ t: `[공포] ${stripTags(a[2])}${no ? ` (${no[1].trim()})` : ""}${ef ? ` · 시행 ${ef[1]}` : ""}`, d: d[1], l: decodeEnt(a[1]) });
  }
  return out;
}
// 국민참여입법센터: 보건복지부 소관 입법예고 목록
function lawmakingRows(html){
  const out = [];
  for (const tr of html.split(/<tr[\s>]/).slice(1)){
    const a = /<a href="(\/gcom\/ogLmPp\/\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(tr);
    const p = /data-th="입법의견 접수기간">\s*<p>\s*(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?\s*<\/p>\s*<p>\s*~?\s*([\d.\s]+)<\/p>/.exec(tr);
    if (!a || !p) continue;
    const d = `${p[1]}-${pad(p[2])}-${pad(p[3])}`;
    out.push({ t: `[입법예고] ${stripTags(a[2]).replace(/\s*입법예고$/, "")} (의견 ~${p[4].replace(/\s+/g, "").replace(/\.$/, "")})`, d, l: "https://opinion.lawmaking.go.kr" + decodeEnt(a[1]).replace(/&pageIndex=\d+/, "") });
  }
  return out;
}
// 복지부 공지사항 (분류가 '채용'인 글 제외)
function mohwNoticeRows(html){
  const out = [];
  for (const tr of html.split(/<tr[\s>]/).slice(1)) {
    const cat = /data-label="분류">([^<]*)</.exec(tr);
    if (cat && /채용/.test(cat[1])) continue;
    out.push(...mohwRows("<tr>" + tr));
  }
  return out;
}

// ---------- 보건복지부 게시판 전수 점검 (누락 방지) ----------
// 복지부 사이트는 '최종 검증 기준'이므로 관련 게시판을 모두 읽어 data/mohw.json 에 따로 보관한다 (뉴스 400건 한도와 무관).
// 지난번에 읽은 마지막 글이 나올 때까지 다음 쪽을 더 읽어, 하루에 글이 많이 올라와도 빠지지 않게 한다.
// 같은 글을 찾지 못하고 최대 쪽수에 닿으면 gap(누락 의심)으로 기록해 화면에 경고한다.
// feed: 뉴스 피드에도 넣을 때의 분류(q)와 출처 이름(s). health: true 이면 보건의료 관련 제목만 피드에 넣는다(전체는 mohw.json 에 남음).
const MOHW = "https://www.mohw.go.kr";
const MOHW_BOARDS = [
  { k: "press",   name: "보도자료",            url: `${MOHW}/board.es?mid=a10503010100&bid=0027`, parse: mohwRows,        q: "press",  s: "보건복지부",           health: true },
  { k: "explain", name: "보도설명·해명",        url: `${MOHW}/board.es?mid=a10504000000&bid=0030`, parse: mohwRows,        q: "press",  s: "보건복지부",           health: true },
  { k: "notice",  name: "공지사항",            url: `${MOHW}/board.es?mid=a10501010100&bid=0003`, parse: mohwNoticeRows,  q: "notice", s: "보건복지부" },
  { k: "gosi",    name: "훈령·예규·고시·지침",   url: `${MOHW}/board.es?mid=a10409020000&bid=0026`, parse: mohwRows,        q: "notice", s: "보건복지부(고시·지침)" },
  { k: "law",     name: "법률·시행령·시행규칙 공포", url: `${MOHW}/law.es?mid=a10409010000`,          parse: mohwLaw,         q: "notice", s: "보건복지부(법령·입법예고)", onePage: true },
  { k: "ipbup",   name: "입법예고(국민참여입법센터)", url: "https://opinion.lawmaking.go.kr/gcom/ogLmPp?cptOfiOrgCd=1352000&isOgYn=Y", pageParam: "pageIndex", parse: lawmakingRows, q: "notice", s: "보건복지부(법령·입법예고)" },
  { k: "survey",  name: "현지조사 사전예고",     url: `${MOHW}/board.es?mid=a10506020000&bid=0029`, parse: mohwRows,        q: "notice", s: "보건복지부" },
  { k: "photo",   name: "포토뉴스",            url: `${MOHW}/gallery.es?mid=a10505000000&bid=0003`, parse: mohwGallery,   q: "press",  s: "보건복지부",           health: true },
  { k: "album",   name: "현장앨범(장·차관)",     url: `${MOHW}/gallery.es?mid=a10607030000&bid=0003&cg_code=C03`, parse: mohwGallery, q: "press", s: "보건복지부", health: true },
];
const MOHW_FILE = path.join(ROOT, "data", "mohw.json");
const MOHW_MAX_PAGES = 6, MOHW_KEEP_DAYS = 180;
const mohwId = (l) => (/list_no=(\d+)/.exec(l) || /MST=(\d+)/.exec(l) || /ogLmPp\/(\d+)/.exec(l) || [])[1] || l;
async function getHtml(url) {
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (health-policy-monitor)" }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
async function scanMohw(prevArchive) {
  const known = new Set((prevArchive.items || []).map((r) => `${r.b}:${r.id}`));
  const boards = {}, rows = [];
  for (const b of MOHW_BOARDS) {
    const firstRun = !(prevArchive.items || []).some((r) => r.b === b.k);   // 이 게시판을 처음 읽는 경우
    const info = { name: b.name, url: b.url, checkedAt: new Date().toISOString(), ok: false, pages: 0, scanned: 0, added: 0, newest: "", gap: false, err: "" };
    try {
      let overlap = false;
      for (let p = 1; p <= (b.onePage ? 1 : MOHW_MAX_PAGES); p++) {
        const url = p === 1 ? b.url : `${b.url}&${b.pageParam || "nPage"}=${p}`;
        const list = b.parse(await getHtml(url));
        info.pages = p;
        if (!list.length) { if (p === 1) throw new Error("목록을 읽지 못함(사이트 구조 변경 가능)"); break; }
        for (const r of list) {
          const id = mohwId(r.l);
          info.scanned++;
          if (r.d > info.newest) info.newest = r.d;
          if (known.has(`${b.k}:${id}`)) { overlap = true; continue; }
          known.add(`${b.k}:${id}`); info.added++;
          rows.push({ b: b.k, id, t: r.t, d: r.d, l: r.l, h: HEALTH.test(r.t) ? 1 : 0, at: kstDate(new Date()) });
        }
        if (overlap || (firstRun && p >= 2)) break;   // 지난번 읽은 글까지 닿았으면 그만 (처음 실행은 2쪽)
        await new Promise((r) => setTimeout(r, 500));
      }
      // 지난 기록이 있는데 최대 쪽수까지 읽어도 겹치는 글이 없으면 그 사이에 글이 너무 많았던 것 → 누락 의심
      info.gap = !firstRun && !b.onePage && !overlap && info.pages >= MOHW_MAX_PAGES;
      info.ok = true;
      console.log(`OK  [복지부] ${b.name}: ${info.pages}쪽 ${info.scanned}건 읽음, 새 글 ${info.added}건${info.gap ? " ⚠ 누락 의심" : ""}`);
    } catch (e) {
      info.err = e.message;
      console.log(`ERR [복지부] ${b.name}: ${e.message}`);
    }
    boards[b.k] = info;
  }
  const cutoff = kstDate(new Date(Date.now() - MOHW_KEEP_DAYS * 864e5));
  const items = rows.concat(prevArchive.items || []).filter((r) => r.d >= cutoff).sort((a, b) => b.d.localeCompare(a.d) || String(b.id).localeCompare(String(a.id)));
  return { updatedAt: new Date().toISOString(), boards, items };
}
// mohw.json 항목 → 뉴스 피드 행 (보도자료·사진은 보건의료 관련만, 고시·법령·공지는 전부)
function mohwToFeed(archive, days = 60) {
  const since = kstDate(new Date(Date.now() - days * 864e5));
  const byKey = Object.fromEntries(MOHW_BOARDS.map((b) => [b.k, b]));
  return archive.items.filter((r) => r.d >= since && byKey[r.b] && (!byKey[r.b].health || r.h) && !NOISE.test(r.t))
    .map((r) => ({ q: byKey[r.b].q, t: r.t, s: byKey[r.b].s, su: "https://www.mohw.go.kr", d: r.d, l: r.l }));
}

// 한국보건의료정보원(KHIS): 비대면진료 중개매체 신고 접수·인증 평가 위탁 기관 (공지사항·보도자료 게시판)
function khisRows(html){
  const out = [];
  for (const tr of html.split(/<tr[\s>]/).slice(1)){
    const a = /<a href="(\/board\.es\?[^"]*act=view[^"]*)"[^>]*title="([^"]*)"/.exec(tr);
    const d = /등록일<\/span>\s*(\d{4})\/(\d{2})\/(\d{2})/.exec(tr);
    if (!a || !d) continue;
    out.push({ t: decodeEnt(a[2]).trim(), d: `${d[1]}-${d[2]}-${d[3]}`, l: "https://www.khis.kr" + decodeEnt(a[1]).replace(/&tag=&nPage=\d+/, "") });
  }
  return out;
}
const KHIS_KEEP = /비대면|중개|전자처방|진료정보|PHR|나의건강기록/;
// 보건의료정보원 '중개매체 신고·인증 안내' 페이지: 신고 서식이 '준비 중'에서 바뀌는지 매일 확인
const KHIS_BROKER = "https://www.khis.kr/menu.es?mid=a10220020000";
async function checkKhisBroker(prev) {
  const html = await getHtml(KHIS_BROKER);
  const text = stripTags(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " "));
  const i = text.indexOf("비대면진료 중개매체 신고·인증 안내");
  const body = i >= 0 ? text.slice(i, i + 6000) : text.slice(0, 6000);
  let hash = 0; for (const ch of body) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  const now = new Date().toISOString();
  const changed = prev && prev.hash !== undefined && prev.hash !== hash;
  return { checkedAt: now, ready: !/신고 서식\s*준비 중/.test(body), hash, changedAt: changed ? now : (prev && prev.changedAt) || "" };
}

const NOTICE_SOURCES = [
  { org: "한국보건의료정보원", su: "https://www.khis.kr", url: "https://www.khis.kr/board.es?mid=a10301000000&bid=0001", parse: khisRows, keep: KHIS_KEEP },
  { org: "한국보건의료정보원", su: "https://www.khis.kr", url: "https://www.khis.kr/board.es?mid=a10315000000&bid=0038", parse: khisRows, keep: KHIS_KEEP },
  {
    org: "건강보험심사평가원", su: "https://www.hira.or.kr", url: "https://www.hira.or.kr/bbsDummy.do?pgmid=HIRAA020002000100",
    parse(html) {
      const out = [];
      for (const tr of html.split(/<tr[\s>]/).slice(1)) {
        const a = /class="col-tit"[^>]*>\s*<a href="([^"]*brdBltNo=\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/.exec(tr);
        const d = /class="col-date">\s*(\d{4}-\d{2}-\d{2})/.exec(tr);
        if (!a || !d) continue;
        out.push({ t: stripTags(a[2]), d: d[1], l: "https://www.hira.or.kr/bbsDummy.do" + decodeEnt(a[1]) });
      }
      return out;
    },
  },
  {
    org: "국민건강보험공단", su: "https://www.nhis.or.kr", url: "https://www.nhis.or.kr/nhis/together/wbhaea01000m01.do",
    parse(html) {
      const out = [];
      for (const tr of html.split(/<tr[\s>]/).slice(1)) {
        const a = /<a href="(\?mode=view[^"]*articleNo=\d+[^"]*)"[^>]*title="([^"]*)"/.exec(tr);
        const d = /(\d{4})\.(\d{2})\.(\d{2})/.exec(tr.replace(/<a[\s\S]*?<\/a>/g, ""));
        if (!a || !d) continue;
        out.push({ t: decodeEnt(a[2]).replace(/\s*자세히 보기\s*$/, "").trim(), d: `${d[1]}-${d[2]}-${d[3]}`, l: "https://www.nhis.or.kr/nhis/together/wbhaea01000m01.do" + decodeEnt(a[1]).replace(/&article\.offset=\d+&articleLimit=\d+/, "") });
      }
      return out;
    },
  },
];
async function fetchNotices(src) {
  const all = [];
  for (let p = 1; p <= (src.pages || 1); p++) {
    const url = p === 1 ? src.url : `${src.url}&nPage=${p}`;
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (health-policy-monitor)" }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    all.push(...src.parse(await res.text()));
  }
  if (!all.length) throw new Error("목록을 읽지 못함(사이트 구조 변경 가능)");
  const rows = all.filter((r) => r.t && !NOISE.test(r.t) && (!src.keep || src.keep.test(r.t))).slice(0, src.max || 15);
  return rows.map((r) => ({ ...r, q: src.q || "notice", s: src.org, su: src.su }));
}

// ---------- 병합 (페이지의 normalize 와 같은 기준) ----------
function cleanTitle(t, s) {
  t = t || "";
  const suf = " - " + (s || "");
  return s && t.endsWith(suf) ? t.slice(0, -suf.length) : t;
}
function merge(rows) {
  const seen = new Map();
  for (const r of rows) {
    const title = cleanTitle(r.t, r.s);
    const key = title.replace(/\s+/g, "");
    if (!title || seen.has(key)) continue;
    seen.set(key, { q: LEGACY[r.q] || r.q, t: r.t, s: r.s || "", su: r.su || "", d: r.d || "", l: r.l || "" });
  }
  return [...seen.values()].sort((a, b) => b.d.localeCompare(a.d)).slice(0, KEEP);
}
const idOf = (r) => cleanTitle(r.t, r.s).replace(/\s+/g, "").slice(0, 60);

// ---------- 요약 (선택) ----------
async function summarize(items, catKeys) {
  if (!process.env.ANTHROPIC_API_KEY) { console.log("ANTHROPIC_API_KEY 없음: 요약은 건너뜁니다."); return null; }
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic();
  const top = items.slice(0, 90).map((r) => ({ id: idOf(r), d: r.d, cat: r.q, src: r.s, title: cleanTitle(r.t, r.s) }));
  const html = await fs.readFile(path.join(ROOT, "index.html"), "utf8");
  const profile = (/const SERVICE_PROFILE = "([^"]*)"/.exec(html) || [])[1] || "만성질환 관리 서비스";
  const prompt = `당신은 한국 보건의료 정책 모니터링 담당자입니다. 아래는 오늘 수집한 뉴스·기관 공지 제목 목록(JSON)입니다.
목적: 국가사업·의료 법령·건강보험 제도 변경이 (1) 현장 의료기관과 (2) 우리 서비스에 미치는 영향을 파악해 선제적으로 대응하는 것입니다.
우리 서비스: ${profile}
의료기관 운영·보험청구와 우리 서비스에 영향이 큰 사안 6~8개를 골라 한국어로 요약하세요. 각 사안마다 clinic(현장 의료기관 영향 1문장), service(우리 서비스 영향 1문장, 관련 없으면 "직접 영향 낮음"), action(지금 준비할 대응 1문장)을 쓰세요.
규칙:
- 제목 목록에 근거가 있는 내용만 쓰고, 추측하지 마세요. 수치는 제목에 있는 그대로만 쓰세요.
- 기사 간 수치가 다르면 status를 "conflict"로 하고 body에 어느 부분이 다른지 적으세요.
- status: 정부 기관(보건복지부, 정책브리핑, 건보공단, 심평원) 보도가 근거에 있으면 "gov", 서로 다른 출처 2곳 이상이면 "cross", 하나뿐이면 "single".
- 최종 검증 기준은 보건복지부 원문입니다. src가 '보건복지부'로 시작하는 항목(보도자료·고시·법령·입법예고)이 있는 사안은 반드시 그 id를 refs 첫 번째에 넣고, '확정·의결·시행' 같은 단정 표현은 복지부 원문이 있을 때만 쓰세요. 복지부 원문이 없으면 body 끝에 "(복지부 원문 미확인)"을 붙이세요.
- 2027년 수가·보험료·청구 변경, 건강보험정책심의위원회 의결, 제도 개편, 비대면진료, 만성질환 제도, 검체검사 위·수탁 고시, 복지부 제도 변경, 협회(병협·의협·간협·약사회·의료기사)의 의견·성명을 우선하세요.
- 주의: '일차의료 만성질환관리(만관제·통합관리료, 복지부 수가)', '고혈압·당뇨병 등록관리사업(질병관리청·지자체, 통합관리센터)', '만성질환관리료(의원 수가 항목)'는 서로 다른 제도입니다. 한 사안에 섞어 쓰지 말고, 어느 제도인지 제목으로 분명하지 않으면 cats를 "chronic_etc"로 두세요.
- refs에는 근거 기사 id를 1~4개 넣으세요.
출력은 JSON 객체 하나만, 다른 글 없이: {"points":[{"title":"한 줄 제목","body":"2~3문장","clinic":"1문장","service":"1문장","action":"1문장","status":"gov|cross|single|conflict","cats":["${catKeys.join("|")}"],"refs":["id"]}]}

[기사 목록]
${JSON.stringify(top)}`;

  // Claude Opus 5.5 + 서버 측 거절 대비(fallbacks: "default"): 안전 분류로 거절되면 API가 다른 모델로 이어서 답합니다.
  const response = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low" },
    messages: [{ role: "user", content: prompt }],
  });
  if (response.stop_reason === "refusal") { console.log("요약 요청이 거절됐습니다:", response.stop_details?.category); return null; }
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b < a) { console.log("요약 응답에서 JSON을 찾지 못했습니다."); return null; }
  const out = JSON.parse(text.slice(a, b + 1));
  if (!Array.isArray(out.points)) return null;
  return {
    by: "refresh",
    updatedAt: new Date().toISOString(),
    points: out.points.slice(0, 8).map((p) => ({
      title: String(p.title || ""), body: String(p.body || ""),
      clinic: String(p.clinic || ""), service: String(p.service || ""), action: String(p.action || ""),
      status: ["gov", "cross", "single", "conflict"].includes(p.status) ? p.status : "single",
      cats: (p.cats || []).map(String).slice(0, 3), refs: (p.refs || []).map(String).slice(0, 4),
    })),
  };
}

// ---------- 실행 ----------
const cats = await loadCats();
const jobs = cats.flatMap((c) => (c.q || []).map((q) => ({ k: c.k, q })));
let prev = [];
try { prev = JSON.parse(await fs.readFile(FEED, "utf8")).items || []; } catch { console.log("기존 feed.json 없음: 새로 만듭니다."); }

const raw = [], errors = [];
for (const j of jobs) {
  try {
    const rows = await search(j.q);
    rows.forEach((r) => raw.push({ ...r, q: j.k }));
    console.log(`OK  ${String(rows.length).padStart(2)}건  ${j.q}`);
  } catch (e) {
    errors.push(`${j.q} → ${e.message}`);
    console.log(`ERR ${j.q}: ${e.message}`);
  }
  await new Promise((r) => setTimeout(r, 800)); // 검색 간격
}
// 보건복지부 게시판 전수 점검 → data/mohw.json (+ 뉴스 피드에도 반영)
let mohwPrev = { items: [] };
try { mohwPrev = JSON.parse(await fs.readFile(MOHW_FILE, "utf8")); } catch { console.log("mohw.json 없음: 처음부터 점검합니다."); }
let mohwArchive = null;
try {
  mohwArchive = await scanMohw(mohwPrev);
  mohwArchive.pages = mohwPrev.pages || {};
  try {
    const kb = await checkKhisBroker(mohwArchive.pages.khis_broker);
    mohwArchive.pages.khis_broker = kb;
    console.log(`OK  [보건의료정보원] 중개매체 신고·인증 안내: 서식 ${kb.ready ? "공개됨" : "준비 중"}${kb.changedAt ? " · 변경 " + kb.changedAt : ""}`);
  } catch (e) { errors.push(`[보건의료정보원] 중개매체 안내 → ${e.message}`); }
  await fs.mkdir(path.dirname(MOHW_FILE), { recursive: true });
  await fs.writeFile(MOHW_FILE, JSON.stringify(mohwArchive));
  mohwToFeed(mohwArchive).forEach((r) => raw.push(r));
  const bad = Object.values(mohwArchive.boards).filter((x) => !x.ok || x.gap);
  bad.forEach((x) => errors.push(`[복지부] ${x.name} → ${x.err || "누락 의심(읽은 범위 밖에 글이 더 있음)"}`));
  console.log(`복지부 원문 보관 ${mohwArchive.items.length}건 (점검 실패·누락 의심 ${bad.length}곳)`);
} catch (e) {
  errors.push(`[복지부] 전수 점검 실패 → ${e.message}`);
  console.log("복지부 점검 실패:", e.message);
}
for (const src of NOTICE_SOURCES) {
  try {
    const rows = await fetchNotices(src);
    rows.forEach((r) => raw.push(r));
    console.log(`OK  ${String(rows.length).padStart(2)}건  [공지] ${src.org}`);
  } catch (e) {
    errors.push(`[공지] ${src.org} → ${e.message}`);
    console.log(`ERR [공지] ${src.org}: ${e.message}`);
  }
}
if (!raw.length) {
  console.error("모든 검색이 실패했습니다. 기존 데이터는 그대로 둡니다.");
  process.exit(1);
}
const items = merge(raw.concat(prev));
const source = process.env.GITHUB_EVENT_NAME === "workflow_dispatch" ? "manual" : "auto";
await fs.mkdir(path.dirname(FEED), { recursive: true });
await fs.writeFile(FEED, JSON.stringify({ items, updatedAt: new Date().toISOString(), source, queries: jobs.length, failed: errors.length, errors: errors.slice(0, 5) }, null, 1));
console.log(`저장: 새 기사 ${raw.length}건 → 보관 ${items.length}건 (검색 실패 ${errors.length}개)`);

try {
  const brief = await summarize(items, cats.map((c) => c.k));
  if (brief) { await fs.writeFile(BRIEF, JSON.stringify(brief, null, 1)); console.log(`요약 ${brief.points.length}개 저장`); }
} catch (e) {
  console.log("요약 실패(기사 수집은 저장됨):", e.message);
}
