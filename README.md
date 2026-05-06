# 3반 온라인 자리 배정 시스템

## 소스 코드 공개 목적

해당 시스템의 투명성과 공정성을 증명하기 위해 전체 코드를 공개하게 되었습니다.

가장 중요한 제비뽑기 로직은 `api/index.ts` 파일 내 `/api/draw` 부분에 구현되어 있습니다.
Node.js의 기본 내장 모듈인 `crypto.randomInt`를 활용한 `secureShuffle` 함수를 사용하여,
수학적으로 편향 없는 완전한 무작위 셔플을 수행합니다.

## 라이센스
This project is licensed under the [AGPL-3.0 License](./LICENSE).
