# 구조와 설계 근거

이 문서는 **현재 구현**의 책임과 접근 상태 경계를 설명합니다. 사용 입력 형식은 [사용 방법](usage.md), 캐시·프로세스 위험은 [보안 경계](security.md)에 둡니다.

## Linux: sudo가 없을 때 run0

`index.ts`는 기본 5분 또는 명시적으로 지정한 기한의 세션 승인, 취소 및 TUI 인계를 처리합니다. Pi 승인 기한은 sudo와 동일한 시계 계산을 사용하고 상태바 카운트다운도 공통 코드에서 표시합니다. `src/run0-process.ts`는 세션별 프로세스 수명과 비대화형 결과를 관리하고, `src/run0-shell.py`는 전용 터미널마다 일반 사용자로 시작하는 argv 전용 셸입니다. 이 셸은 하나의 제어 PTY를 열고 모든 run0 요청을 직접 자식으로 순차 실행합니다. 따라서 polkit이 요구하는 UID·부모·cgroup·제어 터미널을 공유합니다. 터미널 인증의 비밀번호 입력/프롬프트 전달은 이 셸에서만 이루어지며 Pi와 통신하는 결과 채널에 실리지 않습니다. 명령 결과는 기존 `src/process.ts`의 제한된 출력 캡처기를 재사용합니다.

전용 터미널은 승인 후에만 생성합니다. 대화형 인증 직전에 `devpts`의 ctime에서 `/proc/stat`의 `btime`을 뺀 값과 `CLOCK_BOOTTIME`을 비교하여, polkit의 whole-second 비교와 캐시된 boot epoch 차이(<1초)를 흡수하는 2초 간격을 보장하도록 잔여 시간만 기다립니다. 측정 불가 시 지연을 생략합니다. 인증 자식의 `/proc` 시작 tick과 인증 종료 시점의 PTY 시각 차이는 진단용 숫자로만 전달합니다. polkit의 내부 캐시와 다를 수 있어 승인 판단에는 사용하지 않습니다.

첫 요청은 세션 승인 → `run0 -n -v` → 필요한 경우 `run0 -v`와 `run0 -n -v` 확인 → `run0 -n --pipe -- 실행파일 인수` 순입니다. 후속 요청은 세션 승인이 아직 유효하고 `-n -v`가 성공하면 승인창과 인증을 모두 생략합니다. 명시적인 `/sudo unlock [분]`으로 승인한 경우에는 Pi 기한 안에서 polkit만 재인증할 수 있으며, 기한은 연장하지 않습니다. 그 외에는 승인이나 polkit 인증이 만료되면 기존 셸을 닫고 새로 승인받습니다. 인증 실패나 취소 후에는 실행하지 않습니다. 인증 확인은 Pi의 허가가 아니며 셸을 닫아도 OS 항목의 즉시 폐기가 보장되지는 않습니다. 기존 sudo 수명도를 아래에 유지합니다.

## sudo 기본 백엔드

그림의 정본은 [`modules.mmd`](diagram/modules.mmd)입니다. PNG·SVG는 `bun run docs:render`로 생성합니다. 아래 이미지 링크와 접힌 Mermaid 블록도 자동으로 동기화하므로 직접 수정하지 않습니다.

<!-- diagram:modules:start -->

![modules 다이어그램](diagram/modules.png)

[Mermaid 원본](diagram/modules.mmd) · [SVG](diagram/modules.svg)

<details>
<summary>Mermaid 코드 보기</summary>

```mermaid
flowchart TB
    User["사용자 / 실제 TTY"] --> Entry["index.ts<br/>명령·도구·UI·epoch"]
    Model["모델"] --> Entry
    Entry --> Access["src/sudo.ts<br/>검증·허가·기한·철회"]
    Entry --> Helper["src/askpass.ts<br/>시스템 도우미 검증"]
    Entry --> Output["src/output.ts<br/>최종 UTF-8 출력 제한"]
    Access --> Process["src/process.ts<br/>spawn·신호·출력 한도"]
    Process --> Sudo["/usr/bin/sudo<br/>Pi의 직접 자식<br/>종료 감시 대상"]
    Sudo -. "SUDO_ASKPASS 설정 시 sudo -A -v" .-> HelperOS["OS askpass 도우미<br/>Pi가 직접 실행하지 않음"]
    Sudo --> Policy["OS sudo 정책·공유 timestamp"]
    Sudo --> Child["sudo가 실행하는 대상 명령<br/>후손 가능<br/>전체 종료 보장 없음"]
    Entry -. "상태 표시" .-> User
```

</details>

<!-- diagram:modules:end -->

| 파일 | 책임 | 책임이 아닌 것 |
| --- | --- | --- |
| `index.ts` | Pi `/sudo` 명령, `sudo_exec` 도구 및 `session_shutdown` 등록; TUI 확인·중지/복원, host/TTY 확인, status 표시 | sudo credential 보관, OS 캐시 격리 |
| `src/askpass.ts` | 실경로 도우미와 상위 디렉터리 신뢰 검사 | GUI 실행·sudo 정책 |
| `src/render.ts` | 도구 카드의 `#` 호출 제목·경과 시간·출력 미리보기; Pi가 제공하는 진행·성공·오류 배경 사용 | sudo 허가 판정·도구 이름 변경 |
| `src/output.ts` | UTF-8 최종 모델 출력 제한 | 인증 출력 저장 |
| `src/sudo.ts` | 입력 유효성 검사, 백엔드 신원 고정·재검증, 인증/시험/실행/철회 상태, 기한·동시성·취소 등 실패 폐쇄 | TUI 소유, 자식 프로세스 생성 세부 사항 |
| `src/process.ts` | 고정 시스템 경로 AUTO 선택·정규 파일/상위 디렉터리 신뢰 검사, `spawn`·타임아웃·신호·제한된 출력 수집 | sudo 정책 결정, 후손 종료 보장 |
| `test/extension.test.ts` | Pi 진입점 등록과 TUI·shutdown·tool 경계 | 실제 터미널 인증 |
| `test/sudo.test.ts` | 가짜 clock/runner로 인증 순서·기한·경합·poison 검증 | OS sudo cache 실제 동작 |
| `test/process.test.ts` | 비특권 subprocess의 출력·종료·pipe 감시 | privileged 자식 종료 보장 |

그림의 `/usr/bin/sudo`는 우선 선택 경로입니다. 이 경로가 없으면 `/usr/bin/sudo-rs`를 선택하며 시스템 `/usr/bin/sudo` 자체가 Rust 공급자여도 우선순위는 같습니다. `src/process.ts`가 파일시스템 검사와 신원 정보를 제공하고 `SudoAccess`가 새 명시적 unlock 시 지연 선택하여 같은 정규 경로를 인증·시험·실행·정리에 고정합니다. 각 자식 호출 전후 선택 경로·파일 신원을 비교하며 변경되거나 신뢰 검사에 실패하면 논리적 허가를 철회합니다. reauth에서는 새 백엔드를 선택하지 않습니다. 달라진 바이너리로 캐시 정리를 대신하지 않으며 자동 인증/실행 재시도도 없습니다. 자세한 검사·경합 한계는 [보안 경계](security.md#시스템-sudo-auto-선택)에 있습니다.

루트 `index.ts`를 유지하는 이유는 `package.json`의 `pi.extensions`가 `./index.ts`를 참조하기 때문입니다. Pi UI 관심사와 sudo 허가 상태, OS 프로세스 수명주기를 분리해 각각의 테스트 경계를 명확히 합니다.

## 인증과 실행

정상 인증과 실행 경로입니다. 인증 시작 뒤 인증·시험 오류 또는 실행 취소·시간 초과·전송 오류는 접근 철회와 캐시 무효화 시도로 끝납니다. 완료된 명령의 비영 종료는 기존 허가를 유지합니다. 정본: [`auth-exec.mmd`](diagram/auth-exec.mmd).

<!-- diagram:auth-exec:start -->

![auth-exec 다이어그램](diagram/auth-exec.png)

[Mermaid 원본](diagram/auth-exec.mmd) · [SVG](diagram/auth-exec.svg)

<details>
<summary>Mermaid 코드 보기</summary>

```mermaid
sequenceDiagram
    actor User as 사용자
    participant Model as 모델
    participant Entry as index.ts / Pi TUI
    participant Access as SudoAccess
    participant Proc as runProcess
    participant OS as sudo / 정책
    User->>Entry: /sudo unlock [1..180]
    Entry->>Entry: SUDO_ASKPASS 유무·도우미 검증, epoch 확인, 모드 명시 후 NO 기본 선택 확인
    Entry->>Entry: YES 후 waitForIdle, epoch 확인 (NO는 인증 없이 종료)
    opt 터미널 모드
        Entry->>Entry: 일반 stop()으로 UI 아래 이동 / fullscreen stop(preserveScreen)으로 기록 출력 방지, 짧은 안내
    end
    opt SUDO_ASKPASS 설정 시 askpass 모드
        Entry->>Entry: 정규 도우미 재검사, TUI 유지
    end
    Entry->>Access: unlock(minutes, true)
    Access->>Proc: sudo -k (별도 호출)
    Proc->>OS: timestamp 무효화 시도
    Access->>Proc: sudo -v (터미널 상속) 또는 sudo -A -v (askpass 환경·입출력 무시)
    Proc->>OS: 대화형 인증
    Access->>Proc: sudo -n -- /usr/bin/true
    Proc->>OS: 비대화형 실행 시험
    Access->>Access: generation 확인 후 기한 설정
    Entry->>Entry: 터미널 모드 finally: 일반 렌더 상태 재기준화 후 start (스크롤백 유지) / fullscreen start
    Entry-->>User: unlocked 또는 실패 알림
    Model->>Entry: sudo_exec (추가 사용자 승인 없음)
    Entry->>Access: exec(executable, args, cwd)
    Access->>Access: 남은 기한·busy 확인
    Access->>Proc: sudo -n -- executable args
    Proc->>OS: 직접 자식 실행, 출력 캡처
    OS-->>Proc: 종료 코드 / 출력
    Proc-->>Access: Outcome
    Access-->>Entry: Outcome 또는 오류
    Entry-->>Model: 48 KiB/2000줄 이내 결과 또는 오류
    Note over Access,OS: 인증·시험 실패 또는 실행 취소·시간 초과·전송 오류 시 철회, 완료된 비영 종료는 기존 허가 유지
```

</details>

<!-- diagram:auth-exec:end -->

위 그림은 새 잠금 해제의 인증·실행 흐름을 보여 줍니다. 별도 `/sudo reauth` 경로는 살아 있는 허가에서 `SudoAccess.beginReauth()`가 확인 대기 전에 접근을 철회하고 원래 두 기한을 내부에 보관합니다. 단일 사용 핸들의 generation을 검사해 동일한 인증·시험 절차로 다시 열며, 확인·인증 중 지난 시간을 차감합니다. 거절·취소·실패·만료 시 잠긴 상태와 캐시 무효화 시도를 유지하고 명령은 자동 재시도하지 않습니다. 상태 그림의 Pending/Revoking 구분에도 이 재인증 흐름이 포함됩니다.

`index.ts`는 확인창을 에이전트 실행 중에도 바로 표시하고, YES일 때만 `waitForIdle` 뒤 인증을 시작합니다. `authorizationEpoch`와 시도별 취소 신호는 잠금·종료 시 확인창을 닫고 취소 API가 없는 `waitForIdle` 대기를 경합 없이 해제합니다. 늦게 완료된 idle 대기는 인증을 시작하지 않습니다. 시도별 pending 소유권은 확인 UI 중복과 이전 시도의 정리가 새 시도를 지우는 일을 막습니다. `touched`는 sudo 경로에 진입했는지 기록해 도구의 최초 사용과 shutdown 정리를 게이트할 뿐, **접근 허가 상태가 아닙니다**. 실제 허가는 `SudoAccess`의 기한 확인으로 판정합니다. `src/sudo.ts`의 `generation`은 비동기 인증 완료가 이미 철회된 접근을 다시 여는 일을 막고, `active`/`locking`은 실행과 잠금 작업이 경합하지 않게 합니다.

`SUDO_ASKPASS`가 없으면 실제 터미널을 상속시키고, 설정되면 확인 화면에서 검증된 도우미를 알린 뒤 sudo 인증 자식에게만 환경 변수를 전달하고 표준 입출력을 무시합니다. 잘못된 설정이나 인증 실패는 터미널 방식으로 대체하지 않습니다. 도우미 검사는 확인 전과 인증 직전에 수행합니다. `src/output.ts`는 도구 결과의 헤더·정리 경고까지 포함해 UTF-8 크기와 줄 수를 제한합니다., 실행·시험·무효화에는 출력 크기가 제한된 파이프(표준 입력은 무시)를 사용합니다. 모두 같은 Pi 프로세스를 부모로 하는 non-detached 직접 자식이므로 같은 sudo timestamp 범위를 사용하는 구성을 시험할 수 있지만, sudoers 정책이나 OS 캐시 구성을 강제하지는 않습니다.

## 허가 수명

아래 상태명은 구현의 필드를 설명하기 위한 개념적 구분이며 코드에 별도 enum으로 선언된 상태가 아닙니다. 정본: [`grant-lifecycle.mmd`](diagram/grant-lifecycle.mmd).

<!-- diagram:grant-lifecycle:start -->

![grant-lifecycle 다이어그램](diagram/grant-lifecycle.png)

[Mermaid 원본](diagram/grant-lifecycle.mmd) · [SVG](diagram/grant-lifecycle.svg)

<details>
<summary>Mermaid 코드 보기</summary>

```mermaid
stateDiagram-v2
    [*] --> Locked
    Locked --> Pending: /sudo unlock + 확인 시작
    Pending --> Locked: 인증 전 확인 거절 / 사전 조건 거부
    Pending --> Revoking: 인증·시험 실패 / lock / shutdown
    Pending --> Granted: -k, -v 또는 -A -v, -n true 성공 + generation 일치
    Granted --> Granted: sudo_exec 완료 (0 또는 비영 종료) / 기한 연장 없음
    Granted --> Revoking: 만료 감지 / lock / shutdown / 실행 취소·시간 초과·종료 코드 없음·전송 오류
    Revoking --> Locked: sudo -k 정리 완료 또는 실패
    Pending --> Poisoned: 직접 자식 종료 확인 불가
    Granted --> Poisoned: 직접 자식 종료 확인 불가
    Revoking --> Poisoned: 직접 자식 종료 확인 불가
    note right of Poisoned
        같은 런타임에서 재인증 불가
        남은 프로세스 점검 후 Pi 재시작
    end note
    note right of Revoking
        논리적 철회가 비동기 캐시 정리보다 먼저 일어남
        sudo -k 실패나 외부 캐시 재생성은 별개
    end note
```

</details>

<!-- diagram:grant-lifecycle:end -->

논리적 접근 철회(`clear`)는 비동기 `sudo -k` 완료보다 먼저 일어납니다. 취소·시간 초과·전송 오류·만료 뒤 새 도구 실행을 즉시 거부하기 위한 순서입니다. 완료된 명령의 비영 종료는 도구 오류이지만 기한을 변경하지 않습니다. 단조 시간은 시계 후퇴로 인한 연장을 막고 벽시계 시간은 절전 뒤 다음 검사에서 만료를 감지합니다. 직접 자식의 `exit`와 파이프의 `close`는 별개 이벤트이며, 종료가 확인되지 않으면 `terminationUnconfirmed`로 해당 런타임을 poison 처리해 다시 열지 않습니다. 일반 잠금 뒤 새로 열려면 사용자에게 다시 확인과 인증을 요구하며 자동 연장은 없습니다. Poisoned 상태는 같은 런타임에서 재인증할 수 없고, 남은 프로세스를 확인한 뒤 Pi를 재시작해야 합니다.
