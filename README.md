# AI 비서실 대시보드 (ai-office-web)

**피클 다역 오피스** — `@멘션`으로 AI를 불러 일을 나누는 AI 비서실 웹 화면입니다.
정적 파일만으로 동작하며 GitHub Pages에 그대로 올릴 수 있습니다. 서버는 `ai-office-relay`(Render)가 맡습니다.

- 로그인: Google Identity Services(GIS) 게이트 → 릴레이에서 24시간 세션 토큰 발급
- 세션 저장: **sessionStorage에만** (탭을 닫으면 사라짐)
- 탭 2개
  - **🗂️ 비서실 지시** — 부를 AI를 `@멘션`으로 고르고 1회 질문 → 25초 폴링, 답변이 화면에 뜨면 즉시 ack
  - **💬 오피스 채팅방** — 28초마다 피드 동기화, 말풍선 대화, 🧹 정리 / ↩️ 되돌리기는 화면에서만
- 3인 구분: 나(오른쪽 노랑 `#FEE500`) · 피클AI(왼쪽 민트) · 메타 뮤즈(왼쪽 연보라)
- 자동 회의: 채팅방 입력창 위 `💬 1회 질문` / `🤝 자동 회의` 토글, 회의를 켜면 `4턴`·`6턴`·`8턴`
  알약(기본 4턴). 고른 값은 `meeting_turns`로 전송되고 sessionStorage에 기억됩니다.
- 1턴 머리말(`[자동 회의 n/m] 주제:`)은 떼고 주제만 보여 주며, 2턴 이후 중계문은
  가운데 한 줄 배지(`🤝 회의 2/4 · 피클AI에게 전달 중`)로 접힙니다.
- 390px 모바일 화면까지 반응형.

## @멘션 오피스 (2026-12-13)

입력창 위 칩으로 부를 AI를 고르거나, 입력창에 `@`를 직접 쳐 자동완성 목록에서 고릅니다.
고른 멘션은 글 안에 남아 릴레이로 그대로 전달되므로, 답하는 쪽이 그 역할대로 답합니다.

| 멘션 | 역할 | 릴레이 target |
| --- | --- | --- |
| `@뮤즈` (`@Muse`도 인식) | 기획·아이디어 | `muse` |
| `@Antigravity` | 시스템 설계·구조 | `muse` |
| `@Codex` | 코드·자동화 | `pickle` |
| `@Claude` | 글쓰기·분석 | `muse` |
| `@피클` | 실행·검증 | `pickle` |
| `@전체` | 모두 함께 | `muse` |

- 칩은 눌러 넣고, 한 번 더 누르면 취소됩니다(넣은 멘션이 글에서 빠집니다).
- `@`를 치면 작은 자동완성 팝업이 뜹니다 — `↑`/`↓`로 고르고 `Enter`/`Tab`, `Esc`로 닫기.
- 말풍선과 지시 목록에서는 멘션이 역할 색 배지로 강조되고, 답변 말풍선에는 `→ @Codex`처럼
  부른 AI가 함께 표시됩니다.
- 자동 회의는 릴레이 규칙상 1턴이 항상 뮤즈에게 가므로 `target`은 `muse`로 보냅니다.

## 파일

```
index.html   화면 구조 (로그인 게이트 + 탭 2개)
styles.css   디자인 토큰과 반응형 스타일
app.js       로그인·폴링·회의·멘션·말풍선 렌더링 (외부 라이브러리 없음)
config.js    ★ 배포 전에 두 값만 채우는 곳 (비밀값 금지)
```

## 설정 (배포 전 2가지)

1. **Google OAuth 클라이언트** — Google Cloud Console → API 및 서비스 → 사용자 인증 정보 →
   OAuth 클라이언트 ID 만들기 → **웹 애플리케이션**
   - 승인된 JavaScript 원본: `https://kimjuhyun25.github.io`, `http://localhost:8000`
   - 승인된 리디렉션 URI: 필요 없음(GIS 팝업/원탭 방식)
   - 발급된 클라이언트 ID를 `config.js`의 `GOOGLE_CLIENT_ID`에 넣습니다.
2. **Render 주소** — `ai-office-relay` 배포 후 나온 주소를 `RELAY_BASE_URL`에 넣습니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "....apps.googleusercontent.com",
  RELAY_BASE_URL: "https://<서비스>.onrender.com",
};
```

> 이 파일은 GitHub Pages에 **공개**됩니다. `RELAY_SHARED_KEY`, `SESSION_SECRET` 같은 비밀값은
> 절대 넣지 마세요. 프론트엔드에는 클라이언트 ID(공개 값)와 Render 주소만 들어갑니다.

## GitHub Pages 켜기

1. 저장소 → **Settings** → **Pages**
2. Source: **Deploy from a branch** → Branch: `main` / 폴더: `/ (root)` → Save
3. 1~2분 뒤 `https://kimjuhyun25.github.io/ai-office-web-/` 접속
4. 위 주소가 Google OAuth의 승인된 JavaScript 원본에 들어 있어야 로그인 버튼이 동작합니다.

## 보안 메모

- 세션 토큰은 sessionStorage에만 두고, API 호출마다 `Authorization: Bearer`로 보냅니다.
- 서버가 401을 주면 즉시 세션을 지우고 로그인 화면으로 돌아갑니다.
- 429(요청 제한)일 때는 서버가 준 `Retry-After` 초를 안내합니다.
- 대화 기록은 릴레이의 `/tmp`에만 있고, 채팅방의 '정리'는 **화면에서만** 감춥니다(서버 삭제 없음).
- 멘션·답변 글은 모두 `textContent`로 그려 넣어 HTML이 실행되지 않습니다.

## 로컬에서 보기

정적 파일이라 아무 정적 서버로 열면 됩니다. 다만 `file://`로 열면 GIS 로그인이 막히므로
`http://localhost:8000`으로 열고, Google OAuth 원본에 `http://localhost:8000`을 추가하세요.

```bash
cd projects/ai-office-web
python3 -m http.server 8000
# http://localhost:8000
```

로그인 없이 화면만 확인하려면, 릴레이의 `SESSION_SECRET`으로 만든 테스트 세션을
sessionStorage에 넣고 `RELAY_BASE_URL`을 로컬 릴레이 주소로 바꾸면 됩니다.
(테스트용 값은 저장소에 커밋하지 마세요.)
