# Changelog

## [2027.102.1] - v20270102-1

- `HC_TERMINAL_ID`·`HC_TERMINAL_SOCKET` 중 하나라도 설정된 herdr Core pane에서는 그래픽 systemd 사용자 서비스에서 `DISPLAY`를 상속받아도 전용 터미널의 인증 에이전트를 우선합니다. 사용자가 보고 있는 Core PTY가 아닌 호스트 좌석의 데스크톱 세션 에이전트에 인증이 걸려 시간 초과로 끝나는 흐름을 막습니다. SSH·헤드리스 판정과 그 밖의 동작은 유지합니다.
- run0 승인 확인창이 실제 인증 위치를 표시합니다. 터미널 에이전트가 우선하는 환경에서는 `Authenticate in this terminal`, 데스크톱 세션 에이전트가 선택되는 환경에서는 `Authenticate with the session (desktop) polkit agent`라고 안내합니다. 승인 범위와 게이트는 변경하지 않습니다.

## [2026.1228.3] - v20261228-3

- `run0` 전용 PTY를 승인 확인창이 뜨기 전에 미리 만들고, 대화형 인증 직전에는 PTY의 monotonic 경과 시간이 5초에 못 미칠 때만 그 차이만큼 기다립니다(최대 5.1초). 벽시계 기준 2초 간격 보장으로는 polkit의 whole-second·캐시 boot epoch 비교를 통과하지 못했고, 확인창 이후의 대기는 체감 지연이 컸습니다. 보통은 확인창을 읽는 동안 경과해 추가 대기가 없습니다. 검증이 실패하면 명령을 실행하지 않는 동작은 유지합니다.

## [2026.1228.2] - v20261228-2

- `run0` 대화형 인증 직전 대기를 PTY 생성 시각보다 2초 이상 늦게 시작하도록 보장합니다. polkit이 devpts ctime과 프로세스 시작을 whole-second와 캐시된 boot epoch로 비교하기 때문에 1틱 여유만으로는 인증 직후 비대화형 검증이 실패할 수 있었습니다. 검증이 실패하면 명령을 실행하지 않는 동작은 유지합니다.

## [2026.1228.1] - v20261228-1

- SSH 세션이거나 `DISPLAY`·`WAYLAND_DISPLAY`가 없는 환경에서는 대화형 `run0 -v`에만 `SYSTEMD_POLKIT_AGENT_FALLBACK=0`을 적용해 전용 터미널의 인증 에이전트를 우선합니다. 다른 좌석·데스크톱의 세션 에이전트가 응답을 가로채 터미널에서 인증할 수 없어 취소로 끝나는 흐름을 막습니다. 그래픽 세션에서는 기존 시스템 선택을 유지합니다.
- run0 인증 오류를 취소와 실패(exit 코드)로 구분합니다. 병렬 요청 거부는 다른 요청이 진행 중이며 직렬 재시도가 필요함을 알립니다.

## [2026.1226.1] - v20261226-1

- 호환성 CI에서 여덟 Pi 패키지의 exact `1.12.0` 그래프를 검사합니다. Pi `1.5.1` 잠금 기준은 유지합니다.
- 터미널 인증 대기 중에도 고정 안내 `Waiting for authentication`으로 `auth` blocked 상태를 보고합니다. 동의창의 `permission` 상태와 실제 인증·TTY 정책은 유지합니다.

## [2026.1224.3] - v20261224-3

- `run0`의 5초 고정 대기를 없애고 전용 PTY의 시각에 따라 필요한 시간만 기다립니다(최대 1.1초). GUI 또는 터미널 인증 선택은 시스템에 맡깁니다.
- `run0`에서도 `/sudo reauth`로 기존 승인 방식과 기한을 유지하며 새 전용 터미널에서 인증을 확인할 수 있습니다.
- 인증 성공과 겹친 Ctrl+C를 처리하고, 인증 직후 재검증 실패 시 종료 코드와 추정 PTY 시각 차이를 표시합니다. 검증이 실패하면 명령을 실행하지 않습니다.

## [2026.1224.2] - v20261224-2

- 새 전용 터미널에서 polkit 인증 유지 실패를 줄이기 위해 생성 후 5초가 지날 때까지 첫 대화형 `run0` 인증을 기다립니다. 비대화형 검증과 기존 승인 기한은 유지합니다.
- 준비 중 안내를 표시하고 Ctrl+C로 취소할 수 있습니다. 준비 대기 중 입력한 문자는 인증에 전달하지 않습니다.

## [2026.1224.1] - v20261224-1

- systemd 263 이상에서 대화형 `run0 -v`에만 `SYSTEMD_POLKIT_AGENT_FALLBACK=0`을 적용해 원격·다중화 터미널에서 데스크톱보다 전용 터미널의 인증 에이전트를 우선합니다.
- 최초 확인·대화형 인증·인증 후 재검증의 시간 초과를 구분합니다. 비대화형 검증이 실패하면 명령은 실행하지 않습니다.

## [2026.1223.2] - v20261223-2

- 호환성 CI에서 여덟 Pi 패키지의 exact `1.11.0` 그래프를 검사합니다. Pi `1.5.1` 잠금 기준과 sudo/run0 승인 동작은 유지합니다.

## [2026.1221.3] - v20261221-3

- run0에서도 Pi 승인 잔여 시간을 상태바에 표시합니다. sudo와 같은 형식·갱신 주기·마지막 30초 강조를 쓰며 잠금·만료·세션 종료 시 숨깁니다.
- sudo와 run0의 승인 기한 계산과 카운트다운 코드를 공유합니다. run0의 첫 호출 승인과 polkit 재인증 동작은 유지합니다. 표시 시간은 polkit 인증 수명이 아니라 Pi 승인 기한입니다.

## [2026.1221.2] - v20261221-2

- run0에서도 `/sudo unlock [1–180분]`을 지원합니다. `/sudo unlock 60`은 최대 60분의 Pi 승인 창을 열며, `/sudo status`로 남은 시간을 확인합니다.
- 명시적 승인 기간 중 polkit 인증만 만료되면 다시 인증할 수 있습니다. 이때 기존 Pi 승인 기한은 연장되지 않습니다. 최초 `sudo_exec` 요청에서 승인하는 기본 5분 흐름과 sudo·sudo-rs 우선순위는 유지합니다.
- 서버/SSH의 polkit 인증 프롬프트가 표시되지 않는 사례는 이번 변경의 해결 범위가 아닙니다.

## [2026.1221.1] - v20261221-1

- 기존 `/usr/bin/sudo`와 `/usr/bin/sudo-rs` 우선순위를 유지하고, Linux에서 두 경로가 모두 없을 때만 run0를 선택합니다. 발견한 실행 파일의 검증이나 인증에 실패하면 다른 백엔드로 전환하지 않습니다.
- run0는 Pi 세션 전용 제어 PTY에서 polkit 인증을 재사용합니다. 첫 `sudo_exec` 요청 때 승인하고 최대 5분 동안 polkit이 허용하면 다른 관리자 명령도 추가 승인 없이 실행합니다. 권한은 일반 `bash`에 적용되지 않습니다.
- run0에는 systemd 262 이상, `/usr/bin/python3`, 실제 Pi 터미널과 호환되는 polkit/시스템 버스가 필요합니다. 비밀번호는 도구 결과에 캡처되지 않습니다.

## [2026.1212.1] - v20261212-1

- 호환성 CI에서 여덟 Pi 패키지의 exact `1.10.0` 그래프를 검사합니다. Pi `1.5.1` 잠금 기준과 런타임 동작은 유지합니다.

## [2026.1205.1] - v20261205-1

- 호환성 CI에서 여덟 Pi 패키지의 exact `1.8.0` 그래프를 검사합니다. Pi `1.5.1` 잠금 기준과 런타임 동작은 유지합니다.

## [2026.1129.1] - v20261129-1

- 호환성 CI에서 여덟 Pi 패키지의 exact `1.7.0` 그래프를 검사합니다. Pi `1.5.1` 잠금 기준과 런타임 동작은 유지합니다.

## [2026.1121.1] - v20261121-1

- 잠금 기준을 Pi 1.5.1로 맞추고, 동일한 검증을 Pi 1.6.0의 여덟 패키지에서도 실행합니다. 1.6의 읽기 전용 렌더 배열을 검증하는 동안 권한 승인·인증 동작과 고정 `pi-ask-user` 참조는 유지합니다.

## [2026.1104.2] - v20261104-2

- 패키지 버전을 날짜 기반 `2026.1104.2`로 맞추고 Git 릴리스 태그는 `v20261104-2`로 준비합니다. 기존 `0.1.1` 변경 이력은 아래에 보존합니다.
- 이번 변경은 버전 메타데이터만 갱신합니다. Pi 개발 의존성·`typebox`·`pi-ask-user` 고정 참조와 런타임·보안·승인·인증 정책은 변경하지 않습니다.

## [0.1.1]

- Pi 개발 의존성·lockfile·현재 CI graph를 `pi-schema`를 포함한 여덟 패키지 모두 exact `1.5.0`으로 갱신합니다. 기존 wildcard peer·immutable `pi-ask-user#v20261019-1` Git ref와 승인·인증·허가 철회·재인증 기한·백엔드 고정 정책은 유지합니다. 도구 인수 스키마의 `Type`은 host 제공 `typebox`에서 가져오고 wildcard peer와 exact 개발 의존성을 선언합니다.
- 긴 argv·cwd·진행 중/최종 출력의 펼치기 안내는 Pi가 render context로 주입한 `keyText`/`keyHint`를 사용합니다. 주입된 helper가 빈 값(미지정 키)을 반환하면 `Ctrl+O`를 대신 표시하지 않으며, helper가 없는 구형 host의 기존 fallback은 유지합니다.
- 사용자 동의 inline 화면에만 `permission` blocked 상태와 고정된 비민감 안내를 추가합니다. 다른 창에 가리거나 복원할 때 상태를 현재 창에 맞추며, 터미널 인증용 빈 컴포넌트에는 blocked 상태를 추가하지 않습니다. 승인·가시성·재인증 기한·TTY 정책은 바꾸지 않습니다.
- Pi 1.5.0의 inline dialog가 확인창을 가린 뒤 같은 크기로 복원해도, 포커스 전환 시 이전 가시성 기록을 폐기하고 복귀 후 새 프레임을 그리기 전에는 YES를 거부합니다. 실제 host dialog 메서드·regular/fullscreen 렌더로 복원·리사이즈·숫자/설정된 확인 키/마우스 승인과 가려진 확인창의 잠금/종료 시 철회·다른 창 유지·늦은 입력 차단을 검증합니다. 실제 sudo 인증·askpass·provider 호출은 수행하지 않습니다.

## v20261016-1

- Pi 개발 의존성·lockfile·현재 CI graph를 exact `1.3.0`으로 갱신합니다. peer·immutable `pi-ask-user` Git ref·승인·인증·허가 철회·백엔드 고정 정책은 유지합니다.

## v20261013-1

- Pi 개발 의존성·lockfile·현재 CI graph를 exact `1.2.0`으로 갱신하고 현재 graph의 `chord`를 제거했습니다.
- 공개 questionnaire UI 의존성을 immutable `pi-ask-user#v20261013-1`로 동기화합니다. `/ui`만 사용하며 `sudo_exec`의 `model-only`·명시적 인증·승인·허가 철회·백엔드 고정 정책은 유지합니다.
- 실제 OS sudo 인증은 오프라인 CI와 별도입니다.

## v20261010-1

- 시스템 sudo AUTO 선택을 추가했습니다. `/usr/bin/sudo`를 우선하며 부재 시에만 `/usr/bin/sudo-rs`를 사용하고 PATH·alias 탐색이나 위험 경로의 대체는 하지 않습니다.
- 허가 동안 인증·시험·실행·정리에 같은 백엔드 신원을 고정하고, 경로/바이너리 변경 시 논리적 접근을 철회하여 새 명시적 unlock을 요구합니다. 자동 재인증·백엔드 재시도는 없습니다.
- 환경 변수 기반 자동 askpass는 유지하며 구형 sudo-rs의 미지원/인증 실패 시 명시적으로 실패하고 터미널·다른 백엔드로 대체하지 않습니다. 파일시스템·runner 주입 테스트를 추가했으며 실제 OS sudo 통합은 검증하지 않았습니다.

## v20261009-1

- 공개 questionnaire UI 의존성을 검증된 `pi-ask-user#v20261009-1`로 동기화했습니다. `/ui`만 사용하며 승인·sudo 정책은 바꾸지 않습니다.

- Pi 개발 의존성·lockfile·CI graph를 exact `1.1.0`으로 갱신했습니다. 관리자 권한·승인·`model-only` 경계는 유지합니다.

## v20261001-1

- Pin the host Pi development dependencies and verified runtime graph to exact `0.99.2`.
- Register `sudo_exec` as `model-only`: direct model calls retain the existing grant and failure semantics; codemode and nested tool calls cannot invoke it.
- Update tool-context regression fixtures for the host's nested-call API without changing the authorization, authentication, TUI restoration, or reauthentication policy.
- Synchronize the public questionnaire UI dependency to verified `pi-ask-user#v20261001-1`; import only `/ui`, without registering a second `ask_user` tool.

## v20261004-1

- Synchronize exact Pi host development dependencies and CI graph to `1.0.2`.
- Return completed failures with `isError: true` and status/display `details`, preserving bounded model stdout/stderr prefixes independently of the ordered UI tail. Admission/transport exceptions remain thrown; grant and revocation policy is unchanged.

- Add explicit TUI-only OS askpass unlock with root-owned canonical helper checks and auth-only environment/ignored streams. Terminal authentication remains default.
- Revoke logical grants before lock cleanup despite host failures, normalize late aborted executions, and preserve original outcomes with cleanup warnings.
- Bound final model-facing UTF-8 output including status and cleanup diagnostics. Clarify that sudo_exec, not ordinary bash, uses the grant.
- Show sudo_exec argv, cwd, progress and results in expandable tool cards; escape terminal controls without changing execution arguments.
