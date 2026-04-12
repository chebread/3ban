import express from "express";
import crypto from "crypto";
import dotenv from "dotenv";
import rateLimit from "express-rate-limit";
import { initializeApp } from "firebase/app";
import {
  getFirestore,
  doc,
  setDoc,
  collection,
  addDoc,
  getDocs,
  query,
  orderBy,
  limit,
  writeBatch,
  where,
} from "firebase/firestore";

dotenv.config();
const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// 1. Firebase 초기 설정
const firebaseConfig = {
  apiKey: process.env.FIREBASE_API_KEY,
  authDomain: process.env.FIREBASE_AUTH_DOMAIN,
  projectId: process.env.FIREBASE_PROJECT_ID,
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
};
const fbApp = initializeApp(firebaseConfig);
const db = getFirestore(fbApp);

const applyLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 5,
  message: `<div class="alert error">도배 금지! 잠시 후 시도하세요.</div>`,
});

function secureShuffle<T>(array: T[]): T[] {
  const arr = [...array];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const temp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = temp;
  }
  return arr;
}

// [Router 1] 선착순 신청
app.post("/api/apply", applyLimiter, async (req, res) => {
  const { studentId, zone } = req.body;

  // 1. 필수 입력 확인
  if (!studentId) {
    // status(200)을 유지해야 HTMX가 화면에 에러를 그려줍니다.
    return res.send(`<div class="alert error">학번을 입력해주세요.</div>`);
  }

  // 2. 학번 범위 검증 (30301 ~ 30399)
  const idNum = parseInt(studentId);
  if (isNaN(idNum) || idNum < 30301 || idNum > 30399) {
    return res.send(
      `<div class="alert error">[오류] 학번 범위(30301~30399)가 아닙니다.</div>`,
    );
  }

  try {
    // 3. 중복 신청 확인
    const q = query(
      collection(db, "applications"),
      where("studentId", "==", studentId),
    );
    const checkSnapshot = await getDocs(q);

    if (!checkSnapshot.empty) {
      // 이미 신청된 경우 메시지만 전송 (HTMX가 갈아끼울 수 있게 200 OK 상태)
      return res.send(
        `<div class="alert error">[경고] 이미 신청된 학번입니다 (${studentId}).</div>`,
      );
    }

    // 4. 저장
    await addDoc(collection(db, "applications"), {
      studentId,
      isJungsi: zone === "jungsi",
      timestamp: Date.now(),
    });

    res.send(`<div class="alert success">[성공] ${studentId} 신청 완료!</div>`);
  } catch (e) {
    console.error(e);
    res.send(`<div class="alert error">DB 서버 오류가 발생했습니다.</div>`);
  }
});

// [Router 2] 제비뽑기 실행 (보안 검증 및 물리 배치 로직)
app.post("/api/draw", async (req, res) => {
  // 1. 헤더에서 관리자 비밀번호 확인
  const password = req.headers["x-admin-password"];
  if (!password || password !== process.env.RESET_PASSWORD) {
    return res
      .status(401)
      .send(
        `<div class="alert error">❌ 권한이 없습니다. 비밀번호를 확인하세요.</div>`,
      );
  }

  try {
    // 2. 신청 내역 가져오기 (시간순)
    const q = query(
      collection(db, "applications"),
      orderBy("timestamp", "asc"),
    );
    const snapshot = await getDocs(q);

    // 3. 중복 제거 (가장 먼저 신청한 내역만 인정)
    const uniqueApps = new Map();
    snapshot.forEach((d) => {
      const data = d.data();
      if (!uniqueApps.has(data.studentId)) uniqueApps.set(data.studentId, data);
    });

    let susiApps: string[] = [];
    let jungsiApps: string[] = [];
    uniqueApps.forEach((data) => {
      if (data.isJungsi) jungsiApps.push(data.studentId);
      else susiApps.push(data.studentId);
    });

    // 4. 영역별 정원 제한 (25명) 및 초과 인원 튕겨내기
    const MAX_ZONE = 25;
    const TOTAL_SEATS = 35;
    let kickedOut: string[] = [];

    if (susiApps.length > MAX_ZONE) {
      kickedOut.push(...susiApps.slice(MAX_ZONE));
      jungsiApps.push(...susiApps.slice(MAX_ZONE)); // 튕겨나간 인원은 반대 영역으로 이동
      susiApps = susiApps.slice(0, MAX_ZONE);
    }
    if (jungsiApps.length > MAX_ZONE) {
      kickedOut.push(...jungsiApps.slice(MAX_ZONE));
      susiApps.push(...jungsiApps.slice(MAX_ZONE));
      jungsiApps = jungsiApps.slice(0, MAX_ZONE);
    }

    // 5. 영역별 좌석 비율 계산
    const totalIn = susiApps.length + jungsiApps.length;
    let jungsiSeatCount =
      totalIn > 0
        ? Math.round(TOTAL_SEATS * (jungsiApps.length / totalIn))
        : 17;
    jungsiSeatCount = Math.max(10, Math.min(25, jungsiSeatCount)); // 최소 10석, 최대 25석 보장
    const susiSeatCount = TOTAL_SEATS - jungsiSeatCount;

    // 6. 셔플 및 배치 (공석 채우기)
    const susiPool = secureShuffle([
      ...susiApps,
      ...Array(susiSeatCount - susiApps.length).fill("공석"),
    ]);
    const jungsiPool = secureShuffle([
      ...jungsiApps,
      ...Array(jungsiSeatCount - jungsiApps.length).fill("공석"),
    ]);

    const finalLayout = [...susiPool, ...jungsiPool];

    // 7. HTML 결과 생성
    let html =
      kickedOut.length > 0
        ? `<div class="kicked-out-alert">🚨 영역 정원초과 이동: ${kickedOut.join(", ")}</div>`
        : "";

    html += `<div class="classroom"><div class="chalkboard">칠 판 (교 탁)</div><div class="seating-chart">`;

    finalLayout.forEach((id, i) => {
      const isSusiZone = i < susiSeatCount;
      const zoneName = isSusiZone ? "수시" : "정시";
      html += `
        <div class="seat ${id === "공석" ? "empty" : isSusiZone ? "susi" : "jungsi"}">
          <div class="seat-number">${i + 1} (${zoneName})</div>
          <div class="student-id">${id}</div>
        </div>`;
    });
    html += `</div></div>`;

    // 프론트엔드 확정용 임시 데이터 주입
    html += `<input type="hidden" id="temp-data" value='${JSON.stringify({ layout: finalLayout, kickedOut, susiSeatCount })}'>`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (e) {
    console.error(e);
    res.status(500).send("배정 연산 중 서버 오류 발생");
  }
});

// [Router 3] 자리 확정 (보안 검증 및 DB 최종 기록)
app.post("/api/confirm", async (req, res) => {
  // 1. 헤더에서 관리자 비밀번호 확인
  const password = req.headers["x-admin-password"];
  if (!password || password !== process.env.RESET_PASSWORD) {
    return res.status(401).send("인증 실패: 권한이 없습니다.");
  }

  const { layout, kickedOut, susiSeatCount } = req.body;

  try {
    // 2. 좌석 데이터 매핑
    const assignments: any = {};
    layout.forEach((id: string, i: number) => {
      assignments[i + 1] = { id, zone: i < susiSeatCount ? "수시" : "정시" };
    });

    // 3. Firestore에 최종 결과 저장
    const timestampID = Date.now().toString();
    await setDoc(doc(db, "seats", timestampID), {
      assignments,
      updatedAt: Date.now(),
    });

    // 4. 영역에서 밀려난 학생들에게 우선권(priority) 부여
    for (const id of kickedOut) {
      await setDoc(
        doc(db, "students", id),
        { priority: true },
        { merge: true },
      );
    }

    res.send(
      `<div class="alert success">✅ 최종 자리가 DB에 저장되었습니다! (ID: ${timestampID})</div>`,
    );
  } catch (e) {
    console.error(e);
    res.status(500).send("저장 중 서버 오류 발생");
  }
});

// [Router 4] 조회 (가장 최신 배정 결과 1개 가져오기)
app.get("/api/current-seats", async (req, res) => {
  try {
    // 🔥 중요: updatedAt 기준 내림차순 정렬하여 가장 최신 것 1개만 가져옴
    const q = query(
      collection(db, "seats"),
      orderBy("updatedAt", "desc"),
      limit(1),
    );
    const querySnapshot = await getDocs(q);

    if (querySnapshot.empty) {
      return res.send(
        "<div style='text-align:center; padding:20px;'>아직 확정된 배정 결과가 없습니다.</div>",
      );
    }

    const docSnap = querySnapshot.docs[0];
    const { assignments, updatedAt } = docSnap.data();

    let html = `<div class="classroom"><div class="chalkboard">칠 판</div><div class="seating-chart">`;
    for (let i = 1; i <= 35; i++) {
      const item = assignments[i];
      const id = item?.id || "공석";
      const zoneName = item?.zone || (i <= 17 ? "수시" : "정시");
      const isEmpty = id === "공석";
      const zoneClass = zoneName === "정시" ? "jungsi" : "susi";

      html += `
        <div class="seat ${isEmpty ? "empty" : "confirmed " + zoneClass}">
          <div class="seat-number">${i}번 (${zoneName})</div>
          <div class="student-id">${id}</div>
        </div>`;
    }
    html += `</div></div><p style="text-align:right; font-size:20px; color:#888;">업데이트 시각: ${new Date(updatedAt).toLocaleString("ko-KR")}</p>`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (e: any) {
    // 💡 500 에러 시 터미널(Console)을 확인하세요. 인덱스 생성 링크가 뜰 수 있습니다.
    console.error("Firestore Error:", e.message);
    res
      .status(500)
      .send(`<div class="alert error">서버 오류 (인덱스 생성 확인 필요)</div>`);
  }
});

app.post("/api/reset", async (req, res) => {
  const { password } = req.body;

  if (!password || password !== process.env.RESET_PASSWORD) {
    return res.status(401).send(`<div class="alert error">비밀번호 오류</div>`);
  }

  try {
    const cols = ["applications", "students"];
    for (const colName of cols) {
      const snapshot = await getDocs(collection(db, colName));
      if (snapshot.empty) continue;

      const batch = writeBatch(db); // 이제 import 했으므로 에러 안 남
      snapshot.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
    res.send(`<div class="alert success">🧹 초기화 완료!</div>`);
  } catch (e: any) {
    console.error("RESET_ERROR:", e.message);
    res.status(500).send(`초기화 중 오류: ${e.message}`);
  }
});

export default app;
