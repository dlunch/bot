# Slack, Discord, IRC용 OpenAI 호환 챗봇

한 프로세스에서 여러 Slack, Discord, IRC 봇을 동시에 실행합니다.
Slack에서는 멘션과 스레드 답글, Discord와 IRC에서는 멘션에 응답합니다. 세 서비스 모두 DM을 지원합니다.

## 1) 로컬 CLI로 먼저 테스트

`config/services.json`에 OpenAI 호환 공급자와 모델, `cli` 항목을 설정합니다.
아래 예시의 `baseUrl`과 모델 이름을 사용할 서버에 맞게 바꾸세요.

```json
{
  "providers": {
    "local": { "api": "responses", "baseUrl": "http://localhost:8000/v1" }
  },
  "models": [{ "provider": "local", "name": "local-model" }],
  "cli": {}
}
```

```bash
npm ci
npm run chat
```

`/reset`을 입력하면 대화 기록이 초기화되고, `/exit`을 입력하면 종료됩니다.

## 2) 서비스 설정 파일

기본 경로: `config/services.json`

```json
{
  "providers": {
    "local": { "api": "responses", "baseUrl": "http://localhost:8000/v1" }
  },
  "models": [{ "provider": "local", "name": "local-model" }],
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
      "nick": "chatbot",
      "username": "chatbot",
      "realname": "Chat Bot",
      "channels": ["#your-channel"],
      "sasl": {
        "enabled": true,
        "mechanism": "PLAIN",
        "username": "chatbot",
        "passwordKey": "IRC_LIBERA_SASL_PASSWORD"
      },
      "systemPrompt": "You are a helpful IRC assistant."
    }
  ]
}
```

`config/services.example.json` 예시 파일도 함께 제공합니다.
최상위 `models`에 대화 모델을 시도할 순서대로 적습니다. 각 항목의 `provider`에는
`providers`에 등록한 이름을, `name`에는 모델 이름을 적습니다. 모델이 응답을 시작하기 전에
호출 한도에 걸리면 다음 모델을 시도합니다.
Slack, Discord, IRC, CLI는 `models`, `webSearch`, `imageGeneration`, `imageGenerationModel`을 상속합니다.
서비스에 따로 적은 항목만 바뀝니다. `models`는 목록 전체를 교체하고, `false`는 전역에서 켠 기능도 끕니다.

`botTokenKey`, `appTokenKey`, IRC의 `passwordKey`와 `sasl.passwordKey`에는 자격 증명의 키 이름을 적습니다.
로컬과 Docker에서는 키 앞에 `BOT_CREDENTIAL_`를 붙인 환경변수로 값을 제공합니다.
예를 들어 `botTokenKey: SLACK_MAIN_BOT_TOKEN`은 `BOT_CREDENTIAL_SLACK_MAIN_BOT_TOKEN`을 읽습니다.
IRC에는 `server`, `nick`, `channels`도 필요합니다. `systemPrompt`는 서비스별로 지정합니다.

각 서비스와 CLI에서 `reasoningEffort`를 생략하면 모델의 기본값을 사용합니다.
설정할 때는 `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` 중
해당 서비스의 모든 모델이 지원하는 값을 선택하세요.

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

Slack과 Discord에서 대화를 이어 가면 사용자와 봇이 앞서 첨부한 이미지도 모델에 전달합니다. JPEG, PNG, GIF, WebP를 지원하며, 긴 변이 2,576픽셀을 넘는 이미지는 비율을 유지한 채 그 크기로 축소해서 전달하며, 축소한 뒤에도 장당 7.5MB(7,500,000바이트)를 넘으면 해당 이미지를 건너뜁니다.

`imageGenerationModel`은 이미지 생성·편집에 사용할 모델입니다. 전역과 서비스 설정에서 모두 생략하면 `gpt-image-2.6-sunburst`를 사용합니다.

- Slack / Discord: 응답이 끝난 뒤 같은 스레드/채널에 PNG 또는 GIF 파일을 새 메시지로 첨부하고, 이미지 생성에 사용한 프롬프트를 함께 표시합니다.
- CLI: 현재 작업 디렉토리에 `image-<YYYYMMDD>-<HHMMSS>[-<index>].png` 또는 `.gif` 형식으로 저장하고 경로를 stdout에 출력합니다.
- GIF는 2~16프레임의 간단한 반복 애니메이션을 지원하며, 생성된 파일을 변환하지 않고 그대로 전달합니다.

- GIF를 생성하려면 공급자의 이미지 API가 GIF 출력을 지원해야 합니다.
- Slack에서 이미지 첨부를 사용하려면 `files:write` OAuth scope가 Bot Token Scopes에 추가되어 있어야 합니다. 없으면 업로드 시 `missing_scope` 에러가 발생합니다.
- `imageGeneration`은 Boolean literal(`true` / `false`)만 받습니다. 문자열 `"true"`는 false로 처리됩니다(strict `=== true` 비교).
- IRC는 파일 첨부가 불가능하여 이 플래그를 설정해도 무시됩니다.
- OpenAI 호환 공급자에서는 `baseUrl` 아래의 `/images/generations`(편집은 `/images/edits`)를 호출합니다. 공급자가 지원하지 않으면 오류가 모델에 전달되고, 모델이 실패를 안내합니다.

다음 설정은 Slack 봇에서만 이미지 생성을 켭니다.

```json
{
  "providers": {
    "local": { "api": "responses", "baseUrl": "http://localhost:8000/v1" }
  },
  "models": [{ "provider": "local", "name": "local-model" }],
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

`config/services.json`에 Slack, Discord, IRC 중 하나 이상을 설정하고 필요한
`BOT_CREDENTIAL_` 환경 변수를 지정한 뒤 `npm start`를 실행합니다.

모델에는 각 사용자 메시지의 전송 시각이 함께 전달됩니다. 시각은 프로세스의 시간대로 표기되므로
`TZ` 환경 변수(예: `TZ=Asia/Seoul`)로 지정합니다. Helm chart에서는 `env.timeZone` 값을 사용합니다.

## 8) Docker 빌드/실행

```bash
docker build -t slack-openai-bot .
docker run --rm \
  --env-file ./.env \
  -v "$(pwd)/config/services.json:/app/config/services.json:ro" \
  slack-openai-bot
```

`.env`에 필요한 `BOT_CREDENTIAL_` 환경 변수를 설정합니다. 파일 권한은 `0600`으로 제한하고 저장소에 추가하지 마세요.

## 9) Helm 배포

차트 경로: `helm/bot`

차트는 `config.providers`, `config.models`, `config.webSearch`, `config.imageGeneration`, `config.imageGenerationModel`과
`config.services`를 ConfigMap의 `services.json`에 기록합니다. 예를 들어 아래 values를 적용하면
모든 서비스가 같은 대화 모델과 웹 검색 설정을 사용하고, Slack에서만 웹 검색을 끕니다.

```yaml
config:
  providers:
    openrouter:
      api: chat-completions
      baseUrl: https://openrouter.ai/api/v1
      apiKeyKey: OPENROUTER_API_KEY
  models:
    - provider: openrouter
      name: openai/gpt-5
  webSearch: true
  servicesExistingSecret: chat-credentials
  services:
    slack:
      - name: main
        botTokenKey: SLACK_MAIN_BOT_TOKEN
        appTokenKey: SLACK_MAIN_APP_TOKEN
        webSearch: false
```

`config.servicesExistingSecret`에 공급자 API 키와 서비스 인증 정보를 담은 Secret 이름을 지정합니다.
위 예시에서는 `chat-credentials`에 `OPENROUTER_API_KEY`, `SLACK_MAIN_BOT_TOKEN`,
`SLACK_MAIN_APP_TOKEN`을 저장합니다. 차트가 각 키에 `BOT_CREDENTIAL_` 접두사를 붙여
Pod의 환경 변수로 주입합니다. 차트에서 Secret도 생성하려면 `config.serviceCredentials`에
같은 키와 값을 지정합니다.

봇이 같은 메시지에 중복 응답하지 않도록 StatefulSet에서 Pod 하나만 실행합니다.
Headless Service는 이 Pod에 고정된 네트워크 이름을 제공합니다.
기존 Deployment에서 처음 전환할 때는 `kubectl scale deployment/bot --replicas=0`을 실행하고
기존 Pod가 완전히 종료된 뒤 업그레이드하세요.

```bash
helm upgrade --install bot ./helm/bot -f values-bot.yaml --wait
```

외부에서 관리하는 Secret을 변경한 뒤에는 `kubectl rollout restart statefulset/bot`으로 Pod를 재시작합니다.

## 파일 구조

| 파일 | 역할 |
| --- | --- |
| `src/index.js` | 멀티 서비스 런처 |
| `src/connectors/slack.js` | Slack 연결 |
| `src/connectors/discord.js` | Discord 연결 |
| `src/connectors/irc.js` | IRC 연결 |
| `src/ai.js` | Responses 및 Chat Completions API 호출 |
| `src/image-generation.js` | 이미지 생성과 편집 |
| `src/cli.js` | 로컬 테스트 CLI |
| `Dockerfile` | 컨테이너 이미지 빌드 |
| `helm/bot` | Kubernetes Helm 차트 |
| `config/services.json` | 서비스 구성 |
| `config/services.example.json` | 서비스 구성 예시 |
