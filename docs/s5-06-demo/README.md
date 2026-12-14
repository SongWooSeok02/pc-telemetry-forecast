# S5-06 가상 데모

데이터는 모두 가상이다. 실제 PC·사용자·호스트를 식별하는 값이 없다.

- 장비 ID `demo-pc`, 부팅 `demo-boot-1`, 센서 구성 `demo-sensors-1`.
- 시각은 2030-01-01부터 8일 (UTC).
- 매시간: 유휴 20분 → CPU 부하 15분 → 냉각 25분.
- 온도는 부하에 대한 1차 응답 곡선 + 고정 시드 잡음이다.
- 12시간마다 60초 센서 결측을 넣는다.
- 생성 파일 약 100MB는 저장소에 넣지 않는다. 생성기와 기대 결과만 넣는다.

## 실행 절차 (저장소 루트, Python 3.12 이상)

```powershell
python docs/s5-06-demo/generate_demo.py --output-dir demo-out
python -m ml.temperature_model train --input demo-out/demo-telemetry.csv --labels demo-out/demo-labels.json --machine-id demo-pc --target cpu --output-dir demo-out/cpu-model
python -m ml.temperature_model predict --input demo-out/demo-telemetry.csv --artifact demo-out/cpu-model/model.json
python -m ml.evaluate_baselines demo-out/demo-baseline.csv --machine-id demo-pc --sensor-id cpu/package/temp --output demo-out/baseline.json
```

## 기대 결과

| 확인 항목 | 기대값 |
|---|---|
| `demo-telemetry.csv` SHA-256 | `e398115bc3e9061885adefeef2539250b89376c4a901fe5020671641a3dd8360` |
| `demo-labels.json` SHA-256 | `fb8d8f14ec3dde66402078f1d89f0da8e198d17277996a26d20fea9418afbf05` |
| `demo-baseline.csv` SHA-256 | `cafda4427192db15d49fb2c602bbbfe099a155205e480a9f7a6e649d7ade3317` |
| train 출력 | `selected_model: ridge`, `overall_improvement_fraction: 0.7924914235751414` |
| `model.json` | [expected/model.json](expected/model.json)과 바이트 단위로 같음 |
| `evaluation.json` | [expected/evaluation.json](expected/evaluation.json)과 `generated_at`·`environment` 외 같음 |
| predict 출력 | `served_model: ridge`, `fallback: false`, `temperature_celsius: 40.022278683748894` |
| baseline 테스트 현재값 유지 MAE | `1.4344965638951872` |

부동소수 결과는 같은 Python 버전에서 확인했다 (3.15.2, Windows x64). 다른 환경에서는 마지막 자릿수가 다를 수 있다.
