# 개발과 검증

## 로컬 확인

`package.json`은 `private: true`, `pi.extensions: ["./index.ts"]`, Bun 테스트, TypeScript `noEmit` 검사와 문서 다이어그램 동기화 명령을 정의합니다. Bun의 현재 최소 버전은 `engines.bun: ">=1.4.2"`로 선언하며, 앞으로도 기본적으로 최신 안정 버전을 사용합니다. Bun 버전을 고정하는 `packageManager` 항목은 두지 않습니다. Pi 개발 의존성 `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`는 모두 정확히 `1.5.1`입니다. `Type`은 host 제공 `typebox`에서 가져오며 wildcard peer와 exact `1.3.27` 개발 의존성을 선언합니다. 기존 lockfile을 유지하며 의존성을 준비할 때:

```bash
bun install --frozen-lockfile
bun run check
bun test
bun run docs:check
```

별도 `lint`나 `ci` 스크립트는 현재 없습니다. `bun run check`는 `tsc --noEmit`, `bun test`는 `test/*.test.ts`의 모의 sudo·비특권 subprocess 테스트를 실행합니다. 결과는 터미널에 출력되며 이 패키지는 별도 report 파일을 생성하지 않습니다. `test/extension.test.ts`는 Pi 명령/도구 등록과 Enter의 NO 기본 선택·숫자 `1`/`2`의 즉시 거절/승인·공유 설문 컴포넌트의 설정된 키/마우스와 가시성 게이트·좁은 화면에서 승인 차단 UI·실제 TuiMainScreen/TuiAltScreen 렌더와 중지·재개와 스크롤백 보존·shutdown을, `test/sudo.test.ts`는 clock/runner 주입으로 1~180분 기한·동시성·인증 단계별 진단·실패·poison을, `test/process.test.ts`는 제한된 출력과 자식 종료/파이프 경계를 확인합니다. `test/docs.test.ts`는 임시 디렉터리에서 다이어그램 불일치 탐지·동기화·반복 실행·마커 오류 처리를 확인하며 실제 문서를 수정하지 않습니다. `test/backend.test.ts`는 주입된 파일시스템·runner만으로 기본 경로 우선/부재/위험 경로 거부·심볼릭 링크·백엔드 고정·신원 변경과 재잠금·두 백엔드의 askpass 실패/무대체를 검증합니다. 확장 로드나 `status`에서 실제 호스트 파일을 미리 검사하지 않으며 확장 테스트도 가짜 백엔드를 주입합니다. 가짜 파일 검사·runner로 askpass 경로·권한·경합·결과 제한도 검증합니다. `test/render.test.ts`는 좁은 너비·리사이즈·유니코드·실행 전 접근 검사와 실제 출력 상태·의미 색상/기호·원래 오류 진단의 가시성·모델/화면 잘림 출처 및 비화면/내보내기에서 회전 표시 미생성을 확인합니다. `test/render.test.ts`는 host 주입 `keyText`/`keyHint`가 로컬 singleton보다 우선하고, 미지정 키·빈 helper·실패 시 잘못된 기본 단축키를 표시하지 않으며 구형 host fallback은 유지하는지도 확인합니다. `test/extension.test.ts`는 실제 Pi 1.5의 인수 검증기로 등록한 TypeBox 스키마의 정상·누락·잘못된 입력과 host coercion을 sudo 실행 없이 확인합니다. `test/extension.test.ts`는 부작용 없는 도움말·확인/idle/인증 방식별 상태·캐시 불확실성 경고·알림 제어문자 이스케이프·재인증 기한 안내도 검증합니다.

Pi 1.5.1의 겹친 inline dialog는 설치된 `InteractiveMode`의 실제 dialog 메서드와 가짜 terminal·최소 host scaffold로 regular/fullscreen에서 확인합니다. 동의창은 고정 비민감 메시지의 `permission` blocked 상태를, 터미널 인증용 빈 컴포넌트는 고정 메시지의 `auth` blocked 상태를 선언하는지 확인합니다. 다른 창 아래 숨은 승인을 lock/shutdown으로 철회해도 현재 창과 blocked 상태는 유지되고, 오래된 입력은 새 시도를 승인하지 못하는지 검증합니다. 덮는 창을 실제로 렌더한 뒤 같은 크기 또는 바뀐 크기로 확인창과 permission 상태를 복원하고, 포커스 복귀 뒤 새 프레임 전에는 YES를 거부하며 새 프레임 후에는 승인하는지 확인합니다. 숫자 `2`·설정된 확인 키·컴포넌트 마우스 YES를 검증합니다. 마우스는 두 모드 모두 컴포넌트에 직접 전달하는 합성 이벤트이며 실제 터미널 마우스 라우팅 검증은 아닙니다. 새 복원 회귀 테스트는 sleep 없이 microtask로 복귀와 렌더 사이를 분리합니다. 전체 호스트 세션이나 provider를 시작하지 않습니다. 실제 비밀번호 입력, GUI askpass, sudo 정책, Linux/macOS 양쪽 실제 인증을 자동으로 검증하지 않습니다.

## GitHub Actions CI

[CI 워크플로](../.github/workflows/ci.yml)는 PR, `main` push, `v*` 태그 push 및 수동 실행을 지원합니다. Ubuntu에서 `setup-bun`의 `bun-version: latest`로 최신 안정 Bun을 선택합니다. 의존성 설치 전에 실제 `Bun.version`이 `steps.setup_bun.outputs.bun-version`과 일치하고 `Bun.semver`로 현재 최소 `1.4.2` 이상인지 확인합니다. frozen lockfile을 사용해 Pi 1.2에서 제거된 `chord` 없이 `pi-schema`를 포함한 여덟 Pi runtime 패키지의 exact `1.5.1` graph, 타입 검사·전체 테스트·다이어그램 Markdown 동기화를 확인하고, 추적 파일 변경이 없는지 검사합니다. Actions는 커밋 SHA로 고정하며 토큰은 `contents: read`, 체크아웃 인증 정보는 유지하지 않습니다. 의존성 설치 스크립트도 실행하지 않습니다.

같은 CI 매트릭스는 별도 호환성 레인에서 lockfile을 저장하지 않고 여덟 Pi 패키지의 exact `1.12.0` 그래프를 설치하여 같은 검증을 실행합니다. 설치 스크립트는 실행하지 않으며 임시 manifest를 복원한 뒤 추적 파일의 변경 유무를 확인합니다.

실제 sudo 인증·GUI askpass·macOS 인증 및 Podman 이미지 재렌더링은 CI 범위가 아닙니다. 다이어그램 검사는 `.mmd`와 Markdown의 일치만 확인합니다. CI 성공을 실제 관리자 인증이나 이미지 최신성 검증으로 해석하지 마세요.

## Linux run0 수동 인수 테스트

두 sudo 경로가 처음부터 없는 Linux의 실제 logind 세션에서 `pi -ne -e /absolute/path/to/pi-sudo/index.ts`를 실행합니다. `-ne`는 설치된 확장과의 중복 로드를 피합니다. 실제 인증과 캐시 정책을 변경하지 않고 다음을 확인합니다.

1. `sudo_exec`로 `/usr/bin/id -u`를 요청하고 숫자 `2`로 승인한 뒤 polkit에 직접 인증합니다. 결과가 `0`인지 확인합니다. 같은 Pi 세션에서 동일 명령을 별도 호출로 다시 요청합니다. 결과는 `0`, 추가 승인창이나 비밀번호 프롬프트는 없어야 합니다. 다른 명령도 이 승인 범위에 있음을 확인합니다. 첫 호출에서 `run0 -v` 후 `run0 -n -v`가 확인되며, 두 번째 호출은 인증 없이 `run0 -n -v` 후 대상 명령을 실행합니다.
2. 캐시 만료 후 또는 `/new`로 새 Pi 세션에서 같은 명령을 다시 요청합니다. 임시 인증이 요구되는 정책에서 새 승인창과 인증 프롬프트가 나타나야 합니다.
3. 새 인증이 필요한 상태에서 명령 승인을 거절하거나 승인 뒤 인증 프롬프트에서 Ctrl+C를 누릅니다. 두 경우 모두 `id` 결과가 반환되지 않아야 합니다. 화면이 정상적으로 복원되는지 확인합니다.
4. Pi 종료 또는 세션 전환 뒤, 별도 터미널에서 해당 세션의 `run0-shell.py` PID와 제어 PTY가 남지 않았는지 확인합니다. 테스트 터미널 밖의 프로세스나 다른 세션의 polkit 항목은 변경하지 않습니다.
5. 데스크톱에서는 GUI 에이전트, HC/SSH에서는 전용 터미널 에이전트가 선택되는지와 첫 인증 지연을 확인합니다. SSH·헤드리스에서는 비밀번호 프롬프트가 Pi 터미널에 직접 나타나야 합니다. `/sudo reauth` 후 남은 기한이 늘지 않는지, 재인증을 거절하면 잠기는지 확인합니다. 인증 직후 검증 실패 시 종료 코드와 PTY 시각 차이만 기록하고 인증 입력·출력은 수집하지 않습니다.

자동 테스트는 모의 run0의 승인·캐시 만료·취소·수명을 검증하고, 실제 비특권 subprocess와 Linux PTY로 동일 부모와 제어 터미널 재사용, 새 세션의 분리, 합성 터미널 입력이 결과 채널에 나오지 않는지 확인합니다. 이 테스트는 실제 비밀번호 입력이나 polkit 캐시 재사용 검증을 대체하지 않습니다.

## sudo 수동 승인 점검

자신이 관리하는 폐기 가능한 실제 TTY와 허용된 sudo 정책에서만 수행하세요. 실행 전 [보안 경계](security.md)를 읽으세요. `/usr/bin/true`가 정책상 허용되어야 잠금 해제 시험이 성공합니다.

1. `pi -e /absolute/path/to/pi-sudo/index.ts`에서 `/sudo status`를 확인하고 `/sudo unlock 1`을 실행합니다. Enter 또는 숫자 `1`만 눌러 거절하면 잠김을 확인합니다. 다시 시도해 경고가 모두 보일 때 숫자 `2`만 누르면 인증이 시작되고, 실제 터미널에만 인증 입력이 표시되는지 확인합니다. 좁은 화면에서는 `2`로도 승인되지 않아야 합니다.
2. 신뢰 가능한 root 소유 도우미가 이미 있는 경우에만 `SUDO_ASKPASS=/absolute/system/helper` 환경에서 `/sudo unlock 1`의 GUI 승인/실패를 별도로 시험합니다. 일반 사용자 소유 스크립트로 우회하지 마세요. GUI 시험은 이 저장소의 자동 테스트에 포함되지 않습니다.
3. `sudo_exec`에 `{"executable":"/usr/bin/id","args":[]}`를 요청해 정상 실행 후 `/sudo lock` 및 후속 도구 거부를 확인합니다.
4. 만료(1분), 0이 아닌 종료 뒤 기존 허가로 재실행, 취소·시간 초과 뒤 철회, 세션 종료/재시작, 비-TTY 모드를 각각 점검합니다. 필요하면 OS sudo 캐시를 별도로 검사합니다. 후손 종료나 캐시 무효화가 항상 성공한다고 추론하지 마세요.

위 항목은 **수동 절차**이며 실제 수행 결과를 뜻하지 않습니다.

## 파일 구조와 읽는 순서

```text
index.ts                    Pi 명령·도구·사용자 확인과 TUI 어댑터
src/sudo.ts                 접근 허가와 철회, 기한·동시성 정책
src/process.ts              직접 자식 생성·출력·종료 감시
src/askpass.ts              시스템 도우미 정규화·신뢰 검사
src/output.ts               최종 모델 텍스트 크기·줄 제한
test/                       런타임 세 모듈과 문서 동기화 테스트
scripts/sync-diagrams.ts     Mermaid 정본 → Markdown 블록 동기화
scripts/render-diagrams.ts   rootless Podman으로 SVG·2x PNG 생성
README.md                   사용자 진입점
AGENTS.md                   코드 작업자를 위한 짧은 규칙
docs/                       사용·보안·설계·검증 문서
docs/diagram/*.mmd           다이어그램 정본
```

먼저 [사용 방법](usage.md)과 [보안 경계](security.md)를 읽고, [아키텍처](architecture.md)의 책임표를 따라 관심 있는 모듈과 대응 테스트를 확인하세요. 소스 주석은 코드의 줄별 번역보다 **순서가 필요한 이유와 실패 시 유지할 조건**을 설명합니다. `index.ts`의 확인 epoch와 `SudoAccess`의 인증 generation, 논리적 철회와 OS 캐시 정리, 직접 자식 exit와 파이프 close의 구분이 핵심입니다. 현재 세 모듈은 이 책임을 이미 분리하므로 문서화만을 위해 더 나누지 않습니다.

## 수정 시 주의점

`index.ts`는 `pi-ask-user/ui`의 공개 설문 컴포넌트로 확인을 표시합니다. 질문 정규화 결과가 위험 경고나 도우미 경로를 잘라내면 확인 자체를 거부하고, 현재 화면 전체 높이·도크 형제 높이를 검사한 뒤에만 YES를 허용해야 합니다. 런타임 의존성은 `github:spi-ca/pi-ask-user#v20261019-1`로 고정하며 lockfile도 함께 갱신합니다. UI 경로만 import하므로 `ask_user` 도구를 중복 등록하지 않습니다. `index.ts`는 UI/epoch/touched를 관리하고 실제 접근은 `src/sudo.ts`에서만 판정해야 합니다. `src/sudo.ts`는 인증 전 `-k`, 대화형 `-v`, 비대화형 `/usr/bin/true` 시험을 별도로 유지하고 실패 시 논리적 접근을 먼저 철회합니다. `src/process.ts`의 AUTO 선택은 `/usr/bin/sudo`가 없을 때만 `/usr/bin/sudo-rs`로 진행하고 위험한 기존 경로에서는 실패해야 합니다. `SudoAccess`는 새 명시적 unlock에서만 백엔드를 선택하고 reauth·인증·시험·실행·정리에 같은 신원을 고정합니다. 자식 호출 전후 신원 변경은 접근 철회와 오류로 끝나며 새 백엔드로 정리하거나 인증·명령을 재시도하지 않습니다. `src/process.ts`는 같은 부모의 non-detached 프로세스를 실행하며 직접 자식 종료와 출력 파이프 닫힘을 혼동하지 않아야 합니다. 상세 모듈 경계와 그림은 [구조](architecture.md)에 있습니다.

그림 변경 뒤 `bun run docs:render`로 rootless Podman에서 SVG·2배 해상도 PNG와 아키텍처 문서의 생성 블록을 갱신합니다. `bun run docs:diagrams`는 Markdown만 동기화하고, `bun run docs:check`는 정본 코드와 생성 블록의 일치만 확인합니다. 이미지 최신 여부·문법·렌더 검사를 대신하지 않습니다. 고정 이미지와 컨테이너 격리 조건은 [다이어그램 안내](diagram/README.md)를 따릅니다.

문서 그림의 정본은 [`docs/diagram/README.md`](diagram/README.md)에 나열된 `.mmd` 파일입니다. 구현 변경 시 다이어그램·사용 방법·보안 경계를 함께 검토하세요. README와 `docs/*.md`는 한국어, 에이전트용 `AGENTS.md`는 영어로 유지합니다.
