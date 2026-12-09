# Fullshot

Electron 기반 **고속 전체 페이지 스크린샷** 도구. goFullPage 같은 확장 프로그램이
자주 실패하는 페이지를 목표로 만들었습니다.

- 초대형 페이지 (16,000px 이상)
- 특정 사이트에서 실행이 막히는 경우 (확장 권한/샌드박스 제약 회피)
- 무한 스크롤 · 가상화 리스트 (react-window, react-virtualized 등)
- cross-origin iframe 내부 콘텐츠
- 내부 스크롤 컨테이너 (`overflow: auto`)

브라우저 확장 대신 **Chromium DevTools Protocol(CDP)** 을 직접 사용해
`chrome.tabs.captureVisibleTab` 의 초당 2회 쿼터와 뷰포트 제약을 우회합니다.

## 실행

```bash
npm install
npm run dev      # 개발 모드 (HMR)
npm run build    # 프로덕션 빌드
npm start        # 빌드 결과 미리보기
```

첫 실행 시 `electron` / `esbuild` 설치 스크립트 승인이 필요할 수 있습니다.

```bash
npm install-scripts approve electron esbuild
```

## 사용법

1. 상단 URL 입력창에 주소를 입력하고 Enter.
2. `캡쳐` 버튼(또는 `Ctrl/Cmd + Shift + S`)을 누릅니다.
3. 완료되면 미리보기 오버레이에서 결과를 확인하고 `저장` 또는 `복사`.

단축키

| 단축키 | 동작 |
| --- | --- |
| `Ctrl/Cmd + L` | 주소창 포커스 |
| `Ctrl/Cmd + Shift + S` | 전체 페이지 캡쳐 시작 / 취소 |
| `Esc` | 오버레이 닫기 |

### 옵션

| 옵션 | 설명 |
| --- | --- |
| 출력 배율 | 1x / 2x (레티나) |
| 형식 | PNG (무손실) / JPEG |
| 품질 | JPEG 품질 (1–100) |
| 최대 스크롤 단계 | lazy-load 유도 시 최대 스크롤 횟수 |
| 최대 픽셀(MP) | 결과 이미지 상한. 초과 시 배율을 자동으로 낮춤 |
| 자동 스크롤 | 지연 로딩 콘텐츠를 미리 불러옴 |
| 내부 스크롤 펼치기 | `overflow: auto` 영역을 전체 높이로 확장 |
| iframe 펼치기 | iframe 내부 문서까지 전체 높이로 확장 |
| 고정 요소 정리 | `position: fixed/sticky` 를 문서 흐름에 배치 |
| 가상화 리스트 캡쳐 | 스크롤하며 조각을 모아 별도 합성 |

설정은 `localStorage` 에 저장됩니다.

## 아키텍처

```
src/
  main/
    index.ts              # 창 / WebContentsView / IPC / 저장·복사·프리뷰
    capture/
      cdp.ts              # CDP attach, evaluate, screenshot, 프레임 탐색
      engine.ts           # 캡쳐 오케스트레이터 (파이프라인)
      scripts.ts          # 페이지 주입 스크립트 (문자열화되어 실행)
      expander.ts         # cross-origin iframe 확장/복원
      region.ts           # 가상화 리스트 수집 + 오버레이
      stitcher.ts         # pngjs 캔버스 합성
      types.ts            # 내부 캡쳐 타입
  preload/index.ts        # window.api 브리지
  renderer/               # 툴바 UI (vanilla TS)
  shared/types.ts         # 공용 타입 / 기본 옵션
```

### 캡쳐 파이프라인

1. **CDP 연결** — `webContents.debugger.attach`.
2. **분석** — DOM 을 순회해 스크롤 컨테이너, iframe, 고정 요소, 가상화 후보를 수집.
   가상화 판별은 "내용 높이 대비 절대 배치된 자식이 적은가"로 결정하므로 일반
   스크롤 컨테이너를 오탐하지 않습니다.
3. **lazy-load 유도** — 문서/내부 컨테이너/iframe 을 스크롤해 지연 콘텐츠 로드.
4. **고정 요소 정리** — `fixed/sticky` 를 `absolute/static` 으로 바꿔 반복 캡쳐 방지.
5. **가상화 리스트 수집** — 확장 전에 컨테이너를 직접 스크롤하며 화면 조각을 모아
   하나의 긴 이미지로 만듭니다. (확장 후에는 내용이 사라질 수 있음)
6. **내부 스크롤 확장** — `overflow: visible` + 실제 높이로 확장하고 원복 정보 저장.
7. **iframe 확장** — `DOM.getFrameOwner` + `Runtime.callFunctionOn` 으로
   cross-origin 프레임의 문서 높이까지 iframe 박스를 늘립니다.
8. **타일 캡쳐** — 뷰포트 단위로 스크롤하며 `Page.captureScreenshot` +
   문서 좌표 `clip`. 한 번에 16k+ 를 캡쳐하는 대신 안정적으로 타일을 합성합니다.
9. **합성/보정** — `devicePixelRatio` 로 clip scale 을 보정하고 pngjs 로 스티칭.
   가상화 영역은 마지막에 원래 위치에 오버레이.
10. **복원** — 스타일/스크롤/iframe 상태를 되돌리고 디버거 detach.

### 안정성 장치

- 단일 캡쳐 대신 뷰포트 타일 캡쳐 → 매우 긴 페이지에서 메모리/시간 폭주 완화.
- 타일 수 상한(a·b) 및 최대 픽셀 초과 시 배율 자동 하향.
- Windows 창 가림 스로틀링 회피 스위치(`disable-backgrounding-occluded-windows`).
- 스크롤 적용 여부를 실제 `scrollTop` 으로 검증 후 재시도.

## 스모크 테스트

내부 스크롤 · iframe · 가상화 리스트 · 고정 헤더 · 긴 문서를 한 페이지에 모아
파이프라인 전체를 검증합니다.

```bash
npm run smoke
```

결과는 `test-output/smoke.png` 에 저장되고, 콘솔에 크기/타일/경고가 출력됩니다.

## 알려진 한계

- `chrome://`, `about:`, 확장 페이지 등 내부 URL 은 캡쳐할 수 없습니다.
- DRM(EME) 영상, 보호된 캔버스/WebGL 은 검게 나올 수 있습니다.
- 부모 페이지가 cross-origin iframe 의 문서에 접근할 수 없는 경우에도 CDP 로
  시도하지만, 프레임 소유자를 찾지 못하면 iframe 내부가 잘릴 수 있습니다.
- `position: fixed` 를 쓰는 일부 UI 는 정리 옵션에서 위치가 달라질 수 있습니다.
- 스크롤을 강제로 잠그는 페이지는 타일 캡쳐가 제한됩니다.
- 매우 큰 단일 내부 컨테이너(수만 px)는 안전 상한에 걸려 펼치지 않습니다.

## 라이선스

MIT
