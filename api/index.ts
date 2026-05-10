import express from "express";
import crypto from "crypto";
import dotenv from "dotenv";
import rateLimit from "express-rate-limit";
import { initializeApp } from "firebase/app";
import {
  getFirestore,
  doc,
  getDoc,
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
  message: `<div class="alert error">잠시 후 시도하세요.</div>`,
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

// [관리자: 신청 시작/종료 토글]
app.post("/api/toggle-apply", async (req, res) => {
  const password = req.headers["x-admin-password"];
  if (!password || password !== process.env.RESET_PASSWORD) {
    return res.status(401).send("권한 없음");
  }

  const { action } = req.body;
  const isActive = action === "open";
  const expiresAt = isActive ? Date.now() + 30 * 60 * 1000 : 0;

  try {
    await setDoc(doc(db, "settings", "appStatus"), {
      active: isActive,
      expiresAt: expiresAt,
    });
    res.send(
      `<div class="alert success">${isActive ? "신청이 시작되었습니다! (30분 후 자동 종료)" : "신청이 강제 종료되었습니다."}</div>`,
    );
  } catch (e) {
    console.error(e);
    res.status(500).send("서버 오류");
  }
});

// [신청 현황판 HTML 반환] (30306 결원 반영)
app.get("/api/application-status", async (req, res) => {
  try {
    const snap = await getDocs(collection(db, "applications"));
    const appliedSet = new Set();
    snap.forEach((d) => appliedSet.add(parseInt(d.data().studentId)));

    let html = `<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(50px, 1fr)); gap: 8px;">`;
    for (let i = 1; i <= 35; i++) {
      if (i === 6) continue; // 30306번 칸 아예 생성 안 함 (결원 처리)

      const id = 30300 + i;
      const isApplied = appliedSet.has(id);
      const bg = isApplied ? "#28a745" : "#e9ecef";
      const color = isApplied ? "white" : "#999";
      const border = isApplied ? "none" : "1px solid #ccc";

      html += `<div style="background: ${bg}; color: ${color}; border: ${border}; padding: 10px 0; text-align: center; border-radius: 6px; font-size: 12px; font-weight: bold;">
        ${id}
      </div>`;
    }
    html += `</div>`;
    res.send(html);
  } catch (e) {
    res.send("현황을 불러올 수 없습니다.");
  }
});

// [Router 1] 선착순 신청
app.post("/api/apply", applyLimiter, async (req, res) => {
  try {
    const statusSnap = await getDoc(doc(db, "settings", "appStatus"));
    if (!statusSnap.exists()) {
      return res.send(
        `<div class="alert error">아직 신청 기간이 아닙니다.</div>`,
      );
    }
    const status = statusSnap.data();
    if (!status.active || Date.now() > status.expiresAt) {
      return res.send(
        `<div class="alert error">아직 신청 기간이 아니거나 종료되었습니다.</div>`,
      );
    }

    const { studentId, zone } = req.body;
    if (!studentId)
      return res.send(`<div class="alert error">학번을 입력해주세요.</div>`);

    const idNum = parseInt(studentId);

    // 30306번 신청 시도 원천 차단
    if (idNum === 30306) {
      return res.send(
        `<div class="alert error">[오류] 해당 학번(30306)은 결원입니다.</div>`,
      );
    }

    if (idNum === 30336) {
      return res.send(
        `<div class="alert error">[오류] 해당 학번(30336)은 위탁 학생입니다.</div>`,
      );
    }

    if (isNaN(idNum) || idNum < 30301 || idNum > 30335) {
      return res.send(
        `<div class="alert error">[오류] 학번 범위(30301~30335)가 아닙니다.</div>`,
      );
    }

    const q = query(
      collection(db, "applications"),
      where("studentId", "==", studentId),
    );
    const checkSnapshot = await getDocs(q);

    if (!checkSnapshot.empty) {
      return res.send(
        `<div class="alert error">[경고] 이미 신청된 학번입니다 (${studentId}).</div>`,
      );
    }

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

// [Router 2] 제비뽑기 실행 (15번 자리 제거 및 34석 세팅)
app.post("/api/draw", async (req, res) => {
  const password = req.headers["x-admin-password"];
  if (!password || password !== process.env.RESET_PASSWORD) {
    return res
      .status(401)
      .send(`<div class="alert error">권한이 없습니다.</div>`);
  }

  try {
    const q = query(
      collection(db, "applications"),
      orderBy("timestamp", "asc"),
    );
    const snapshot = await getDocs(q);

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

    const MAX_ZONE = 25;
    const TOTAL_SEATS = 34; // 🔥 35명에서 34명으로 수정
    let kickedOut: string[] = [];

    if (susiApps.length > MAX_ZONE) {
      kickedOut.push(...susiApps.slice(MAX_ZONE));
      jungsiApps.push(...susiApps.slice(MAX_ZONE));
      susiApps = susiApps.slice(0, MAX_ZONE);
    }
    if (jungsiApps.length > MAX_ZONE) {
      kickedOut.push(...jungsiApps.slice(MAX_ZONE));
      susiApps.push(...jungsiApps.slice(MAX_ZONE));
      jungsiApps = jungsiApps.slice(0, MAX_ZONE);
    }

    const totalIn = susiApps.length + jungsiApps.length;
    let jungsiSeatCount =
      totalIn > 0
        ? Math.round(TOTAL_SEATS * (jungsiApps.length / totalIn))
        : 17;
    jungsiSeatCount = Math.max(9, Math.min(25, jungsiSeatCount)); // 34석 기준 최소/최대치 미세 조정
    const susiSeatCount = TOTAL_SEATS - jungsiSeatCount;

    const susiPool = secureShuffle([
      ...susiApps,
      ...Array(susiSeatCount - susiApps.length).fill("공석"),
    ]);
    const jungsiPool = secureShuffle([
      ...jungsiApps,
      ...Array(jungsiSeatCount - jungsiApps.length).fill("공석"),
    ]);

    const finalLayout = [...susiPool, ...jungsiPool]; // 총 34개 배열

    let html =
      kickedOut.length > 0
        ? `<div class="kicked-out-alert">영역 정원초과 이동: ${kickedOut.join(", ")}</div>`
        : "";

    html += `<div class="classroom"><div class="chalkboard">칠 판 (교 탁)</div><div class="seating-chart">`;

    let seatNumber = 1;
    let layoutIndex = 0;

    // 🔥 물리적 7x5 그리드 (35칸) 순회
    for (let i = 1; i <= 35; i++) {
      // 15번째 물리적 칸은 투명 처리하고 넘김
      if (i === 15) {
        html += `<div class="seat" style="visibility: hidden; border: none; box-shadow: none; background: transparent;"></div>`;
        continue;
      }

      const id = finalLayout[layoutIndex];
      const isSusiZone = layoutIndex < susiSeatCount;
      const zoneName = isSusiZone ? "수시" : "정시";

      html += `
        <div class="seat ${id === "공석" ? "empty" : isSusiZone ? "susi" : "jungsi"}">
          <div class="seat-number">${seatNumber} (${zoneName})</div>
          <div class="student-id">${id}</div>
        </div>`;

      layoutIndex++;
      seatNumber++;
    }
    html += `</div></div>`;

    html += `<input type="hidden" id="temp-data" value='${JSON.stringify({ layout: finalLayout, kickedOut, susiSeatCount })}'>`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (e) {
    console.error(e);
    res.status(500).send("배정 연산 중 서버 오류 발생");
  }
});

// [Router 3] 자리 확정
app.post("/api/confirm", async (req, res) => {
  const password = req.headers["x-admin-password"];
  if (!password || password !== process.env.RESET_PASSWORD) {
    return res.status(401).send("인증 실패: 권한이 없습니다.");
  }

  const { layout, kickedOut, susiSeatCount } = req.body;

  try {
    const assignments: any = {};
    layout.forEach((id: string, i: number) => {
      assignments[i + 1] = { id, zone: i < susiSeatCount ? "수시" : "정시" };
    });

    const timestampID = Date.now().toString();
    await setDoc(doc(db, "seats", timestampID), {
      assignments,
      updatedAt: Date.now(),
    });

    for (const id of kickedOut) {
      await setDoc(
        doc(db, "students", id),
        { priority: true },
        { merge: true },
      );
    }

    res.send(
      `<div class="alert success">최종 자리가 DB에 저장되었습니다! (ID: ${timestampID})</div>`,
    );
  } catch (e) {
    console.error(e);
    res.status(500).send("저장 중 서버 오류 발생");
  }
});

// [Router 4] 조회 (15번 자리 제거 렌더링)
app.get("/api/current-seats", async (req, res) => {
  try {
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
    let seatNumber = 1;
    let layoutIndex = 1; // 1번부터 34번까지

    // 🔥 물리적 7x5 그리드 (35칸) 순회
    for (let i = 1; i <= 35; i++) {
      if (i === 15) {
        html += `<div class="seat" style="visibility: hidden; border: none; box-shadow: none; background: transparent;"></div>`;
        continue;
      }

      const item = assignments[layoutIndex];
      const id = item?.id || "공석";
      const zoneName = item?.zone || (layoutIndex <= 17 ? "수시" : "정시");
      const isEmpty = id === "공석";
      const zoneClass = zoneName === "정시" ? "jungsi" : "susi";

      html += `
        <div class="seat ${isEmpty ? "empty" : "confirmed " + zoneClass}">
          <div class="seat-number">${seatNumber}번 (${zoneName})</div>
          <div class="student-id">${id}</div>
        </div>`;

      layoutIndex++;
      seatNumber++;
    }

    html += `</div></div><p style="text-align:right; font-size:20px; color:#888;">업데이트 시각: ${new Date(updatedAt).toLocaleString("ko-KR")}</p>`;

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (e: any) {
    console.error("Firestore Error:", e.message);
    res
      .status(500)
      .send(`<div class="alert error">서버 오류 (인덱스 생성 확인 필요)</div>`);
  }
});

// [시스템 초기화]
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

      const batch = writeBatch(db);
      snapshot.forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
    res.send(`<div class="alert success">초기화 완료</div>`);
  } catch (e: any) {
    console.error("RESET_ERROR:", e.message);
    res.status(500).send(`초기화 중 오류: ${e.message}`);
  }
});

app.get("/api/check-status", async (req, res) => {
  try {
    const snap = await getDoc(doc(db, "settings", "appStatus"));
    if (snap.exists()) {
      res.json(snap.data());
    } else {
      res.json({ active: false, expiresAt: 0 });
    }
  } catch (e) {
    res.json({ active: false, expiresAt: 0 });
  }
});

export default app;
