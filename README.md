# legal-terminal

> **변호사를 위한 사건 작업환경.** 기록을 읽고, AI와 검토하고, 서면을 작성하는 일을 한 화면에서 이어갑니다.
> 여기서 IDE 는 *Integrated **Drafting** Environment* — **통합 서면작성 환경**입니다.
> 사건 기록 검토부터 서면 작성까지, Claude·Codex와 함께 작업합니다.
>
> 쥬리서포트 주식회사 ([jurisupport.com](https://jurisupport.com))

![IDE](https://img.shields.io/badge/IDE-Integrated_Drafting_Environment-7c3aed)
![License](https://img.shields.io/badge/License-MIT-blue.svg)
![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-lightgrey)
![Locale](https://img.shields.io/badge/Locale-ko--KR-red)
![Claude Code](https://img.shields.io/badge/Claude%20Code-Supported-orange)
![Codex](https://img.shields.io/badge/Codex-Supported-111111)

<!-- 히어로 영상 교체 방법: screenshots/hero.mp4를 GitHub 웹의 README 편집 화면에 드래그하면
     github.com/user-attachments/assets/... URL이 생긴다. 아래 GIF 줄을 그 URL 한 줄로 바꾸면
     재생/일시정지/탐색이 되는 플레이어로 렌더링된다. -->
![legal-terminal demo](screenshots/demo-record-drafting.gif)

legal-terminal은 사건 폴더, 전자소송기록 뷰어, 문서 에디터, AI Agent, 사건·기일·할일 화면을 연결합니다. **기록을 옆에 띄워 서면을 쓰고, 사건별 AI 대화를 이어갈 수 있습니다.**

| 작업 방식 | 이런 때 사용합니다 | 시작 위치 |
| --- | --- | --- |
| **일반 질문** | 사건을 선택하지 않고 질문하거나 글을 다듬을 때 | 앱 시작 시 열린 대화창 또는 사이드바 **일반 질문** |
| **개별 사건** | 한 사건의 기록을 검토하고 서면을 작성할 때 | **사건 추가** 또는 사건 목록 |

[빠른 설치](#빠른-설치) · [처음 쓰는 순서](#처음-쓰는-순서) · [문서 인용](#문서-인용) · [v0.1.426 주요 변경](#이번-업데이트)

## 미디어 작업

- 답변과 첨부의 이미지·영상 인용을 에이전트 패널에서 미리 보거나 재생할 수 있습니다. 원격 영상은 직접 불러올 때만 전체 파일을 내려받습니다.
- Markdown 개요 탐색과 Claude 원격 제어 연결 패널을 포함합니다.

## 빠른 설치

Windows:

```powershell
irm https://github.com/jurisupport/legal-terminal/releases/latest/download/install.ps1 | iex
```

macOS:

```bash
curl -fsSL https://github.com/jurisupport/legal-terminal/releases/latest/download/install-mac.sh | bash
```

직접 내려받기:

- Windows 설치본: [legal-terminal-Setup.exe](https://github.com/jurisupport/legal-terminal/releases/latest/download/legal-terminal-Setup.exe)
- Windows 포터블: [legal-terminal-portable.exe](https://github.com/jurisupport/legal-terminal/releases/latest/download/legal-terminal-portable.exe)
- Mac Apple Silicon: [legal-terminal-mac-arm64.dmg](https://github.com/jurisupport/legal-terminal/releases/latest/download/legal-terminal-mac-arm64.dmg)
- Mac Intel: [legal-terminal-mac-x64.zip](https://github.com/jurisupport/legal-terminal/releases/latest/download/legal-terminal-mac-x64.zip)
- 최신 릴리스: [GitHub Releases](https://github.com/jurisupport/legal-terminal/releases/latest)

## 처음 쓰는 순서

1. **앱을 열고 바로 질문합니다.** 문서·에이전트 영역을 합친 **일반 질문** 화면에 입력창 하나가 열립니다. 사건이나 폴더를 고르지 않아도 질문할 수 있으며, 사이드바의 **일반 질문**으로 언제든 돌아올 수 있습니다. 사건이나 문서를 열면 문서·에이전트를 나란히 보는 작업 화면으로 전환됩니다.
2. **사용할 AI에 로그인합니다.** Claude는 Agent 패널의 로그인 버튼을 누르거나 입력창에 `/login`만 입력해 브라우저에서 로그인합니다. Codex를 사용하려면 Codex CLI를 설치하고 Agent 패널에서 **Codex**를 선택해 로그인합니다.
3. **사건 작업을 시작합니다.** **사건 추가**로 작성서류 폴더를 열고 **새 작업**에서 AI 대화를 시작합니다.
4. **필요한 자료로 질문하고 결과를 이어서 작업합니다.** `@`로 파일을 첨부하거나 문서의 선택 부분을 인용해 질문할 수 있습니다. 작성한 Markdown 서면은 PDF·HWPX로 내보낼 수 있습니다.

JuriSupport에 연결하면 등록된 사건·기일·당사자·할일을 가져옵니다. Claude Code·Codex에 JuriSupport MCP 토큰을 이미 등록했다면 앱에서 재사용하며, 처음 연결하는 경우 앱의 사건 화면에서 토큰을 입력합니다. 로컬 폴더 작업에는 JuriSupport 연동이 필수는 아닙니다.

원격 사건을 쓰려면 설정에서 SSH 프로필과 작성서류·소송기록 루트를 지정하고 **사건 기본 열기**를 선택하세요.

일반 질문도 **사건 기본 열기**의 실행 위치를 따릅니다. 로컬에서는 이 컴퓨터의 `~/legal-terminal-general`, SSH에서는 선택한 서버의 같은 폴더를 사용합니다. 안드로이드 앱과 같은 서버·사용자 계정에 연결하면 **Claude 일반 질문**의 대화와 공유 탭을 이어 열 수 있습니다. 폰에서는 일반 작업의 **에이전트 탭 열기**로 PC 대화를 가져옵니다.

## 주요 기능

### 사건 작업환경

- 사건 하나를 Agent 탭 또는 터미널 탭으로 열어 Claude·Codex와 함께 작업합니다.
- **사건별 작업** 사이드바 하나에서 열린 사건과 최근 대화를 찾고, 작업 중·확인 대기·완료 상태를 확인합니다. **확인 필요만** 필터와 **다음 확인 →**으로 확인할 작업을 차례로 열고, 사건 닫기·기록 폴더 설정도 같은 곳에서 처리합니다. 키보드로도 조작할 수 있습니다.
- 탭 이름은 법원, 사건번호, 사건명, 당사자 정보를 바탕으로 자동 정리됩니다.
- 작업환경 저장/복원으로 열린 문서, 터미널, 좌우 패널, 현재 사건, PDF 보기 상태를 다시 불러올 수 있습니다.
- 문서와 터미널은 좌우 패널 사이를 옮길 수 있고, 탭을 새 창으로 떼어낼 수 있습니다. 분리한 창에서 **탭 이름**을 잡고 원래 창의 탭 줄이나 왼쪽·오른쪽 작업 영역에 놓으세요. **↩ 원래 창으로**를 눌러도 됩니다. 편집 중인 문서는 먼저 저장하세요.
- 파일 탐색기는 폴더별 펼침 상태를 기억하고, 새로고침이 실패하거나 응답이 늦어도 지금 보던 화면을 유지합니다.

### Agent Panel과 터미널

- 기본 작업은 **Agent Panel**에서 진행합니다. Claude/Codex의 메시지, 작업 과정, 권한 요청, 선택 질문, diff를 UI로 나누어 보여줍니다.
- 탭마다 Claude 또는 Codex를 선택하고 모델·추론 정도를 바꿀 수 있습니다. 대화 중 Agent를 바꾸면 기존 맥락을 새 탭으로 넘깁니다.
- **에이전트 패널 기억하기**로 문서와 대화를 연결합니다. 문서나 Agent 탭을 선택하면 연결된 상대 탭도 활성화되며, 좌우 패널로 나누면 함께 볼 수 있습니다.
- `@` 파일 첨부와 `/` 명령 자동완성, 사용량·진행 상태 표시를 지원합니다.
- **이번 작업 변경 문서**: Agent가 이번 요청에서 바꾼 문서를 패널 상단에 모아 보여줍니다. 문서명을 누르면 변경 전후 비교가 열리고, 지원되는 변경은 개별로 되돌릴 수 있습니다.
- Claude 로그인이 만료되면 대기 중인 대화에서 `/login`을 입력하세요. 브라우저가 열리지 않으면 **인증 창 다시 열기**를 누르거나 **인증 주소 복사**로 주소를 복사해 브라우저에서 여세요. 대기 중인 요청은 로그인 후 이어서 처리하며, 이미 실패한 요청은 자동으로 다시 보내지 않습니다.
- 기존 PTY 터미널과 저장된 Agent 세션 이어하기도 사용할 수 있습니다.
- **원격 Agent 작업 유지**: SSH로 실행한 Claude·Codex Agent는 노트북을 닫거나 앱·탭을 닫아도 원격 컴퓨터에서 계속 작업합니다. 앱을 다시 열면 기존 작업과 놓친 출력을 불러오고, 승인·질문은 응답할 때까지 기다립니다. 작업을 취소하려면 **중단**을 누릅니다.
- 이 기능은 **Agent 패널**에 적용됩니다. 원격 컴퓨터는 켜져 있어야 하며 Python 3가 필요합니다. 아직 전송하지 않은 대기 지시는 앱이 켜져 있을 때 전송됩니다. 원격 실행 기록은 원격 사용자 계정의 `~/.legal-terminal/agent-runs`에 보관됩니다.
- 작업 중, 완료, 질문 대기 상태가 탭에 표시되고 알림음과 창 주의 요청을 지원합니다.

### 문서와 기록

- Markdown 에디터는 라이브 프리뷰, 표 편집, PDF/HWPX 내보내기를 지원합니다.
- 파일 뷰어는 PDF, 이미지, HWP/HWPX 텍스트, DOCX 텍스트, CSV, Markdown/MDX, HTML을 다룹니다.
- PDF·Markdown·HTML 문서에서 문장을 선택해 Agent에 인용하거나, 선택 부분 아래 **이 부분에 지시** 입력창(**⌘/Ctrl+J**)에서 바로 지시할 수 있습니다.
- 외부에서 문서가 갱신되거나 이전 내용을 복원해도 편집하던 위치와 선택을 유지합니다.
- 편집기·Agent 답변을 일반 텍스트로 복사할 때 목록 번호와 글머리표, 들여쓰기를 유지합니다.
- 영상·음성을 재생하고, 선택한 시간 구간이나 영상 화면 캡처를 AI 질문에 첨부할 수 있습니다. 수정본 버전 비교와 Remotion 미리보기는 [미디어 리뷰 사용법](docs/media-review.md)을 참고하세요.
- 전자소송기록 PDF는 문서, 서증, 첨부서류로 자동 분류해 탐색할 수 있습니다.
- 동기화 충돌로 생긴 `준비서면.md.conflict1` 같은 사본도 원래 형식으로 열 수 있습니다. 사본을 편집해 저장하면 변경 사항은 사본에 남습니다.

### 문서 인용

1. PDF, HWP·HWPX, DOCX, Markdown, 이미지 등 검토할 파일을 열고 탭 줄의 **문서 인용**을 누르세요. 특정 구절만 묻고 싶다면 본문에서 문장을 선택하세요.
2. Agent 입력창에서 첨부 파일명과 대화를 확인하세요. **에이전트 패널 기억하기**로 연결한 대화가 우선입니다. 분리 창에서 인용하면 해당 문서를 분리한 작업 창으로 전달됩니다.
3. 작성하던 질문에 내용을 더하고 직접 전송하세요. 같은 파일을 여러 번 눌러도 한 번만 첨부되며, 전송 전에 첨부를 뺄 수 있습니다.

**편집 중인 서면**은 일반 창에서 전송할 때 미저장 Markdown 내용을 별도 작업본으로 만듭니다. 작업본을 만들 수 없으면 전송을 멈추고 질문과 첨부를 유지합니다. 저장 위치와 연결을 확인한 뒤 다시 전송하세요. 분리 창에서 편집한 문서는 인용할 때 작업본이 만들어지므로 이후 수정했다면 기존 첨부를 빼고 다시 인용하세요.

파일과 Agent의 실행 위치가 다르면 추출 가능한 본문만 최대 16만 자까지 전달됩니다. 파일 전체를 검토하려면 같은 컴퓨터나 동일한 SSH 프로필의 대화에서 인용하세요.

### 사건 대시보드

- JuriSupport 사건, 기일, 당사자 정보를 앱 안에서 조회합니다.
- 좌측 **다가오는 기일** 패널에서 임박 기일을 날짜순으로 봅니다. 할일 화면의 **앞으로 7일 기일 전체 보기**에서는 법원·사건번호·사건명·등록된 당사자 이름을 함께 확인합니다.
- 사건 카드, 다가오는 기일, 할일 카드 클릭은 설정의 **사건 기본 열기**를 따릅니다.
- 사건 우클릭 메뉴에서 로컬 열기, SSH 프로필별 열기, Claude 브리핑, JuriSupport 웹 열기, 복사를 실행합니다.
- 다가오는 기일 우클릭 메뉴에서 해당 사건의 기일 준비 할일을 바로 만듭니다.
- 사건별 Agent 작업 이력과 최근 활동을 타임라인으로 확인합니다.
- 사건마다 **내 다음 행동**을 정하고, 대기 사유·재확인일·담당자를 기록합니다. 대기를 걸어도 실제 기한은 유지되며, 밀린 사건은 한 건씩 정리합니다.
- **다음 행동 제안**으로 AI 제안을 받아 직접 고친 뒤 후속 할일로 저장합니다. 앱이 할일을 자동으로 완료·정리하지는 않습니다.
- 완료된 할일은 원문 근거를 확인한 뒤 여러 건을 한 번에 닫을 수 있고, 완료일은 실제 상태 변경 기록으로 표시합니다.

### 기일기록과 음성 받아쓰기

- **설정 → 연동 · 음성**에서 [Gemini API 키](https://aistudio.google.com/apikey)를 저장합니다. 기일기록과 에이전트 받아쓰기는 기본적으로 **Gemini 4 Hydrogen**을 사용합니다. 기존 OpenAI 방식도 같은 화면에서 선택할 수 있습니다. 두 키는 따로 암호화해 저장합니다.
- 음성과 화자 비교용 표본은 녹음 시작 시 선택한 서비스로 전송되며 API 사용료가 발생할 수 있습니다. 재시도와 복구도 같은 서비스로 보냅니다. 전환 전 저장한 녹음은 OpenAI에서 복구합니다.
- 사건의 기일기록에서 **받아쓰기** 또는 **화자 자동 분리**를 켠 **대화 전사**를 시작합니다(**Ctrl/Cmd+Shift+D**). 최대 80분 동안 녹음을 유지하며 **2분마다 자동 전사**하고, 정지하면 남은 구간도 처리합니다.
- **화자 자동 분리 → 대화 인원**에서 자동, 2명, 3명, 직접 입력(1~12명)을 선택합니다. 조정·면담 템플릿은 2명, 나머지는 자동으로 시작합니다. 지정한 수는 자동 생성할 화자의 상한입니다. 한 사람만 말하면 한 명으로 기록할 수 있습니다.
- 같은 기록을 열어 둔 동안 초반에 확보한 화자별 단독 발언(2~8초)을 다음 구간에 함께 보내 목소리를 대조합니다. 자동 모드와 OpenAI는 최대 4명, 인원을 지정한 Gemini는 지정한 인원까지 참고합니다.
- Gemini의 **종료 후 화자 재검토**는 기본으로 켜집니다. 마지막 구간까지 전사한 뒤 기준 음성과 발언별 최대 2초의 음성을 다시 보내므로 추가 API 요금이 발생할 수 있습니다. 녹음 전에 끌 수 있습니다. 재검토는 기일기록을 열어 둔 동안 진행되며, 전사문과 시각, 직접 확정한 화자는 유지됩니다.
- **화자 확인 필요**를 누르면 모호한 발언과 두 번의 판단이 다른 발언만 모아 볼 수 있습니다. 해당 발언에서 추천 화자나 다른 참여자를 선택하거나 현재 화자를 유지하세요. 확인 전에는 보고서에도 **화자 확인 필요**로 표시됩니다. 여러 발언을 한꺼번에 고칠 때는 **참여자 선택·화자 합치기**를 사용하세요.
- Gemini에는 사건번호나 당사자 명단을 따로 보내지 않습니다. 전사 결과에 별도의 AI 교정을 적용하지 않습니다. 화자나 시각이 유효하지 않으면 발언 전체를 **화자 미구분**으로 표시합니다. 중요한 숫자·부정 표현과 화자 배정은 확인해 주세요.
- 전사 전에 음성을 기기에 저장하고, 완료 결과는 기일기록 저장이 끝날 때까지 보관합니다. 실패하면 기록을 다시 열어 **전사 재시도**나 **음성 복구**로 이어갑니다. 아직 저장되지 않은 마지막 구간은 앱 강제 종료 시 유실될 수 있습니다.
- 기일기록의 조치는 열린 할일로 만들 수 있습니다.

### 원격 작업 (SSH)

- 원격 Mac/Linux의 사건 폴더를 로컬처럼 열 수 있습니다.
- 원격 사건에서는 선택한 Claude Code 또는 Codex CLI가 해당 서버에서 실행되고, 탐색기·뷰어·에디터는 SFTP로 원격 파일을 직접 다룹니다.
- 설정에 SSH 프로필, 원격 작성서류 루트, 원격 소송기록 루트, 빠른 시작 경로를 저장할 수 있습니다.
- 원격 폴더 선택창에서 하위 폴더 검색과 새 폴더 생성을 사용할 수 있습니다.
- 원격 OneDrive 파일이 클라우드 전용 상태이면 rclone으로 실체화한 뒤 열람합니다.
- 원격 파일 패널은 키 또는 ssh-agent 인증을 사용합니다. 비밀번호 인증은 원격 터미널 접속에서만 기대할 수 있습니다.
- 같은 서버·사용자 계정에 연결한 컴퓨터끼리는 열린 사건과 AI 대화 탭을 자동으로 이어 엽니다. 앱 시작·창 복귀·연결 복구 때 확인하며, 사용 중에는 30초마다 새 탭을 가져옵니다. 각 컴퓨터의 SSH 프로필 이름이 달라도 됩니다.
- 기존 PC를 열어둔 상태에서도 다른 PC에서 닫은 사건·대화를 오래된 자동 저장이 다시 열지 않습니다. 미저장 문서·작성 중인 질문·실행 중인 작업은 해당 PC에 남겨두며, 사용자가 직접 다시 열면 공유 상태에도 반영합니다. 두 컴퓨터 모두 이 기능이 포함된 앱을 사용해야 합니다.
- 같은 AI 대화를 앱에서 동시에 실행하려 하면 두 번째 요청에 실행 중임을 안내합니다. 서버의 Python 3 표준 기능으로 실제 실행이 끝날 때까지 보호하며, 연결이 끊겼다는 이유로 실행 중인 잠금을 풀지 않습니다. Codex 실행은 이 보호를 위해 전용 연결을 사용하므로 공식 원격제어 화면에는 연결되지 않습니다.
- 폰(Android 앱 0.1.7 이상)에서 저장한 작업도 열어본 사건 목록에 나타나며, 폰에서 시작한 대화에는 `폰` 표시가 붙습니다.
- 자동 이어가기는 최신 사건·대화 상태를 공유하며, 수동 작업환경 스냅샷은 특정 시점의 문서·탭 배치를 복원하는 용도로 유지됩니다. 과거 스냅샷은 자동으로 열지 않습니다. 자동 공유에는 문서 배치·미저장 문서·실행 중인 AI 작업의 실시간 화면은 포함되지 않습니다.

## 화면으로 보기

각 항목을 펼치면 기록 검토·서면 작성·AI 질문의 흐름을 볼 수 있습니다. 아래 GIF는 v0.1.262 화면에서 데모용 **가상 사건**(2026가단12345 임대차보증금, 2026카단50123 채권가압류, 가상 당사자)으로 촬영했으며, AI 응답을 기다리는 구간은 빨리 감았습니다.

<details>
<summary><b>📂 폴더를 여는 순간 사건 작업환경이 된다</b></summary>
<br>

![사건 열기](screenshots/demo-open-case.gif)

새 사건 추가 → 작성서류 폴더 선택 한 번이면 끝. 탭 이름과 상태바가 법원·사건번호·사건명 기준으로 정리되고, 탐색기와 Claude가 그 사건 폴더를 기준으로 동작합니다.
</details>

<details>
<summary><b>📑 기록을 옆에 띄우고 그대로 서면을 쓴다</b></summary>
<br>

![기록 나란히 서면 작성](screenshots/demo-record-drafting.gif)

파일트리에서 서면과 서증 PDF를 열고 탭을 오른쪽 패널로 밀면 좌우 분할. 계약서 조항을 눈으로 확인하면서 준비서면에 바로 이어 씁니다. 별도 PDF 뷰어 창을 오갈 일이 없습니다.
</details>

<details>
<summary><b>✍️ 마크다운인데 화면은 서면처럼 — 라이브 프리뷰</b></summary>
<br>

![라이브 프리뷰](screenshots/demo-live-preview.gif)

원본(소스)과 서식(라이브 프리뷰)을 버튼 하나로 전환합니다. 개요 번호·사건표시 캡션이 서면 모양 그대로 보이는 상태에서 편집합니다.
</details>

<details>
<summary><b>📄 클릭 한 번으로 한/글 법원서면(HWPX)</b></summary>
<br>

![HWPX 내보내기](screenshots/demo-hwpx-export.gif)

툴바의 HWPX 버튼을 누르면 md가 한/글 표준 서면 서식(제목 자간, 사건표시 캡션, 개요 번호, 서명 블록)으로 변환됩니다. 내보낸 파일은 앱 안에서 바로 열어 확인할 수 있습니다.
</details>

<details>
<summary><b>🤖 사건 폴더를 아는 Claude/Codex Agent</b></summary>
<br>

![Agent Panel](screenshots/demo-agent-panel.gif)

`@`로 서면 파일을 첨부해 "보완할 점을 제안해줘"라고 요청하면, 사건 폴더 맥락에서 입증 공백·기재 누락 같은 실무형 피드백이 스트리밍으로 돌아옵니다. 탭마다 Claude 또는 Codex를 고르고, 토큰 사용량과 컨텍스트 잔량도 패널 하단에서 바로 확인합니다.
</details>

<details>
<summary><b>🎯 고칠 문장을 골라 바로 지시하고, 바뀐 문서를 한곳에서 확인</b></summary>
<br>

![인라인 지시와 이번 작업 변경 문서](screenshots/demo-inline-edit.gif)

서면에서 문장을 드래그하고 **⌘/Ctrl+J**로 "두 문장으로 나눠 고쳐줘"라고 지시합니다. Agent가 변경 전·후를 보여주며 수정 허락을 구하고, 허용하면 편집기에 바로 반영됩니다. 패널 상단의 **이번 작업 변경 문서**에서 바뀐 파일을 열어 비교하거나 되돌릴 수 있습니다.
</details>

## 이번 업데이트

[v0.1.426 다운로드](https://github.com/jurisupport/legal-terminal/releases/tag/v0.1.426) · [이전 버전과 변경 사항 비교](https://github.com/jurisupport/legal-terminal/compare/v0.1.425...v0.1.426)

### 기존 작업 세션의 시간 산정

- 도구 정보가 없는 원격 세션도 저장한 SSH 프로필에서 해당 세션 ID가 하나의 기록과 일치할 때 연결할 수 있습니다.
- Claude Code의 추가 메타데이터와 Codex의 새 작업 이벤트를 구분합니다. 입력 한 번으로 끝난 작업은 검토 시간을 임의로 더하지 않습니다.
- 자동 연동 전에는 해당 세션 전체가 같은 계약의 업무인지 확인하세요. [연결 및 전송 범위](docs/advisory-time.md)

### 울란지 작업 이동과 대화 스크롤

- 작업 탭에서 **0·1번을 짧게 누르면** 해당 할 일을 열고, **0.55초 이상 누르면** 덱에서만 선택합니다. 연속으로 누르면 마지막으로 누른 할 일로 이동합니다.
- 이미 열어 둔 사건은 할 일 목록의 정보로 전환합니다. 작업공간을 열 수 없으면 목록에서 제목이 같은 다른 항목과 구분해 해당 카드를 표시합니다.
- 고정된 질문이 있는 대화에서 한 쪽씩 넘길 때 이전 문맥이 이어지도록 스크롤 거리를 조정했습니다.

### 자문계약별 업무 시간 정산

- **세션 보드 → 날짜별 기록**에서 작업 세션을 열고 쥬리서포트에 등록한 자문계약을 선택합니다. 세션 전체가 해당 계약의 업무인지 확인한 뒤 한 번만 전송하거나 자동 연동을 켭니다.
- 자동 연동을 켜면 작업일지를 갱신할 때 연결된 세션의 변경을 확인합니다. 대화 본문이나 파일은 보내지 않습니다.
- 쥬리서포트 웹에서 추정 시간을 검토하고 조정할 수 있습니다. 승인한 시간만 월별 정산에 반영합니다. [연동 방법과 전송 범위](docs/advisory-time.md)

### v0.1.423 변경 사항

- **창을 분리하거나 다시 붙인 뒤** 원래 창과 새 창에서 클릭과 키보드 입력을 이어갈 수 있도록 수정했습니다. 분리 창에는 다른 문서의 복구 안내가 뜨지 않습니다.
- **화면이 다시 응답하면** 멈춤 경고가 닫힙니다. 할 일 일괄 완료와 스킬 삭제는 앱의 확인 창에서 취소할 수 있습니다.

### 울란지 D200 작업 탭

작업을 저장한 뒤 기존 앱과 덱, Ulanzi Studio를 종료하세요. v0.1.423 정식판에서 전환하는 경우 버튼 변경을 적용하려면 앱과 덱을 모두 업데이트하세요. 덱을 쓰지 않는 분은 앱만 설치하면 됩니다.

- **Windows x64**는 [리걸터미널](https://github.com/jurisupport/legal-terminal/releases/download/v0.1.426/legal-terminal-Setup.exe)과 [울란지 덱](https://github.com/jurisupport/legal-terminal/releases/download/v0.1.425/Ulanzi-Deck-Tasks-x64.exe)을 순서대로 설치한 뒤 리걸터미널과 **Ulanzi Deck Tasks**를 실행합니다.
- **Mac**은 리걸터미널 v0.1.425 이상을 먼저 실행합니다. [울란지 덱 ZIP](https://github.com/jurisupport/legal-terminal/releases/download/v0.1.425/Ulanzi-Deck-Tasks-macOS.zip)을 풀고 안에 있는 **Start-Ulanzi.command**를 실행하세요. Python 3.11~3.15와 첫 실행 시 인터넷 연결이 필요합니다.

| 버튼 | 짧게 누르기 | 길게 누르기 |
|---|---|---|
| 11 작업 | 할 일 목록 첫 페이지 | PC의 전체 미완료 할 일 열기 |
| 0·1 | 해당 할 일 열기 | 덱에서만 선택 |
| 5 | 우선·도과·오늘·현재 사건·진행 중·전체 보기 전환 | 새 할 일 입력 |
| 6 | 선택한 할 일을 AI에 바로 전송 | 예정과 진행 중 전환 |
| 7 | 완료 확인 후 7번으로 확정, 6번으로 취소 | 즉시 완료 요청 |
| 우측 화면 | 작업공간 열기 | 후속 할 일 입력 |
| 12 보드 | AI 결과·승인·질문 확인 | 사건별 보드 열기 |

**작업 탭에서 6번을 짧게 누르면** 설정된 AI에 할 일 제목, 사건 정보, 기한, 메모와 최근 진행 기록 등이 전송됩니다. 전송 전에 선택한 할 일과 내용을 확인하세요. 새 대화에 요청이 접수되면 할 일이 진행 중으로 바뀝니다. AI 답변과 할 일 완료 처리는 별개입니다.

### 이전 업데이트

- **Claude 로그인**에서 짧은 인증 주소도 인식해 브라우저를 엽니다. 원격 로그인 중 SSH 연결이 종료되면 `/login`으로 새 주소를 받으세요. 인증 코드가 표시되면 앱의 인증 입력란에 붙여넣고 **입력 전송**을 누르세요.

- **울란지 D200**의 10번 ‘사건’을 길게 누르면 JuriSupport의 진행 중인 사건을 모두 불러옵니다. 최근에 열지 않은 사건과 할 일이 없는 사건도 포함합니다. 종결·보관 사건은 제외합니다.
- **3번·8번**으로 이전·다음 쪽을 봅니다. 사건을 열어도 덱의 목록과 현재 쪽이 유지되어 바로 다른 사건을 선택할 수 있습니다. 10번을 짧게 누르면 덱이 사이드바 목록으로 돌아갑니다. 이 기능은 10번에 ‘길게 진행 사건’이 표시되는 덱 프로그램에서 동작합니다.
- **이어읽기**를 위해 대화창이나 스크롤 문서에서 한 화면씩 이동하면 이전 화면의 경계에 청록색 선이 잠시 나타납니다. 다음 쪽은 선 아래, 이전 쪽은 선 위가 새로 보이는 부분입니다. 큰 마우스 휠 입력에도 표시될 수 있습니다.

- **공동 메모리와 사건별 인계**를 같은 계정의 다른 기기에서 이어볼 수 있습니다. 환경설정에서 ‘공동 메모리 · 기기 간 동기화’를 켜면 기존 로컬 기록의 최신 내용도 전송됩니다. 기본값은 꺼짐입니다.
- JuriSupport 계정 연결, 동기화 API와 Python 3.9 이상이 필요합니다. Windows는 `py -3`, macOS는 `python3`를 사용합니다. 다른 기기에서 받은 스킬과 편집 충돌은 공동 작업 스킬에서 검토하세요.

- **문서 인용**으로 현재 파일을 질문에 첨부할 수 있습니다. 미저장 편집본 준비에 실패하면 전송을 중단합니다.
- **분리 탭 복귀** 시 창이 다시 생기는 문제를 고치고 **↩ 원래 창으로** 버튼을 추가했습니다.
- **Claude 로그인**은 `/login`으로 다시 시작하고 브라우저 열기를 재시도할 수 있습니다.
- **원격 Codex**는 작업 복구를 마친 뒤 모델 목록을 불러옵니다. SSH와 Windows 터미널에서 입력 연결이 끊겼을 때의 오류 처리도 개선했습니다.
- **macOS**에서 에이전트 입력창의 받아쓰기 시작·종료는 `⌘⌃⇧M`, 입력 내용 전체 지우기는 `⌘⌃⇧K`입니다.

- **선택 후 질문할 때 문서 위치 유지**: Markdown 서식 화면에서 마우스로 블록을 선택하는 동안 표와 서식의 높이를 유지해, ‘이 부분에 지시’를 열 때 보던 위치가 바뀌는 문제를 수정했습니다.
- **선택 원문 보존**: 표와 강조 표시를 포함한 Markdown 원문을 그대로 질문에 전달합니다. 검색·원문 이동과 선택한 부분의 편집도 유지됩니다.
- **이미지 경로 오인 방지**: `_1~3.jpg`, `_gemini.jpg` 같은 축약 문구를 파일로 잘못 열지 않습니다. AI가 이미지별로 확인한 전체 경로를 안내하며, 한글과 공백이 포함된 JPG 경로도 지원합니다.
- **2분마다 자동 전사**: 마이크를 계속 유지하면서 독립된 음성 구간을 저장·전사합니다. 정지하면 마지막 짧은 구간도 처리합니다.
- **사건 전환 중 녹음 유지**: 다른 사건을 보더라도 진행 중인 녹음·전사·재시도와 입력 중인 메모를 유지하고, 결과를 원래 사건에 저장합니다.
- **실패한 전사 복구**: 원본 음성을 먼저 저장하고, 완료 결과는 기일기록 저장이 끝날 때까지 보관합니다. 기록을 다시 열어 같은 음성으로 재시도할 수 있습니다.
- **OpenAI 전사 복구** 기능은 일시 오류가 발생하면 제한적으로 재시도하고, 계속 실패하면 같은 서비스의 대체 전사 모델을 사용합니다. 화자 구분을 복구하지 못하면 본문과 함께 ‘화자 미구분’을 표시합니다. 잔액·인증 오류는 반복 요청하지 않습니다.

전체 녹음 상한은 80분입니다. 아직 저장되지 않은 마지막 구간은 앱 강제 종료 시 유실될 수 있습니다. 전사 오류가 발생해도 녹음을 다른 서비스로 자동 전송하지 않습니다.

## 설치 상세

### Windows

PowerShell을 열고 아래 명령을 실행합니다.

```powershell
irm https://github.com/jurisupport/legal-terminal/releases/latest/download/install.ps1 | iex
```

회사 보안 정책 때문에 한 줄 실행이 막히면 파일로 저장해 확인한 뒤 실행할 수 있습니다.

```powershell
$installer = "$env:TEMP\legal-terminal-install.ps1"
iwr https://github.com/jurisupport/legal-terminal/releases/latest/download/install-windows.ps1 -UseBasicParsing -OutFile $installer
notepad $installer
powershell -NoProfile -ExecutionPolicy Bypass -File $installer
```

설치 파일 실행 중 "Windows의 PC 보호" 창이 뜨면 **추가 정보** → **실행**을 누릅니다. 그래도 막히면 받은 `.exe`를 우클릭 → 속성 → **차단 해제** 후 다시 실행합니다.

### macOS

터미널을 열고 아래 명령을 실행합니다.

```bash
curl -fsSL https://github.com/jurisupport/legal-terminal/releases/latest/download/install-mac.sh | bash
```

아직 코드서명/공증 전 빌드라서 Gatekeeper가 앱을 막을 수 있습니다. "손상되었기 때문에 휴지통으로 이동" 경고가 뜨면 앱 위치에 맞춰 격리 속성을 지운 뒤 Finder에서 우클릭 → 열기로 실행합니다.

```bash
# /Applications에 설치한 경우
xattr -dr com.apple.quarantine /Applications/legal-terminal.app

# Downloads에서 압축을 풀고 바로 실행하는 경우
xattr -dr com.apple.quarantine ~/Downloads/legal-terminal.app
```

## jurisupport-plugins와 함께 사용

legal-terminal의 Claude Agent는 Claude Code 기반으로 동작합니다. [`jurisupport-plugins`](https://github.com/jurisupport/jurisupport-plugins)를 설치해 두면 플러그인, 스킬, MCP, 훅이 앱 안의 Claude에서도 그대로 동작합니다.

설치 후 사용할 수 있는 대표 기능:

- `songmu-legal` 플러그인: `/brief-protocol`, `/cold-start-interview`, `case-index`
- 검색 스킬: 법고을 판례검색, 과거 사건기록, 법률서적, lbox 가이드
- `korean-law` MCP
- PII 차단 훅

사건 대시보드는 Claude Code(`~/.claude.json`)나 Codex(`~/.codex/config.toml`)에 등록된 JuriSupport MCP 토큰을 자동으로 씁니다. 앱에 저장한 토큰이 만료되어 거부되면 등록된 새 토큰을 확인해 연결을 갱신합니다. 계정이 바뀌면 이전 요청을 중단하고 다시 조회하도록 안내합니다. 어디에도 등록하지 않았다면 앱의 사건 화면에서 토큰을 붙여넣습니다.

## 개발

이 README의 사용자 기능 설명은 **배포 v0.1.426 기준**입니다. 같은 소스로 실행하려면 해당 릴리스 태그를 사용합니다.

```bash
git clone https://github.com/jurisupport/legal-terminal.git
cd legal-terminal
git switch --detach v0.1.426
npm ci
npm run dev
```

### 문서 변환 규칙

- Markdown을 HWPX로 내보낼 때는 DOCX/PDF 등 중간 포맷을 거치지 않고 HWPX(OWPML) ZIP/XML을 직접 생성합니다.
- Markdown 제목(`#`부터 `######`)은 HWPX 개요 레벨 1-6으로 매핑합니다.

```bash
npm ci
npm run dev        # 개발 모드
npm run typecheck  # 타입 검사
npm run build      # 프로덕션 빌드(out/)
npm run preview    # 빌드 결과 실행
npm run dist:mac   # macOS dmg/zip 패키징
npm run dist:win   # Windows nsis/portable 패키징
```

`@lydell/node-pty`는 prebuilt N-API라 일반적인 macOS/Windows 개발 환경에서는 별도 컴파일러 없이 설치됩니다.

### 데모 GIF 재생성

현재 캡처 스크립트는 macOS용이며 `playwright-core`와 `ffmpeg`가 필요합니다.

README의 "화면으로 보기" GIF와 `screenshots/hero.mp4`용 캡처 스크립트가 있습니다. 기존 스크립트의 프로젝트 장면은 현재 제거된 화면을 대상으로 하므로, 전체 실행 대신 필요한 장면만 선택합니다. Playwright가 `scripts/demo-bootstrap/`으로 앱을 띄웁니다. 앱 설정 폴더를 임시 폴더로 분리하고 JuriSupport·최근 사건은 가상 데이터로 바꾸므로, 실사용 설정·SSH 프로필·사건 목록은 화면에 나오지 않습니다. 가상 사건(`scripts/demo-fixtures/`)만 조작하며 홈·임시 경로와 계정 사용량은 가린 채 녹화합니다. Agent·인라인 지시·프로젝트 장면은 실제 Claude를 호출합니다. 샘플 PDF가 없으면 자동 생성하고, 끝나면 fixture를 원복하고 작업환경 스냅샷·세션 인덱스·대화 기록의 데모 흔적을 지웁니다.

```bash
npm run build
node scripts/capture-demos.mjs --only hwpx-export,live-preview
```

릴리스 배포는 `v*` 태그 푸시로 GitHub Actions의 `Build & Release` 워크플로우가 실행됩니다.

## 기술 스택

Electron 42, electron-vite, React 18, TypeScript, xterm.js, `@lydell/node-pty`, `ssh2`, 시스템 OpenSSH, rclone, pdf.js, CodeMirror 6, marked/DOMPurify, hwp.js, D2Coding 번들 폰트.

## 라이선스

MIT
