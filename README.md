# Slack + Discord + IRC + Codex Auth 챗봇

한 프로세스에서 여러 Slack/Discord/IRC 봇을 동시에 실행합니다.

- Slack: 멘션/스레드/DM 대응
- Discord: 멘션/DM 대응
- IRC: 채널 멘션/DM 대응
- Codex 인증은 access/refresh token을 함께 담은 JSON 번들을 사용하며, refresh 직후 최신 번들을 원자적으로 영속화합니다.

## 1) 로컬 CLI로 먼저 테스트

```bash
npm install
# Codex를 사용할 때만 먼저 로그인
codex login
npm run chat
```

`npm run chat`은 기본적으로 `~/.codex/auth.json`을 직접 사용합니다. 파일의 access token이
30초보다 오래 유효하면 refresh 없이 재사용하고, 만료가 임박했거나 API가 인증을 거부할
때만 refresh합니다. 갱신된 access/refresh token은 요청을 재시도하기 전에 같은 JSON 파일에
원자적으로 저장됩니다.

공식 Codex CLI와 `npm run chat`을 동시에 실행하지 마세요. 두 프로세스가 같은
`~/.codex/auth.json`의 refresh-token chain을 동시에 갱신하면 한쪽 token이 무효화될 수
있습니다. 인증을 다시 발급해야 한다면 두 프로세스를 모두 종료한 뒤 `codex logout`,
`codex login` 순서로 로그인하고 한 프로세스만 실행합니다.

CLI 설정(`config/services.json`의 `cli` 섹션, required):

```json
{
  "models": [{ "provider": "codex", "name": "gpt-5.3-codex" }],
  "cli": {
    "name": "dev",
    "reasoningEffort": "medium",
    "systemPrompt": "You are a helpful CLI assistant.",
    "imageGeneration": true
  }
}
```

CLI 명령:

- `/reset`: 문맥 초기화
- `/exit`: 종료

인증:

- CLI 기본 인증 파일: `~/.codex/auth.json`
- 서버 기본 인증 파일: `<현재 작업 디렉터리>/data/codex-auth.json`
- 서버/Docker에서 경로를 바꾸려면 `CODEX_AUTH_FILE`에 writable persistent 경로를 지정
- 인증 파일이 없을 때만 `CODEX_ACCESS_TOKEN`과 `CODEX_REFRESH_TOKEN` 환경변수 쌍으로 최초 JSON 번들을 생성
- 인증 파일이 존재하면 그 파일이 항상 우선하며, 환경변수의 seed token은 덮어쓰거나 자동 복구에 사용하지 않음
- account ID는 인증 번들과 token claim에서 자동 추출

인증 파일에는 access/refresh token이 모두 들어 있으므로 파일과 상위 디렉터리를 비공개로
보호해야 합니다. 새 파일은 POSIX 환경에서 mode `0600`으로 생성됩니다.

## 2) 서비스 설정 파일

기본 경로: `config/services.json`

```json
{
  "models": [{ "provider": "codex", "name": "gpt-5.3-codex" }],
  "webSearch": false,
  "imageGeneration": false,
  "slack": [
    {
      "name": "main",
      "botTokenKey": "SLACK_MAIN_BOT_TOKEN",
      "appTokenKey": "SLACK_MAIN_APP_TOKEN",
      "systemPrompt": "You are a helpful Slack assistant.",
      "webSearch": true
    }
  ],
  "discord": [
    {
      "name": "main",
      "botTokenKey": "DISCORD_MAIN_BOT_TOKEN",
      "systemPrompt": "You are a helpful Discord assistant."
    }
  ],
  "irc": [
    {
      "name": "libera",
      "server": "irc.libera.chat",
      "port": 6697,
      "ssl": true,
      "nick": "codexbot",
      "username": "codexbot",
      "realname": "Codex Bot",
      "channels": ["#your-channel"],
      "sasl": {
        "enabled": true,
        "mechanism": "PLAIN",
        "username": "codexbot",
        "passwordKey": "IRC_LIBERA_SASL_PASSWORD"
      },
      "systemPrompt": "You are a helpful IRC assistant."
    }
  ]
}
```

`config/services.example.json` 예시 파일도 함께 제공합니다.
최상위 `models`는 대화 모델의 시도 순서입니다. 각 항목의 `provider`에는 `codex`, `anthropic` 또는
아래에서 등록한 공급자 이름을, `name`에는 모델 이름을 적습니다. 모델이 응답을 시작하기 전에
호출 한도에 걸리면 다음 모델을 시도합니다.
Slack, Discord, IRC, CLI는 `models`, `webSearch`, `imageGeneration`, `imageGenerationModel`을 상속합니다.
서비스에 따로 적은 항목만 바뀝니다. `models`는 목록 전체를 교체하고, `false`는 전역에서 켠 기능도 끕니다.

`botTokenKey`, `appTokenKey`, IRC의 `passwordKey`와 `sasl.passwordKey`에는 자격 증명의 키 이름을 적습니다.
로컬과 Docker에서는 키 앞에 `BOT_CREDENTIAL_`를 붙인 환경변수로 값을 제공합니다.
예를 들어 `botTokenKey: SLACK_MAIN_BOT_TOKEN`은 `BOT_CREDENTIAL_SLACK_MAIN_BOT_TOKEN`을 읽습니다.
IRC에는 `server`, `nick`, `channels`도 필요합니다. `systemPrompt`는 서비스별로 지정합니다.

`webSearch`를 켜면 Codex 요청에는 `web_search` 도구가, Anthropic 요청에는 웹 검색 서버 도구
(`web_search_20250305`)가 추가됩니다.

CLI와 Slack/Discord/IRC의 각 설정에 `"reasoningEffort": "high"`를 추가하면 Codex 요청에는
`reasoning.effort`로, Anthropic 요청에는 `output_config.effort`로 전달됩니다. 생략하면 모델
기본값을 사용합니다. 설정값은 `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` 중
하나여야 합니다. 실제 지원값은 모델마다 다르므로 fallback용 `models` 배열을 사용하는 경우
모든 모델이 지원하는 값을 선택하세요. 지원값과 기본값은
[OpenAI 공식 문서](https://developers.openai.com/api/docs/guides/reasoning)와
[Anthropic 공식 문서](https://platform.claude.com/docs/en/build-with-claude/effort)를 참고하세요.
Helm에서도 `config.services.slack[]`, `discord[]`, `irc[]`의 각 항목에 같은 필드를 넣습니다.

### OpenAI 호환 공급자

OpenRouter나 직접 운영하는 서버는 최상위 `providers`에 한 번만 등록합니다.
예를 들어 다음 설정은 OpenRouter를 먼저 호출하고, 호출 한도에 걸리면 로컬 서버를 사용합니다.

```json
{
  "providers": {
    "openrouter": {
      "api": "chat-completions",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKeyKey": "OPENROUTER_API_KEY"
    },
    "local": { "api": "responses", "baseUrl": "http://localhost:8000/v1" }
  },
  "models": [
    { "provider": "openrouter", "name": "openai/gpt-5" },
    { "provider": "local", "name": "local-model" }
  ],
  "cli": {}
}
```

`baseUrl`에는 버전 경로까지 적습니다. 봇이 `api`에 따라 `/chat/completions` 또는 `/responses`를 붙입니다.
위 예시에서는 `BOT_CREDENTIAL_OPENROUTER_API_KEY` 환경변수에서 API 키를 읽어 Bearer 토큰으로 보냅니다.
인증이 필요 없는 서버는 `apiKeyKey`를 생략합니다. 설정을 읽을 때 등록한 모든 공급자의 키를 확인합니다.

두 방식 모두 스트리밍, 이미지 입력, 파일 첨부 도구(`attach_file`)를 지원합니다.
`reasoningEffort`는 Chat Completions에서 `reasoning_effort`로, Responses에서 `reasoning.effort`로 전달됩니다.
`webSearch`를 켜면 Responses 요청에 [`web_search` 도구](https://developers.openai.com/api/docs/guides/tools-web-search)를,
Chat Completions 요청에 빈 `web_search_options`를 추가합니다.
[OpenRouter](https://openrouter.ai/docs/api_reference/responses/web-search)처럼 별도 도구 이름을 쓰는 공급자에서는
표준 방식 지원 여부를 먼저 확인하세요.

## 3) Slack App 준비

- OAuth Scopes (Bot Token Scopes)
  - `app_mentions:read`
  - `chat:write`
  - `reactions:write`
  - `channels:history`
  - `im:history`
  - `files:read` (대화에 첨부된 파일과 이전 답변의 이미지를 읽을 때 필요)
  - `files:write` (이미지 생성 기능 사용 시 필수 — 없으면 `missing_scope` 에러)
- Event Subscriptions
  - `app_mention`
  - `message.channels`
  - `message.im`
- Socket Mode
  - App-Level Token 발급 (`connections:write`)

## 4) Discord Bot 준비

- Bot 계정 생성 후 토큰 발급
- Privileged Gateway Intents:
  - `MESSAGE CONTENT` 활성화
- OAuth2에서 봇을 서버에 초대

## 5) 이미지 생성 (옵션)

Slack / Discord / CLI 봇은 공급자의 이미지 API를 호출하는 `generate_image` 함수 도구로 정지 이미지와 움직이는 GIF 생성을 요청할 수 있습니다. 전역 또는 서비스 설정에 `imageGeneration: true`를 추가하면 모델이 대화 맥락에 따라 이미지 생성 여부와 GIF 사용 여부를 결정합니다. "고양이 그려줘" 또는 "고양이가 손을 흔드는 움직이는 GIF를 만들어 줘"처럼 요청할 수 있으며, 대화에 첨부한 정지 이미지를 참고해 편집할 수도 있습니다.

Slack과 Discord에서 대화를 이어 가면 사용자와 봇이 앞서 첨부한 이미지도 모델에 전달합니다. JPEG, PNG, GIF, WebP를 지원하며, 원본 파일이 장당 7.5MB(7,500,000바이트)를 넘으면 해당 이미지를 건너뜁니다.

`imageGenerationModel`은 이미지 생성·편집에 사용할 모델입니다. 전역과 서비스 설정에서 모두 생략하면 `gpt-image-2.6-sunburst`를 사용합니다.

- Slack / Discord: 응답이 끝난 뒤 같은 스레드/채널에 PNG 또는 GIF 파일을 새 메시지로 첨부하고, 이미지 생성에 사용한 프롬프트를 함께 표시합니다.
- CLI: 현재 작업 디렉토리에 `image-<YYYYMMDD>-<HHMMSS>[-<index>].png` 또는 `.gif` 형식으로 저장하고 경로를 stdout에 출력합니다.
- GIF는 2~16프레임의 간단한 반복 애니메이션을 지원하며, 생성된 파일을 변환하지 않고 그대로 전달합니다.

주의 사항:

- GIF 생성은 Codex 백엔드에서 해당 요청에 GIF 출력을 허용해야 사용할 수 있습니다. 허용되지 않으면 `GIF output is not enabled for this request.`라는 지원 제한 사유를 모델에 전달합니다.
- Slack에서 이미지 첨부를 사용하려면 `files:write` OAuth scope가 Bot Token Scopes에 추가되어 있어야 합니다. 없으면 업로드 시 `missing_scope` 에러가 발생합니다.
- `imageGeneration`은 Boolean literal(`true` / `false`)만 받습니다. 문자열 `"true"`는 false로 처리됩니다(strict `=== true` 비교).
- 생략하거나 `false`이면 기존 텍스트 응답 페이로드와 바이트 레벨로 동일하게 동작합니다(회귀 없음).
- IRC는 파일 첨부가 불가능하여 이 플래그를 설정해도 무시됩니다.
- OpenAI 호환 공급자에서는 `baseUrl` 아래의 `/images/generations`(편집은 `/images/edits`)를 호출합니다. 공급자가 지원하지 않으면 오류가 모델에 전달되고, 모델이 실패를 안내합니다.
- Anthropic에서는 이미지 생성을 건너뛰고 해당 모델을 호출할 때 경고를 한 번 남깁니다.

다음 설정은 Slack 봇에서만 이미지 생성을 켭니다.

```json
{
  "models": [{ "provider": "codex", "name": "gpt-5.3-codex" }],
  "imageGenerationModel": "gpt-image-2.6-sunburst",
  "slack": [
    {
      "name": "main",
      "botTokenKey": "SLACK_MAIN_BOT_TOKEN",
      "appTokenKey": "SLACK_MAIN_APP_TOKEN",
      "imageGeneration": true
    }
  ]
}
```

## 6) IRC 준비

- IRC 서버 주소/포트와 봇 계정(nick) 준비
- SSL/TLS 서버면 `ssl: true`와 `port: 6697` 사용 (`tls` 키도 호환)
- SASL 사용 시 `sasl.enabled: true`, `sasl.mechanism: PLAIN`, `sasl.username`과 `sasl.passwordKey` 설정
- 응답할 채널 목록을 `channels`에 설정

## 7) 실행

서버에서 Codex를 사용할 때는 `CODEX_AUTH_FILE`을 영속적이고 쓰기 가능한 JSON 경로로 지정합니다. 해당 파일이
아직 없을 때에만 `CODEX_ACCESS_TOKEN`과 `CODEX_REFRESH_TOKEN`을 함께 seed로 제공합니다.
토큰은 셸 명령에 직접 입력하지 말고 process supervisor나 secret manager의 보호된 환경변수
주입 기능을 사용하세요. 첫 기동에서 JSON 파일이 만들어진 뒤에는 그 파일이 최신 인증
상태의 원본입니다.

`npm run start`는 시작 시 인증 번들을 초기화한 다음 connector를 시작합니다. Anthropic이나
OpenAI 호환 공급자만 사용하면 Codex token 없이도 기동할 수 있습니다.

모델에는 각 사용자 메시지의 전송 시각이 함께 전달됩니다. 시각은 프로세스의 시간대로 표기되므로
`TZ` 환경 변수(예: `TZ=Asia/Seoul`)로 지정합니다. Helm chart에서는 `env.timeZone` 값을 사용합니다.

## 8) Docker 빌드/실행

```bash
docker build -t slack-openai-bot .
install -d -m 700 ./data
docker run --rm \
  --env-file ./bot-auth.env \
  -e CODEX_AUTH_FILE=/app/data/codex-auth.json \
  -v "$(pwd)/config/services.json:/app/config/services.json:ro" \
  -v "$(pwd)/data:/app/data" \
  slack-openai-bot
```

`bot-auth.env`는 secret manager 또는 보호된 편집기로 만들고 mode `0600`을 적용합니다. Codex 최초
기동에는 `CODEX_ACCESS_TOKEN`과 `CODEX_REFRESH_TOKEN` 두 항목이 모두 있어야 합니다.
파일 내용을 출력하거나 저장소에 추가하지 마세요. `./data`는 컨테이너의 UID 1000이 쓸 수
있어야 하며 백업과 접근 제어가 필요합니다.

## 9) Helm 배포

차트 경로: `helm/bot`

차트는 `config.providers`, `config.models`, `config.webSearch`, `config.imageGeneration`, `config.imageGenerationModel`과
`config.services`를 ConfigMap의 `services.json`에 기록합니다. 예를 들어 아래 values를 적용하면
모든 서비스가 같은 대화 모델과 웹 검색 설정을 사용하고, Slack에서만 웹 검색을 끕니다.

```yaml
config:
  models:
    - provider: codex
      name: gpt-5.3-codex
  webSearch: true
  servicesExistingSecret: chat-credentials
  services:
    slack:
      - name: main
        botTokenKey: SLACK_MAIN_BOT_TOKEN
        appTokenKey: SLACK_MAIN_APP_TOKEN
        webSearch: false
```

`chat-credentials` Secret에는 `SLACK_MAIN_BOT_TOKEN`, `SLACK_MAIN_APP_TOKEN`을 키로, 실제 토큰을 값으로 저장합니다. Pod에 환경변수를 주입할 때 차트가 접두사를 붙입니다.
차트가 Secret을 생성하도록 하려면 같은 키와 문자열 값을 `config.serviceCredentials`에 지정합니다.
기존 배포를 업그레이드할 때는 Secret에 있던 `services.json`에서 일반 설정을 values로 옮기고
토큰과 비밀번호를 개별 Secret 키로 분리합니다. 외부에서 관리하는 Secret의 값을 바꾼 뒤에는 Pod를 재시작합니다.

`config.providers`의 `apiKeyKey`도 서비스와 같은 Secret을 참조합니다. 위 OpenRouter 예시에서는
Secret에 `OPENROUTER_API_KEY`를 추가합니다. OpenAI 호환 공급자만 사용하면 `auth` 설정은 생략할 수 있습니다.

Codex 인증은 다음과 같이 관리합니다.

- Secret: 인증 파일이 없는 최초 pod에 access/refresh token 쌍을 제공하는 seed
- PVC의 `/app/data/codex-auth.json`: refresh 후 계속 갱신되는 최신 인증 번들

`auth.persistence.mountPath`를 변경하면 `CODEX_AUTH_FILE`은 정규화된 같은 mount 아래의
`codex-auth.json`으로 자동 설정됩니다.

Secret은 token rotation 때마다 갱신되는 저장소가 아닙니다. pod가 재시작되면 PVC 파일을
먼저 읽으므로 Secret에 남은 최초 seed는 무시됩니다. 하나의 refresh-token chain을 한
프로세스만 소유하도록 차트는 replica 1개와 `Recreate` 전략만 허용합니다.

토큰을 Helm values나 `helm --set` 인자에 넣지 말고 `auth.existingSecret`을 사용하는 구성을
권장합니다. 예를 들어 보호된 로컬 파일 `<protected-auth-env-file>`에 아래 두 key를 준비합니다.

```text
CODEX_ACCESS_TOKEN=<fresh access token>
CODEX_REFRESH_TOKEN=<matching fresh refresh token>
```

해당 파일은 mode `0600`으로 보호하고 다음처럼 Secret을 생성하거나 갱신합니다. token 값은
명령 인자나 출력에 포함되지 않습니다.

```bash
kubectl -n <namespace> create secret generic <auth-secret> \
  --from-env-file=<protected-auth-env-file> \
  --dry-run=client -o yaml | kubectl apply -f -

helm upgrade --install bot ./helm/bot -f <values-file> \
  --set image.repository=your-repo/slack-openai-bot \
  --set image.tag=latest \
  --set-string auth.existingSecret=<auth-secret>
```

운영 환경에서는 가능하면 외부 secret manager/operator로 `<auth-secret>`을 관리하세요.
서비스 자격 증명을 담는 Secret도 같은 방식으로 관리할 수 있습니다.

### 이전 refresh-token 형식에서 업그레이드

기존 `/app/data/codex-refresh-token` 단일 파일과 refresh token 하나만 든 Secret은 새 버전에서
읽거나 자동 변환하지 않습니다. 이 변경은 무중단 업그레이드가 아니며, 기존 pod와 새 pod가
같은 refresh-token chain을 동시에 사용하지 않도록 다음 순서를 지켜야 합니다.

1. 기존 Deployment를 replica 0으로 내리고 구 pod가 모두 종료됐는지 확인합니다.
2. 다른 환경에서 `codex login`으로 서로 짝이 맞는 새 access/refresh token을 발급하고,
   공식 Codex 프로세스를 종료합니다.
3. 보호된 env 파일 또는 secret manager를 이용해 Secret에 새 `CODEX_ACCESS_TOKEN`과
   `CODEX_REFRESH_TOKEN` 쌍을 함께 반영합니다.
4. PVC의 기존 `/app/data/codex-refresh-token`은 삭제하지 말고 별도 이름으로 이동해
   격리합니다.
5. 새 `/app/data/codex-auth.json`이 존재하지 않는지 확인합니다. 이미 있다면 덮어쓰지 말고
   아래 인증 복구 절차에 따라 먼저 격리합니다.
6. Deployment를 정확히 replica 1로 올려 새 JSON 번들을 생성하고 인증 성공을 확인합니다.

새 번들과 실제 요청이 정상임을 확인하기 전에는 격리한 기존 파일을 제거하지 마세요. token
값을 Helm 인자, 셸 기록, 로그 또는 명령 출력에 노출하지 않는 원칙은 신규 설치와 같습니다.

### Kubernetes 인증 복구

PVC 인증 파일이 손상되었거나 refresh token이 무효화된 경우 오래된 Secret로 자동
fallback하지 않습니다. 다음 순서를 지켜 수동으로 재시드합니다.

1. Deployment를 replica 0으로 내리고 관련 pod가 모두 종료됐는지 확인합니다.
2. PVC를 단독으로 마운트한 maintenance pod에서 기존 `codex-auth.json`을 삭제하지 말고
   별도 이름으로 이동해 격리합니다.
3. 다른 환경에서 `codex login`으로 서로 짝이 맞는 새 access/refresh token을 발급합니다.
   공식 Codex 프로세스는 다시 종료해 이 token chain을 동시에 refresh하지 않게 합니다.
4. 위의 보호된 env 파일과 `kubectl create secret ... --from-env-file` 방식으로
   `<auth-secret>`을 새 쌍으로 갱신합니다.
5. `/app/data/codex-auth.json`이 없는 상태임을 확인하고 Deployment를 정확히 replica 1로
   올립니다. 둘 이상의 pod를 동시에 시작하지 마세요.
6. 새 `/app/data/codex-auth.json`이 생성되었고 mode가 `600`인지 확인한 뒤 실제 요청으로
   인증 성공을 검증합니다. 성공을 확인한 뒤에만 격리 파일을 보존 정책에 따라 정리합니다.

namespace, Deployment, PVC 이름은 설치 환경에서 먼저 조회해 실제 값을 사용하세요. Secret,
인증 파일 또는 pod 로그의 token 내용을 출력하지 마세요.

## 파일 구조

- `src/index.js`: 멀티 서비스 런처
- `src/connectors/slack.js`: Slack 연결
- `src/connectors/discord.js`: Discord 연결
- `src/connectors/irc.js`: IRC 연결
- `src/ai.js`: Codex auth 기반 AI 호출
- `src/codex-auth.js`: Codex 인증 번들 로드·refresh·원자 저장
- `src/cli.js`: 로컬 테스트 CLI
- `Dockerfile`: 컨테이너 이미지 빌드
- `helm/bot`: Kubernetes Helm 차트
- `config/services.json`: 서비스 구성
- `config/services.example.json`: 서비스 구성 예시
