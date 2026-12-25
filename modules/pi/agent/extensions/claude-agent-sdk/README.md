# pi-claude-agent-sdk

Claude 구독으로 pi에서 Claude 모델을 쓰는 provider.

모델은 `/model`에서 `claude-agent-sdk/...`로 고른다. 로그인은 Claude Code의 것을 쓴다(`claude auth login`).

## 구조

요청을 만들고 응답을 읽는 일은 pi-ai의 Anthropic adapter가 한다. 이 extension은 adapter에 `fetch`를 넘겨, API 요청을 Claude Code가 대신 보내게 한다.

- `src/index.ts`: provider를 등록한다.
- `src/models.ts`: 모델 목록. pi.dev에 새 목록이 올라오면 받아 온다.
- `src/claude-code.ts`: 요청 하나를 Claude Code로 보내고, 응답을 API 형식으로 돌려준다.
- `src/settings.ts`: 요청을 Claude Code의 설정으로 옮기고, 다른 기능은 끈다.
- `src/conversation.ts`: 대화에서 Claude Code가 이미 기록한 부분을 찾는다.
- `mod/`: Claude Code가 계정의 이메일 주소, 날짜, 실행 환경을 모델에게 알리지 않게 하는 [mod](https://code.claude.com/docs/en/plugins/mods/overview). 로드되지 않으면 경고 없이 다시 들어가므로, 테스트로 확인한다.

답변마다 Claude Code가 남긴 기록을 pi session에 `claude-agent-sdk.answer`로 저장하고, 다음 요청은 거기서 이어 간다. 맞는 기록이 없으면 pi의 대화를 처음부터 다시 넣는다.

무엇을 하고 하지 않을지는 [PRINCIPLE.md](PRINCIPLE.md)를 따른다.

## 한계

- Claude Code의 billing header와 "You are a Claude agent…" system block은 끌 수 없다.
- Team이나 Enterprise 계정으로 로그인하면 Claude Code의 내장 mod(`sec-default`)가 `mod/`를 건너뛰어, 이메일 주소, 날짜, 실행 환경이 모델에게 전달된다.
- Claude Code가 요청과 별도로 `/api/claude_code/settings`와 `/api/claude_code/policy_limits`를 조회한다.
- 사용자 메시지의 큰 이미지는 Claude Code가 줄이거나 다시 압축한다. tool 결과의 이미지는 base64로 5MB까지만 보낼 수 있다.
- 이름이 `ToolSearch`인 tool과 내용이 `(no content)`뿐인 답변은 Claude Code가 뺀다.
- API가 요청을 400으로 거절하면 Claude Code가 thinking이나 effort를 빼고 스스로 다시 보내기도 한다.
- 대화 중간의 system 메시지와 tool 변경, strict tool은 전달하지 못한다. pi-ai가 system prompt 하나와 tool 목록 하나로 합쳐 보낸다.

## 개발

```sh
npm install
npm run typecheck
npm test
```

두 명령은 설치된 pi의 package를 `node_modules`에 연결해 쓴다. 테스트는 실제 Claude Code를 가짜 API에 붙여 돌리므로 구독을 쓰지 않는다. 문서에 없는 동작에도 기대고 있으니, SDK를 올리면 반드시 테스트를 돌린다.

- `test/only-pi.ts`: 테스트가 보낸 모든 요청을 pi-ai가 만든 요청과 대조한다. 여기에 적힌 것 말고 다른 점이 있으면 실패한다.
- `test/bait.ts`: Claude Code가 집어갈 만한 설정, 지침, hook, skill, MCP를 홈과 작업 폴더에 심는다. extension 없이 돌리면 실제로 집어가는지도 확인한다.
- `test/messages-api.ts`: 가짜 API.
