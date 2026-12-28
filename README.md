# pi-sudo

Pi TUI에서 사용자가 승인한 관리자 명령을 `sudo_exec`로 실행하는 로컬 확장입니다. **기본값은 `/usr/bin/sudo`, 없으면 `/usr/bin/sudo-rs`입니다. Linux에서 두 경로가 모두 없을 때만 run0를 사용합니다. 한 번 승인하면 기본 5분 동안, 또는 `/sudo unlock [1–180분]`으로 지정한 시간 동안 다른 관리자 명령도 추가 승인 없이 실행할 수 있습니다. polkit 인증은 더 일찍 만료될 수 있습니다.**

저장소: <https://github.com/spi-ca/pi-sudo>

## 설치

확장 코드는 현재 사용자의 권한으로 실행됩니다. 설치 전 소스를 검토하세요.

```bash
pi install git:github.com/spi-ca/pi-sudo
```

설치 후 실행 중인 Pi에서 `/reload`하거나 새 세션을 시작하세요. 개발 디렉터리를 수정하는 것과 Git 설치본을 갱신하는 것은 별개입니다. Git 설치본은 `pi update git:github.com/spi-ca/pi-sudo`로 갱신한 뒤 다시 로드합니다.

## 시작하기

`package.json`의 `pi.extensions`가 루트 `index.ts`를 가리킵니다. 설치·전역 활성화 없이 검토한 로컬 경로를 명시해 대화형 터미널에서 실행합니다.

```bash
pi -e /absolute/path/to/pi-sudo/index.ts
```

### Linux: sudo가 없을 때 run0

관리자 명령이 필요하면 모델에 `sudo_exec`를 요청하세요. 예를 들어 `{"executable":"/usr/bin/id","args":["-u"]}`입니다. 별도의 `/sudo unlock`은 필요하지 않습니다. 승인 화면에서 숫자 `2`는 즉시 승인하고, `1` 또는 기본값에서 Enter는 거절합니다. 인증이 필요하면 시스템이 선택한 polkit 창 또는 터미널 프롬프트에서 인증하세요. SSH·헤드리스 세션에서는 전용 터미널 프롬프트가 우선합니다. 같은 Pi 세션에서 승인과 polkit 인증이 모두 유효한 동안에는 후속 호출에 승인창도 비밀번호 프롬프트도 뜨지 않습니다. 예를 들어 `/sudo unlock 60`은 최대 60분짜리 Pi 승인입니다. 그 안에 polkit 인증만 만료되면 비밀번호를 다시 입력하되 Pi 승인 기한은 연장하지 않습니다.

일반 사용자로 실행한 Pi TUI, 실제 터미널, `/usr/bin/run0`(systemd 262 이상), `/usr/bin/python3`, 현재 세션에서 임시 인증을 허용하는 polkit 및 지원 시스템 버스가 필요합니다. 인증 실패나 오류가 발생해도 다른 백엔드로 전환하지 않습니다. `/sudo status`로 상태를 확인하고 `/sudo reauth`로 기한 연장 없이 전용 터미널을 교체해 인증을 다시 확인합니다. `/sudo lock`은 전용 터미널을 닫습니다. 자세한 요구 사항과 수동 검증은 [사용 방법](docs/usage.md)과 [개발과 검증](docs/development.md#linux-run0-수동-인수-테스트)을 참고하세요.

### sudo 기본 백엔드

기존 `/sudo unlock [1–180분]`, `/sudo reauth`, `/sudo lock` 흐름이 유지됩니다. **허가가 열린 동안에는 명령별 추가 승인이 없습니다.** 자동 askpass와 기한 등은 [sudo 기본 백엔드](docs/usage.md#sudo-기본-백엔드)를 참고하세요.

## 문서

| 주제 | 문서 |
| --- | --- |
| 명령·도구 형식과 제한 | [`docs/usage.md`](docs/usage.md) |
| 권한·캐시·실패 시 안전 경계 | [`docs/security.md`](docs/security.md) |
| 모듈 책임·인증과 접근 수명 | [`docs/architecture.md`](docs/architecture.md) |
| 로컬 검증과 수동 확인 | [`docs/development.md`](docs/development.md) |
| Mermaid 정본과 렌더링 | [`docs/diagram/README.md`](docs/diagram/README.md) |

GitHub 저장소는 공개이며 `package.json`의 `private: true`는 npm 게시를 막는 설정입니다. Git 또는 로컬 경로로 사용할 수 있으며 sudo 정책 변경은 필요하지 않습니다.
