const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const BASE_URL = "https://fc1.shinhanlife.co.kr:10043/colgism001m.msv";

const DRY_RUN = process.env.DRY_RUN === "1";
const CUSTOMER_TARGET_PER_USER = Number(process.env.CUSTOMER_COUNT || 10);
const SLOW_MO_MS = Number(process.env.SLOW_MO_MS || 0);
const LOGIN_MAX_ATTEMPTS = Number(process.env.LOGIN_MAX_ATTEMPTS || 2); // 락(3회) 방지: 기본 2회
const ONLY_CODE = safeStr(process.env.ONLY_CODE);
const ONLY_CODES = safeStr(process.env.ONLY_CODES);
const ONLY_NAMES = safeStr(process.env.ONLY_NAMES);
const ACCOUNT_LIMIT = Number(process.env.ACCOUNT_LIMIT || 0); // 0이면 전체
const PROBE_KEYPAD = process.env.PROBE_KEYPAD === "1";
const STOP_AFTER_LOGIN = process.env.STOP_AFTER_LOGIN === "1";
const WAIT_AFTER_LOGIN_MS = Number(process.env.WAIT_AFTER_LOGIN_MS || 0); // 로그인 후 수동 팝업 처리 대기
const USE_REAL_CHROME_PROFILE = process.env.USE_REAL_CHROME_PROFILE !== "0";  // 기본값: true
// IMPORTANT: Playwright persistent context must use a NON-default Chrome profile dir.
// We use a dedicated bot profile directory so site permissions ("항상 허용") persist.
const CHROME_USER_DATA_DIR = process.env.CHROME_USER_DATA_DIR || path.join(__dirname, ".chrome-profile");
const SKIP_PREFLIGHT = process.env.SKIP_PREFLIGHT === "1";
const INSTALL_PAGE_RETRIES = Number(process.env.INSTALL_PAGE_RETRIES || 3);
const INSTALL_PAGE_WAIT_MS = Number(process.env.INSTALL_PAGE_WAIT_MS || 3000);
const INSTALL_ASSIST = process.env.INSTALL_ASSIST === "1";
const INSTALL_ASSIST_WAIT_MS = Number(process.env.INSTALL_ASSIST_WAIT_MS || 10 * 60 * 1000); // default 10 min
const AUTO_ACCEPT_DIALOGS = process.env.AUTO_ACCEPT_DIALOGS !== "0"; // default on
const AUTO_CLOSE_POPUPS = process.env.AUTO_CLOSE_POPUPS === "1"; // default off (some flows legitimately open pages)
const ENABLE_55922_PROXY = process.env.ENABLE_55922_PROXY === "1";
// Some environments require --no-sandbox to keep Chromium stable.
// Default: enabled (set NO_SANDBOX=0 to disable)
const NO_SANDBOX = process.env.NO_SANDBOX !== "0";
const ARTIFACTS_DIR = path.join(__dirname, "artifacts");
const RESULTS_LOG_PATH = path.join(__dirname, "run-results.jsonl");

// Waiting strategy:
// - 로딩은 "조건(요소/프레임/상태)" 기반으로 충분히 기다리고
// - 불필요한 고정 sleep만 제거한다.
// timeout은 넉넉히 두되, 실패 시 artifacts에 스냅샷을 남겨 디버깅 가능하게 한다.
const STEP_TIMEOUT_MS = Number(process.env.STEP_TIMEOUT_MS || 60000);
const ACTION_TIMEOUT_MS = Number(process.env.ACTION_TIMEOUT_MS || 15000);

function tsForFile() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${yyyy}${mm}${dd}_${hh}${mi}${ss}_${ms}`;
}

async function debugSnapshot(page, tag, extra = {}) {
  try {
    ensureArtifactsDir();
    const stamp = tsForFile();
    const safeTag = safeStr(tag).replace(/[^0-9A-Za-z._-]/g, "_").slice(0, 80) || "debug";
    const base = path.join(ARTIFACTS_DIR, `${safeTag}_${stamp}`);
    await page.screenshot({ path: `${base}.png`, fullPage: true, timeout: 5000 }).catch(() => {});
    fs.writeFileSync(
      `${base}.json`,
      JSON.stringify(
        {
          ts: new Date().toISOString(),
          url: page.url(),
          ...extra,
        },
        null,
        2
      ),
      "utf-8"
    );
    console.warn(`[DEBUG] snapshot saved: ${base}.png/.json`);
  } catch {}
}

// NOTE: 이전 "2초 타임박스"는 제거. 필요 시 향후 디버깅용으로만 재도입.

async function withPerf(label, fn) {
  const t0 = Date.now();
  try {
    return await fn();
  } finally {
    const dt = Date.now() - t0;
    console.log(`[PERF] ${label}: ${dt}ms`);
  }
}

// 상담시간 후보 (요구사항) - 12시부터 시작 (11시 이미 등록됨)
const TIME_CHOICES = ["12:00", "13:00", "14:00"];

function pickTime(i) {
  return TIME_CHOICES[i % TIME_CHOICES.length];
}

function safeStr(v) {
  return (v ?? "").toString().trim();
}

function parseList(v) {
  const s = safeStr(v);
  if (!s) return [];
  return s
    .split(/[,\s]+/g)
    .map((x) => safeStr(x))
    .filter(Boolean);
}

function parseTargetsFromArgv(argv) {
  const rest = (argv || []).slice(2).map((x) => safeStr(x)).filter(Boolean);
  if (!rest.length) return [];
  // allow "a,b,c" in a single arg too
  return rest.flatMap((x) => parseList(x));
}

function ensureArtifactsDir() {
  if (!fs.existsSync(ARTIFACTS_DIR)) fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
}

function buildChromeArgs(extra = []) {
  const base = [
    "--start-maximized", 
    "--disable-blink-features=AutomationControlled",
    "--no-sandbox",              // 항상 켜기 (하드코딩)
    "--disable-setuid-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage"
  ];
  const all = [...base, ...(extra || [])];
  const seen = new Set();
  const result = all.filter((a) => {
    if (seen.has(a)) return false;
    seen.add(a);
    return true;
  });
  console.log(`[CHROME_ARGS] args=${JSON.stringify(result)}`);
  return result;
}

function logResult(event) {
  // JSONL로 누적 (비밀번호 절대 기록 금지)
  const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
  fs.appendFileSync(RESULTS_LOG_PATH, `${line}\n`, "utf-8");
}

function attachPopupAndDialogHandlers(page) {
  if (AUTO_ACCEPT_DIALOGS) {
    page.on("dialog", async (dialog) => {
      try {
        console.log(`[DIALOG] type=${dialog.type()} message=${dialog.message()}`);
        await dialog.accept();
      } catch {}
    });
  }

  // 브라우저 다이얼로그(alert, confirm)는 일단 로깅만 (자동 수락하면 페이지 닫힐 수 있음)
  page.on("dialog", async (dialog) => {
    console.log(`[DIALOG] type=${dialog.type()} message="${dialog.message()}"`);
    // 비밀번호 보안 키패드 경고는 dismiss
    if (dialog.message().includes("보안 키패드")) {
      await dialog.dismiss().catch(() => {});
    } else {
      await dialog.accept().catch(() => {});
    }
  });
}

async function canConnectTcp(host, port, timeoutMs = 800) {
  const net = require("net");
  return await new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
    socket.connect(port, host, () => finish(true));
  });
}

function startLocalPortProxy55922To55920() {
  const net = require("net");

  const server = net.createServer((client) => {
    const upstream = net.connect(55920, "127.0.0.1");
    client.on("error", () => {});
    upstream.on("error", () => {
      try {
        client.destroy();
      } catch {}
    });
    client.pipe(upstream);
    upstream.pipe(client);
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(55922, "127.0.0.1", () => resolve(server));
  });
}

async function preflightSecurityAgents() {
  // 로그인 페이지가 로컬 보안 에이전트(예: ASTX2) 포트를 참조함.
  // 포트가 안 열려있으면 설치 페이지로 리다이렉트 → 로그인 시도 자체를 막아 락을 방지.
  const checks = [
    { name: "ASTX2(키보드보안)", host: "127.0.0.1", port: 55922 },
    { name: "보안에이전트", host: "127.0.0.1", port: 16106 },
  ];

  const results = [];
  for (const c of checks) {
    // eslint-disable-next-line no-await-in-loop
    const ok = await canConnectTcp(c.host, c.port);
    results.push({ ...c, ok });
  }

  // If 55922 is down but 55920 is up, optionally start a local TCP forwarder 55922->55920.
  if (ENABLE_55922_PROXY) {
    const astx2 = results.find((r) => r.port === 55922);
    const altOk = await canConnectTcp("127.0.0.1", 55920);
    if (astx2 && !astx2.ok && altOk) {
      try {
        const server = await startLocalPortProxy55922To55920();
        global.__local55922Proxy = server;
        // re-check
        astx2.ok = await canConnectTcp("127.0.0.1", 55922);
      } catch (e) {
        // ignore; will fail below
      }
    }
  }

  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    ensureArtifactsDir();
    fs.writeFileSync(path.join(ARTIFACTS_DIR, "preflight_ports.json"), JSON.stringify(results, null, 2), "utf-8");
    const msg =
      "사내 보안 프로그램(로컬 에이전트) 미탐지: " +
      failed.map((f) => `${f.name}(${f.host}:${f.port})`).join(", ") +
      ". 로그인 페이지가 'PC 프로그램 통합설치'로 이동합니다. 먼저 설치/실행 후 재시도하세요.";
    throw new Error(msg);
  }
}

async function maybeClickBlockingModal(page) {
  // "동일 기기 로그인" 모달 -> "차단후접속" / "차단 후 접속" 버튼 클릭
  try {
    console.log("[MODAL] 동일 기기 로그인 모달 대기 중 (최대 5초)...");
    
    // 먼저 모달이 실제로 나타날 때까지 기다림 (모달 제목 "알림" 또는 내용 "동일 기기 로그인")
    const modalAppeared = await Promise.race([
      page.getByText("동일 기기 로그인").waitFor({ state: 'visible', timeout: 15000 }).then(() => true),
      page.getByText(/동일.*기기.*로그인/).waitFor({ state: 'visible', timeout: 15000 }).then(() => true),
      page.locator('[role="dialog"]').filter({ hasText: '동일' }).waitFor({ state: 'visible', timeout: 15000 }).then(() => true),
    ]).catch(() => false);
    
    if (!modalAppeared) {
      console.log("[MODAL] 동일 기기 로그인 모달 없음");
      return;
    }
    
    console.log("[MODAL] 모달 감지됨! 차단후접속 버튼 찾는 중...");
    
    // 모달이 완전히 렌더링될 때까지 잠깐 대기
    await page.waitForTimeout(500);
    
    // evaluate로 직접 버튼 찾고 클릭 (가장 확실한 방법)
    const clicked = await page.evaluate(() => {
      // 모든 버튼/링크/클릭 가능한 요소 찾기
      const allClickable = Array.from(document.querySelectorAll('button, a, div[role="button"], span[onclick], *[onclick]'));
      
      for (const el of allClickable) {
        const text = (el.textContent || el.innerText || '').trim();
        // "차단"과 "접속"이 모두 포함되어 있으면 클릭
        if (text.includes('차단') && text.includes('접속')) {
          console.log('[MODAL_EVAL] 찾은 버튼:', text);
          el.click();
          return true;
        }
      }
      
      // "접속 안함"이 아니라 "접속"과 관련된 버튼 (허용/차단 등)
      for (const el of allClickable) {
        const text = (el.textContent || el.innerText || '').trim();
        if ((text.includes('접속') || text.includes('차단')) && !text.includes('안함')) {
          console.log('[MODAL_EVAL] 대체 버튼:', text);
          el.click();
          return true;
        }
      }
      
      return false;
    }).catch((e) => {
      console.log(`[MODAL] evaluate 실패: ${e.message}`);
      return false;
    });
    
    if (clicked) {
      console.log("[MODAL] 차단후접속 버튼 클릭 완료 (evaluate)");
      await page.waitForTimeout(1500); // 모달이 닫힐 시간 대기
      return;
    }
    
    console.log("[MODAL] evaluate로 버튼 못 찾음, selector 시도...");
    
    // 여러 방법으로 버튼 찾기 시도
    const selectors = [
      () => page.getByText(/차단\s*후\s*접속/).first(),
      () => page.getByRole("button", { name: /차단.*접속/ }),
      () => page.getByText("차단 후 접속").first(),
      () => page.getByText("차단후 접속").first(),
      () => page.getByText("차단후접속").first(),
      () => page.locator('button:has-text("차단")').first(),
      () => page.locator('*:has-text("차단 후 접속")').first(),
      () => page.getByRole("button").filter({ hasText: /차단/ }).first(),
    ];
    
    for (let i = 0; i < selectors.length; i++) {
      try {
        const btn = selectors[i]();
        const visible = await btn.isVisible({ timeout: 10000 }).catch(() => false);
        console.log(`[MODAL] selector ${i+1}/${selectors.length} visible=${visible}`);
        
        if (visible) {
          console.log(`[MODAL] selector ${i+1} 클릭 시도`);
          await btn.click({ timeout: 30000 }).catch(() => btn.click({ force: true }));
          console.log("[MODAL] 클릭 완료");
          await page.waitForTimeout(2000);
          return;
        }
      } catch (e) {
        console.log(`[MODAL] selector ${i+1} 실패: ${e.message}`);
        continue;
      }
    }
    
    console.log("[MODAL] 모든 방법 실패");
  } catch (e) {
    console.warn(`[MODAL] maybeClickBlockingModal error: ${e.message}`);
  }
}

function transkeyAliasLabelForChar(ch) {
  // TransKey qwerty keypad aria-label(한글) 매핑
  const base = {
    "`": "어금기호",
    "-": "빼기",
    "=": "등호",
    "\\": "원기호",
    "[": "왼쪽대괄호",
    "]": "오른쪽대괄호",
    " ": "스페이스바",
    ";": "세미콜론",
    "'": "작은따옴표",
    ",": "쉼표",
    ".": "마침표",
  };
  return base[ch] || null;
}

function transkeyShiftBaseChar(ch) {
  // 일반 키보드 기준 shift 조합 매핑 (TransKey도 동일하게 동작하는 케이스가 많음)
  const shifted = {
    "!": "1",
    "@": "2",
    "#": "3",
    "$": "4",
    "%": "5",
    "^": "6",
    "&": "7",
    "*": "8",
    "(": "9",
    ")": "0",
    "_": "-",
    "+": "=",
    "{": "[",
    "}": "]",
    ":": ";",
    "\"": "'",
    "<": ",",
    ">": ".",
    "~": "`",
    "|": "\\",
    "?": "/",
  };
  
  // 영문 대문자 A-Z 처리: 소문자로 변환
  if (/^[A-Z]$/.test(ch)) {
    return ch.toLowerCase();
  }
  
  return shifted[ch] || null;
}

function transkeyShiftedKoreanLabel(ch) {
  // shift 후 특수문자의 한글 aria-label 매핑 (실제 키패드 덤프 기준)
  const labels = {
    "!": "느낌표",
    "@": "골뱅이",
    "#": "우물정",
    "$": "달러기호",
    "%": "퍼센트",
    "^": "꺽쇠",
    "&": "엠퍼샌드",
    "*": "별표",
    "(": "왼쪽괄호",
    ")": "오른쪽괄호",
    "_": "밑줄",
    "+": "더하기",
    "|": "수직막대",
    "{": "왼쪽중괄호",
    "}": "오른쪽중괄호",
    ":": "콜론",
    "\"": "따옴표",
    "<": "왼쪽꺽쇠괄호",
    ">": "오른쪽꺽쇠괄호",
    "?": "물음표",
    "~": "물결표시",
  };
  
  // 영문 대문자 A-Z는 "대문자A", "대문자B", ... 형식
  if (/^[A-Z]$/.test(ch)) {
    return `대문자${ch}`;
  }
  
  return labels[ch] || null;
}

async function openTranskeyIfNeeded(page) {
  // 모듈 초기화가 끝날 때까지 대기(placeholder 변화)
  await page.waitForFunction(() => {
    const el = document.querySelector("#txtPw");
    if (!el) return false;
    const ph = el.getAttribute("placeholder") || "";
    return !ph.includes("초기화");
  }, null, { timeout: 45000 }).catch(() => {});

  // 키패드 버튼이 있으면 클릭해서 오픈
  const keypadBtn = page.locator(".btnInputKeypad").first();
  if (await keypadBtn.isVisible().catch(() => false)) {
    await page.locator("#txtPw").click().catch(() => {});
    await keypadBtn.click({ force: true }).catch(async () => {
      await keypadBtn.click().catch(() => {});
    });
  } else {
    await page.locator("#txtPw").click().catch(() => {});
  }

  // 키패드 구현에 따라 Playwright가 "visible"로 판단 못 하는 케이스가 있어
  // visible 대기 대신, 키패드 DOM/hidden 필드가 준비될 때까지만 대기한다.
  await page.locator("#transkey_txtPw").waitFor({ state: "attached", timeout: 45000 });
  await waitForTranskeyKeys(page);
}

async function getTranskeyHiddenValue(page) {
  const hidden = page.locator("#transkey_txtPw");
  if (await hidden.count().catch(() => 0)) {
    return await hidden.inputValue().catch(() => "");
  }
  return "";
}

function locateTranskeyKey(page, ariaLabel) {
  // 키패드 구현/버전에 따라 컨테이너 id가 다를 수 있어 폴백을 둔다.
  return page
    .locator(`#txtPw_layout a[aria-label="${ariaLabel}"]`)
    .first()
    .or(page.locator(`a[aria-label="${ariaLabel}"]`).first());
}

async function waitForTranskeyKeys(page) {
  // 키패드가 열린 상태를 "키 하나가 DOM에 붙었다"로 판단
  const candidates = [
    locateTranskeyKey(page, "1"),
    locateTranskeyKey(page, "q"),
    locateTranskeyKey(page, "어금기호"),
    locateTranskeyKey(page, "삭제"),
  ];
  await Promise.race(candidates.map((l) => l.waitFor({ state: "attached", timeout: 15000 })));
}

async function clickTranskeyKeyByAria(page, ariaLabel) {
  const key = locateTranskeyKey(page, ariaLabel);
  await key.waitFor({ state: "attached", timeout: 5000 });
  // 키패드 레이아웃이 "hidden"으로 판단되더라도 클릭 이벤트만 필요할 때가 있어 force 사용
  await key.click({ force: true }).catch(async () => {
    await key.click();
  });
}

async function pressTranskeyChar(page, ch) {
  // 각 키 입력 후 hidden value 변화로 성공 여부를 확인
  const before = await getTranskeyHiddenValue(page);

  // 1) aria-label이 문자 그대로 존재하는 경우(숫자/영문 등)
  const direct = locateTranskeyKey(page, ch);
  const directCount = await direct.count().catch(() => 0);
  
  if (directCount > 0) {
    await direct.click({ force: true }).catch(async () => direct.click());
  } else {
    // 2) 한글 라벨(alias) 매핑 (ex. '-' -> '빼기')
    const alias = transkeyAliasLabelForChar(ch);
    if (alias) {
      await clickTranskeyKeyByAria(page, alias);
    } else {
      // 3) shift 조합 (ex. '!' -> shift + '1', 대문자 'G' -> shift + 'g')
      const base = transkeyShiftBaseChar(ch);
      if (base) {
        // shift 클릭 (토글 방식)
        await clickTranskeyKeyByAria(page, "왼쪽 쉬프트");

        // shift 후 키패드 레이아웃 변경 대기 (약간의 시간 필요)
        await page.waitForTimeout(300);

        // [DEBUG] shift 후 모든 키의 aria-label 출력
        const allLabels = await page.evaluate(() => {
          const keys = Array.from(document.querySelectorAll('[aria-label]'));
          return keys.map(k => k.getAttribute('aria-label')).filter(Boolean);
        });
        console.log(`[DEBUG] Shift 후 aria-labels: ${JSON.stringify(allLabels)}`);

        // shift 후에는 특수문자가 한글 라벨로 노출됨 (실제 키패드 확인)
        const koreanLabel = transkeyShiftedKoreanLabel(ch);
        if (koreanLabel) {
          // 레이아웃 변경이 끝날 때까지 "목표 키"가 붙는 것으로 대기
          await locateTranskeyKey(page, koreanLabel).waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
          await clickTranskeyKeyByAria(page, koreanLabel);
        } else {
          // shift 후 ch가 직접 영문으로 보이는지 확인 (대문자 A-Z의 경우)
          // shift를 누르면 소문자 라벨이 대문자로 바뀜
          await page.waitForTimeout(100);
          const shiftedDirect = locateTranskeyKey(page, ch);
          const shiftedCount = await shiftedDirect.count().catch(() => 0);
          
          if (shiftedCount > 0) {
            await shiftedDirect.click({ force: true }).catch(async () => shiftedDirect.click());
          } else {
            // 최후: base 키 클릭 시도 (영문 대문자는 shift 후 대문자 라벨을 찾아야 함)
            throw new Error(`Shift key not found: "${ch}" (base="${base}", korean="${koreanLabel}")`);
          }
        }
        
        // shift는 토글 방식이라서, 특수문자 입력 후 다시 눌러서 해제해야 함
        await clickTranskeyKeyByAria(page, "왼쪽 쉬프트");
        // 레이아웃 복원 대기: base 키가 다시 붙는 것으로 판단
        await locateTranskeyKey(page, base).waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
      } else {
        // 한 번 더 키패드가 제대로 열렸는지 체크 후 그래도 없으면 실패
        await waitForTranskeyKeys(page).catch(() => {});
        const retryDirect = locateTranskeyKey(page, ch);
        if ((await retryDirect.count().catch(() => 0)) > 0) {
          await retryDirect.click({ force: true }).catch(async () => retryDirect.click());
        } else {
          throw new Error(`Unsupported transkey character: "${ch}"`);
        }
      }
    }
  }

  // hidden value 변화 대기
  await page.waitForFunction(
    (prev) => {
      const el = document.querySelector("#transkey_txtPw");
      const cur = el ? el.value : "";
      return cur !== prev;
    },
    before,
    { timeout: 5000 }
  );
}

async function enterPasswordWithTranskey(page, password) {
  await openTranskeyIfNeeded(page);

  for (const ch of password) {
    await pressTranskeyChar(page, ch);
  }

  // 입력이 전혀 안 됐다면(키패드/에이전트 문제) 즉시 실패 처리
  const after = await getTranskeyHiddenValue(page);
  if (!after) {
    throw new Error("transkey_input_empty_after_typing");
  }

  // 키패드 닫기(오버레이가 클릭을 막는 경우 대비)
  const close = locateTranskeyKey(page, "가상키보드 닫기");
  if (await close.isVisible().catch(() => false)) {
    await close.click().catch(() => {});
    // 닫힘 확인(가능한 경우)
    await close.waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  }
}

async function login(page, { code, password }) {
  // 보안 프로그램이 늦게 기동되면 설치 페이지로 잠깐 튕길 수 있어,
  // '이전페이지' → 원래 URL 재접속을 몇 번 시도한다(우회가 아니라 best-effort).
  for (let i = 0; i <= INSTALL_PAGE_RETRIES; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });

    // eslint-disable-next-line no-await-in-loop
    const isInstall = await page.getByText("PC 프로그램 통합설치").isVisible().catch(() => false);
    if (!isInstall) break;

    ensureArtifactsDir();
    const safeCode = safeStr(code).replace(/[^0-9A-Za-z_-]/g, "_");
    // eslint-disable-next-line no-await-in-loop
    await page
      .screenshot(
        { path: path.join(ARTIFACTS_DIR, `security_install_page_${safeCode}_try${i + 1}.png`), fullPage: true }
      )
      .catch(() => {});

    if (i === INSTALL_PAGE_RETRIES) {
      throw new Error(
        "Security installation page detected (PC 프로그램 통합설치). 로컬 보안 에이전트가 실행 중이 아니면 스킵할 수 없습니다(포트 55922). 설치/재부팅/서비스 실행 후 재시도하세요."
      );
    }

    // eslint-disable-next-line no-await-in-loop
    const backBtn = page.getByRole("button", { name: "이전페이지" });
    if (await backBtn.isVisible().catch(() => false)) {
      // eslint-disable-next-line no-await-in-loop
      await backBtn.click().catch(() => {});
    }

    // eslint-disable-next-line no-await-in-loop
    // 설치 페이지 폴링도 과도하게 기다리지 않음
    await page.waitForTimeout(INSTALL_PAGE_WAIT_MS);
  }

  // 코드입력은 visible input(#txtFcNoTmp) + hidden(#txtFcNo)로 구성되어 있어
  // 이벤트 기반 로직을 타도록 type(키이벤트) + hidden 동기화를 같이 한다.
  const fcTmp = page.locator("#txtFcNoTmp");
  await fcTmp.waitFor({ state: "visible", timeout: 15000 });
  await fcTmp.click().catch(() => {});
  await fcTmp.fill("");
  await fcTmp.type(code, { delay: 50 });
  await page.evaluate((v) => {
    const hidden = document.querySelector("#txtFcNo");
    if (hidden) hidden.value = v;
  }, code);

  const pw = page.locator('input[type="password"]').first();

  // 사내 보안 키패드(대개 readonly)인 경우가 많음: fill이 실패할 수 있음.
  // PROBE_KEYPAD=1로 실행하면 키패드 구조를 덤프해서 자동화 로직을 확정한다.
  if (PROBE_KEYPAD) {
    await pw.click().catch(() => {});
    // 가능한 경우 키패드 열기 버튼까지 눌러서 화면을 덤프
    const keypadBtn = page.locator(".btnInputKeypad").first();
    if (await keypadBtn.isVisible().catch(() => false)) {
      await keypadBtn.click({ force: true }).catch(() => {});
    }
    // PROBE 모드에서도 너무 오래 기다리지 않음
    await page.waitForTimeout(1500);

    ensureArtifactsDir();
    const safeCode = safeStr(code).replace(/[^0-9A-Za-z_-]/g, "_");
    await page
      .screenshot({ path: path.join(ARTIFACTS_DIR, `keypad_probe_${safeCode}.png`), fullPage: true })
      .catch(() => {});

    // frame 목록 덤프
    const frames = page.frames().map((f) => ({ name: f.name(), url: f.url() }));
    fs.writeFileSync(
      path.join(ARTIFACTS_DIR, `keypad_frames_${safeCode}.json`),
      JSON.stringify(frames, null, 2),
      "utf-8"
    );

    // page + frames DOM 덤프 (가능한 범위)
    const html = await page.content().catch(() => "");
    fs.writeFileSync(path.join(ARTIFACTS_DIR, `keypad_page_${safeCode}.html`), html, "utf-8");

    for (let i = 0; i < page.frames().length; i += 1) {
      const f = page.frames()[i];
      const fhtml = await f.content().catch(() => "");
      if (!fhtml) continue;
      fs.writeFileSync(
        path.join(ARTIFACTS_DIR, `keypad_frame_${safeCode}_${i}.html`),
        `<!-- url: ${f.url()} name: ${f.name()} -->\n${fhtml}`,
        "utf-8"
      );
    }

    throw new Error("PROBE_KEYPAD: captured keypad DOM/frames; implement keypad input next.");
  }

  // 사용자 확인: 물리 키보드 타이핑은 성공하지만, 봇 type()은 실패 (ASTx2 모듈 연동 문제)
  // → 무조건 가상키보드(TransKey) 클릭으로 입력해야 함
  await enterPasswordWithTranskey(page, password);

  // 로그인 버튼은 a#btnLogin 형태 (일부 환경에서 overlay로 클릭이 막힐 수 있어 force/eval 폴백)
  const loginBtn = page.locator("#btnLogin");
  await loginBtn.waitFor({ state: "attached", timeout: 15000 });
  await loginBtn
    .click({ force: true })
    .catch(async () => page.evaluate(() => document.querySelector("#btnLogin")?.click()));

  // 로그인 직후 바로 뜨는 "동일 기기 로그인" 모달이 메인 진입을 막음
  // → 2초 타임박스 내에서 최대한 빠르게 눌러서 진행 (없으면 무시)
  await withPerf("login_click_blocking_modal", async () => {
    // 기존 헬퍼(다중 셀렉터)로 클릭 시도 (없으면 무시)
    await maybeClickBlockingModal(page);
  });

  // 로그인 완료 신호(화면/환경마다 약간 달라서 다중 조건 대기)
  const startUrl = page.url();
  await withPerf("login_wait_main_ready", async () => {
    try {
      await Promise.race([
        page.locator("#topFcNm").waitFor({ timeout: STEP_TIMEOUT_MS }),
        page.getByText("전체메뉴").waitFor({ timeout: STEP_TIMEOUT_MS }),
        page.waitForFunction((u) => location.href !== u, startUrl, { timeout: STEP_TIMEOUT_MS }),
      ]);
    } catch (e) {
      await debugSnapshot(page, "timeout_login_main_ready", { startUrl });
      throw e;
    }
  });
  
  // 브라우저 화면 줌을 80%로 설정 (화면 짤림 방지) - CDP 사용
  const client = await page.context().newCDPSession(page);
  await client.send('Emulation.setPageScaleFactor', { pageScaleFactor: 0.8 }).catch(() => {});
  console.log("[ZOOM] 화면 줌 80%로 설정 (CDP)");
  
  // 로그인 후 팝업/모달 자동 닫기 (공지사항, 알림 등)
  await closeAnyPopupsAfterLogin(page);
}

async function closeAnyPopupsAfterLogin(page) {
  // 로그인 후 "차단후접속" 모달 한 번 더 체크
  await maybeClickBlockingModal(page);
  
  // 수동 팝업 처리 대기 시간 (사용자가 직접 팝업 닫을 시간)
  if (WAIT_AFTER_LOGIN_MS > 0) {
    console.log(`[WAIT] 수동 팝업 처리 대기 중... ${WAIT_AFTER_LOGIN_MS}ms (팝업을 직접 닫아주세요)`);
    await withPerf("after_login_manual_wait", async () => {
      await page.waitForTimeout(WAIT_AFTER_LOGIN_MS);
    });
    console.log(`[WAIT] 대기 완료, 자동화 재개`);
    return;
  }
  
  // 공지사항/알림 모달 닫기 시도 (조심스럽게)
  await withPerf("after_login_close_popups", async () => {
    // ESC 키로 모달 닫기 시도 (가장 안전). sleep은 최소화.
    await page.keyboard.press("Escape").catch(() => {});
  });
}

async function loginWithRetry(page, user, maxAttempts = LOGIN_MAX_ATTEMPTS) {
  // 3회 실패 시 락이 걸릴 수 있으므로, 최대 2회만 시도
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await login(page, user);
      return { ok: true, attempts: attempt };
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      console.warn(`[LOGIN_FAIL] user=${user.code} attempt=${attempt}/${maxAttempts}: ${msg}`);

      ensureArtifactsDir();
      const safeCode = safeStr(user.code).replace(/[^0-9A-Za-z_-]/g, "_");
      await page
        .screenshot({ path: path.join(ARTIFACTS_DIR, `login_fail_${safeCode}_a${attempt}.png`), fullPage: true })
        .catch(() => {});

      if (attempt < maxAttempts) {
        // 다음 시도 전에 새로고침(상태 리셋)
        await page.goto(BASE_URL, { waitUntil: "domcontentloaded" }).catch(() => {});
        await page.waitForTimeout(200);
      } else {
        return { ok: false, attempts: attempt, error: msg };
      }
    }
  }
  return { ok: false, attempts: maxAttempts, error: "unknown" };
}

async function goToActivityPlan(page) {
  // 헤더 AiTOM(활동관리) → 활동 계획 (보라색 메뉴)
  await withPerf("nav_open_activity_plan", async () => {
    // overlay 제거 (일부 계정에서 로그인 후 overlay가 남아있는 경우 대응)
    await page.evaluate(() => {
      const overlays = document.querySelectorAll('.ui-widget-overlay, .ui-front');
      overlays.forEach(el => el.remove());
    }).catch(() => {});
    
    await page.getByRole("link", { name: /AiTOM.*활동관리/ }).click({ timeout: ACTION_TIMEOUT_MS });

    // 드롭다운 렌더를 고정 sleep으로 기다리지 않고, 다음 메뉴 클릭이 되면 바로 진행
    await page.getByRole("link", { name: "활동 계획" }).click({ timeout: ACTION_TIMEOUT_MS });

    // 드롭다운 닫기 (필요 시)
    await page.keyboard.press("Escape").catch(() => {});

    // "활동 계획" 실제 컨텐츠(iframe) 준비 확인 (고정 sleep 제거)
    try {
      await page.waitForFunction(() => {
        const ifr = document.querySelector('iframe[src*="amitmsm001m"]');
        return !!ifr;
      }, null, { timeout: STEP_TIMEOUT_MS });
    } catch (e) {
      await debugSnapshot(page, "timeout_activity_plan_iframe");
      throw e;
    }
  });
}

async function goToUnregisteredAndSearch(page) {
  // iframe에서 "미등록" 탭 찾기 (iframe 내용이 로드될 때까지 최대 30초 대기)
  let targetFrame = null;
  
  console.log("[NAV] 활동 계획 iframe 찾는 중...");
  const maxRetries = 30;
  for (let retry = 0; retry < maxRetries; retry++) {
    const frames = page.frames();
    for (const frame of frames) {
      try {
        const frameUrl = frame.url();
        if (frameUrl.includes('amitmsm001m')) {
          targetFrame = frame;
          console.log(`[NAV] 활동 계획 iframe 발견: ${frameUrl}`);
          break;
        }
      } catch (e) {
        continue;
      }
    }
    
    if (targetFrame) break;
    
    // 못 찾으면 1초 대기 후 재시도
    await page.waitForTimeout(1000);
    console.log(`[NAV] iframe 재시도 ${retry + 1}/${maxRetries}...`);
  }
  
  if (!targetFrame) {
    await debugSnapshot(page, "fail_find_activity_iframe");
    throw new Error("활동 계획 iframe을 찾을 수 없습니다");
  }
  
  // iframe 안에서 "미등록" 탭 클릭 (iframe 내용이 충분히 로드될 때까지 기다림)
  console.log("[NAV] iframe 내용 로드 대기 중...");
  
  // iframe body가 로드될 때까지 기다림 (최대 30초)
  try {
    await targetFrame.locator('body').waitFor({ state: 'attached', timeout: 30000 });
    console.log("[NAV] iframe body attached");
  } catch (e) {
    console.warn("[WARN] iframe body 대기 실패");
  }
  
  // iframe body가 visible 될 때까지 기다림
  try {
    await targetFrame.locator('body').waitFor({ state: 'visible', timeout: 30000 });
    console.log("[NAV] iframe body visible");
  } catch (e) {
    console.warn("[WARN] iframe body visible 대기 실패");
  }
  
  // iframe 내용이 완전히 렌더링될 때까지 추가 대기
  await page.waitForTimeout(15000); // 10초 → 15초로 증가
  console.log("[NAV] iframe 렌더링 완료 대기 끝");
  
  const tabSelectors = [
    () => targetFrame.getByText("미등록", { exact: true }),
    () => targetFrame.locator('li a:text-is("미등록")'),
    () => targetFrame.locator('a:has-text("미등록")').first(),
    () => targetFrame.locator('.tab a:has-text("미등록")'),
    () => targetFrame.locator('li').filter({ hasText: '미등록' }).locator('a').first(),
    () => targetFrame.locator('a').filter({ hasText: '미등록' }).first(),
  ];
  
  let clicked = false;
  for (let i = 0; i < tabSelectors.length; i++) {
    try {
      const tab = tabSelectors[i]();
      console.log(`[NAV] 미등록 탭 selector ${i+1}/${tabSelectors.length} 시도 중...`);
      
      // 요소가 나타날 때까지 최대 60초 대기
      await tab.waitFor({ state: 'attached', timeout: 60000 }).catch(() => {});
      
      const count = await tab.count().catch(() => 0);
      console.log(`[NAV] selector ${i+1} count=${count}`);
      
      if (count > 0) {
        const isVisible = await tab.first().isVisible({ timeout: 10000 }).catch(() => false);
        console.log(`[NAV] selector ${i+1} visible=${isVisible}`);
        
        if (isVisible) {
          await tab.first().click({ timeout: 30000 });
          clicked = true;
          console.log("[NAV] 미등록 탭 클릭 성공");
          break;
        }
      }
    } catch (e) {
      console.log(`[NAV] selector ${i+1} 실패: ${e.message}`);
      continue;
    }
  }
  
  if (!clicked) {
    // 미등록 탭이 화면 밖에 있을 수 있으니 가로스크롤 시도
    console.log("[NAV] 미등록 탭 안 보임, 가로스크롤 시도...");
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
      if (iframe && iframe.contentWindow) {
        // 오른쪽으로 스크롤 (탭이 오른쪽에 있을 수 있음)
        iframe.contentWindow.scrollTo(500, 0);
      }
    }).catch(() => {});
    
    await page.waitForTimeout(1000); // 스크롤 settle
    
    // 다시 시도
    for (let i = 0; i < tabSelectors.length; i++) {
      try {
        const tab = tabSelectors[i]();
        const isVisible = await tab.first().isVisible({ timeout: 5000 }).catch(() => false);
        console.log(`[NAV] 가로스크롤 후 selector ${i+1} visible=${isVisible}`);
        
        if (isVisible) {
          await tab.first().click({ timeout: 30000 });
          clicked = true;
          console.log("[NAV] 미등록 탭 클릭 성공 (가로스크롤 후)");
          break;
        }
      } catch (e) {
        continue;
      }
    }
    
    if (!clicked) {
      await debugSnapshot(page, "fail_click_unregistered_tab");
      throw new Error("미등록 탭을 클릭할 수 없습니다");
    }
  }

  // 탭 전환 후 짧은 대기 (조회 버튼이 준비될 시간)
  await page.waitForTimeout(3000);
  console.log("[NAV] 탭 전환 후 대기 완료");

  // iframe 안에서 "조회" 버튼 클릭 (보라색 버튼)
  // 조회 버튼을 더 확실하게 찾기 위해 여러 방법 시도
  console.log("[NAV] 조회 버튼 찾는 중...");
  
  // 먼저 조회 버튼이 나타날 때까지 추가 대기
  await page.waitForTimeout(2000);
  
  let searchClicked = false;
  
  // 방법 1: evaluate로 보라색/하늘색 조회 버튼 찾기 - 가장 우측 버튼 클릭
  const searchBtnClicked = await page.evaluate(() => {
    const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
    if (iframe && iframe.contentDocument) {
      // 모든 "조회" 버튼 찾기
      const allButtons = iframe.contentDocument.querySelectorAll('button, input[type="button"], a, span[onclick]');
      
      const searchButtons = [];
      for (const btn of allButtons) {
        const text = (btn.textContent || btn.innerText || btn.value || '').trim();
        
        if (text === '조회') {
          const style = window.getComputedStyle(btn);
          const isVisible = btn.offsetParent !== null && 
                          style.display !== 'none' && 
                          style.visibility !== 'hidden' && 
                          style.opacity !== '0';
          
          if (isVisible) {
            const rect = btn.getBoundingClientRect();
            searchButtons.push({ btn, x: rect.left, y: rect.top, width: rect.width });
          }
        }
      }
      
      if (searchButtons.length > 0) {
        // 가장 우측(x 좌표가 큰) 버튼 선택
        searchButtons.sort((a, b) => b.x - a.x);
        const targetBtn = searchButtons[0].btn;
        
        console.log('[EVAL] 조회 버튼 ' + searchButtons.length + '개 발견, 가장 우측 선택 (x=' + Math.round(searchButtons[0].x) + ')');
        
        // 스크롤해서 버튼이 보이도록
        targetBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
        
        // 여러 방법으로 클릭 시도
        targetBtn.focus();
        targetBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        targetBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        targetBtn.click();
        targetBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        
        if (targetBtn.onclick) {
          try { targetBtn.onclick(); } catch(e) {}
        }
        
        return true;
      }
    }
    return false;
  }).catch(() => false);
  
  if (searchBtnClicked) {
    searchClicked = true;
    console.log("[NAV] ✅ 보라색 조회 버튼 클릭 성공!");
  }
  
  // 방법 2: frameLocator로 시도
  if (!searchClicked) {
    console.log("[NAV] evaluate 실패, frameLocator 시도...");
    const searchSelectors = [
      () => targetFrame.getByRole("button", { name: /조회/ }),
      () => targetFrame.locator('button:has-text("조회")').first(),
      () => targetFrame.locator('input[type="button"][value*="조회"]').first(),
      () => targetFrame.locator('a:has-text("조회")').first(),
      () => targetFrame.getByText("조회", { exact: true }).first(),
    ];
    
    for (const getSelector of searchSelectors) {
      try {
        const btn = getSelector();
        if (await btn.isVisible({ timeout: 5000 }).catch(() => false)) {
          await btn.click({ timeout: ACTION_TIMEOUT_MS }).catch(() => btn.click({ force: true, timeout: ACTION_TIMEOUT_MS }));
          searchClicked = true;
          console.log("[NAV] 조회 버튼 클릭 성공 (frameLocator)");
          break;
        }
      } catch (e) {
        continue;
      }
    }
  }
  
  if (!searchClicked) {
    // 조회 버튼이 화면 밖에 있을 수 있으니 가로스크롤 시도
    console.log("[NAV] 조회 버튼 안 보임, 가로스크롤 시도...");
    await page.evaluate(() => {
      const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
      if (iframe && iframe.contentWindow) {
        // 오른쪽으로 스크롤
        iframe.contentWindow.scrollTo(2000, 0);
      }
    }).catch(() => {});
    
    await page.waitForTimeout(1000); // 스크롤 settle
    
    // evaluate로 다시 시도
    const clickedAfterScroll = await page.evaluate(() => {
      const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
      if (iframe && iframe.contentDocument) {
        const buttons = iframe.contentDocument.querySelectorAll('button, input[type="button"], a');
        for (const btn of buttons) {
          const hasText = (btn.textContent && btn.textContent.trim() === '조회') || 
                         (btn.value && btn.value.trim() === '조회');
          if (hasText) {
            const style = window.getComputedStyle(btn);
            const isVisible = btn.offsetParent !== null && 
                            style.display !== 'none' && 
                            style.visibility !== 'hidden' && 
                            style.opacity !== '0';
            
            if (isVisible) {
              btn.focus();
              btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
              btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
              btn.click();
              btn.dispatchEvent(new Event('click', { bubbles: true }));
              return true;
            }
          }
        }
      }
      return false;
    }).catch(() => false);
    
    if (clickedAfterScroll) {
      searchClicked = true;
      console.log("[NAV] 조회 버튼 클릭 성공 (가로스크롤 후)");
    }
    
    if (!searchClicked) {
      await debugSnapshot(page, "fail_click_search_button");
      throw new Error("조회 버튼을 클릭할 수 없습니다");
    }
  }

  // 조회 결과 로딩 대기: 고정 10초 제거 → "등록일자" 헤더가 2초 내 등장해야 함 (아니면 디버깅)
  await withPerf("nav_wait_search_results", async () => {
    try {
      await targetFrame.getByText("등록일자").waitFor({ timeout: STEP_TIMEOUT_MS });
      console.log("[NAV] 조회 결과 테이블 로드 완료");
      
      // 테이블 데이터가 완전히 렌더링될 때까지 추가 대기
      await page.waitForTimeout(3000);
      console.log("[NAV] 테이블 데이터 렌더링 대기 완료 (3초)");
    } catch (e) {
      await debugSnapshot(page, "timeout_search_results");
      throw e;
    }
  });
  
  // iframe 내부를 세로로 스크롤 맨 아래로 (페이지네이션이 하단에 있음)
  await page.evaluate(() => {
    const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
    if (iframe && iframe.contentWindow) {
      iframe.contentWindow.scrollTo(0, iframe.contentWindow.document.body.scrollHeight);
    }
  }).catch(() => {});
  console.log("[SCROLL] iframe 세로 스크롤 맨 아래로 이동");
  // 스크롤 settle을 길게 기다리지 않고 즉시 다음 단계로 (필요 시 다음 단계에서 타임박스로 디버깅)
  
  // 이제 나머지 작업도 같은 iframe에서 진행
  return targetFrame;
}

async function goToPaginationLast(frameOrPage) {
  // iframe 안에서 페이지네이션 맨 끝 (>>) 클릭
  const selectors = [
    () => frameOrPage.getByRole("button", { name: ">>" }).last(),
    () => frameOrPage.getByRole("link", { name: ">>" }).last(),
    () => frameOrPage.locator('button:has-text(">>")').last(),
    () => frameOrPage.locator('a:has-text(">>")').last(),
    () => frameOrPage.locator('[title=">>"]').last(),
    () => frameOrPage.locator('.pagination >> text=>>').last(),
  ];
  
  let clicked = false;
  for (const getSelector of selectors) {
    try {
      const btn = getSelector();
      if (await btn.isVisible({ timeout: ACTION_TIMEOUT_MS }).catch(() => false)) {
        await btn.click({ timeout: ACTION_TIMEOUT_MS }).catch(() => btn.click({ force: true, timeout: ACTION_TIMEOUT_MS }));
        clicked = true;
        console.log("[NAV] 페이지네이션 >> 클릭 성공 (frameLocator)");
        break;
      }
    } catch (e) {
      continue;
    }
  }
  
  // frameLocator 실패 시 evaluate로 직접 클릭
  if (!clicked) {
    const evalClicked = await frameOrPage.page().evaluate(() => {
      const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
      if (iframe && iframe.contentDocument) {
        // 모든 요소에서 ">>" 텍스트를 포함한 것 찾기
        const allElements = iframe.contentDocument.querySelectorAll('*');
        for (const el of allElements) {
          const text = el.textContent || el.innerText || '';
          // ">>" 정확히 매칭하거나 포함하는 경우
          if (text.trim() === '>>' || text.includes('>>')) {
            // 클릭 가능한 요소인지 확인 (a, button, 또는 onclick 있는 요소)
            if (el.tagName === 'A' || el.tagName === 'BUTTON' || el.onclick || el.getAttribute('onclick')) {
              el.click();
              return true;
            }
          }
        }
      }
      return false;
    }).catch(() => false);
    
    if (evalClicked) {
      clicked = true;
      console.log("[NAV] 페이지네이션 >> 클릭 성공 (evaluate)");
    }
  }
  
  // >> 버튼 못 찾으면 6번 페이지 클릭
  if (!clicked) {
    console.log("[NAV] >> 버튼 못 찾음, 6번 페이지 클릭 시도");
    
    try {
      // visible한 모든 6번 링크를 찾아서 마지막 것 클릭
      const links = await frameOrPage.locator('a').all();
      const visible6Links = [];
      
      for (let i = 0; i < links.length; i++) {
        const link = links[i];
        const text = await link.textContent().catch(() => '');
        if (text.trim() === '6') {
          const isVisible = await link.isVisible().catch(() => false);
          if (isVisible) {
            visible6Links.push(link);
          }
        }
      }
      
      // 마지막 visible 6번 링크 클릭
      if (visible6Links.length > 0) {
        const lastLink = visible6Links[visible6Links.length - 1];
        await lastLink.click({ timeout: ACTION_TIMEOUT_MS }).catch(() => lastLink.click({ force: true, timeout: ACTION_TIMEOUT_MS }));
        clicked = true;
        console.log(`[NAV] 6번 페이지 클릭 성공 (${visible6Links.length}개 중 마지막)`);
      }
    } catch (e) {
      console.warn(`[WARN] 6번 페이지 클릭 실패: ${e.message}`);
    }
  }
  
  if (!clicked) {
    // 페이지네이션이 없으면 첫 페이지에서 진행
    console.log("[NAV] ⚠️ 페이지네이션 버튼 없음, 첫 페이지(현재 페이지)에서 진행");
    // 에러를 던지지 않고 리턴 (첫 페이지에 있는 고객으로 계속 진행)
    return;
  }

  // 페이지네이션 클릭 후 결과 갱신 대기(고정 sleep 제거):
  // tbody 텍스트가 바뀌거나, 최소한 "등록일자" 테이블이 유지되는지 2초 내 확인
  await withPerf("nav_wait_pagination_refresh", async () => {
    const page = frameOrPage.page();
    try {
      const before = await frameOrPage
        .locator("table tbody")
        .first()
        .evaluate((el) => (el ? el.innerText : ""))
        .catch(() => "");

      await Promise.race([
        frameOrPage.waitForFunction(
          (prev) => {
            const tb = document.querySelector("table tbody");
            if (!tb) return false;
            const now = tb.innerText || "";
            return now && now !== prev;
          },
          before,
          { timeout: STEP_TIMEOUT_MS }
        ),
        frameOrPage.getByText("등록일자").waitFor({ timeout: STEP_TIMEOUT_MS }).catch(() => {}),
      ]);
    } catch (e) {
      await debugSnapshot(page, "timeout_pagination_refresh");
      throw e;
    }
  });
  
  // 페이지 이동 후 스크롤을 맨 위로 (테이블을 보기 위해)
  await frameOrPage.page().evaluate(() => {
    const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
    if (iframe && iframe.contentWindow) {
      iframe.contentWindow.scrollTo(0, 0);
    }
  }).catch(() => {});
  console.log("[SCROLL] 페이지 이동 후 iframe 맨 위로 스크롤");
}

async function openAnyCustomerAndClickPlanInput(frameOrPage) {
  // iframe 안에서 첫 번째 고객 체크박스 클릭
  console.log("[ACTION] 첫 번째 체크박스 찾는 중...");
  
  // 방법 1: frameLocator로 체크박스 찾기
  let checked = false;
  let visibleCount = 0;
  try {
    const checkboxes = await frameOrPage.locator('input[type="checkbox"]').all();
    console.log(`[DEBUG] 체크박스 ${checkboxes.length}개 발견`);
    
    for (let i = 0; i < checkboxes.length; i++) {
      const checkbox = checkboxes[i];
      const isVisible = await checkbox.isVisible().catch(() => false);
      if (isVisible) {
        visibleCount++;
      }
    }
    console.log(`[DEBUG] visible 체크박스 ${visibleCount}개`);
    
    if (visibleCount > 0) {
      for (let i = 0; i < checkboxes.length; i++) {
        const checkbox = checkboxes[i];
        const isVisible = await checkbox.isVisible().catch(() => false);
        if (isVisible) {
          await checkbox.check().catch(() => checkbox.click());
          checked = true;
          console.log(`[ACTION] 체크박스 선택 성공 (${i + 1}번째 체크박스, visible ${visibleCount}개 중 첫번째)`);
          break;
        }
      }
    }
  } catch (e) {
    console.warn(`[WARN] frameLocator 체크박스 클릭 실패: ${e.message}`);
  }

  // 방법 2: evaluate로 직접 클릭
  if (!checked) {
    checked = await frameOrPage.page().evaluate(() => {
      const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
      if (iframe && iframe.contentDocument) {
        const checkboxes = iframe.contentDocument.querySelectorAll('input[type="checkbox"]');
        for (const cb of checkboxes) {
          if (cb.offsetParent !== null) { // visible check
            cb.checked = true;
            cb.click();
            return true;
          }
        }
      }
      return false;
    }).catch(() => false);
    
    if (checked) {
      console.log("[ACTION] 체크박스 선택 성공 (evaluate)");
    }
  }

  if (!checked) {
    throw new Error("체크박스를 찾을 수 없습니다");
  }

  // iframe 안에서 "활동계획 입력" 버튼 클릭
  console.log("[ACTION] 활동계획 입력 버튼 찾는 중...");
  
  // 방법 1: frameLocator로 버튼 찾기
  let btnClicked = false;
  try {
    const buttons = await frameOrPage.locator('button, a, input[type="button"]').all();
    for (const btn of buttons) {
      const text = await btn.textContent().catch(() => '');
      const value = await btn.getAttribute('value').catch(() => '');
      if (text.includes('활동계획') && text.includes('입력') || 
          value.includes('활동계획') && value.includes('입력')) {
        const isVisible = await btn.isVisible().catch(() => false);
        if (isVisible) {
          await btn.click({ timeout: ACTION_TIMEOUT_MS }).catch(() => btn.click({ force: true, timeout: ACTION_TIMEOUT_MS }));
          btnClicked = true;
          console.log("[ACTION] 활동계획 입력 버튼 클릭 성공");
          break;
        }
      }
    }
  } catch (e) {
    console.warn(`[WARN] frameLocator 버튼 클릭 실패: ${e.message}`);
  }

  // 방법 2: evaluate로 직접 클릭
  if (!btnClicked) {
    btnClicked = await frameOrPage.page().evaluate(() => {
      const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
      if (iframe && iframe.contentDocument) {
        const elements = iframe.contentDocument.querySelectorAll('button, a, input[type="button"]');
        for (const el of elements) {
          const text = el.textContent || el.value || '';
          if (text.includes('활동계획') && text.includes('입력')) {
            if (el.offsetParent !== null) {
              el.click();
              return true;
            }
          }
        }
      }
      return false;
    }).catch(() => false);
    
    if (btnClicked) {
      console.log("[ACTION] 활동계획 입력 버튼 클릭 성공 (evaluate)");
    }
  }

  if (!btnClicked) {
    throw new Error("활동계획 입력 버튼을 찾을 수 없습니다");
  }

  // 모달 오픈 대기(고정 2초 제거): role=dialog가 2초 내 나타나야 함
  await withPerf("modal_wait_open_after_plan_input", async () => {
    const page = frameOrPage.page();
    try {
      await page.locator('[role="dialog"]').first().waitFor({ timeout: STEP_TIMEOUT_MS });
    } catch (e) {
      await debugSnapshot(page, "timeout_activity_plan_modal_open");
      throw e;
    }
  });
}

async function fillAndSaveActivityPlan(frameOrPage, { time, fullInput = true }) {
  // 활동계획 입력 모달은 iframe 밖 메인 페이지에 열림!
  const page = frameOrPage.page ? frameOrPage.page() : frameOrPage;
  
  console.log(`[MODAL] 활동계획 입력 모달 대기 중... (fullInput=${fullInput})`);
  // 모달을 메인 페이지에서 찾기
  const dialog = page.locator('[role="dialog"]').first();
  await withPerf("modal_wait_dialog", async () => {
    try {
      await dialog.waitFor({ timeout: STEP_TIMEOUT_MS });
    } catch (e) {
      await debugSnapshot(page, "timeout_activity_plan_dialog_wait");
      throw e;
    }
  });
  console.log("[MODAL] 모달 발견 (메인 페이지)");
  
  // 모달 내용이 완전히 로드될 때까지 추가 대기
  await page.waitForTimeout(1000);
  
  // 방문약속일자를 오늘로 설정
  console.log("[MODAL] 방문약속일자 설정 중...");
  const today = new Date();
  const yyyy = today.getFullYear();
  const mm = String(today.getMonth() + 1).padStart(2, "0");
  const dd = String(today.getDate()).padStart(2, "0");
  const todayStr = `${yyyy}-${mm}-${dd}`;
  
  // 방문약속일자 + 상담예정일 input 찾기 (모달 안에서, 날짜 필드 2개)
  const dateInputs = await dialog.locator('input[type="text"], input[type="date"]').all();
  let dateFieldsSet = 0;
  const requiredFields = fullInput ? 2 : 1; // fullInput=true면 2개(방문약속일자+상담예정일), false면 1개(방문약속일자만)
  
  for (const input of dateInputs) {
    const isVisible = await input.isVisible().catch(() => false);
    if (isVisible) {
      try {
        await input.fill(todayStr);
        dateFieldsSet++;
        console.log(`[MODAL] 날짜 필드 ${dateFieldsSet} 설정: ${todayStr}`);
        
        if (dateFieldsSet >= requiredFields) {
          break;
        }
      } catch (e) {
        // 다음 input 시도
      }
    }
  }

  // fullInput=true일 때만 세부상담계획, 완료, 상담시간 입력
  if (fullInput) {
    // 세부상담계획에서 "AP N/F" 선택 (모달 안에서)
    console.log("[MODAL] 세부상담계획에서 AP N/F 선택 중...");
    const selects = await dialog.locator('select').all();
    let apnfSelected = false;
    
    for (let i = 0; i < selects.length; i++) {
      const sel = selects[i];
      const isVisible = await sel.isVisible().catch(() => false);
      if (isVisible) {
        try {
          await sel.selectOption({ label: "AP N/F", timeout: ACTION_TIMEOUT_MS });
          console.log(`[MODAL] AP N/F 선택 성공 (${i + 1}번째 select)`);
          apnfSelected = true;
          break;
        } catch (e) {
          // 다음 select 시도
          continue;
        }
      }
    }
    
    if (!apnfSelected) {
      console.warn("[WARN] AP N/F 선택 실패, 계속 진행");
    }

    // 완료 체크박스 활성화 - "완료" 라벨 바로 옆의 체크박스만 정확하게 체크
    console.log("[MODAL] 완료 체크박스 체크 중...");
    
    let checkboxChecked = false;
    try {
      // page.evaluate로 Playwright locator 대신 직접 DOM 조작
      const result = await page.evaluate(() => {
        // 모든 visible dialog 찾기
        const dialogs = document.querySelectorAll('[role="dialog"]');
        for (const dialog of dialogs) {
          const style = window.getComputedStyle(dialog);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          
          // 전략 1: "완료" 텍스트를 가진 label 태그 찾기
          const labels = dialog.querySelectorAll('label');
          for (const label of labels) {
            const labelText = (label.textContent || label.innerText || '').trim();
            if (labelText === '완료') {
              // label의 for 속성으로 연결된 체크박스 찾기
              if (label.htmlFor) {
                const checkbox = dialog.querySelector(`#${label.htmlFor}`);
                if (checkbox && checkbox.type === 'checkbox' && checkbox.offsetParent !== null) {
                  checkbox.checked = true;
                  checkbox.dispatchEvent(new Event('change', { bubbles: true }));
                  checkbox.dispatchEvent(new Event('click', { bubbles: true }));
                  return { success: true, method: 'label.htmlFor', id: checkbox.id };
                }
              }
              
              // label 내부의 체크박스 찾기
              const innerCheckbox = label.querySelector('input[type="checkbox"]');
              if (innerCheckbox && innerCheckbox.offsetParent !== null) {
                innerCheckbox.checked = true;
                innerCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
                innerCheckbox.dispatchEvent(new Event('click', { bubbles: true }));
                return { success: true, method: 'label.inner', id: innerCheckbox.id };
              }
              
              // label 바로 다음 요소가 체크박스인지 확인
              let nextEl = label.nextElementSibling;
              while (nextEl) {
                if (nextEl.tagName === 'INPUT' && nextEl.type === 'checkbox' && nextEl.offsetParent !== null) {
                  nextEl.checked = true;
                  nextEl.dispatchEvent(new Event('change', { bubbles: true }));
                  nextEl.dispatchEvent(new Event('click', { bubbles: true }));
                  return { success: true, method: 'label.nextSibling', id: nextEl.id };
                }
                if (nextEl.querySelector) {
                  const nestedCheckbox = nextEl.querySelector('input[type="checkbox"]');
                  if (nestedCheckbox && nestedCheckbox.offsetParent !== null) {
                    nestedCheckbox.checked = true;
                    nestedCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
                    nestedCheckbox.dispatchEvent(new Event('click', { bubbles: true }));
                    return { success: true, method: 'label.nextSibling.nested', id: nestedCheckbox.id };
                  }
                }
                break; // 바로 다음 요소만 확인
              }
            }
          }
          
          // 전략 2: "완료" 텍스트를 가진 span/td 옆의 체크박스 찾기
          const allElements = dialog.querySelectorAll('span, td, th, div');
          for (const el of allElements) {
            const text = (el.textContent || el.innerText || '').trim();
            if (text === '완료' && el.children.length === 0) { // 자식이 없는 순수 텍스트 노드
              // 같은 부모 내의 체크박스 찾기
              const parent = el.parentElement;
              if (parent) {
                const checkbox = parent.querySelector('input[type="checkbox"]');
                if (checkbox && checkbox.offsetParent !== null) {
                  checkbox.checked = true;
                  checkbox.dispatchEvent(new Event('change', { bubbles: true }));
                  checkbox.dispatchEvent(new Event('click', { bubbles: true }));
                  return { success: true, method: 'text.parent', id: checkbox.id };
                }
              }
            }
          }
          
          // 전략 3: "세부상담계획" 행의 모든 체크박스 중 "완료"와 가까운 것 찾기
          const rows = dialog.querySelectorAll('tr');
          for (const row of rows) {
            const rowText = row.textContent || '';
            if (rowText.includes('세부상담계획')) {
              const checkboxes = row.querySelectorAll('input[type="checkbox"]');
              // "완료" 텍스트와 가장 가까운 체크박스 찾기
              for (const cb of checkboxes) {
                if (cb.offsetParent !== null) {
                  // 체크박스 주변에 "완료" 텍스트가 있는지 확인
                  const nearbyText = (cb.parentElement?.textContent || '').trim();
                  if (nearbyText.includes('완료') || nearbyText === '') {
                    cb.checked = true;
                    cb.dispatchEvent(new Event('change', { bubbles: true }));
                    cb.dispatchEvent(new Event('click', { bubbles: true }));
                    return { success: true, method: 'row.near완료', id: cb.id };
                  }
                }
              }
            }
          }
        }
        
        return { success: false, method: 'none' };
      });
      
      if (result.success) {
        console.log(`[MODAL] ✅ '완료' 체크박스 체크 완료 (method: ${result.method}, id: ${result.id})`);
        checkboxChecked = true;
      } else {
        console.warn("[WARN] '완료' 체크박스를 찾지 못함");
        // 디버그용 스크린샷
        await debugSnapshot(page, "warn_checkbox_not_found");
      }
    } catch (e) {
      console.warn("[WARN] 완료 체크박스 체크 실패:", e.message);
      await debugSnapshot(page, "error_checkbox_check");
    }

    // 상담시간 선택 (11시, 12시, 13시) (모달 안에서)
    console.log(`[MODAL] 상담시간 ${time} 선택 중...`);
  
    // time은 "11:00" 형태, 드롭다운은 "오전11시" 형태일 가능성
    const startHour = parseInt(time.split(':')[0]);
    const endHour = startHour + 1; // 종료시간은 시작시간 + 1시간
    
    // 시간대별 라벨 (오전/오후를 명확히 구분, 짧은 표현 제거)
    const getTimeLabels = (hour) => {
      if (hour === 11) return [`오전11시`, `오전 11시`, `11시`];
      if (hour === 12) return [`오후12시`, `낮12시`, `오후 12시`, `12시`];
      if (hour === 13) return [`오후1시`, `오후 1시`]; // "1시" 제거 (오전으로 오인됨)
      if (hour === 14) return [`오후2시`, `오후 2시`]; // "2시" 제거
      if (hour === 15) return [`오후3시`, `오후 3시`];
      return [`${hour}시`];
    };
    
    const startLabels = getTimeLabels(startHour);
    const endLabels = getTimeLabels(endHour);
    
    // 상담시간 select: evaluate로 빠르게 선택
    await withPerf("modal_set_time_range", async () => {
      try {
        console.log(`[DEBUG] 시작시간: ${startLabels.join(', ')} / 종료시간: ${endLabels.join(', ')}`);
        
        const result = await page.evaluate(({ startLabels, endLabels }) => {
          const dialogs = document.querySelectorAll('[role="dialog"]');
          for (const dialog of dialogs) {
            if (window.getComputedStyle(dialog).display !== 'none') {
              const selects = Array.from(dialog.querySelectorAll('select')).filter(sel => sel.offsetParent !== null);
              
              let startSelect = null;
              let startLabel = '';
              let endSelect = null;
              let endLabel = '';
              
              // 1단계: 시작시간이 있는 select 찾기
              for (const sel of selects) {
                const options = Array.from(sel.options).map(opt => opt.text.trim());
                for (const label of startLabels) {
                  if (options.some(opt => opt === label || opt.includes(label))) {
                    startSelect = sel;
                    startLabel = label;
                    break;
                  }
                }
                if (startSelect) break;
              }
              
              // 2단계: 종료시간이 있는 select 찾기 (시작시간 select 이후의 select에서)
              if (startSelect) {
                const startIdx = selects.indexOf(startSelect);
                for (let i = startIdx + 1; i < selects.length; i++) {
                  const sel = selects[i];
                  const options = Array.from(sel.options).map(opt => opt.text.trim());
                  for (const label of endLabels) {
                    if (options.some(opt => opt === label || opt.includes(label))) {
                      endSelect = sel;
                      endLabel = label;
                      break;
                    }
                  }
                  if (endSelect) break;
                }
              }
              
              // 3단계: 시작시간 선택
              let startOk = false;
              if (startSelect && startLabel) {
                const options = Array.from(startSelect.options).map(opt => opt.text.trim());
                const idx = options.findIndex(opt => opt === startLabel || opt.includes(startLabel));
                if (idx >= 0) {
                  startSelect.selectedIndex = idx;
                  startSelect.dispatchEvent(new Event('change', { bubbles: true }));
                  startOk = true;
                }
              }
              
              // 4단계: 종료시간 선택
              let endOk = false;
              if (endSelect && endLabel) {
                const options = Array.from(endSelect.options).map(opt => opt.text.trim());
                const idx = options.findIndex(opt => opt === endLabel || opt.includes(endLabel));
                if (idx >= 0) {
                  endSelect.selectedIndex = idx;
                  endSelect.dispatchEvent(new Event('change', { bubbles: true }));
                  endOk = true;
                }
              }
              
              return { startOk, endOk, startLabel, endLabel };
            }
          }
          return { startOk: false, endOk: false, startLabel: '', endLabel: '' };
        }, { startLabels, endLabels }).catch(() => ({ startOk: false, endOk: false, startLabel: '', endLabel: '' }));

        if (result.startOk) {
          console.log(`[MODAL] 시작시간 ${result.startLabel || '?'} 선택 성공`);
        }
        if (result.endOk) {
          console.log(`[MODAL] 종료시간 ${result.endLabel || '?'} 선택 성공`);
        }

        if (!result.startOk || !result.endOk) {
          await debugSnapshot(page, "fail_set_time_range", { startLabels, endLabels, result });
          console.warn(`[WARN] 상담시간 선택 실패 (start=${result.startOk}, end=${result.endOk})`);
        }
      } catch (e) {
        await debugSnapshot(page, "error_set_time_range", { message: e.message });
        throw e;
      }
    });
  } // end if (fullInput)

  // 모달 스크롤을 맨 아래로 (저장 버튼이 하단에 있음)
  console.log("[MODAL] 모달 스크롤을 맨 아래로 이동...");
  await page.evaluate(() => {
    const modal = document.querySelector('[role="dialog"]');
    if (modal) {
      // 모달 자체를 스크롤
      modal.scrollTop = modal.scrollHeight;
      
      // 모달 내부의 스크롤 가능한 요소도 스크롤
      const scrollables = modal.querySelectorAll('.modal-body, .dialog-content, [class*="scroll"]');
      scrollables.forEach(el => {
        el.scrollTop = el.scrollHeight;
      });
    }
  }).catch(() => {});
  
  // 저장 버튼 클릭 (모달 안에서) - evaluate로 강화
  console.log("[MODAL] 저장 버튼 클릭 중...");
  
  let saved = await page.evaluate(() => {
    const dialogs = document.querySelectorAll('[role="dialog"]');
    for (const dialog of dialogs) {
      // display:none이 아닌 dialog만
      if (window.getComputedStyle(dialog).display !== 'none') {
        const buttons = dialog.querySelectorAll('button, input[type="button"], a, span[onclick*="저장"]');
        for (const btn of buttons) {
          const text = btn.textContent || btn.value || '';
          if (text.includes('저장')) {
            // visible 체크
            if (btn.offsetParent !== null) {
              btn.scrollIntoView({ behavior: 'instant', block: 'center' });
              btn.focus();
              btn.click();
              btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
              return true;
            }
          }
        }
      }
    }
    return false;
  }).catch(() => false);
  
  if (!saved) {
    console.warn("[WARN] evaluate로 저장 버튼 못 찾음, locator 시도...");
    // fallback: locator 시도
    const buttons = await dialog.locator('button, input[type="button"], a').all();
    for (const btn of buttons) {
      const text = await btn.textContent().catch(() => '') || '';
      const value = await btn.getAttribute('value').catch(() => '') || '';
      if (text.includes('저장') || value.includes('저장')) {
        const isVisible = await btn.isVisible().catch(() => false);
        if (isVisible) {
          await btn.scrollIntoViewIfNeeded().catch(() => {});
          await btn.click({ force: true, timeout: ACTION_TIMEOUT_MS }).catch(() => btn.click({ force: true }));
          console.log("[MODAL] 저장 버튼 클릭 성공 (locator)");
          saved = true;
          break;
        }
      }
    }
  } else {
    console.log("[MODAL] 저장 버튼 클릭 성공 (evaluate)");
  }
  
  if (!saved) {
    await debugSnapshot(page, "fail_click_save_button");
    throw new Error("저장 버튼을 찾을 수 없습니다");
  }

  // ========================================
  // 팝업 처리: 저장 → 등록 하시겠습니까? → 등록 되었습니다
  // ========================================
  
  console.log("[POPUP] 📋 1단계: '등록 하시겠습니까?' 팝업 처리 시작");
  
  // 팝업이 뜨기까지 잠깐 대기
  await page.waitForTimeout(1000);
  
  // 공통 확인 버튼 클릭 함수
  async function clickConfirmButton(popupKeyword, maxAttempts = 20) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await page.waitForTimeout(100); // 0.1초마다 체크 (더 빠르게!)
      
      const result = await page.evaluate((keyword) => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .ui-dialog, .modal, div[class*="dialog"]'));
        
        for (const dialog of dialogs) {
          const style = window.getComputedStyle(dialog);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          
          const text = (dialog.innerText || dialog.textContent || '').trim();
          
          // 키워드가 있거나 확인 버튼이 있는 팝업
          const hasKeyword = keyword ? text.includes(keyword) : true;
          
          if (hasKeyword) {
            const buttons = Array.from(dialog.querySelectorAll('button, input[type="button"], a'));
            
            for (const btn of buttons) {
              const btnText = (btn.innerText || btn.textContent || btn.value || '').trim();
              const btnClass = btn.className || '';
              
              // "확인" 버튼 찾기 (취소/닫기 제외)
              if (btnText.includes('확인') && 
                  !btnText.includes('취소') && 
                  !btnClass.includes('close') && 
                  !btnClass.includes('titlebar')) {
                
                // 클릭!
                btn.focus();
                btn.click();
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                if (btn.onclick) btn.onclick();
                
                return { success: true, popupText: text.substring(0, 100) };
              }
            }
          }
        }
        return { success: false };
      }, popupKeyword);
      
      if (result.success) {
        return { success: true, popupText: result.popupText, attempt: attempt + 1 };
      }
    }
    
    return { success: false };
  }
  
  // 1단계: fullInput에 따라 다른 팝업 키워드
  const firstPopupKeyword = fullInput ? '하시겠습니까' : '진행하시겠습니까';
  console.log(`[POPUP] 1단계 팝업 키워드: "${firstPopupKeyword}" (fullInput=${fullInput})`);
  
  // 1번째 팝업 확인 버튼 클릭하고 사라질 때까지 확인
  let firstPopupClosed = false;
  
  for (let retry = 0; retry < 30; retry++) {
    await page.waitForTimeout(200);
    
    const result = await page.evaluate((keyword) => {
      const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .ui-dialog, .modal, div[class*="dialog"]'));
      
      for (const dialog of dialogs) {
        const style = window.getComputedStyle(dialog);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        
        const text = (dialog.innerText || dialog.textContent || '').trim();
        
        // 1번째 팝업 키워드 확인
        if (text.includes(keyword)) {
          // "확인" 버튼 찾기
          const allButtons = Array.from(dialog.querySelectorAll('button, input[type="button"], a, span'));
          
          for (const btn of allButtons) {
            const btnText = (btn.innerText || btn.textContent || btn.value || '').trim();
            const btnClass = btn.className || '';
            
            if (btnText === '확인' && 
                !btnText.includes('취소') && 
                !btnClass.includes('close') && 
                !btnClass.includes('titlebar')) {
              
              // 여러 방법으로 클릭
              btn.focus();
              btn.scrollIntoView({ block: 'center' });
              btn.click();
              btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
              btn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
              btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
              if (btn.onclick) {
                try { btn.onclick(); } catch(e) {}
              }
              
              return { clicked: true, popupText: text.substring(0, 100) };
            }
          }
        }
      }
      
      return { clicked: false };
    }, firstPopupKeyword);
    
    if (result.clicked) {
      console.log(`[POPUP] ✅ 1단계: '${firstPopupKeyword}' 확인 클릭 (${retry + 1}번째 시도)`);
      console.log(`[POPUP] 1단계 팝업 내용: ${result.popupText}`);
      
      // 모든 경우에 사라짐 확인 (최대 10초)
      console.log("[POPUP] 1단계 팝업 사라질 때까지 대기 중...");
      for (let wait = 0; wait < 100; wait++) {
        await page.waitForTimeout(100);
        
        const stillThere = await page.evaluate((keyword) => {
          const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .ui-dialog, .modal'));
          for (const dialog of dialogs) {
            const style = window.getComputedStyle(dialog);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const text = (dialog.innerText || dialog.textContent || '').trim();
            if (text.includes(keyword)) return true;
          }
          return false;
        }, firstPopupKeyword).catch(() => false); // 에러나면 사라진 것으로 간주
        
        if (!stillThere) {
          console.log(`[POPUP] ✅ 1단계 팝업 완전히 사라짐 (${wait * 0.1}초)`);
          firstPopupClosed = true;
          break;
        }
      }
      
      if (firstPopupClosed) break;
      
      console.log(`[POPUP] ⚠️ 1단계 팝업 아직 안 사라짐, 다시 클릭 (${retry + 1})`);
    } else {
      // 팝업을 못 찾음 = 이미 사라진 것으로 간주
      if (retry > 0) {
        console.log(`[POPUP] ✅ 1단계 팝업 찾을 수 없음 → 이미 사라진 것으로 간주`);
        firstPopupClosed = true;
        break;
      }
    }
    
    if (retry % 10 === 0 && retry > 0) {
      console.log(`[POPUP] ⏳ 1단계 팝업 처리 중... (${retry * 0.2}초 경과)`);
    }
  }
  
  if (!firstPopupClosed) {
    await debugSnapshot(page, "fail_first_popup_not_closed");
    throw new Error(`'${firstPopupKeyword}' 팝업을 닫을 수 없습니다`);
  }
  
  // 2단계: "되었습니다" 확인 클릭 (공통)
  console.log("[POPUP] 📋 2단계: '되었습니다' 팝업 처리 시작")
  
  let secondPopupClosed = false;
  
  try {
    // 최대 150번 시도 (30초)
    for (let bigRetry = 0; bigRetry < 150; bigRetry++) {
      await page.waitForTimeout(200);
      
      const result = await page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .ui-dialog, .modal, div[class*="dialog"]'));
        
        for (const dialog of dialogs) {
          const style = window.getComputedStyle(dialog);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          
          const text = (dialog.innerText || dialog.textContent || '').trim();
          
          // "되었습니다" 키워드 찾기 (1번째 팝업 키워드는 제외)
          if ((text.includes('되었습니다') || text.includes('CST')) && 
              !text.includes('하시겠습니까') && 
              !text.includes('방문약속')) {
            
            // "확인" 버튼 찾기
            const allButtons = Array.from(dialog.querySelectorAll('button, input[type="button"], a, span'));
            
            for (const btn of allButtons) {
              const btnText = (btn.innerText || btn.textContent || btn.value || '').trim();
              const btnClass = btn.className || '';
              
              if (btnText === '확인' && 
                  !btnClass.includes('close') && 
                  !btnClass.includes('titlebar')) {
                
                btn.focus();
                btn.scrollIntoView({ block: 'center' });
                btn.click();
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                if (btn.onclick) {
                  try { btn.onclick(); } catch(e) {}
                }
                
                return { clicked: true, popupText: text.substring(0, 100) };
              }
            }
          }
        }
        
        return { clicked: false };
      });
      
      if (result.clicked) {
        console.log(`[POPUP] ✅ 2단계: '되었습니다' 확인 버튼 클릭 (${bigRetry + 1}번째 시도)`);
        console.log(`[POPUP] 2단계 팝업 내용: ${result.popupText}`);
        secondPopupClosed = true;
        break;
      }
      
      if (bigRetry % 10 === 0 && bigRetry > 0) {
        console.log(`[POPUP] ⏳ 2단계 팝업 찾는 중... (${bigRetry * 0.2}초 경과)`);
      }
    }
  } catch (e) {
    if (e.message && (e.message.includes('Execution context was destroyed') || 
                       e.message.includes('Target page') || 
                       e.message.includes('detached'))) {
      console.log("[POPUP] ⚠️ Context destroyed - 자동 닫힘으로 간주");
      secondPopupClosed = true;
    } else {
      throw e;
    }
  }
  
  if (!secondPopupClosed) {
    await debugSnapshot(page, "fail_second_popup");
    throw new Error("'되었습니다' 팝업을 닫을 수 없습니다");
  }
  
  // 모달이 완전히 닫힐 때까지 대기
  console.log("[POPUP] ✅✅ 모든 팝업 처리 완료! 모달 닫힘 대기 중...");
  
  try {
    // 최대 5초 대기
    for (let i = 0; i < 50; i++) {
      await page.waitForTimeout(100);
      
      const modalClosed = await page.evaluate(() => {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .ui-dialog, .modal'));
        for (const dialog of dialogs) {
          const style = window.getComputedStyle(dialog);
          if (style.display !== 'none' && style.visibility !== 'hidden') {
            return false;
          }
        }
        return true;
      }).catch(() => true); // 에러나면 닫힌 것으로 간주
      
      if (modalClosed) {
        console.log(`[POPUP] ✅ 모달 완전히 닫힘 확인 (${i * 0.1}초 경과)`);
        break;
      }
    }
  } catch (e) {
    console.log("[POPUP] ⚠️ 모달 닫힘 확인 중 에러 (무시하고 계속)");
  }
  
  await page.waitForTimeout(1000).catch(() => {});
  console.log("[POPUP] 🎉 다음 고객 준비 완료");
}

async function logout(page) {
  // 화면을 맨 위로 스크롤 (로그아웃 버튼이 헤더에 있음)
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(500);
  
  // 우측 상단 이름 클릭(#topFcNm) → 로그아웃 (evaluate로 클릭)
  console.log("[LOGOUT] 사용자 이름 버튼 클릭 중...");
  const nameClicked = await page.evaluate(() => {
    const nameBtn = document.querySelector('#topFcNm');
    if (nameBtn) {
      nameBtn.focus();
      nameBtn.click();
      return true;
    }
    return false;
  });
  
  if (!nameClicked) {
    console.error("[ERROR] 사용자 이름 버튼(#topFcNm)을 찾을 수 없음");
    throw new Error("로그아웃 버튼을 찾을 수 없습니다");
  }
  
  await page.waitForTimeout(1000);

  // 로그아웃 버튼 클릭 (evaluate로 더 확실하게)
  console.log("[LOGOUT] 로그아웃 버튼 찾는 중...");
  const logoutClicked = await page.evaluate(() => {
    // 모든 텍스트가 "로그아웃"인 요소 찾기
    const allElements = document.querySelectorAll('button, a, li, span, div');
    for (const el of allElements) {
      const text = (el.textContent || '').trim();
      if (text === '로그아웃') {
        el.focus();
        el.click();
        if (el.onclick) el.onclick();
        return true;
      }
    }
    return false;
  });
  
  if (!logoutClicked) {
    console.warn("[WARN] 로그아웃 버튼을 evaluate로 못 찾음, Playwright locator 시도...");
    const logoutBtn = page
      .getByRole("button", { name: "로그아웃" })
      .or(page.getByRole("menuitem", { name: "로그아웃" }))
      .or(page.getByRole("link", { name: "로그아웃" }))
      .or(page.getByText("로그아웃", { exact: true }));
    await logoutBtn.click();
  } else {
    console.log("[LOGOUT] ✅ 로그아웃 버튼 클릭 성공");
  }
  
  // 로그인 화면으로 돌아갔는지 확인 (페이지가 닫힐 수 있으므로 catch)
  try {
    await page.locator("#btnLogin").waitFor({ timeout: 10000 });
    console.log("[LOGOUT] ✅ 로그아웃 완료 (로그인 화면 확인)");
  } catch (e) {
    // 페이지가 닫혔거나 다른 이유로 실패 → 로그아웃은 성공했을 가능성 높음
    console.log("[LOGOUT] ✅ 로그아웃 완료 (페이지 전환됨)");
  }
}

async function runForOneUser(user) {
  let context;
  if (USE_REAL_CHROME_PROFILE) {
    // NOTE: Chrome이 실행 중이면 프로필 락으로 실패할 수 있음. (Chrome 종료 후 실행 권장)
    context = await chromium.launchPersistentContext(CHROME_USER_DATA_DIR, {
      headless: false,
      executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      // 보안모듈이 확장프로그램 기반인 경우가 있어, 기본으로 비활성화되는 extensions 플래그를 제거
      // 또한 자동화 탐지를 줄이기 위해 --enable-automation도 제거(환경에 따라 차단 팝업을 줄이는 데 도움)
      ignoreDefaultArgs: ["--disable-extensions", "--enable-automation", "--disable-component-extensions-with-background-pages"],
      slowMo: SLOW_MO_MS > 0 ? SLOW_MO_MS : undefined,
      viewport: null,
      ignoreHTTPSErrors: true,
      args: buildChromeArgs(),
    });
  } else {
    const browser = await chromium.launch({
      headless: false,
      executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      ignoreDefaultArgs: ["--disable-extensions", "--enable-automation", "--disable-component-extensions-with-background-pages"],
      slowMo: SLOW_MO_MS > 0 ? SLOW_MO_MS : undefined,
      args: buildChromeArgs(),
    });
    context = await browser.newContext({
      viewport: null,
      ignoreHTTPSErrors: true,
    });
    // browser는 context.close()에서 같이 닫히지 않으므로, context에 매달아 관리
    context._ownedBrowser = browser;
  }

  const page = context.pages()[0] || (await context.newPage());
  attachPopupAndDialogHandlers(page);
  // Debug: unexpected closes help diagnose "Target page has been closed"
  try {
    page.on("close", () => console.warn(`[PAGE_CLOSED] user=${user.code} name=${user.name}`));
  } catch {}
  try {
    context.on("close", () => console.warn(`[CONTEXT_CLOSED] user=${user.code} name=${user.name}`));
  } catch {}
  try {
    const b = context._ownedBrowser || context.browser?.();
    if (b && b.on) b.on("disconnected", () => console.warn(`[BROWSER_DISCONNECTED] user=${user.code} name=${user.name}`));
  } catch {}

  // 일부 사이트는 navigator.webdriver 등을 보고 자동화로 판단해 차단/팝업을 띄움
  await page.addInitScript(() => {
    try {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    } catch {}
  });

  try {
    if (INSTALL_ASSIST) {
      await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
      console.log(
        `[INSTALL_ASSIST] If you see 'PC 프로그램 통합설치', click 다운로드/설치 then reboot if required. Waiting ${Math.round(
          INSTALL_ASSIST_WAIT_MS / 1000
        )}s...`
      );
      await page.waitForTimeout(INSTALL_ASSIST_WAIT_MS);
      return;
    }

    if (DRY_RUN) {
      await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(4000);
      logResult({
        type: "account",
        status: "dry_run",
        name: user.name,
        code: user.code,
      });
      return;
    }

    const loginRes = await loginWithRetry(page, user);
    if (!loginRes.ok) {
      // 2회 실패 시 스킵(3회 락 방지)
      logResult({
        type: "account",
        status: "skipped",
        reason: "login_failed_twice_skip_to_avoid_lockout",
        name: user.name,
        code: user.code,
        attempts: loginRes.attempts,
        error: loginRes.error,
      });
      return;
    }

    if (STOP_AFTER_LOGIN) {
      logResult({
        type: "account",
        status: "login_only_success",
        name: user.name,
        code: user.code,
      });
      // 로그인 직후 바로 로그아웃까지 확인하려면 아래 주석 해제 가능
      // await logout(page);
      return;
    }

    await goToActivityPlan(page);

    // 첫 번째 고객을 위해 미등록 탭 클릭 + 조회 (한 번만!)
    const contentFrame = await goToUnregisteredAndSearch(page);
    
    let doneCount = 0;
    while (doneCount < CUSTOMER_TARGET_PER_USER) {
      // 두 번째 고객부터는 테이블이 있는지 확인하고, 없으면 조회 재실행
      if (doneCount > 0) {
        try {
          await contentFrame.locator('table tbody tr').first().waitFor({ state: 'visible', timeout: 3000 });
        } catch (e) {
          console.log("[NAV] 테이블 없음, 조회 버튼 재클릭...");
          // 조회 버튼 재클릭
          await page.evaluate(() => {
            const iframe = document.querySelector('iframe[src*="amitmsm001m"]');
            if (iframe && iframe.contentWindow) {
              const buttons = Array.from(iframe.contentWindow.document.querySelectorAll('button, input[type="button"], a'));
              for (const btn of buttons) {
                const text = (btn.textContent || btn.value || '').trim();
                if (text === '조회' || text.includes('조회')) {
                  btn.click();
                  break;
                }
              }
            }
          });
          await page.waitForTimeout(3000); // 조회 결과 대기
        }
      }
      
      // 페이지네이션 6번으로 이동
      await goToPaginationLast(contentFrame);
      
      // 체크박스 선택 + 활동계획 입력 버튼
      await openAnyCustomerAndClickPlanInput(contentFrame);
      
      // 처음 3명: 전체 입력, 나머지 7명: 날짜만 (DATE_ONLY=1이면 전부 날짜만)
      const dateOnlyMode = process.env.DATE_ONLY === '1';
      const fullInput = dateOnlyMode ? false : (doneCount < 3);
      await fillAndSaveActivityPlan(contentFrame, { time: pickTime(doneCount), fullInput });
      
      doneCount += 1;
      console.log(`[진행] ✅ ${doneCount}/${CUSTOMER_TARGET_PER_USER} 고객 처리 완료`);
      
      // 다음 고객을 위한 짧은 대기 (모달 닫히고 화면 준비)
      if (doneCount < CUSTOMER_TARGET_PER_USER) {
        await page.waitForTimeout(2000);
      }
    }

    await logout(page);

    logResult({
      type: "account",
      status: "success",
      name: user.name,
      code: user.code,
      customersPlanned: CUSTOMER_TARGET_PER_USER,
    });
  } finally {
    await context.close().catch(() => {});
    if (context._ownedBrowser) {
      await context._ownedBrowser.close().catch(() => {});
    }
    if (global.__local55922Proxy) {
      try {
        global.__local55922Proxy.close();
      } catch {}
      global.__local55922Proxy = null;
    }
  }
}

async function runForOneUserWithRestart(user, maxRestarts = 2) {
  // If the browser/page closes unexpectedly before login completes,
  // restarting the browser is safe (it doesn't count as a password failure attempt).
  for (let restart = 0; restart <= maxRestarts; restart += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await runForOneUser(user);
      return;
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      const isClosed =
        msg.includes("Target page, context or browser has been closed") ||
        msg.includes("browser has been closed") ||
        msg.includes("context or browser has been closed") ||
        msg.includes("Target page") ||
        msg.includes("BROWSER_DISCONNECTED");

      console.warn(`[RESTART] user=${user.code} try=${restart + 1}/${maxRestarts + 1} err=${msg}`);
      if (!isClosed || restart >= maxRestarts) throw e;
      // small backoff before relaunch
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

async function main() {
  if (!SKIP_PREFLIGHT && !DRY_RUN && !PROBE_KEYPAD && !INSTALL_ASSIST) {
    await preflightSecurityAgents();
  }

  const accountsPath = path.join(__dirname, "accounts.json");
  const raw = JSON.parse(fs.readFileSync(accountsPath, "utf-8"));
  let accounts = raw.map((a) => ({
    name: safeStr(a.name),
    code: safeStr(a.code),
    password: safeStr(a.password),
  }));

  // Filters: CLI args > ONLY_NAMES/ONLY_CODES > ONLY_CODE
  const cliTargets = parseTargetsFromArgv(process.argv);
  if (cliTargets.length) {
    accounts = accounts.filter((a) => cliTargets.includes(a.name) || cliTargets.includes(a.code));
  } else {
    const onlyNamesList = parseList(ONLY_NAMES);
    const onlyCodesList = parseList(ONLY_CODES);
    if (onlyNamesList.length || onlyCodesList.length) {
      accounts = accounts.filter((a) => onlyNamesList.includes(a.name) || onlyCodesList.includes(a.code));
    } else if (ONLY_CODE) {
      accounts = accounts.filter((a) => a.code === ONLY_CODE);
    }
  }

  if (!accounts.length) {
    console.warn(
      "[WARN] No accounts matched the given filters. " +
        "Use: `npm start -- <name/code>...` or set ONLY_NAMES/ONLY_CODES/ONLY_CODE."
    );
    return;
  }

  if (ACCOUNT_LIMIT > 0) {
    accounts = accounts.slice(0, ACCOUNT_LIMIT);
  }

  // 동시 접속 정책 고려: 기본은 1명씩 순차 실행
  for (const acc of accounts) {
    console.log(`[START] user=${acc.code} name=${acc.name}`);
    await runForOneUserWithRestart(acc);
    console.log(`[DONE]  user=${acc.code} name=${acc.name}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
